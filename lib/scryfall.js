// Finds a Scryfall image for a Card Chaos card. Card Chaos's tcgplayer_id is a
// TCGplayer SKU (not a product id), so matching goes by set + collector number,
// then by name within the set, then by name alone. Non-MTG cards simply get no
// image. Results are cached in memory for the life of the process.

const API = 'https://api.scryfall.com';
const HEADERS = { 'User-Agent': 'DividerHelper/1.0', Accept: 'application/json' };
const BATCH = 75; // Scryfall's /cards/collection limit
const GAP_MS = 110; // Scryfall asks for 50-100 ms between requests

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
async function scryfall(path, init = {}) {
  const wait = lastCall + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const res = await fetch(API + path, { ...init, headers: { ...HEADERS, ...(init.headers || {}) } });
  if (!res.ok && res.status !== 404) throw new Error(`Scryfall ${res.status} on ${path}`);
  return res.json();
}

export const norm = (s) => (s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

// ---- set names -------------------------------------------------------------

let setIndex = null; // normalized name -> { code, tokenCode }
let setIndexAt = 0;

async function loadSets() {
  if (setIndex && Date.now() - setIndexAt < 24 * 3600e3) return setIndex;
  const { data } = await scryfall('/sets');
  const tokenOf = new Map();
  for (const s of data) {
    if (s.set_type === 'token' && s.parent_set_code && !tokenOf.has(s.parent_set_code)) tokenOf.set(s.parent_set_code, s.code);
  }
  const idx = new Map();
  for (const s of data) {
    const parentToken = s.parent_set_code ? tokenOf.get(s.parent_set_code) : null;
    const entry = { code: s.code, tokenCode: tokenOf.get(s.code) || parentToken || null };
    const key = norm(s.name);
    if (!idx.has(key)) idx.set(key, entry);
  }
  setIndex = idx;
  setIndexAt = Date.now();
  return idx;
}

// TCGplayer-style set names -> candidate Scryfall set names.
export function setNameCandidates(name) {
  if (!name) return [];
  const out = [name];
  let m;
  if ((m = name.match(/^Commander: (.+)$/))) out.push(`${m[1]} Commander`);
  if ((m = name.match(/^Universes Beyond: (.+)$/))) out.push(m[1]);
  if ((m = name.match(/^Art Series: (.+)$/))) out.push(`${m[1]} Art Series`);
  if ((m = name.match(/^Promo Pack: (.+)$/))) out.push(`${m[1]} Promos`);
  if ((m = name.match(/^(.+?) \([A-Z0-9]+\)$/))) out.push(m[1]); // "Magic 2014 (M14)"
  if ((m = name.match(/^(.+): Eternal-Legal$/))) out.push(`${m[1]} Eternal`, m[1]);
  const ed = { '7th': 'Seventh', '8th': 'Eighth', '9th': 'Ninth', '10th': 'Tenth' };
  if ((m = name.match(/^(7th|8th|9th|10th) Edition$/))) out.push(`${ed[m[1]]} Edition`);
  if (name === 'The List Reprints') out.push('The List');
  return out;
}

async function resolveSet(setName) {
  const idx = await loadSets();
  for (const cand of setNameCandidates(setName)) {
    const hit = idx.get(norm(cand));
    if (hit) return hit;
  }
  return null;
}

// "Plains (0277)" -> "Plains"; "Wall // Spider Double-Sided Token" -> "Wall // Spider"
export function cleanName(name) {
  return (name || '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+Double-Sided Token$/i, '')
    .replace(/\s+Token$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const isToken = (name) => /token$/i.test(name || '');

function imageOf(card) {
  const uris = card.image_uris || (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris);
  if (!uris) return null;
  return { image: uris.normal || uris.large || uris.small, small: uris.small || uris.normal, scryfall: card.scryfall_uri };
}

// ---- resolution ------------------------------------------------------------

const cache = new Map(); // cardKey -> result | null

export const cardKey = (c) => `${c.set_name || ''}|${c.card_number || ''}|${c.card_name || ''}`;

async function collection(identifiers) {
  const found = [];
  for (let i = 0; i < identifiers.length; i += BATCH) {
    const body = JSON.stringify({ identifiers: identifiers.slice(i, i + BATCH) });
    const res = await scryfall('/cards/collection', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
    if (res && res.data) found.push(...res.data);
  }
  return found;
}

// Resolve images for many Card Chaos cards at once. Returns Map(cardKey -> result|null).
export async function resolveImages(cards) {
  const todo = new Map();
  for (const c of cards) {
    const k = cardKey(c);
    if (!cache.has(k) && !todo.has(k)) todo.set(k, c);
  }
  if (todo.size) {
    try {
      await resolvePending(todo);
    } catch (err) {
      console.error('Scryfall lookup failed:', err.message);
      // leave unresolved keys out of the cache so a later request retries them
    }
  }
  const out = new Map();
  for (const c of cards) out.set(cardKey(c), cache.get(cardKey(c)) ?? null);
  return out;
}

async function resolvePending(todo) {
  const pending = new Map(); // key -> { card, set }
  for (const [k, c] of todo) pending.set(k, { card: c, set: await resolveSet(c.set_name) });

  // Pass 1: set code + collector number
  const pass1 = [];
  for (const [k, p] of pending) {
    const code = p.set && (isToken(p.card.card_name) ? p.set.tokenCode || p.set.code : p.set.code);
    const num = (p.card.card_number || '').split('//')[0].trim(); // tokens: "28 // 2" -> front face
    if (code && num) {
      p.wantSet = code;
      p.wantNum = num.replace(/^0+(?=\d)/, '');
      pass1.push(k);
    }
  }
  if (pass1.length) {
    const ids = pass1.map((k) => ({ set: pending.get(k).wantSet, collector_number: pending.get(k).wantNum }));
    const found = await collection(ids);
    const byId = new Map(found.map((c) => [`${c.set}|${c.collector_number}`, c]));
    for (const k of pass1) {
      const p = pending.get(k);
      const hit = byId.get(`${p.wantSet}|${p.wantNum}`);
      // guard against a wrong-number match: names must share their first word
      if (hit && norm(hit.name).split(' ')[0] === norm(cleanName(p.card.card_name)).split(' ')[0]) {
        cache.set(k, imageOf(hit));
        pending.delete(k);
      }
    }
  }

  // Pass 2: exact name within the set; Pass 3: exact name anywhere
  for (const withSet of [true, false]) {
    const keys = [...pending.keys()].filter((k) => cleanName(pending.get(k).card.card_name) && (!withSet || pending.get(k).set));
    if (!keys.length) continue;
    const ids = keys.map((k) => {
      const p = pending.get(k);
      const id = { name: cleanName(p.card.card_name) };
      if (withSet) id.set = isToken(p.card.card_name) ? p.set.tokenCode || p.set.code : p.set.code;
      return id;
    });
    const found = await collection(ids);
    const byName = new Map();
    for (const c of found) {
      const names = [c.name, ...(c.card_faces || []).map((f) => f.name)];
      for (const n of names) {
        byName.set(`${norm(n)}|${c.set}`, c);
        if (!byName.has(norm(n))) byName.set(norm(n), c);
      }
    }
    keys.forEach((k, i) => {
      const id = ids[i];
      const hit = byName.get(withSet ? `${norm(id.name)}|${id.set}` : norm(id.name));
      if (hit) {
        cache.set(k, imageOf(hit));
        pending.delete(k);
      }
    });
  }

  for (const k of pending.keys()) cache.set(k, null);
}
