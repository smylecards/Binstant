// Progress shared across devices. Values live on the server; this keeps a
// copy, sends changes shortly after they happen, and checks for changes made
// on other devices every few seconds while the page is open.
const keys = {}; // key -> { value, rev }
const pending = new Map(); // key -> timer, for changes not yet sent
const sending = new Set();
const listeners = new Set();
let durable = true;
let loaded = false;
let health = {};
let unavailable = false;

async function request(path, options) {
  const res = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options?.headers || {}) } });
  if (res.status === 401) {
    location.reload(); // signed out: show the passcode page
    throw new Error('Not signed in');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// Loads everything once. Resolves even when the server can't be reached.
export async function load() {
  try {
    await refresh(false);
  } catch (err) {
    console.warn('Could not load saved progress', err);
  }
  loaded = true;
  return keys;
}

export const isDurable = () => durable;
// Copies in and out, so callers can change what they get without it counting
// as saved, and set() can tell whether anything really changed.
const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
export const get = (key) => clone(keys[key]?.value);

// Stores a value (null removes it). Unchanged values aren't sent again.
export function set(key, value) {
  const now = keys[key]?.value ?? null;
  if (JSON.stringify(now) === JSON.stringify(value ?? null)) return;
  keys[key] = { value: clone(value), rev: keys[key]?.rev ?? 0 };
  clearTimeout(pending.get(key));
  pending.set(key, setTimeout(() => send(key), 400));
}

// A value the server already stored (it returned the new revision).
export function accept(key, value, rev) {
  clearTimeout(pending.get(key));
  pending.delete(key);
  keys[key] = { value: clone(value), rev };
}

async function send(key, keepalive = false) {
  if (sending.has(key)) {
    pending.set(key, setTimeout(() => send(key), 300)); // wait for the earlier write
    return;
  }
  pending.delete(key);
  sending.add(key);
  const value = keys[key]?.value ?? null;
  try {
    const { rev } = await request(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
      keepalive,
    });
    if (!pending.has(key) && keys[key]) keys[key].rev = rev;
    if (value === null && !pending.has(key)) delete keys[key];
  } catch (err) {
    console.warn(`Saving ${key} failed, retrying`, err);
    if (!pending.has(key)) pending.set(key, setTimeout(() => send(key), 5000));
  } finally {
    sending.delete(key);
  }
}

// Sends anything waiting right away (before the page goes away).
export function flush() {
  for (const [key, timer] of pending) {
    clearTimeout(timer);
    send(key, true);
  }
}

// Fetches the server copy; keys changed elsewhere are reported to listeners.
async function refresh(notify = true) {
  const body = await request('/api/state');
  durable = body.durable !== false;
  health = body.health || {};
  unavailable = !!body.unavailable;
  renderNote();
  if (unavailable) return; // the server couldn't read saved progress: keep what we have
  const changed = [];
  const remote = body.keys || {};
  for (const [key, entry] of Object.entries(remote)) {
    if (pending.has(key) || sending.has(key)) continue;
    if (!keys[key] || entry.rev > keys[key].rev) {
      keys[key] = { value: entry.value, rev: entry.rev };
      changed.push(key);
    }
  }
  for (const key of Object.keys(keys)) {
    if (!(key in remote) && !pending.has(key) && !sending.has(key) && keys[key].rev > 0) {
      delete keys[key];
      changed.push(key);
    }
  }
  if (notify && changed.length) for (const fn of listeners) fn(changed);
}

// The note at the top of each page: progress not kept, not saving, or the
// GitHub token running out.
const WARN_DAYS = 14;
function renderNote() {
  const el = document.getElementById('store-note');
  if (!el) return;
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const time = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const fix = 'Make a new token on GitHub (or regenerate this one) and paste it into GITHUB_TOKEN on Render.';
  let text = '';
  let bad = false;
  const daysLeft = health.tokenExpires ? Math.ceil((new Date(health.tokenExpires) - Date.now()) / 86_400_000) : null;
  if (!durable) {
    text = 'Progress is only kept until the server restarts. Add GITHUB_TOKEN and DATA_REPO on Render to keep it (see README).';
  } else if (health.error || unavailable) {
    bad = true;
    const expired = daysLeft != null && daysLeft <= 0;
    text = `Progress isn't being saved${health.errorAt ? ` (since ${time(health.errorAt)})` : ''}: ${expired ? 'the GitHub token has expired.' : `GitHub said "${(health.error || 'unavailable').slice(0, 120)}".`} `
      + `${expired || /\b40[13]\b/.test(health.error || '') ? fix : 'It retries every 30 seconds.'} Until then, changes are lost when the server restarts.`;
  } else if (daysLeft != null && daysLeft <= WARN_DAYS) {
    text = `The GitHub token that saves your progress expires ${daysLeft <= 1 ? 'within a day' : `in ${daysLeft} days`} (${day(health.tokenExpires)}). ${fix}`;
  }
  el.hidden = !text;
  el.textContent = text;
  el.classList.toggle('bad', bad);
}

export function onChange(fn) {
  listeners.add(fn);
}

async function poll() {
  if (!loaded || document.visibilityState !== 'visible') return;
  try {
    await refresh();
  } catch (err) {
    console.warn('Checking for progress from other devices failed', err);
  }
}
setInterval(poll, 5000);
document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? poll() : flush()));
window.addEventListener('pagehide', flush);
