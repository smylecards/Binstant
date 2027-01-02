// Consolidation walk-through on live Card Chaos data: pick a box, and the
// server plans it. Then step through it; progress is shared by every device.
import * as sync from './sync.js';

const $ = (id) => document.getElementById(id);
const PLAN = 'consolidate'; // the plan being worked on (one at a time)
const FINISHED = 'finished'; // { [box]: { at, total, keep } } for packed boxes
const EMPTIED = 'emptied'; // { [box]: { at, moved } }

let inventory = null; // { fetchedAt, cardCount, boxes } from /api/inventory
// saved: { version, id, mode, plan, steps, images, done: [], index, source, csvName }
let saved = null;
let mode = 'pack'; // box list mode: 'pack' one box tighter, or 'empty' one box into the others

// ---- helpers ---------------------------------------------------------------------

const slim = (c) => c && { name: c.name, set: c.set, number: c.number, condition: c.condition, printing: c.printing, language: c.language };
const imgKey = (c) => `${c.set}|${c.number}|${c.name}`;
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function show(view) {
  for (const v of ['setup-view', 'summary-view', 'walk-view', 'finish-view']) $(v).hidden = v !== view;
}
function loading(text) {
  $('loading').hidden = !text;
  if (text) $('loading-text').textContent = text;
}
function persist() {
  if (saved) sync.set(PLAN, saved);
}

async function api(path, options) {
  const res = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options?.headers || {}) } });
  if (res.status === 401) {
    location.reload();
    throw new Error('Not signed in');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

const when = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const isComplete = () => !!saved && saved.done.length >= saved.steps.length;
const finishedBoxes = (key = FINISHED) => sync.get(key) || {};
const isEmptyMode = () => saved?.mode === 'empty';
const shortDate = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

// ---- 1. upload + box list ------------------------------------------------------------

function showResume() {
  saved = sync.get(PLAN);
  if (saved && !Array.isArray(saved.steps)) saved = null;
  $('resume').hidden = !saved;
  if (saved) {
    const done = isComplete();
    const what = planLabel(saved);
    $('resume-title').textContent = done ? `${what} ✓ complete` : what;
    $('resume-sub').textContent = done
      ? 'View it for the inventory CSV and the Card Chaos checklist, or clear it to plan something new.'
      : `${saved.done.length} of ${saved.steps.length} steps done${saved.source ? ` · planned ${when(saved.source)}` : ''}`;
    $('resume-btn').textContent = done ? 'View' : 'Resume';
    $('discard-btn').textContent = done ? 'Clear' : 'Discard';
  }
}

$('resume-btn').addEventListener('click', () => (isComplete() ? showFinish() : openWalk(saved.index)));
$('discard-btn').addEventListener('click', () => {
  if (!isComplete() && !confirm(`Discard the saved plan for box ${saved.plan.box}?`)) return;
  sync.set(PLAN, null);
  saved = null;
  showResume();
});

// The live inventory from Card Chaos (cached on the server for two minutes).
async function loadInventory(refresh = false) {
  $('csv-boxes').innerHTML = '';
  $('mode-tabs').hidden = true;
  $('refresh-btn').disabled = true;
  $('file-status').textContent = 'Loading every card from Card Chaos… this takes about 20 seconds.';
  try {
    inventory = await api(`/api/inventory${refresh ? '?refresh=1' : ''}`);
    $('mode-tabs').hidden = false;
    $('inv-status').textContent = `${plural(inventory.cardCount, 'card')} in ${plural(inventory.boxes.length, 'box', 'boxes')} · Card Chaos as of ${when(inventory.fetchedAt)}`;
    renderBoxes(inventory.boxes);
  } catch (err) {
    $('file-status').textContent = `Couldn't load the inventory: ${err.message}`;
  } finally {
    $('refresh-btn').disabled = false;
  }
}
$('refresh-btn').addEventListener('click', () => loadInventory(true));

for (const tab of document.querySelectorAll('#mode-tabs button')) {
  tab.addEventListener('click', () => {
    mode = tab.dataset.mode;
    for (const t of document.querySelectorAll('#mode-tabs button')) t.setAttribute('aria-pressed', String(t === tab));
    if (inventory) renderBoxes(inventory.boxes);
  });
}

function renderBoxes(boxes) {
  if (mode === 'empty') return renderEmptyBoxes(boxes);
  $('file-status').textContent = 'Pack a box: fill its bins from the back so the free bins end up at the end.';
  const list = $('csv-boxes');
  list.innerHTML = '';
  const finished = finishedBoxes();
  for (const b of boxes) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="bn"></span><span class="bc"></span><span class="bp"></span>';
    btn.querySelector('.bn').textContent = b.name;
    btn.querySelector('.bc').textContent = `${b.count.toLocaleString()} cards · ${plural(b.notFull, 'bin')} not full`;
    const bp = btn.querySelector('.bp');
    if (finished[b.name] && b.freed > 0) {
      // finished here, but this CSV is from before the move
      bp.textContent = `✓ done ${shortDate(finished[b.name].at)}`;
      bp.classList.add('finished');
    } else if (b.freed > 0) {
      bp.textContent = `frees ${b.freed}`;
      bp.classList.add('started');
    } else bp.textContent = 'packed';
    btn.addEventListener('click', () => requestPlan('pack', b.name));
    li.append(btn);
    list.append(li);
  }
}

