// Read-only client for the Card Chaos (ChaosSorter) public API.
// Only GET requests are ever made.

const BASE = (process.env.CARDCHAOS_BASE_URL || 'https://cardchaos.klindel.com/api/v1').replace(/\/$/, '');

function apiKey() {
  const key = process.env.CARDCHAOS_API_KEY;
  if (!key) throw new Error('CARDCHAOS_API_KEY is not set');
  return key;
}

async function get(path, { raw = false } = {}) {
  const res = await fetch(BASE + path, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey(), Accept: raw ? 'application/x-ndjson' : 'application/json' },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`Card Chaos ${res.status} on ${path}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  if (raw) return res.text();
  const json = await res.json();
  if (json && json.error) throw new Error(`Card Chaos error on ${path}: ${json.error.message || json.error.code}`);
  return json && 'data' in json ? json.data : json;
}

export async function listBoxes() {
  return get('/boxes');
}

export async function getBins(boxId) {
  return get(`/boxes/${encodeURIComponent(boxId)}/bins`);
}

// Full card list for one box, via the NDJSON export (one request per box).
export async function exportBox(boxId) {
  const text = await get(`/cards/export?box_id=${encodeURIComponent(boxId)}`, { raw: true });
  const cards = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t) cards.push(JSON.parse(t));
  }
  return cards;
}

// Every card in the inventory, via one NDJSON export (about 16 s for 100k cards).
export async function exportAll() {
  const text = await get('/cards/export', { raw: true });
  const cards = [];
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).trim();
    if (line) cards.push(JSON.parse(line));
    start = end + 1;
  }
  return cards;
}
