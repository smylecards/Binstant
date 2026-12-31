// Progress shared by every device: one small JSON state, plus a file per plan.
// With GITHUB_TOKEN and DATA_REPO set it lives in a private GitHub repo, so it
// survives restarts. Otherwise it's kept in a local folder, which is fine on
// your own computer but wiped whenever a Render free instance restarts.
import fs from 'node:fs/promises';
import path from 'node:path';

const API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const REPO = (process.env.DATA_REPO || '').trim();
const TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const BRANCH = (process.env.DATA_BRANCH || '').trim();
const DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const STATE_FILE = 'state.json';

export const durable = !!(REPO && TOKEN);

// ---- health: shown on the pages so a broken or expiring token gets noticed ----

const health = { tokenExpires: null, error: null, errorAt: null, savedAt: null };

// GitHub sends the token's expiry, e.g. "2027-12-31 12:00:00 UTC" or "... -0800".
export function parseExpiry(value) {
  const m = String(value || '').match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d) ?(UTC|Z|[+-]\d\d:?\d\d)?$/);
  if (!m) return null;
  const zone = !m[3] || m[3] === 'UTC' || m[3] === 'Z' ? 'Z' : m[3].replace(/^([+-]\d\d)(\d\d)$/, '$1:$2');
  const d = new Date(`${m[1]}T${m[2]}${zone}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function failed(err) {
  health.error = err.message;
  health.errorAt ||= new Date().toISOString();
}
function saved() {
  health.error = null;
  health.errorAt = null;
  health.savedAt = new Date().toISOString();
}

// ---- backends ------------------------------------------------------------------

const shas = new Map(); // GitHub file sha, needed to overwrite a file

async function gh(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'binstant-app',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const expires = parseExpiry(res.headers.get('github-authentication-token-expiration'));
  if (expires) health.tokenExpires = expires;
  if (res.status === 404 && method === 'GET') return null;
  if (!res.ok) {
    const text = await res.text();
    let detail = text.slice(0, 160);
    try {
      detail = JSON.parse(text).message || detail;
    } catch {}
    const err = new Error(`${res.status} ${detail}`.trim());
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const contentsUrl = (name) => `${API}/repos/${REPO}/contents/${name.split('/').map(encodeURIComponent).join('/')}`;

async function ghRead(name) {
  const meta = await gh('GET', contentsUrl(name) + (BRANCH ? `?ref=${encodeURIComponent(BRANCH)}` : ''));
  if (!meta) {
    shas.delete(name);
    return null;
  }
  shas.set(name, meta.sha);
  if (meta.encoding === 'base64' && meta.content) return Buffer.from(meta.content, 'base64');
  // over 1 MB: the contents API leaves the body out, so fetch the blob
  const blob = await gh('GET', `${API}/repos/${REPO}/git/blobs/${meta.sha}`);
  return Buffer.from(blob.content, 'base64');
}

async function ghWrite(name, buf, retry = true) {
  const body = { message: `Update ${name}`, content: buf.toString('base64'), ...(BRANCH ? { branch: BRANCH } : {}) };
  if (shas.has(name)) body.sha = shas.get(name);
  try {
    const out = await gh('PUT', contentsUrl(name), body);
    shas.set(name, out.content.sha);
  } catch (err) {
    // sha unknown or out of date (written elsewhere): look it up and try once more
    if (retry && (err.status === 409 || err.status === 422)) {
      await ghRead(name).catch(() => {});
      return ghWrite(name, buf, false);
    }
    throw err;
  }
}

async function read(name) {
  if (durable) return ghRead(name);
  try {
    return await fs.readFile(path.join(DIR, name));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function write(name, buf) {
  if (durable) return ghWrite(name, buf);
  const file = path.join(DIR, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + '.tmp', buf);
  await fs.rename(file + '.tmp', file);
}

// ---- state: { rev, keys: { [key]: { value, rev } } } -------------------------------

let state = null;
let loading = null;
let dirty = false;
let timer = null;
let flushing = Promise.resolve();

async function load() {
  if (state) return state;
  loading ||= (async () => {
    const buf = await read(STATE_FILE);
    const parsed = buf ? JSON.parse(buf.toString('utf8')) : null;
    state = parsed && typeof parsed.keys === 'object' ? parsed : { rev: 0, keys: {} };
    if (durable) saved();
    return state;
  })().catch((err) => {
    loading = null; // try again on the next request
    failed(err);
    throw err;
  });
  return loading;
}

export async function getState() {
  let s;
  try {
    s = await load();
  } catch (err) {
    // can't read the saved progress: still answer, so the pages can say why
    return { durable, rev: 0, keys: {}, unavailable: true, health: { ...health } };
  }
  return { durable, rev: s.rev, keys: s.keys, health: { ...health } };
}

export const getHealth = () => ({ ...health });

// Sets one key (null removes it) and returns its new revision.
export async function setKey(key, value) {
  const s = await load();
  s.rev += 1;
  if (value === null || value === undefined) delete s.keys[key];
  else s.keys[key] = { value, rev: s.rev };
  dirty = true;
  schedule(2000);
  return s.rev;
}

function schedule(ms) {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    flush().catch((err) => {
      failed(err);
      console.error('Saving progress failed, retrying in 30 s:', err.message);
      dirty = true;
      schedule(30_000);
    });
  }, ms);
}

// Writes the state if it changed. Writes run one at a time.
export function flush() {
  const run = flushing.then(async () => {
    if (!dirty || !state) return;
    dirty = false;
    try {
      await write(STATE_FILE, Buffer.from(JSON.stringify(state)));
    } catch (err) {
      dirty = true;
      failed(err);
      throw err;
    }
    if (durable) saved();
  });
  flushing = run.catch(() => {});
  return run;
}

// Extra files (the CSV for a plan), cached in memory.
const files = new Map();
export async function putFile(name, buf) {
  files.set(name, buf);
  try {
    await write(name, buf);
  } catch (err) {
    failed(err); // still served from memory until the server restarts
    console.error(`Saving ${name} failed:`, err.message);
  }
}
export async function getFile(name) {
  if (files.has(name)) return files.get(name);
  const buf = await read(name);
  if (buf) files.set(name, buf);
  return buf;
}