// Empty-a-box list: fewest cards first, the least full marked as the suggestion.
// Combine free space: one plan across every box, so the list is information
// (free bins per box) under a single button.
function renderEmptyBoxes(boxes) {
  const spread = boxes.filter((b) => b.freeBins > 0 && b.stacks > 0);
  const free = boxes.reduce((n, b) => n + b.freeBins, 0);
  $('file-status').textContent = `${plural(free, 'free bin')} ${spread.length === 1 ? 'is' : 'are'} spread over ${plural(spread.length, 'box', 'boxes')} with cards in them. `
    + 'This moves whole bins into the empty bins of the fullest boxes, emptying the least full boxes, so the free bins end up in as few boxes as possible.';
  const list = $('csv-boxes');
  list.innerHTML = '';
  const top = document.createElement('li');
  top.className = 'plan-row';
  const go = document.createElement('button');
  go.className = 'primary';
  go.textContent = 'Plan it';
  go.disabled = spread.length <= 1;
  if (go.disabled) go.textContent = 'Free bins are already in one box';
  go.addEventListener('click', () => requestPlan('empty'));
  top.append(go);
  list.append(top);
  const emptied = finishedBoxes(EMPTIED);
  [...boxes].sort((a, b) => b.freeBins - a.freeBins || a.name.localeCompare(b.name, undefined, { numeric: true })).forEach((b) => {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'box-row';
    row.innerHTML = '<span class="bn"></span><span class="bc"></span><span class="bp"></span>';
    row.querySelector('.bn').textContent = b.name;
    row.querySelector('.bc').textContent = `${b.count.toLocaleString()} cards · ${b.stacks} bins in use`;
    const bp = row.querySelector('.bp');
    if (emptied[b.name] && b.count) {
      bp.textContent = `✓ emptied ${shortDate(emptied[b.name].at)}`;
      bp.classList.add('finished');
    } else {
      bp.textContent = b.freeBins ? `${b.freeBins} free` : 'full';
      if (b.freeBins) bp.classList.add('started');
    }
    li.append(row);
    list.append(li);
  });
}

const planLabel = (p) => (p?.mode === 'empty' ? 'Combine free space' : `Box ${p?.plan?.box}`);

// ---- 2. plan + summary --------------------------------------------------------------------

function confirmReplace(label) {
  const unfinished = saved && !isComplete() && (saved.done.length || saved.index);
  return !unfinished || confirm(`${planLabel(saved)} isn't finished (${saved.done.length} of ${saved.steps.length} steps done). Replace it with ${label}?`);
}

// The server builds the plan from live data and saves it for every device.
async function requestPlan(planMode, boxName = '') {
  if (!confirmReplace(planMode === 'empty' ? 'a new free space plan' : `box ${boxName}`)) return;
  loading(planMode === 'empty' ? 'Planning…' : `Planning ${boxName}…`);
  try {
    const { rev, value } = await api('/api/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: planMode, box: boxName }),
    });
    sync.accept(PLAN, value, rev);
    saved = value;
  } catch (err) {
    alert(err.message);
    return;
  } finally {
    loading(null);
  }
  renderSummary();
  show('summary-view');
  fetchImages(); // only if the server couldn't find some
}

