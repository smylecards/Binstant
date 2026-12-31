// Consolidation walk-through: upload a Card Chaos CSV, pick a box, then step
// through pulling cards from the back bins and backfilling the earlier bins.
import { parseCSV, rowsToCards, summarizeBoxes, buildPlan, adjustedBoxRows, toCSV, buildEmptyBoxPlan, movedCardsRows } from './consolidate-plan.js';

const $ = (id) => document.getElementById(id);
const STORE = 'dh:v1:consolidate';
const FINISHED = 'dh:v1:consolidated'; // { [box]: { at, total, keep } } for packed boxes
const EMPTIED = 'dh:v1:emptied'; // { [box]: { at, moved } }

const VERSION = 2;
let allCards = null; // parsed CSV, in memory only
let parsed = null; // { rows, header, col } for writing the updated CSV
let fileName = '';
let csvInMemory = null; // fallback when the updated CSV is too big to save
// saved: { version, plan, steps, images, done: [], index, fileName, csv, savedAt }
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
  if (!saved) return;
  saved.savedAt = Date.now();
  try {
    localStorage.setItem(STORE, JSON.stringify(saved));
  } catch (err) {
    // most likely over the storage quota: keep the CSV in memory only
    if (saved.csv) {
      csvInMemory = saved.csv;
      saved.csv = null;
      try { localStorage.setItem(STORE, JSON.stringify(saved)); return; } catch {}
    }
    console.warn('Could not save progress', err);
  }
}

const isComplete = () => !!saved && saved.done.length >= saved.steps.length;
function finishedBoxes(key = FINISHED) {
  try {
    return JSON.parse(localStorage.getItem(key) || '{}');
  } catch {
    return {};
  }
}
const isEmptyMode = () => saved?.mode === 'empty';
const shortDate = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

// ---- 1. upload + box list ------------------------------------------------------------

function showResume() {
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || 'null');
  } catch {
    saved = null;
  }
  if (saved && saved.version !== VERSION) saved = null; // plan saved by an older version
  $('resume').hidden = !saved;
  if (saved) {
    const done = isComplete();
    const what = isEmptyMode() ? `Empty box ${saved.plan.box}` : `Box ${saved.plan.box}`;
    $('resume-title').textContent = done ? `${what} ✓ complete` : what;
    $('resume-sub').textContent = done
      ? `Download its ${isEmptyMode() ? 'moved cards' : 'updated'} CSV, or pick the next box below.`
      : `${saved.done.length} of ${saved.steps.length} steps done · from ${saved.fileName || 'CSV'}`;
    $('resume-btn').textContent = done ? 'View' : 'Resume';
    $('discard-btn').textContent = done ? 'Clear' : 'Discard';
  }
}

$('resume-btn').addEventListener('click', () => (isComplete() ? showFinish() : openWalk(saved.index)));
$('discard-btn').addEventListener('click', () => {
  if (!isComplete() && !confirm(`Discard the saved plan for box ${saved.plan.box}?`)) return;
  localStorage.removeItem(STORE);
  saved = null;
  showResume();
});

$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  fileName = file.name;
  $('file-label').textContent = file.name;
  $('file-status').textContent = 'Reading…';
  $('csv-boxes').innerHTML = '';
  await new Promise((r) => setTimeout(r, 30)); // let the status paint
  try {
    const rows = parseCSV(await file.text());
    const { cards, missing, header, col } = rowsToCards(rows);
    if (missing.length) throw new Error(`The file is missing these columns: ${missing.join(', ')}`);
    if (!cards.length) throw new Error('No card rows found.');
    allCards = cards;
    parsed = { rows, header, col };
    $('mode-tabs').hidden = false;
    renderBoxes(summarizeBoxes(cards));
  } catch (err) {
    $('file-status').textContent = err.message;
  }
});

for (const tab of document.querySelectorAll('#mode-tabs button')) {
  tab.addEventListener('click', () => {
    mode = tab.dataset.mode;
    for (const t of document.querySelectorAll('#mode-tabs button')) t.setAttribute('aria-pressed', String(t === tab));
    if (allCards) renderBoxes(summarizeBoxes(allCards));
  });
}

