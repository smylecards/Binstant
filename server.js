import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { listBoxes, getBins, exportBox, exportAll } from './lib/cardchaos.js';
import { buildInventory } from './lib/inventory.js';
import { createPlan, checkPlan, precheckPlan, CSV_KIND } from './lib/plans.js';
import * as store from './lib/store.js';
import { buildDividers } from './lib/dividers.js';
import { resolveImages, cardKey } from './lib/scryfall.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 3000);
const PASSCODE = process.env.APP_PASSCODE || '';
const CACHE_MS = 2 * 60 * 1000;

if (!process.env.CARDCHAOS_API_KEY) console.warn('Warning: CARDCHAOS_API_KEY is not set; API calls will fail.');
if (!PASSCODE) console.warn('Warning: APP_PASSCODE is not set; anyone with the link can open the app.');
if (!store.durable) console.warn('Note: GITHUB_TOKEN / DATA_REPO not set; progress is kept in a local folder only.');

// ---- passcode login --------------------------------------------------------

const COOKIE = 'dh_auth';
const token = PASSCODE ? crypto.createHmac('sha256', PASSCODE).update('divider-helper').digest('hex') : '';

function authed(req) {
  if (!PASSCODE) return true;
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`));
  if (!m || m[1].length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(token));
}

const loginPage = (error) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Divider Helper</title>
<link rel="stylesheet" href="/style.css"></head><body class="login">
<form method="post" action="/login"><h1>Divider Helper</h1>
${error ? '<p class="error">Wrong passcode.</p>' : ''}
<input name="passcode" type="password" autocomplete="current-password" placeholder="Passcode" autofocus required>
<button type="submit">Open</button></form></body></html>`;

async function readBody(req, limit = 10_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Request too large');
  }
  return body;
}

// ---- data ------------------------------------------------------------------

const dividerCache = new Map(); // boxId -> { at, data }
let exportChain = Promise.resolve(); // Card Chaos allows one export at a time per key

function serialExport(boxId) {
  return serial(() => exportBox(boxId));
}
function serial(fn) {
  const run = exportChain.then(fn);
  exportChain = run.catch(() => {});
  return run;
}

// The whole inventory, for consolidation. One export of every card (~16 s),
// cached for two minutes; concurrent callers share the same request.
let inventory = null; // { at, data }
let inventoryLoad = null;
async function loadInventory(refresh) {
  if (inventory && !refresh && Date.now() - inventory.at < CACHE_MS) return inventory.data;
  inventoryLoad ||= (async () => {
    const [boxes, records] = await Promise.all([listBoxes(), serial(exportAll)]);
    const data = buildInventory(boxes, records);
    inventory = { at: Date.now(), data };
    return data;
  })().finally(() => {
    inventoryLoad = null;
  });
  return inventoryLoad;
}

const pickCard = (c) =>
  c && {
    id: c.id,
    name: c.card_name,
    set: c.set_name,
    number: c.card_number,
    condition: c.condition,
    printing: c.printing,
    language: c.language,
    state: c.card_state,
  };

async function boxDividers(boxId, refresh) {
  const hit = dividerCache.get(boxId);
  if (hit && !refresh && Date.now() - hit.at < CACHE_MS) return hit.data;

  const [bins, cards] = await Promise.all([getBins(boxId), serialExport(boxId)]);
  const dividers = buildDividers(cards, Array.isArray(bins) ? bins.length : 0);

  const boundary = [];
  for (const d of dividers) {
    if (d.before) boundary.push(d.before.card);
    if (d.after) boundary.push(d.after.card);
  }
  const images = await resolveImages(boundary);
  const side = (s) => s && { bin: s.bin, count: s.count, copies: s.copies, card: { ...pickCard(s.card), ...(images.get(cardKey(s.card)) || {}) } };

  const box = cards[0]?.box_name ?? null;
  const data = {
    boxId,
    boxName: box,
    cardCount: cards.length,
    fetchedAt: new Date().toISOString(),
    dividers: dividers.map((d) => ({ ...d, before: side(d.before), after: side(d.after) })),
  };
  dividerCache.set(boxId, { at: Date.now(), data });
  return data;
}