function renderEmptySummary(add) {
  const p = saved.plan;
  $('summary-title').textContent = 'Combine free space';
  $('download-btn').textContent = 'Download inventory CSV';
  $('download-btn').hidden = !saved.csvName || !p.moved || csvOutdated();
  $('download-note').hidden = !!saved.csvName || !p.moved;
  $('start-btn').textContent = 'Start moving';
  $('start-btn').hidden = !p.moved;
  if (!p.moved) {
    add('The free bins are already in as few boxes as they can be. Nothing to move.');
    return;
  }
  if (!p.emptied) { // planned by the earlier "Empty a box"
    add(`Moves box ${p.box}'s bins into other boxes (planned with the earlier version). Plan again for a free space plan across every box.`);
    return;
  }
  add(`<b>Now:</b> ${plural(p.freeBins, 'free bin')} spread over ${plural(p.boxesWithFreeBefore, 'box', 'boxes')}.<br><b>After:</b> ${afterText(p)}`);
  add(`Moves <b>${plural(p.stacksMoved, 'bin')}</b> (${p.moved.toLocaleString()} cards), each as a whole stack: take every card in the bin and put it in the bin shown, in the same order.`);
  const emptiedRows = p.emptied.map((b) => `<li><b>${b.name}</b>: all ${plural(b.stacks, 'bin')} move out</li>`);
  const keeperOut = p.keeper ? p.stacksMoved - p.compacted - p.emptied.reduce((n, b) => n + b.stacks, 0) : 0;
  if (p.keeper && keeperOut > 0) emptiedRows.push(`<li><b>${p.keeper.name}</b>: its back ${plural(keeperOut, 'bin')} move out</li>`);
  if (emptiedRows.length) add(`Taken from, in this order:<ul class="dest-list">${emptiedRows.join('')}</ul>`);
  const rows = p.toBoxes.map((b) => `<li><b>${b.name}</b>: ${plural(b.stacks, 'bin')}</li>`).join('');
  if (rows) add(`Into the empty bins of:<ul class="dest-list">${rows}</ul>`);
  if (p.compacted) add(`Then ${plural(p.compacted, 'bin')} in ${p.keeper.name} move forward into its own gaps, so its free bins are together at the back.`);
  add(ccPreview());
}

// Plans made before the CSV became the whole inventory have a partial CSV.
const csvOutdated = () => !!saved?.csvName && saved.csvKind !== 'full';
const UPDATE_NOTE = '<b>This plan\u2019s CSV is out of date.</b> It was made by an earlier version and only holds some of your cards. Update it to get every card in your inventory, with the moves applied. Your progress is kept.';

async function updateCsv() {
  loading('Reloading Card Chaos and rebuilding the CSV… about 30 seconds.');
  try {
    const ticks = { ...(saved.cc || {}) };
    const { rev, value } = await api('/api/plans/rebuild-csv', { method: 'POST' });
    sync.accept(PLAN, value, rev);
    saved = value;
    const keep = { ...ticks, ...value.cc };
    delete keep.precheck;
    delete keep.check;
    delete keep.download;
    if (JSON.stringify(keep) !== JSON.stringify(value.cc)) { saved.cc = keep; persist(); }
  } catch (err) {
    alert(err.message);
  } finally {
    loading(null);
  }
  if (!$('summary-view').hidden) renderSummary();
  if (!$('finish-view').hidden) showFinish();
}

function outdatedRow() {
  const div = document.createElement('div');
  div.className = 'summary-row warn-note';
  div.innerHTML = `${UPDATE_NOTE} `;
  const btn = document.createElement('button');
  btn.className = 'cc-run';
  btn.textContent = 'Update the CSV';
  btn.addEventListener('click', updateCsv);
  div.append(btn);
  return div;
}

function renderSummary() {
  const p = saved.plan;
  const el = $('summary');
  el.innerHTML = '';
  if (csvOutdated()) el.append(outdatedRow());
  const add = (html) => {
    const div = document.createElement('div');
    div.className = 'summary-row';
    div.innerHTML = html;
    el.append(div);
  };
  if (isEmptyMode()) return renderEmptySummary(add);
  $('summary-title').textContent = `Box ${p.box}`;
  $('download-btn').textContent = 'Download inventory CSV';
  $('start-btn').textContent = 'Start step 1';
  const lastNote = p.lastBinTarget === p.capacity ? `all ${p.keep} full` : `${p.keep - 1} full + ${p.lastBinTarget} in bin ${p.keep}`;
  add(`<b>${p.total.toLocaleString()}</b> cards fit in <b>${p.keep}</b> bins (${lastNote}).`);
  $('download-btn').hidden = !saved.csvName || !p.stackSize || csvOutdated();
  $('download-note').hidden = !!saved.csvName || !p.stackSize;
  if (!p.stackSize) {
    add('This box is already packed. Nothing to move.');
    $('start-btn').hidden = true;
    return;
  }
  $('start-btn').hidden = false;
  add(p.freedBins > 0
    ? `Frees <b>${p.freedBins}</b> bins (${p.keep + 1}–${p.usedBinsBefore}).`
    : 'No bins are freed, but cards move to fill gaps.');
  add(`<span class="tag">Step 1</span> Pull <b>${p.stackSize.toLocaleString()}</b> cards from ${plural(p.pullBins, 'bin')}, starting with the lowest bin. Put each group <b>behind</b> the last, so the stack stays in order.`);
  add(`<span class="tag">Step 2</span> Add cards from the <b>front</b> of the stack to the <b>back</b> of ${plural(p.fillBins, 'bin')}, starting with the lowest bin.`);
  if (p.fullAlready.length) add(`<span class="muted">Already full, untouched: ${p.fullAlready.length > 20 ? `${p.fullAlready.length} bins` : `bins ${p.fullAlready.join(', ')}`}.</span>`);
  add(ccPreview());
}

