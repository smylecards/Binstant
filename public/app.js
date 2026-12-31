// Divider Helper front end: pick a box, then walk its dividers one at a time.
import * as sync from './sync.js';

const $ = (id) => document.getElementById(id);

const state = { boxes: [], box: null, data: null, index: 0, done: new Set() };

// ---- progress, shared by every device (by box name: box ids can change) -------

const progressKey = (boxName) => `walk:${boxName}`;
function loadProgress(boxName) {
  const p = sync.get(progressKey(boxName)) || {};
  return { done: new Set(p.done || []), index: p.index || 0 };
}
function saveProgress() {
  if (!state.data) return;
  const done = [...state.done].sort((a, b) => a - b);
  sync.set(progressKey(state.data.boxName), done.length || state.index
    ? { done, index: state.index, total: state.data.dividers.length }
    : null);
}

// Progress saved on this device by the older version: send it up once.
function migrateLocalProgress() {
  if (localStorage.getItem('dh:v1:migrated')) return;
  for (const b of state.boxes) {
    try {
      const old = JSON.parse(localStorage.getItem(`dh:v1:box:${b.id}`) || 'null');
      if (old?.done?.length && !sync.get(progressKey(b.name))) {
        sync.set(progressKey(b.name), { done: old.done, index: old.index || 0, total: old.total || b.binCount });
      }
    } catch {}
  }
  localStorage.setItem('dh:v1:migrated', '1');
}

// Progress made on another device: follow it.
sync.onChange((keys) => {
  if (state.data) {
    if (!keys.includes(progressKey(state.data.boxName))) return;
    const p = loadProgress(state.data.boxName);
    state.done = p.done;
    const n = state.data.dividers.length;
    const index = Math.min(Math.max(p.index, 0), n - 1);
    const delta = index - state.index;
    state.index = index;
    render(delta);
  } else if (!$('boxes-view').hidden && state.boxes.length && keys.some((k) => k.startsWith('walk:'))) {
    renderBoxList();
  }
});

// ---- api ---------------------------------------------------------------------