// ---- http ------------------------------------------------------------------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'Not found', 'text/plain');
  try {
    const body = await fs.readFile(file);
    send(res, 200, body, TYPES[path.extname(file)] || 'application/octet-stream', { 'Cache-Control': 'no-cache' });
  } catch {
    send(res, 404, 'Not found', 'text/plain');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true });

    if (p === '/login' && req.method === 'POST') {
      const pass = new URLSearchParams(await readBody(req)).get('passcode') || '';
      const ok = PASSCODE && pass.length === PASSCODE.length && crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(PASSCODE));
      if (!ok) return send(res, 401, loginPage(true), 'text/html; charset=utf-8');
      const secure = (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
      res.writeHead(303, { Location: '/', 'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}` });
      return res.end();
    }
    if (p === '/logout') {
      res.writeHead(303, { Location: '/', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` });
      return res.end();
    }

    // which commit is deployed; nothing else (Render sets RENDER_GIT_COMMIT)
    if (p === '/version') return send(res, 200, { commit: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7) });

    const isPublicAsset = p === '/style.css' || p === '/manifest.webmanifest' || p === '/icon.svg';
    if (!authed(req) && !isPublicAsset) {
      if (p.startsWith('/api/')) return send(res, 401, { error: 'Not signed in' });
      return send(res, 200, loginPage(false), 'text/html; charset=utf-8');
    }

    if (p === '/api/boxes' && req.method === 'GET') {
      const boxes = await listBoxes();
      const out = boxes
        .map((b) => ({ id: b.id, name: b.box_name, cardCount: b.card_count, binCount: b.bin_count, capacity: b.max_size }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      return send(res, 200, out);
    }

    // Images for an uploaded card list: { cards: [{ name, set, number }] }
    if (p === '/api/images' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 500_000));
      } catch {
        return send(res, 400, { error: 'Expected JSON' });
      }
      const list = Array.isArray(body?.cards) ? body.cards.slice(0, 600) : [];
      const cards = list.map((c) => ({ card_name: String(c.name || ''), set_name: c.set ? String(c.set) : null, card_number: c.number ? String(c.number) : '' }));
      const found = await resolveImages(cards);
      return send(res, 200, { images: cards.map((c) => found.get(cardKey(c)) || null) });
    }

    // ---- shared progress ----
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, await store.getState());
    const sk = p.match(/^\/api\/state\/([^/]{1,300})$/);
    if (sk && req.method === 'PUT') {
      let key;
      try {
        key = decodeURIComponent(sk[1]);
      } catch {}
      if (!key || !/^[\w:.\- ]{1,100}$/.test(key)) return send(res, 400, { error: 'Bad key' });
      let body;
      try {
        body = JSON.parse(await readBody(req, 3_000_000));
      } catch (err) {
        return send(res, 400, { error: err.message === 'Request too large' ? err.message : 'Expected JSON' });
      }
      return send(res, 200, { rev: await store.setKey(key, body?.value ?? null) });
    }

    // ---- consolidation on live data ----
    if (p === '/api/inventory' && req.method === 'GET') {
      const inv = await loadInventory(url.searchParams.has('refresh'));
      return send(res, 200, { fetchedAt: inv.fetchedAt, cardCount: inv.cards.length, boxes: inv.boxes });
    }
    if (p === '/api/plans' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: 'Expected JSON' });
      }
      const inv = await loadInventory(false);
      let made;
      try {
        made = await createPlan(inv, body?.mode === 'empty' ? 'empty' : 'pack', String(body?.box || ''));
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
      if (made.csvGz) await store.putFile('consolidate.csv.gz', made.csvGz);
      if (made.idsGz) await store.putFile('consolidate-cards.json.gz', made.idsGz);
      const rev = await store.setKey('consolidate', made.saved);
      return send(res, 200, { rev, value: made.saved });
    }
    // after the Card Chaos update: reload live data and compare with the plan
    if (p === '/api/plans/check' && req.method === 'POST') {
      const st = await store.getState();
      const saved = st.keys.consolidate?.value;
      if (!saved?.expected) return send(res, 404, { error: 'No plan to check' });
      const inv = await loadInventory(true);
      const check = checkPlan(saved, inv);
      const value = { ...saved, check, cc: { ...(saved.cc || {}), check: check.ok } };
      const rev = await store.setKey('consolidate', value);
      return send(res, 200, { rev, value, inventory: { fetchedAt: inv.fetchedAt, cardCount: inv.cards.length, boxes: inv.boxes } });
    }
    // a plan made before the CSV became the whole inventory: rebuild its CSV from
    // live data, keeping the progress, but only if the plan comes out the same
    if (p === '/api/plans/rebuild-csv' && req.method === 'POST') {
      const st = await store.getState();
      const saved = st.keys.consolidate?.value;
      if (!saved?.steps) return send(res, 404, { error: 'No plan to update' });
      const inv = await loadInventory(true);
      let made;
      try {
        made = await createPlan(inv, saved.mode, saved.mode === 'empty' ? '' : saved.plan.box, { resolve: async () => new Map() });
      } catch (err) {
        return send(res, 409, { error: `Couldn't rebuild this plan: ${err.message}` });
      }
      if (JSON.stringify(made.saved.steps) !== JSON.stringify(saved.steps)) {
        return send(res, 409, { error: 'Card Chaos has changed since this plan was made, so its steps would come out different. Plan it again from the box list to get a new CSV.' });
      }
      if (made.csvGz) await store.putFile('consolidate.csv.gz', made.csvGz);
      if (made.idsGz) await store.putFile('consolidate-cards.json.gz', made.idsGz);
      const { precheck, check, ...cc } = saved.cc || {}; // the CSV is new: run the checks again
      const value = {
        ...saved, version: made.saved.version, csvKind: made.saved.csvKind, csvName: made.saved.csvName,
        cardChaos: made.saved.cardChaos, expected: made.saved.expected, cc, precheck: null, check: null,
      };
      const rev = await store.setKey('consolidate', value);
      return send(res, 200, { rev, value });
    }

    // before deleting: does the CSV hold exactly what Card Chaos has in those boxes?
    if (p === '/api/plans/precheck' && req.method === 'POST') {
      const st = await store.getState();
      const saved = st.keys.consolidate?.value;
      const gz = saved?.cardChaos && (await store.getFile('consolidate-cards.json.gz'));
      const ids = gz && JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
      if (!ids || ids.plan !== saved.id) return send(res, 404, { error: 'This plan has no card list to compare. Plan it again.' });
      const inv = await loadInventory(true);
      const precheck = precheckPlan(saved, inv, ids);
      const value = { ...saved, precheck, cc: { ...(saved.cc || {}), precheck: precheck.ok } };
      const rev = await store.setKey('consolidate', value);
      return send(res, 200, { rev, value, inventory: { fetchedAt: inv.fetchedAt, cardCount: inv.cards.length, boxes: inv.boxes } });
    }
    if (p === '/api/plans/csv' && req.method === 'GET') {
      const st = await store.getState();
      const saved = st.keys.consolidate?.value;
      const gz = saved?.csvName && (await store.getFile('consolidate.csv.gz'));
      if (!gz) return send(res, 404, 'No CSV for the current plan', 'text/plain');
      if (saved.csvKind !== CSV_KIND) return send(res, 409, 'This plan\'s CSV is from an older version and holds only some cards. Use "Update the CSV" in the app.', 'text/plain');
      const name = saved.csvName.replace(/["\\\r\n]/g, '');
      return send(res, 200, zlib.gunzipSync(gz), 'text/csv; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      });
    }

    const m = p.match(/^\/api\/boxes\/(\d+)\/dividers$/);
    if (m && req.method === 'GET') {
      return send(res, 200, await boxDividers(m[1], url.searchParams.has('refresh')));
    }

    if (p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
    return serveStatic(res, p);
  } catch (err) {
    console.error(err);
    const status = err.status === 409 ? 409 : 502;
    const msg = err.status === 409 ? 'Card Chaos is still busy with another export. Try again in a moment.' : err.message;
    return send(res, status, { error: msg });
  }
});

server.listen(PORT, () => console.log(`Divider Helper listening on http://localhost:${PORT}`));

// Render stops idle instances with SIGTERM: save any pending progress first.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    const timeout = new Promise((r) => setTimeout(r, 8000));
    await Promise.race([store.flush().catch((err) => console.error('Final save failed:', err.message)), timeout]);
    process.exit(0);
  });
}