$('summary-back').addEventListener('click', () => {
  showResume();
  show('setup-view');
});
$('start-btn').addEventListener('click', () => openWalk(saved.index));
$('download-btn').addEventListener('click', () => {
  if (!saved?.csvName) return;
  tick('download', true);
  const a = document.createElement('a');
  a.href = `/api/plans/csv?plan=${encodeURIComponent(saved.id || '')}`;
  a.download = saved.csvName;
  document.body.append(a);
  a.click();
  a.remove();
});

// Scryfall images for every card the walk shows, fetched in chunks.
async function fetchImages() {
  const want = new Map();
  for (const s of saved.steps) {
    for (const side of [s.top, s.bottom]) {
      if (side?.card && !(imgKey(side.card) in saved.images)) want.set(imgKey(side.card), side.card);
    }
  }
  const list = [...want.entries()];
  for (let i = 0; i < list.length; i += 300) {
    const chunk = list.slice(i, i + 300);
    try {
      const res = await fetch('/api/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cards: chunk.map(([, c]) => ({ name: c.name, set: c.set, number: c.number })) }),
      });
      if (!res.ok) throw new Error(`Image lookup failed (${res.status})`);
      const { images } = await res.json();
      chunk.forEach(([k], j) => (saved.images[k] = images[j]?.image || null));
      persist();
      if (!$('walk-view').hidden) render();
    } catch (err) {
      console.warn(err);
      return; // try again next time the walk opens
    }
  }
}

// ---- 3. walk ------------------------------------------------------------------------------

function openWalk(index) {
  show('walk-view');
  saved.index = Math.min(Math.max(index || 0, 0), saved.steps.length - 1);
  $('walk-title').textContent = isEmptyMode() ? 'Combine free space' : `Box ${saved.plan.box}`;
  render();
  fetchImages();
}

function fillSlot(which, side, edgeText) {
  const slot = $(`slot-${which}`);
  const img = $(`img-${which}`);
  const noimg = $(`noimg-${which}`);
  const badge = $(`copies-${which}`);
  if (!side) {
    slot.classList.add('edge');
    $(`label-${which}`).textContent = '';
    $(`name-${which}`).textContent = edgeText;
    $(`meta-${which}`).textContent = '';
    badge.hidden = true;
    img.removeAttribute('src');
    return;
  }
  slot.classList.remove('edge');
  const c = side.card;
  $(`label-${which}`).textContent = side.label;
  $(`name-${which}`).textContent = c.name;
  const meta = [c.set, c.number && `#${c.number}`, c.condition && c.condition !== 'Near Mint' ? c.condition : null,
    c.printing && c.printing !== 'Normal' ? c.printing : null, c.language && !['English', 'EN'].includes(c.language) ? c.language : null];
  $(`meta-${which}`).textContent = meta.filter(Boolean).join(' · ');
  badge.hidden = !(side.copies > 1);
  badge.textContent = `×${side.copies} copies`;
  img.alt = c.name;
  const url = saved.images[imgKey(c)];
  if (url) {
    noimg.hidden = true;
    img.hidden = false;
    if (img.getAttribute('src') !== url) img.src = url;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    noimg.hidden = false;
    noimg.textContent = imgKey(c) in saved.images ? 'No image found' : 'Loading image…';
  }
}

const done = () => new Set(saved.done);