async function api(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  if (res.status === 401) {
    location.reload(); // passcode cookie expired: show the login page
    throw new Error('Not signed in');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function loading(text) {
  $('loading').hidden = !text;
  if (text) $('loading-text').textContent = text;
}

// ---- box list ------------------------------------------------------------------

async function showBoxes() {
  state.data = null;
  $('walk-view').hidden = true;
  $('boxes-view').hidden = false;
  const list = $('box-list');
  if (!state.boxes.length) list.innerHTML = '<li class="msg">Loading boxes…</li>';
  try {
    state.boxes = await api('/api/boxes');
  } catch (err) {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'msg err';
    li.textContent = `Couldn't load boxes: ${err.message}`;
    list.append(li);
    return;
  }
  migrateLocalProgress();
  renderBoxList();
}

function renderBoxList() {
  const list = $('box-list');
  list.innerHTML = '';
  for (const b of state.boxes) {
    const saved = sync.get(progressKey(b.name));
    const doneCount = saved?.done?.length || 0;
    const total = saved?.total || b.binCount;
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="bn"></span><span class="bc"></span><span class="bp"></span>';
    btn.querySelector('.bn').textContent = b.name;
    btn.querySelector('.bc').textContent = `${b.cardCount.toLocaleString()} cards · ${b.binCount} bins`;
    const bp = btn.querySelector('.bp');
    if (doneCount) {
      bp.textContent = doneCount >= total ? '✓ done' : `${doneCount}/${total} placed`;
      bp.classList.add(doneCount >= total ? 'finished' : 'started');
    } else bp.textContent = '›';
    btn.addEventListener('click', () => (location.hash = `box=${b.id}`));
    li.append(btn);
    list.append(li);
  }
}

// ---- divider walker ------------------------------------------------------------

async function openBox(boxId, startAt, refresh = false) {
  loading(refresh ? 'Reloading from Card Chaos…' : 'Loading box from Card Chaos…');
  try {
    state.data = await api(`/api/boxes/${boxId}/dividers${refresh ? '?refresh=1' : ''}`);
  } catch (err) {
    loading(null);
    alert(`Couldn't load that box: ${err.message}`);
    location.hash = '';
    return;
  }
  loading(null);
  state.data.boxName ||= state.boxes.find((b) => String(b.id) === String(boxId))?.name || `box ${boxId}`;
  const p = loadProgress(state.data.boxName);
  state.done = p.done;
  const n = state.data.dividers.length;
  state.index = Math.min(Math.max(startAt != null ? startAt : p.index, 0), n - 1);
  $('boxes-view').hidden = true;
  $('walk-view').hidden = false;
  $('box-name').textContent = `Box ${state.data.boxName || boxId}`;
  render();
}

function fillSlot(which, side, edgeText) {
  const slot = $(`slot-${which}`);
  const img = $(`img-${which}`);
  const noimg = $(`noimg-${which}`);
  if (!side) {
    slot.classList.add('edge');
    $(`label-${which}`).textContent = '';
    $(`name-${which}`).textContent = edgeText;
    $(`meta-${which}`).textContent = '';
    $(`copies-${which}`).hidden = true;
    img.removeAttribute('src');
    return;
  }
  slot.classList.remove('edge');
  const c = side.card;
  const copies = side.copies || 1;
  const many = copies > 1;
  $(`label-${which}`).textContent = which === 'before'
    ? (many ? `Last ${copies} cards of bin ${side.bin}` : `Last card of bin ${side.bin}`)
    : (many ? `First ${copies} cards of bin ${side.bin}` : `First card of bin ${side.bin}`);
  const badge = $(`copies-${which}`);
  badge.hidden = !many;
  badge.textContent = `×${copies} copies`;
  $(`name-${which}`).textContent = c.name;
  const meta = [c.set, c.number && `#${c.number}`, c.condition && c.condition !== 'Near Mint' ? c.condition : null,
    c.printing && c.printing !== 'Normal' ? c.printing : null, c.language && !['English', 'EN'].includes(c.language) ? c.language : null];
  $(`meta-${which}`).textContent = meta.filter(Boolean).join(' · ');
  img.alt = c.name;
  if (c.image) {
    noimg.hidden = true;
    img.hidden = false;
    if (img.getAttribute('src') !== c.image) img.src = c.image;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    noimg.hidden = false;
    noimg.textContent = 'No image found';
  }
}

function render(direction) {
  const { dividers } = state.data;
  const d = dividers[state.index];
  fillSlot('before', d.before, 'Front of box');
  fillSlot('after', d.after, 'End of box');

  $('divider-num').textContent = d.number;
  $('divider').classList.toggle('is-done', state.done.has(d.number));
  const notes = [];
  if (d.sameCard) {
    const b = d.before.copies || 1, a = d.after.copies || 1;
    notes.push(`Same card on both sides: ${b} ${b === 1 ? 'copy' : 'copies'} before, ${a} after.`);
  }
  if (d.binEmpty && d.after) notes.push(`Bin ${d.number} is empty: put this right in front of divider ${d.after.bin}.`);
  else if (d.binEmpty) notes.push(`Bin ${d.number} is empty and no cards come after it.`);
  if (d.uncertain) notes.push('Bins here are out of entry order: check by eye.');
  $('divider-note').textContent = notes.join(' ');

  const total = dividers.length;
  $('progress-text').textContent = `Divider ${d.number} of ${total} · ${state.done.size} placed`;
  $('progress-fill').style.width = `${(state.done.size / total) * 100}%`;
  $('prev').disabled = state.index === 0;
  $('next').disabled = state.index === total - 1;
  $('done').textContent = state.done.has(d.number) ? '✓ Undo' : 'Mark placed';

  if (direction) {
    const stage = $('stage');
    stage.classList.remove('slide-left', 'slide-right');
    void stage.offsetWidth; // restart the animation
    stage.classList.add(direction > 0 ? 'slide-left' : 'slide-right');
  }
  history.replaceState(null, '', `#box=${state.data.boxId}&d=${d.number}`);
  saveProgress();
  preload();
}

// Fetch the images for the next few dividers (and the previous one) ahead of time.
const preloaded = new Set();
function preload() {
  const { dividers } = state.data;
  for (let i = state.index - 1; i <= state.index + 4; i++) {
    const d = dividers[i];
    if (!d) continue;
    for (const side of [d.before, d.after]) {
      const url = side?.card?.image;
      if (url && !preloaded.has(url)) {
        preloaded.add(url);
        const im = new Image();
        im.decoding = 'async';
        im.src = url;
      }
    }
  }
}

function go(delta) {
  const next = state.index + delta;
  if (!state.data || next < 0 || next >= state.data.dividers.length) return;
  state.index = next;
  render(delta);
}

// Next (button, swipe left, right arrow) marks the current divider placed first.
function advance() {
  state.done.add(state.data.dividers[state.index].number);
  if (state.index < state.data.dividers.length - 1) go(1);
  else render();
}

function togglePlaced() {
  const n = state.data.dividers[state.index].number;
  if (state.done.has(n)) state.done.delete(n);
  else state.done.add(n);
  render();
}

// ---- input: buttons, swipes, keys ------------------------------------------------

$('prev').addEventListener('click', () => go(-1));
$('next').addEventListener('click', advance);
$('done').addEventListener('click', togglePlaced);
$('back').addEventListener('click', () => (location.hash = ''));
$('reload-boxes').addEventListener('click', showBoxes);

let touch = null;
const stage = $('stage');
stage.addEventListener('touchstart', (e) => {
  if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
}, { passive: true });
stage.addEventListener('touchend', (e) => {
  if (!touch) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touch.x;
  const dy = t.clientY - touch.y;
  touch = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) (dx < 0 ? advance() : go(-1)); // swipe left = next
});

document.addEventListener('keydown', (e) => {
  if ($('walk-view').hidden || $('menu').open) return;
  if (e.key === 'ArrowRight') advance();
  else if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); togglePlaced(); }
});

