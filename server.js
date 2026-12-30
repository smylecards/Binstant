import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBoxes, getBins, exportBox } from './lib/cardchaos.js';
import { buildDividers } from './lib/dividers.js';
import { resolveImages, cardKey } from './lib/scryfall.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 3000);
const PASSCODE = process.env.APP_PASSCODE || '';
const CACHE_MS = 2 * 60 * 1000;

if (!process.env.CARDCHAOS_API_KEY) console.warn('Warning: CARDCHAOS_API_KEY is not set; API calls will fail.');
if (!PASSCODE) console.warn('Warning: APP_PASSCODE is not set; anyone with the link can open the app.');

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
  const run = exportChain.then(() => exportBox(boxId));
  exportChain = run.catch(() => {});
  return run;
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