function render(direction) {
  const s = saved.steps[saved.index];
  const isDone = done().has(s.id);
  const isMove = s.kind === 'move';
  const isPull = s.kind !== 'fill';
  const pullCount = saved.steps.filter((x) => x.kind !== 'fill').length;
  const stepNo = isPull ? saved.index + 1 : saved.index - pullCount + 1;
  const stepOf = isPull ? pullCount : saved.steps.length - pullCount;
  const list = s.kind === 'pull-list';
  $('stage').hidden = list;
  $('list-stage').hidden = !list;
  if (list) renderPullList(s, isDone);

  if (!list) fillSlot('top', s.top);
  if (!list) fillSlot('bottom', s.bottom, s.kind === 'fill' ? 'Stack is now empty ✓' : '');

  const notes = [];
  if (isMove) {
    const fromBox = s.fromBox || saved.plan.box;
    const same = fromBox === s.toBox;
    $('bar-head').innerHTML = same
      ? `${fromBox}: bin ${s.from} → bin ${s.toBin}<br><b>all ${s.count}</b>`
      : `${fromBox} bin ${s.from}<br>→ ${s.toBox} bin ${s.toBin}<br><b>all ${s.count}</b>`;
    const prev = saved.steps[saved.index - 1];
    if (!prev || (prev.fromBox || saved.plan.box) !== fromBox) notes.push(`Now taking from ${fromBox}.`);
    if (!prev || prev.toBox !== s.toBox) notes.push(`Now filling ${s.toBox}.`);
    notes.push(`Take every card from bin ${s.from}.`);
    notes.push(s.toHave ? `Put them behind ${s.after.name} (${s.toHave} already in bin ${s.toBin}).` : `Bin ${s.toBin} is empty.`);
  } else if (s.kind === 'pull') {
    $('bar-head').innerHTML = s.all
      ? `Pull bin ${s.bin}: <b>all ${s.count}</b>`
      : `Bin ${s.bin}: pull <b>last ${s.count}</b>`;
    notes.push(`Put them at the back of the stack (stack #${s.stackFrom}${s.stackTo > s.stackFrom ? `–${s.stackTo}` : ''}).`);
    if (!s.all) notes.push(`${s.binCount - s.count} cards stay in bin ${s.bin}.`);
  } else {
    $('bar-head').innerHTML = `Bin ${s.bin}: add <b>${s.count}</b>`;
    if (s.first) notes.push('Start from the front of the stack.');
    notes.push(s.after ? `Goes behind ${s.after.name}. Bin ends with ${s.have + s.count}.` : `Bin ${s.bin} is empty: these are its only cards.`);
    if (s.sameCard) notes.push(`Same card continues: ${s.top.copies} into bin ${s.bin}, ${s.bottom.copies} into the next bin.`);
  }
  $('bar-note').textContent = notes.join(' ');
  $('bar').classList.toggle('is-done', isDone);
  $('bar').classList.toggle('fill-step', s.kind === 'fill');
  $('bar').classList.toggle('move-step', isMove);

  const total = saved.steps.length;
  $('walk-progress').textContent = isMove
    ? `Move ${saved.index + 1} of ${total} · ${saved.done.length}/${total} done`
    : `${isPull ? 'Step 1 · Pull' : 'Step 2 · Fill'} ${stepNo} of ${stepOf} · ${saved.done.length}/${total} done`;
  $('progress-fill').style.width = `${(saved.done.length / total) * 100}%`;
  $('prev').disabled = saved.index === 0;
  const last = saved.index === total - 1;
  $('next').textContent = last ? 'Finish ✓' : 'Next ›';
  $('done').textContent = isDone ? '✓ Undo' : 'Mark done';

  if (direction) {
    const stage = list ? $('list-stage') : $('stage');
    stage.classList.remove('slide-left', 'slide-right');
    void stage.offsetWidth;
    stage.classList.add(direction > 0 ? 'slide-left' : 'slide-right');
  }
  persist();
  preload();
}

// One page listing every bin to empty completely, in pull order.
function renderPullList(s, isDone) {
  const first = s.bins[0].bin;
  const last = s.bins[s.bins.length - 1].bin;
  const contiguous = last - first + 1 === s.bins.length;
  $('list-head').innerHTML = contiguous && s.bins.length > 1
    ? `Pull bins ${first}–${last}: <b>all ${s.count.toLocaleString()}</b>`
    : `Pull ${s.bins.length === 1 ? `bin ${first}` : `${s.bins.length} bins`}: <b>all ${s.count.toLocaleString()}</b>`;
  $('list-note').textContent = `${s.afterPartial ? 'Behind the cards you just pulled, s' : 'S'}tack them in this order, bin ${first} in front, bin ${last} at the back.`;
  $('list-bar').classList.toggle('is-done', isDone);
  const ol = $('pull-bins');
  ol.innerHTML = '';
  for (const b of s.bins) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="pb-bin"></span><span class="pb-count"></span>';
    li.querySelector('.pb-bin').textContent = b.bin;
    li.querySelector('.pb-count').textContent = `${b.count} card${b.count === 1 ? '' : 's'}`;
    ol.append(li);
  }
}

const preloaded = new Set();
function preload() {
  for (let i = saved.index + 1; i <= saved.index + 4; i++) {
    const s = saved.steps[i];
    if (!s) continue;
    for (const side of [s.top, s.bottom]) {
      const url = side?.card && saved.images[imgKey(side.card)];
      if (url && !preloaded.has(url)) {
        preloaded.add(url);
        new Image().src = url;
      }
    }
  }
}

function go(delta) {
  const next = saved.index + delta;
  if (next < 0 || next >= saved.steps.length) return;
  saved.index = next;
  render(delta);
}

// Next (button, swipe left, right arrow) marks the current step done first.
function advance() {
  const id = saved.steps[saved.index].id;
  if (!saved.done.includes(id)) saved.done.push(id);
  if (saved.index < saved.steps.length - 1) return go(1);
  // last step: finish if everything is done, else go to what's left
  const done = new Set(saved.done);
  const open = saved.steps.findIndex((st) => !done.has(st.id));
  if (open < 0) return showFinish();
  render();
  if (confirm(`${saved.steps.length - done.size} earlier step(s) aren't marked done. Go to the first one?`)) {
    saved.index = open;
    render(-1);
  }
}