// ---- options menu ------------------------------------------------------------------

function openMenu() {
  const input = $('jump-input');
  input.max = state.data.dividers.length;
  input.value = '';
  $('menu').showModal();
}
$('menu-btn').addEventListener('click', openMenu);
$('divider').addEventListener('click', openMenu);
$('jump-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('menu').close('jump'); }
});
$('menu').addEventListener('close', () => {
  const action = $('menu').returnValue;
  const { dividers } = state.data;
  if (action === 'jump') {
    const n = parseInt($('jump-input').value, 10);
    const i = dividers.findIndex((d) => d.number === n);
    if (i >= 0) { const delta = i - state.index; state.index = i; render(delta); }
  } else if (action === 'next-open') {
    const order = [...dividers.keys()].map((k) => (state.index + 1 + k) % dividers.length);
    const i = order.find((k) => !state.done.has(dividers[k].number));
    if (i != null) { const delta = i - state.index; state.index = i; render(delta); }
  } else if (action === 'refresh') {
    openBox(state.data.boxId, state.index, true);
  } else if (action === 'reset') {
    if (confirm(`Clear all placed marks for box ${state.data.boxName}?`)) {
      state.done.clear();
      state.index = 0;
      render();
    }
  }
});

// ---- routing: #box=77&d=12 --------------------------------------------------------

function route() {
  const params = new URLSearchParams(location.hash.slice(1));
  const box = params.get('box');
  if (!box) return showBoxes();
  if (state.data && String(state.data.boxId) === box) return;
  const d = parseInt(params.get('d'), 10);
  openBox(box, Number.isFinite(d) ? d - 1 : null);
}
window.addEventListener('hashchange', route);
sync.load().then(() => {
  $('durable-note').hidden = sync.isDurable();
  route();
});
