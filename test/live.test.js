import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { recordsToRows, buildInventory, HEADER } from '../lib/inventory.js';
import { createPlan } from '../lib/plans.js';

const boxes = [
  { box_name: 'B 2', max_size: 250, bin_capacity: 50, num_rows: 5, box_row: null, box_column: null },
  { box_name: 'A 1', max_size: 250, bin_capacity: 50, num_rows: 5, box_row: 2, box_column: 3 },
];
let nextId = 1;
const rec = (box, bin, name) => ({
  id: nextId++, card_name: name, card_number: '1', set_name: 'Set', condition: 'Near Mint', printing: null,
  language: 'EN', listing_price: null, box_name: box, bin_number: bin, import_date: '2026-01-01T00:00:00Z',
  tcgplayer_id: '99', cost_batch_id: 7, acquisition_cost: 0,
});

test('live records become CSV rows in Card Chaos order', () => {
  nextId = 1;
  const records = [rec('B 2', 1, 'b1'), rec('A 1', 2, 'a2'), rec('A 1', 1, 'a1'), rec('A 1', 1, 'a1b')];
  const rows = recordsToRows(boxes, records);
  assert.deepEqual(rows[0], HEADER);
  assert.deepEqual(rows.slice(1).map((r) => r[0]), ['a1', 'a1b', 'a2', 'b1']); // box, bin, entry order
  assert.deepEqual(rows.slice(1).map((r) => r[15]), ['1', '2', '3', '4']); // Card Order runs across boxes
  assert.equal(rows[1][16], 'C3-R2-A 1-B1');
  assert.equal(rows[4][16], 'C1-R1-B 2-B1'); // no row/column set: 1
  assert.equal(rows[1][4], ''); // null printing
  assert.equal(rows[1][20], ''); // cost left blank, like Card Chaos's CSV
  assert.equal(rows[1][21], 'Magic');
});

test('plans built from live data carry steps, images and a CSV', async () => {
  nextId = 1;
  const records = [];
  for (let bin = 1; bin <= 4; bin++) for (let i = 0; i < (bin === 1 ? 50 : 20); i++) records.push(rec('A 1', bin, `A${bin}-${i}`));
  for (let i = 0; i < 30; i++) records.push(rec('B 2', 1, `B1-${i}`));
  const inv = buildInventory(boxes, records);
  const resolve = async (cards) => new Map(cards.map((c) => [`${c.set_name}|${c.card_number}|${c.card_name}`, { image: `img:${c.card_name}` }]));

  const pack = await createPlan(inv, 'pack', 'A 1', { resolve });
  assert.equal(pack.saved.mode, 'pack');
  assert.equal(pack.saved.plan.keep, 3); // 110 cards -> 50 + 50 + 10
  assert.ok(pack.saved.steps.some((s) => s.kind === 'fill'));
  assert.equal(pack.saved.images[`Set|1|${pack.saved.steps.at(-1).top.card.name}`], `img:${pack.saved.steps.at(-1).top.card.name}`);
  const csv = zlib.gunzipSync(pack.csvGz).toString('utf8');
  assert.ok(csv.startsWith('\ufeffCard Name,'));
  assert.match(pack.saved.csvName, /^A 1 consolidated \d{4}-\d{2}-\d{2}\.csv$/);

  const empty = await createPlan(inv, 'empty', '', { resolve });
  assert.equal(empty.saved.mode, 'empty');
  assert.equal(empty.saved.plan.moved, 30); // B's one bin into A's free bin 5
  assert.equal(empty.saved.steps[0].kind, 'move');
  assert.deepEqual([empty.saved.steps[0].fromBox, empty.saved.steps[0].toBox, empty.saved.steps[0].toBin], ['B 2', 'A 1', 5]);
  assert.deepEqual(empty.saved.plan.emptied.map((b) => b.name), ['B 2']);
  assert.match(empty.saved.csvName, /^Free space moves /);
});

async function freshStore(env) {
  for (const k of ['GITHUB_TOKEN', 'DATA_REPO', 'DATA_DIR', 'GITHUB_API_URL', 'DATA_BRANCH']) delete process.env[k];
  Object.assign(process.env, env);
  return import(`../lib/store.js?${Math.random()}`); // a new instance with these settings
}