// ---- 4. finished ----------------------------------------------------------------------------

function showFinish() {
  persist();
  const p = saved.plan;
  if (isEmptyMode()) return showEmptyFinish();
  const finished = finishedBoxes();
  finished[p.box] = { at: finished[p.box]?.at || Date.now(), total: p.total, keep: p.keep };
  sync.set(FINISHED, finished);
  $('finish-title').textContent = `Box ${p.box} consolidated ✓`;
  const lastNote = p.lastBinTarget === p.capacity ? `all ${p.keep} full` : `${p.keep - 1} full + ${p.lastBinTarget} in bin ${p.keep}`;
  $('finish-text').textContent = `${p.total.toLocaleString()} cards now in ${p.keep} bins (${lastNote}).${p.freedBins ? ` Bins ${p.keep + 1}–${p.usedBinsBefore} are free.` : ''}`;
  $('finish-download').hidden = !saved.csvName;
  renderChecklist();
  show('finish-view');
}

function showEmptyFinish() {
  const p = saved.plan;
  const emptied = finishedBoxes(EMPTIED);
  for (const b of p.emptied || [{ name: p.box, cards: p.moved }]) emptied[b.name] = { at: emptied[b.name]?.at || Date.now(), moved: b.cards };
  sync.set(EMPTIED, emptied);
  $('finish-title').textContent = p.emptied ? 'Free space combined ✓' : `Box ${p.box} emptied ✓`;
  $('finish-text').textContent = p.emptied ? `${plural(p.stacksMoved, 'bin')} moved. ${afterText(p).replace(/<[^>]+>/g, '')}` : `${p.moved.toLocaleString()} cards moved.`;
  $('finish-download').hidden = !saved.csvName;
  renderChecklist();
  show('finish-view');
}

// "F 5012 empty, 112 free bins in E 5001 (bins 14–125), the other 16 boxes full."
function afterText(p) {
  const parts = [];
  const empties = [...p.emptied.map((b) => b.name), ...p.alreadyEmpty];
  if (empties.length) parts.push(`<b>${empties.join(', ')}</b> ${empties.length === 1 ? 'is' : 'are'} empty`);
  if (p.keeper) {
    const where = p.keeper.contiguous ? ` (bins ${p.keeper.from}–${p.keeper.to})` : '';
    parts.push(`<b>${plural(p.keeper.freeBins, 'free bin')}</b> in ${p.keeper.name}${where}`);
  }
  parts.push(`the other ${plural(p.fullBoxes, 'box', 'boxes')} ${p.fullBoxes === 1 ? 'is' : 'are'} full`);
  return `${parts.join(', ')}.`;
}

$('finish-download').addEventListener('click', () => $('download-btn').click());

// ---- Card Chaos update checklist ------------------------------------------------------------

const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

function settingsText(st) {
  if (!st) return 'the same settings as before';
  const parts = [`${(st.maxSize || 0).toLocaleString()} cards`, `${st.binCapacity} cards per bin`, `Num Rows ${st.numRows}`];
  if (st.row != null || st.column != null) parts.push(`box location column ${st.column ?? '–'}, row ${st.row ?? '–'}`);
  if (st.letterLabels) parts.push('letter bin labels');
  return parts.join(', ');
}

function checklistItems() {
  const cc = saved.cardChaos;
  if (!cc) return [];
  const items = [{ key: 'download', html: `<b>Download the inventory CSV</b>: all ${plural(cc.importRows, 'card')}, with the moves applied.` }];
  items.push({
    key: 'precheck', auto: true, action: { label: 'Compare now', run: runPrecheck },
    html: `<b>Confirm the CSV</b>: compares its ${plural(cc.importRows, 'card')} with your whole Card Chaos inventory right now, card for card. Do this just before changing anything.`,
  });
  for (const b of cc.rebuild) {
    items.push({ key: `box:${b.name}`, html: `<b>Delete box ${esc(b.name)}</b>, then create a new empty box named <b>${esc(b.name)}</b> (${esc(settingsText(b.settings))}). It has no cards in the CSV, so the import won\u2019t clear it.` });
  }
  items.push({ key: 'import', html: `<b>Import the CSV</b> as a bulk replace (${plural(cc.importRows, 'card')}): every box in it is replaced with the cards the file lists for it.` });
  items.push({ key: 'check', auto: true, action: { label: 'Check now', run: runCheck }, html: '<b>Check Card Chaos</b>: reloads it and compares every bin the plan touched.' });
  return items;
}