function renderBoxes(boxes) {
  if (mode === 'empty') return renderEmptyBoxes(boxes);
  $('file-status').textContent = `${plural(allCards.length, 'card')} in ${plural(boxes.length, 'box', 'boxes')}. Pack a box: fill its bins from the back so the free bins end up at the end.`;
  const list = $('csv-boxes');
  list.innerHTML = '';
  const finished = finishedBoxes();
  for (const b of boxes) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="bn"></span><span class="bc"></span><span class="bp"></span>';
    btn.querySelector('.bn').textContent = b.name;
    btn.querySelector('.bc').textContent = `${b.count.toLocaleString()} cards · ${b.notFull} bins not full`;
    const bp = btn.querySelector('.bp');
    if (finished[b.name] && b.freed > 0) {
      // finished here, but this CSV is from before the move
      bp.textContent = `✓ done ${shortDate(finished[b.name].at)}`;
      bp.classList.add('finished');
    } else if (b.freed > 0) {
      bp.textContent = `frees ${b.freed}`;
      bp.classList.add('started');
    } else bp.textContent = 'packed';
    btn.addEventListener('click', () => makePlan(b.name));
    li.append(btn);
    list.append(li);
  }
}

// Empty-a-box list: fewest cards first, the least full marked as the suggestion.
function renderEmptyBoxes(boxes) {
  $('file-status').textContent = 'Empty a box: move its bins, as whole stacks, into empty bins in the other boxes. Least full first.';
  const list = $('csv-boxes');
  list.innerHTML = '';
  const emptied = finishedBoxes(EMPTIED);
  [...boxes].sort((a, b) => a.count - b.count).forEach((b, k) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="bn"></span><span class="bc"></span><span class="bp"></span>';
    btn.querySelector('.bn').textContent = b.name;
    btn.querySelector('.bc').textContent = `${b.count.toLocaleString()} cards · ${b.usedBins} bins in use`;
    const bp = btn.querySelector('.bp');
    if (emptied[b.name] && b.count) {
      bp.textContent = `✓ emptied ${shortDate(emptied[b.name].at)}`;
      bp.classList.add('finished');
    } else if (k === 0 && b.count) {
      bp.textContent = 'least full';
      bp.classList.add('started');
    } else bp.textContent = '›';
    btn.addEventListener('click', () => makeEmptyPlan(b.name));
    li.append(btn);
    list.append(li);
  });
}

// ---- 2. plan + summary --------------------------------------------------------------------

function confirmReplace(label) {
  const unfinished = saved && !isComplete() && (saved.done.length || saved.index);
  return !unfinished || confirm(`${isEmptyMode() ? 'Emptying' : 'Box'} ${saved.plan.box} isn't finished (${saved.done.length} of ${saved.steps.length} steps done). Replace it with ${label}?`);
}

async function makeEmptyPlan(boxName) {
  if (!confirmReplace(`emptying box ${boxName}`)) return;
  let plan;
  try {
    plan = buildEmptyBoxPlan(allCards, boxName);
  } catch (err) {
    alert(err.message);
    return;
  }
  const steps = plan.moves.map((m) => ({
    id: `m${m.from}`, kind: 'move', from: m.from, toBox: m.toBox, toBin: m.toBin, toHave: m.toHave, count: m.count,
    after: slim(m.after),
    top: { card: slim(m.firstCard), copies: m.firstCopies, label: `First card of bin ${m.from}` },
    bottom: { card: slim(m.lastCard), copies: m.lastCopies, label: `Last card of bin ${m.from}` },
  }));
  const summary = {
    box: plan.box, total: plan.total, stacks: plan.stacks, moved: plan.moved, stays: plan.stays,
    toBoxes: plan.toBoxes, unplaced: plan.unplaced, intoPartial: plan.moves.filter((m) => m.toHave > 0).length,
  };
  let csv = null;
  try {
    csv = toCSV(movedCardsRows(parsed.rows, parsed.header, parsed.col, plan, allCards));
  } catch (err) {
    console.warn('Could not build the moved cards CSV', err);
  }
  csvInMemory = null;
  saved = { version: VERSION, mode: 'empty', plan: summary, steps, images: {}, done: [], index: 0, fileName, csv };
  persist();
  renderSummary();
  show('summary-view');
  fetchImages();
}

