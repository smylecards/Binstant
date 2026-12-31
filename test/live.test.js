import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { recordsToRows, buildInventory, HEADER } from '../lib/inventory.js';
import { createPlan, checkPlan, precheckPlan } from '../lib/plans.js';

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

test('free space import CSV brings back what stays in recreated boxes, and the check compares bins', async () => {
  nextId = 1;
  const three = [{ box_name: 'K 1', max_size: 150, bin_capacity: 50, num_rows: 3, box_row: null, box_column: null },
    { box_name: 'S 2', max_size: 150, bin_capacity: 50, num_rows: 3, box_row: null, box_column: null },
    { box_name: 'T 3', max_size: 150, bin_capacity: 50, num_rows: 3, box_row: null, box_column: null }];
  const records = [];
  const fill = (box, bin, n) => { for (let i = 0; i < n; i++) records.push(rec(box, bin, `${box}-${bin}-${i}`)); };
  // K: bins 1, 3 (gap at 2). S: bins 1, 2, 3 partly. T: bin 1 only.
  fill('K 1', 1, 50); fill('K 1', 3, 50);
  fill('S 2', 1, 10); fill('S 2', 2, 10); fill('S 2', 3, 10);
  fill('T 3', 1, 5);
  const inv = buildInventory(three, records);
  const resolve = async () => new Map();
  const { saved, csvGz } = await createPlan(inv, 'empty', '', { resolve });
  // by bins in use: S (3, no gap), K (2, gap at bin 2), T (1). T's one stack
  // fills K's gap, so T is emptied and nothing else moves
  assert.deepEqual(saved.steps.map((x) => [x.fromBox, x.from, x.toBox, x.toBin]), [['T 3', 1, 'K 1', 2]]);
  assert.deepEqual(saved.cardChaos.rebuild.map((b) => [b.name, b.stays, b.settings.maxSize]), [['T 3', 0, 150]]);
  assert.equal(saved.cardChaos.importRows, 5);
  assert.deepEqual(saved.expected, { 'T 3': {}, 'K 1': { 1: 50, 2: 5, 3: 50 } });
  const csv = zlib.gunzipSync(csvGz).toString('utf8').trim().split('\r\n');
  assert.equal(csv.length, 6); // header + 5 moved cards

  // before the Card Chaos update: T still has its card, K's bin 2 is empty
  let check = checkPlan(saved, inv);
  assert.equal(check.ok, false);
  assert.deepEqual(check.boxes.find((b) => b.name === 'K 1').diffs, [{ bin: 2, expected: 5, actual: 0 }]);
  // after: the five cards are in K bin 2 and T is empty
  const after = records.map((r) => (r.box_name === 'T 3' ? { ...r, box_name: 'K 1', bin_number: 2 } : r));
  check = checkPlan(saved, buildInventory(three, after));
  assert.equal(check.ok, true);
});

test('a box that gives up only some bins comes back whole in the CSV, each card once', async () => {
  const { buildFreeSpacePlan, movedCardsRows } = await import('../public/consolidate-plan.js');
  nextId = 1;
  const two = [{ box_name: 'A', max_size: 200, bin_capacity: 50, num_rows: 4 }, { box_name: 'B', max_size: 200, bin_capacity: 50, num_rows: 4 }];
  const records = [];
  const fill = (box, bin, n) => { for (let i = 0; i < n; i++) records.push(rec(box, bin, `${box}-${bin}-${i}`)); };
  fill('A', 1, 50); fill('A', 2, 50); fill('A', 3, 50); // A: one free bin (4)
  fill('B', 1, 7); fill('B', 2, 8); // B gives one bin to A and keeps the other
  const inv = buildInventory(two, records);
  const plan = buildFreeSpacePlan(inv.cards);
  assert.deepEqual(plan.moves.map((m) => [m.fromBox, m.from, m.toBox, m.toBin]), [['B', 2, 'A', 4]]);
  assert.deepEqual(plan.rebuilt, [{ name: 'B', stays: 7, movesIn: 0 }]);
  const rows = movedCardsRows(inv.rows, inv.header, inv.col, plan, inv.cards);
  const names = rows.slice(1).map((r) => r[0]);
  assert.equal(names.length, 15);
  assert.equal(new Set(names).size, 15);
  const boxCol = inv.header.indexOf('Box');
  const binCol = inv.header.indexOf('Bin');
  assert.deepEqual([...new Set(rows.slice(1).map((r) => `${r[boxCol]}|${r[binCol]}`))], ['A|4', 'B|1']);
});

test('before deleting, the CSV is compared card for card with the boxes to delete', async () => {
  nextId = 1;
  const two = [{ box_name: 'A', max_size: 200, bin_capacity: 50, num_rows: 4 }, { box_name: 'B', max_size: 200, bin_capacity: 50, num_rows: 4 }];
  const records = [];
  const fill = (box, bin, n) => { for (let i = 0; i < n; i++) records.push(rec(box, bin, `${box}-${bin}-${i}`)); };
  fill('A', 1, 50); fill('A', 2, 50); fill('A', 3, 50);
  fill('B', 1, 7); fill('B', 2, 8);
  const inv = buildInventory(two, records);
  const { saved, idsGz } = await createPlan(inv, 'empty', '', { resolve: async () => new Map() });
  const ids = JSON.parse(zlib.gunzipSync(idsGz).toString('utf8'));
  assert.equal(ids.plan, saved.id);
  assert.deepEqual(saved.cardChaos.before, { total: 165, boxes: [{ name: 'B', count: 15 }] });

  let pre = precheckPlan(saved, inv, ids);
  assert.equal(pre.ok, true);
  assert.equal(pre.csvRows, 15);
  assert.equal(pre.liveTotal, 15);

  // one card sold from B, one new card added to B
  const sold = records.find((r) => r.box_name === 'B');
  const changed = records.filter((r) => r !== sold).concat([{ ...rec('B', 1, 'New Card'), id: 999 }]);
  pre = precheckPlan(saved, buildInventory(two, changed), ids);
  assert.equal(pre.ok, false);
  assert.equal(pre.liveTotal, 15); // same count, different cards: still caught
  assert.deepEqual(pre.missing.map((c) => c.name), [sold.card_name]);
  assert.deepEqual(pre.extra.map((c) => c.name), ['New Card']);

  // after B was deleted: everything missing
  pre = precheckPlan(saved, buildInventory(two, records.filter((r) => r.box_name !== 'B')), ids);
  assert.equal(pre.liveTotal, 0);
  assert.equal(pre.missingCount, 15);
});