function ccPreview() {
  const cc = saved.cardChaos;
  if (!cc) return '';
  const names = cc.rebuild.map((b) => esc(b.name)).join(', ');
  const rebuild = cc.rebuild.length ? ` delete ${cc.rebuild.length === 1 ? 'box' : 'boxes'} ${names} and recreate ${cc.rebuild.length === 1 ? 'it' : 'them'} empty,` : '';
  return `<span class="tag">After</span> In Card Chaos: download the inventory CSV (${plural(cc.importRows, 'card')}), confirm it matches,${rebuild} then bulk import it. The finish screen walks you through it.`;
}

function tick(key, value) {
  if (!saved) return;
  saved.cc = { ...(saved.cc || {}), [key]: value };
  persist();
  if (!$('finish-view').hidden) renderChecklist();
}

function renderChecklist() {
  $('finish-outdated')?.remove();
  if (csvOutdated()) {
    const row = outdatedRow();
    row.id = 'finish-outdated';
    $('cc-box').before(row);
    $('finish-download').hidden = true;
  }
  const items = csvOutdated() ? [] : checklistItems();
  $('cc-box').hidden = !items.length;
  $('check-btn').hidden = true; // the checks run from their own items
  $('check-result').hidden = true;
  $('finish-after').textContent = items.length ? 'Then place the dividers with the divider walk.' : 'Next: place the dividers with the divider walk.';
  const ol = $('cc-list');
  ol.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    const done = !!saved.cc?.[it.key];
    li.className = done ? 'done' : '';
    const btn = document.createElement('button');
    btn.className = 'cc-tick';
    btn.setAttribute('aria-pressed', String(done));
    btn.setAttribute('aria-label', done ? 'Done' : 'Mark done');
    btn.textContent = done ? '✓' : '';
    btn.disabled = !!it.auto;
    btn.addEventListener('click', () => tick(it.key, !done));
    const body = document.createElement('div');
    body.innerHTML = `<span>${it.html}</span>`;
    if (it.action) {
      const run = document.createElement('button');
      run.className = 'cc-run';
      run.textContent = it.action.label;
      run.addEventListener('click', it.action.run);
      body.append(run);
    }
    const result = it.key === 'precheck' ? precheckHtml() : it.key === 'check' ? checkHtml() : '';
    if (result) body.insertAdjacentHTML('beforeend', result);
    li.append(btn, body);
    ol.append(li);
  }
}

const cardLine = (c) => `${esc(c.name)}${c.set ? ` (${esc(c.set)})` : ''} · ${esc(c.box)} bin ${c.bin}`;

function precheckHtml() {
  const c = saved.precheck;
  if (!c) return '';
  const sums = `CSV: <b>${c.csvRows.toLocaleString()}</b> cards. Card Chaos now: <b>${c.liveTotal.toLocaleString()}</b>.`;
  if (c.ok) return `<div class="check-result ok">✓ They match, card for card. ${sums} Safe to go ahead.<div class="small">Compared ${when(c.at)}</div></div>`;
  const list = (title, n, cards) => (n ? `<p>${title} (${n.toLocaleString()}):</p><ul>${cards.map((x) => `<li>${cardLine(x)}</li>`).join('')}${n > cards.length ? `<li>and ${(n - cards.length).toLocaleString()} more</li>` : ''}</ul>` : '');
  const advice = c.alreadyDeleted
    ? 'The only cards missing are in the boxes you delete, so it looks like that\u2019s done. Nothing else changed: carry on with the import.'
    : 'Card Chaos changed since this plan was made. <b>Don\u2019t delete or import yet</b>: go back to the box list, plan again, and download the new CSV.';
  return `<div class="check-result bad">They don\u2019t match. ${sums}${list('In the plan but no longer in Card Chaos (sold or removed?)', c.missingCount, c.missing)}${list('In Card Chaos but not in the plan (added since?)', c.extraCount, c.extra)}<p>${advice}</p><div class="small">Compared ${when(c.at)}</div></div>`;
}

function checkHtml() {
  const c = saved.check;
  if (!c) return '';
  const totals = c.totalBefore != null
    ? ` Whole inventory: ${c.totalNow.toLocaleString()} cards now, ${c.totalBefore.toLocaleString()} when planned${c.totalNow === c.totalBefore ? ' ✓' : ` (${c.totalNow > c.totalBefore ? '+' : ''}${(c.totalNow - c.totalBefore).toLocaleString()})`}.`
    : '';
  if (c.ok) return `<div class="check-result ok">✓ Card Chaos matches the plan: ${plural(c.boxes.length, 'box', 'boxes')} checked.${totals}<div class="small">Checked ${when(c.at)}</div></div>`;
  const rows = c.boxes.filter((b) => !b.ok).map((b) => {
    const bins = b.diffs.map((d) => `bin ${d.bin}: ${d.actual} (expected ${d.expected})`).join('; ');
    const more = b.moreDiffs ? `; ${b.moreDiffs} more bins` : '';
    return `<li><b>${esc(b.name)}</b>: ${b.actual.toLocaleString()} cards, expected ${b.expected.toLocaleString()}. ${esc(bins)}${more}</li>`;
  }).join('');
  return `<div class="check-result bad">Card Chaos doesn\u2019t match yet in ${plural(c.boxes.filter((b) => !b.ok).length, 'box', 'boxes')}:<ul>${rows}</ul>${totals ? `<p>${totals.trim()}</p>` : ''}<p class="small">Twice the expected count usually means a box wasn\u2019t deleted first; zero means the import hasn\u2019t run yet. Cards sold in the meantime also show up here.</p><div class="small">Checked ${when(c.at)}</div></div>`;
}