function renderEmptySummary(add) {
  const p = saved.plan;
  $('summary-title').textContent = `Empty box ${p.box}`;
  const csv = saved.csv || csvInMemory;
  $('download-btn').textContent = 'Download moved cards CSV';
  $('download-btn').hidden = !csv || !p.moved;
  $('download-note').hidden = !!csv || !p.moved;
  $('start-btn').textContent = 'Start moving';
  $('start-btn').hidden = !p.moved;
  if (!p.moved) {
    add(p.total ? 'None of its bins fit anywhere else right now.' : 'This box is already empty.');
    return;
  }
  add(p.stays
    ? `Moves <b>${p.moved.toLocaleString()}</b> of ${p.total.toLocaleString()} cards (${plural(p.stacks - p.unplaced.length, 'stack')}). <b>${p.stays.toLocaleString()}</b> cards in ${plural(p.unplaced.length, 'bin')} have nowhere to go and stay: bins ${p.unplaced.map((u) => u.bin).join(', ')}.`
    : `Moves all <b>${p.total.toLocaleString()}</b> cards (${plural(p.stacks, 'stack')}). Box ${p.box} ends up empty.`);
  add(`Each stack moves whole: take every card in the bin and put it in the bin shown, in the same order.${p.intoPartial ? ` ${plural(p.intoPartial, 'stack')} go behind cards already in a bin.` : ''}`);
  const rows = p.toBoxes.map((b) => `<li><b>${b.name}</b>: ${plural(b.stacks, 'stack')}, ${b.cards.toLocaleString()} cards</li>`).join('');
  add(`Into ${plural(p.toBoxes.length, 'box', 'boxes')}, one at a time:<ul class="dest-list">${rows}</ul>`);
  add('<span class="muted">Afterwards, update Card Chaos with the moved cards CSV before placing dividers.</span>');
}

async function makePlan(boxName) {
  if (!confirmReplace(`box ${boxName}`)) return;
  let plan;
  try {
    plan = buildPlan(allCards, boxName);
  } catch (err) {
    alert(err.message);
    return;
  }
  const steps = [];
  for (const p of plan.pulls.filter((x) => !x.all)) {
    steps.push({
      id: `p${p.bin}`, kind: 'pull', bin: p.bin, all: p.all, count: p.count, binCount: p.binCount,
      stackFrom: p.stackFrom, stackTo: p.stackTo,
      top: p.all ? { card: slim(p.firstCard), copies: p.firstCopies, label: `First card of bin ${p.bin}` }
        : { card: slim(p.staysLast), copies: 0, label: `Last card that stays in bin ${p.bin}` },
      bottom: p.all ? { card: slim(p.lastCard), copies: p.lastCopies, label: `Last card of bin ${p.bin}` }
        : { card: slim(p.firstCard), copies: p.firstCopies, label: p.count === 1 ? 'Card to take' : 'First card to take' },
    });
  }
  const whole = plan.pulls.filter((x) => x.all);
  if (whole.length) {
    steps.push({
      id: 'pull-list', kind: 'pull-list', afterPartial: steps.length > 0,
      bins: whole.map((p) => ({ bin: p.bin, count: p.count })),
      count: whole.reduce((n, p) => n + p.count, 0),
      stackFrom: whole[0].stackFrom, stackTo: whole[whole.length - 1].stackTo,
    });
  }
  plan.fills.forEach((f, i) => {
    steps.push({
      id: `f${f.bin}`, kind: 'fill', bin: f.bin, count: f.count, have: f.have, first: i === 0,
      stackFrom: f.stackFrom, stackTo: f.stackTo, after: slim(f.afterCard), sameCard: f.sameCard,
      top: { card: slim(f.lastCard), copies: f.lastCopies, label: f.count === 1 ? `Card to add to bin ${f.bin}` : `Last card to add to bin ${f.bin}` },
      bottom: f.nextCard ? { card: slim(f.nextCard), copies: f.nextCopies, label: `First card for bin ${f.nextBin}` } : null,
    });
  });
  const summary = {
    box: plan.box, total: plan.total, capacity: plan.capacity, keep: plan.keep, lastBinTarget: plan.lastBinTarget,
    usedBinsBefore: plan.usedBinsBefore, freedBins: plan.freedBins, stackSize: plan.stackSize,
    pullBins: plan.pulls.length, fillBins: plan.fills.length, fullAlready: plan.fullAlready,
  };
  let csv = null;
  try {
    csv = toCSV(adjustedBoxRows(parsed.rows, parsed.header, parsed.col, plan));
  } catch (err) {
    console.warn('Could not build the updated CSV', err);
  }
  csvInMemory = null;
  saved = { version: VERSION, mode: 'pack', plan: summary, steps, images: {}, done: [], index: 0, fileName, csv };
  persist();
  renderSummary();
  show('summary-view');
  fetchImages(); // in the background
}