test('store keeps state and files in a local folder', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'store-'));
  const store = await freshStore({ DATA_DIR: dir });
  assert.equal(store.durable, false);
  const r1 = await store.setKey('walk:A 1', { done: [1, 2], index: 2 });
  const r2 = await store.setKey('consolidate', { id: 'x' });
  assert.ok(r2 > r1);
  await store.setKey('consolidate', null);
  await store.flush();
  await store.putFile('consolidate.csv.gz', Buffer.from('abc'));
  const again = await freshStore({ DATA_DIR: dir });
  const st = await again.getState();
  assert.deepEqual(st.keys['walk:A 1'].value, { done: [1, 2], index: 2 });
  assert.equal(st.keys.consolidate, undefined);
  assert.equal((await again.getFile('consolidate.csv.gz')).toString(), 'abc');
});

test('store writes to a GitHub repo with the file sha', async () => {
  const files = new Map(); // path -> { content, sha }
  let n = 0;
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const m = decodeURIComponent(req.url).match(/^\/repos\/me\/data\/contents\/([^?]+)/);
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!m) return json(404, {});
    const f = files.get(m[1]);
    if (req.method === 'GET') return f ? json(200, { sha: f.sha, encoding: 'base64', content: f.content }) : json(404, {});
    const b = JSON.parse(body);
    if (f && b.sha !== f.sha) return json(409, { message: 'sha mismatch' });
    const sha = `sha${++n}`;
    files.set(m[1], { content: b.content, sha });
    return json(200, { content: { sha } });
  });
  await new Promise((r) => server.listen(0, r));
  const env = { GITHUB_TOKEN: 'tok', DATA_REPO: 'me/data', GITHUB_API_URL: `http://localhost:${server.address().port}` };
  try {
    const store = await freshStore(env);
    assert.equal(store.durable, true);
    await store.setKey('walk:A 1', { done: [3] });
    await store.flush();
    await store.setKey('walk:A 1', { done: [3, 4] });
    await store.flush(); // second write needs the sha from the first
    await store.putFile('consolidate.csv.gz', Buffer.from('csv'));
    // another server instance (say after a restart) changes it too
    const other = await freshStore(env);
    assert.deepEqual((await other.getState()).keys['walk:A 1'].value, { done: [3, 4] });
    await other.setKey('emptied', { 'B 2': { at: 1 } });
    await other.flush();
    // the first one's sha is now stale: it re-reads it and still saves
    await store.setKey('finished', { 'A 1': { at: 2 } });
    await store.flush();
    const last = JSON.parse(Buffer.from(files.get('state.json').content, 'base64').toString());
    assert.deepEqual(last.keys.finished.value, { 'A 1': { at: 2 } });
    assert.equal(Buffer.from(files.get('consolidate.csv.gz').content, 'base64').toString(), 'csv');
    assert.ok(seen.every((l) => l.endsWith('Bearer tok')));
  } finally {
    server.close();
  }
});

test('token expiry dates from GitHub are understood', async () => {
  const { parseExpiry } = await freshStore({});
  assert.equal(parseExpiry('2027-12-31 12:00:00 UTC'), '2027-12-31T12:00:00.000Z');
  assert.equal(parseExpiry('2027-12-31 04:00:00 -0800'), '2027-12-31T12:00:00.000Z');
  assert.equal(parseExpiry(''), null);
  assert.equal(parseExpiry('soon'), null);
});

test('store reports the token expiry and save failures', async () => {
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.setHeader('github-authentication-token-expiration', '2027-01-05 00:00:00 UTC');
    if (mode === 'expired') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"message":"Bad credentials"}');
    }
    if (req.method === 'GET') { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"content":{"sha":"s1"}}');
  });
  await new Promise((r) => server.listen(0, r));
  const env = { GITHUB_TOKEN: 'tok', DATA_REPO: 'me/data', GITHUB_API_URL: `http://localhost:${server.address().port}` };
  try {
    const store = await freshStore(env);
    let st = await store.getState();
    assert.equal(st.health.tokenExpires, '2027-01-05T00:00:00.000Z');
    assert.equal(st.health.error, null);
    mode = 'expired';
    await store.setKey('walk:A 1', { done: [1] });
    await assert.rejects(store.flush(), /401/);
    st = await store.getState();
    assert.match(st.health.error, /401/);
    assert.ok(st.health.errorAt);
    assert.deepEqual(st.keys['walk:A 1'].value, { done: [1] }); // still held in memory
    mode = 'ok';
    await store.flush(); // retried: saved, error cleared
    assert.equal(store.getHealth().error, null);

    // a fresh start with a bad token: the page still gets an answer
    mode = 'expired';
    const cold = await freshStore(env);
    st = await cold.getState();
    assert.equal(st.unavailable, true);
    assert.match(st.health.error, /401/);
  } finally {
    server.close();
  }
});