async function runServerCheck(path, what) {
  loading(`Reloading Card Chaos and ${what}… about 20 seconds.`);
  try {
    const ticks = { ...(saved.cc || {}) }; // ticks made here may not have reached the server yet
    const { rev, value, inventory: inv } = await api(path, { method: 'POST' });
    sync.accept(PLAN, value, rev);
    saved = value;
    inventory = inv;
    const merged = { ...ticks };
    for (const k of ['precheck', 'check']) if (k in (value.cc || {})) merged[k] = value.cc[k];
    if (JSON.stringify(merged) !== JSON.stringify(value.cc || {})) {
      saved.cc = merged;
      persist();
    }
    renderChecklist();
  } catch (err) {
    alert(`Couldn't finish: ${err.message}`);
  } finally {
    loading(null);
  }
}
const runPrecheck = () => runServerCheck('/api/plans/precheck', 'comparing it with the CSV');
const runCheck = () => runServerCheck('/api/plans/check', 'comparing it with the plan');

$('finish-steps').addEventListener('click', () => openWalk(saved.index));
$('finish-next').addEventListener('click', () => {
  sync.set(PLAN, null);
  saved = null;
  showResume();
  show('setup-view');
  if (inventory) renderBoxes(inventory.boxes);
  window.scrollTo(0, 0);
});

function toggleDone() {
  const id = saved.steps[saved.index].id;
  if (saved.done.includes(id)) saved.done = saved.done.filter((x) => x !== id);
  else saved.done.push(id);
  render();
}

$('prev').addEventListener('click', () => go(-1));
$('next').addEventListener('click', advance);
$('done').addEventListener('click', toggleDone);
$('walk-back').addEventListener('click', () => {
  renderSummary();
  show('summary-view');
});

let touch = null;
for (const el of [$('stage'), $('list-stage')]) {
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!touch) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x;
    const dy = t.clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) (dx < 0 ? advance() : go(-1));
  });
}
document.addEventListener('keydown', (e) => {
  if ($('walk-view').hidden || $('menu').open) return;
  if (e.key === 'ArrowRight') advance();
  else if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggleDone(); }
});

$('menu-btn').addEventListener('click', () => $('menu').showModal());
$('menu').addEventListener('close', () => {
  const action = $('menu').returnValue;
  const steps = saved.steps;
  const jump = (i) => { if (i >= 0) { const d = i - saved.index; saved.index = i; render(d); } };
  if (action === 'next-open') {
    const d = done();
    const order = [...steps.keys()].map((k) => (saved.index + 1 + k) % steps.length);
    const i = order.find((k) => !d.has(steps[k].id));
    if (i != null) jump(i);
  } else if (action === 'step2') {
    jump(steps.findIndex((s) => s.kind === 'fill'));
  } else if (action === 'summary') {
    renderSummary();
    show('summary-view');
  } else if (action === 'reset') {
    if (confirm('Clear all done marks for this plan?')) {
      saved.done = [];
      saved.index = 0;
      render();
    }
  }
});

// Progress made on another device: follow it.
sync.onChange((keys) => {
  if (keys.includes(PLAN)) {
    const remote = sync.get(PLAN);
    const same = remote && saved && remote.id === saved.id;
    const onSetup = !$('setup-view').hidden;
    if (same) {
      const delta = remote.index - saved.index;
      saved = remote;
      if (!$('walk-view').hidden) render(delta);
      else if (!$('summary-view').hidden) renderSummary();
      else if (!$('finish-view').hidden) renderChecklist();
    } else {
      saved = remote && Array.isArray(remote.steps) ? remote : null;
      if (!onSetup && saved) {
        renderSummary();
        show('summary-view');
      } else if (!onSetup) show('setup-view');
    }
    showResume();
  }
  if ((keys.includes(FINISHED) || keys.includes(EMPTIED)) && inventory && !$('setup-view').hidden) renderBoxes(inventory.boxes);
});

sync.load().then(() => {
  showResume();
  loadInventory();
});