function renderSummary() {
  const p = saved.plan;
  const el = $('summary');
  el.innerHTML = '';
  const add = (html) => {
    const div = document.createElement('div');
    div.className = 'summary-row';
    div.innerHTML = html;
    el.append(div);
  };
  if (isEmptyMode()) return renderEmptySummary(add);
  $('summary-title').textContent = `Box ${p.box}`;
  $('download-btn').textContent = 'Download updated CSV';
  $('start-btn').textContent = 'Start step 1';
  const lastNote = p.lastBinTarget === p.capacity ? `all ${p.keep} full` : `${p.keep - 1} full + ${p.lastBinTarget} in bin ${p.keep}`;
  add(`<b>${p.total.toLocaleString()}</b> cards fit in <b>${p.keep}</b> bins (${lastNote}).`);
  const csv = saved.csv || csvInMemory;
  $('download-btn').hidden = !csv || !p.stackSize;
  $('download-note').hidden = !!csv || !p.stackSize;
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
  add(`<span class="muted">Afterwards, update Card Chaos to match before placing the dividers.</span>`);
}

$('summary-back').addEventListener('click', () => {
  showResume();
  show('setup-view');
});
$('start-btn').addEventListener('click', () => openWalk(saved.index));
$('download-btn').addEventListener('click', () => {
  const csv = saved.csv || csvInMemory;
  if (!csv) return;
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const day = new Date().toISOString().slice(0, 10);
  a.download = `${saved.plan.box} ${isEmptyMode() ? 'moved cards' : 'consolidated'} ${day}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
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
  $('walk-title').textContent = isEmptyMode() ? `Emptying ${saved.plan.box}` : `Box ${saved.plan.box}`;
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
    $('bar-head').innerHTML = `Bin ${s.from} → ${s.toBox} · bin ${s.toBin}<br><b>all ${s.count}</b>`;
    notes.push(`Take every card from ${saved.plan.box} bin ${s.from}.`);
    notes.push(s.toHave ? `Put them behind ${s.after.name} (${s.toHave} already in bin ${s.toBin}).` : `Bin ${s.toBin} is empty.`);
    const prev = saved.steps[saved.index - 1];
    if (!prev || prev.toBox !== s.toBox) notes.unshift(`Now box ${s.toBox}.`);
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
  localStorage.setItem(FINISHED, JSON.stringify(finished));
  $('finish-title').textContent = `Box ${p.box} consolidated ✓`;
  $('finish-download').textContent = 'Download updated CSV';
  const lastNote = p.lastBinTarget === p.capacity ? `all ${p.keep} full` : `${p.keep - 1} full + ${p.lastBinTarget} in bin ${p.keep}`;
  $('finish-text').textContent = `${p.total.toLocaleString()} cards now in ${p.keep} bins (${lastNote}).${p.freedBins ? ` Bins ${p.keep + 1}–${p.usedBinsBefore} are free.` : ''}`;
  const csv = saved.csv || csvInMemory;
  $('finish-download').hidden = !csv;
  show('finish-view');
}

function showEmptyFinish() {
  const p = saved.plan;
  const emptied = finishedBoxes(EMPTIED);
  emptied[p.box] = { at: emptied[p.box]?.at || Date.now(), moved: p.moved };
  localStorage.setItem(EMPTIED, JSON.stringify(emptied));
  $('finish-title').textContent = p.stays ? `Box ${p.box} mostly emptied ✓` : `Box ${p.box} emptied ✓`;
  const into = p.toBoxes.map((b) => `${b.name} (${b.stacks})`).join(', ');
  $('finish-text').textContent = `${p.moved.toLocaleString()} cards moved into ${into}.${p.stays ? ` ${p.stays} cards stay in bins ${p.unplaced.map((u) => u.bin).join(', ')}.` : ''}`;
  $('finish-download').textContent = 'Download moved cards CSV';
  $('finish-download').hidden = !(saved.csv || csvInMemory);
  show('finish-view');
}

$('finish-download').addEventListener('click', () => $('download-btn').click());
$('finish-steps').addEventListener('click', () => openWalk(saved.index));
$('finish-next').addEventListener('click', () => {
  localStorage.removeItem(STORE);
  saved = null;
  csvInMemory = null;
  showResume();
  show('setup-view');
  if (allCards) renderBoxes(summarizeBoxes(allCards));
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

showResume();
