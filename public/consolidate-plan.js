// Consolidation planning for one box, from a Card Chaos CSV export.
// Runs in the browser (the CSV never leaves the device) and in Node tests.
//
// Plan (same as the Excel backfill plan):
//   * Cards stay in Card Order. With N cards and bins of C, keep K = ceil(N / C)
//     bins: bins 1..K-1 end with C cards, bin K with the remainder.
//   * Step 1 (pull): going from bin 1 upward, take every card from bins above K,
//     plus any cards beyond the target at the back of a kept bin. Each pulled
//     group goes behind the previous one, so the stack stays in Card Order.
//   * Step 2 (fill): going from bin 1 upward, add cards from the front of the
//     stack to the back of each kept bin until it reaches its target.

// ---- CSV ---------------------------------------------------------------------

export function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let quoted = false;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { quoted = true; i++; continue; }
    if (ch === ',') { row.push(field); field = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const COLUMNS = {
  name: ['card name', 'card_name', 'name'],
  number: ['card #', 'card number', 'card_number', 'number'],
  set: ['set name', 'set_name', 'set'],
  condition: ['condition'],
  printing: ['printing'],
  language: ['language'],
  box: ['box', 'box name', 'box_name'],
  bin: ['bin', 'bin number', 'bin_number'],
  order: ['card order', 'card_order'],
  capacity: ['bin capacity', 'bin_capacity'],
  maxSize: ['max size', 'max_size'],
  location: ['location'],
  sku: ['tcgplayer id', 'tcgplayer_id'],
  game: ['game'],
};
const REQUIRED = ['name', 'box', 'bin'];

// Turns parsed CSV rows into card objects. Returns { cards, missing }.
export function rowsToCards(rows) {
  if (!rows.length) return { cards: [], missing: REQUIRED, header: [], col: {} };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [key, names] of Object.entries(COLUMNS)) {
    col[key] = header.findIndex((h) => names.includes(h));
  }
  const missing = REQUIRED.filter((k) => col[k] < 0);
  if (missing.length) return { cards: [], missing, header: rows[0], col };
  const get = (r, k) => (col[k] >= 0 ? (r[col[k]] ?? '').trim() : '');
  const num = (v) => {
    const x = Number(String(v).replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(x) && String(v).trim() !== '' ? x : null;
  };
  const cards = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.length === 1 && r[0].trim() === '') continue;
    const bin = num(get(r, 'bin'));
    const box = get(r, 'box');
    if (!box || bin == null) continue;
    cards.push({
      row: i, // index into the parsed rows; also file order when Card Order is missing
      name: get(r, 'name'),
      number: get(r, 'number'),
      set: get(r, 'set'),
      condition: get(r, 'condition'),
      printing: get(r, 'printing'),
      language: get(r, 'language'),
      box,
      bin,
      order: num(get(r, 'order')),
      capacity: num(get(r, 'capacity')),
      maxSize: num(get(r, 'maxSize')),
      location: get(r, 'location'),
      sku: get(r, 'sku'),
      game: get(r, 'game'),
    });
  }
  return { cards, missing: [], header: rows[0], col };
}

// Per-box summary for the box picker.
export function summarizeBoxes(cards) {
  const boxes = new Map();
  for (const c of cards) {
    if (!boxes.has(c.box)) boxes.set(c.box, { name: c.box, count: 0, bins: new Map(), capacity: c.capacity, maxSize: c.maxSize });
    const b = boxes.get(c.box);
    b.count++;
    b.bins.set(c.bin, (b.bins.get(c.bin) || 0) + 1);
  }
  return [...boxes.values()]
    .map((b) => {
      const capacity = b.capacity || 50;
      const binCount = b.maxSize && capacity ? Math.round(b.maxSize / capacity) : Math.max(...b.bins.keys());
      const keep = Math.ceil(b.count / capacity);
      const usedBins = Math.max(...b.bins.keys());
      const notFull = [...b.bins.entries()].filter(([n, k]) => k !== capacity).length;
      return { name: b.name, count: b.count, capacity, binCount, usedBins, keep, freed: Math.max(usedBins - keep, 0), notFull };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

// ---- copies --------------------------------------------------------------------

export const sameCardKey = (c) =>
  c.sku
    ? `sku:${c.sku}|${c.condition}|${c.printing}|${c.language}`
    : `n:${c.name}|${c.set}|${c.number}|${c.condition}|${c.printing}|${c.language}`;

// Copies of the same card in a row, counted from the end (or start) of a list.
export function runCopies(list, fromEnd) {
  if (!list.length) return 0;
  const k = sameCardKey(fromEnd ? list[list.length - 1] : list[0]);
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const c = fromEnd ? list[list.length - 1 - i] : list[i];
    if (sameCardKey(c) !== k) break;
    n++;
  }
  return n;
}

// ---- the plan -------------------------------------------------------------------

export function buildPlan(allCards, boxName, opts = {}) {
  const cards = allCards
    .filter((c) => c.box === boxName)
    .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.bin - b.bin || a.row - b.row);
  if (!cards.length) throw new Error(`No cards found for box ${boxName}`);
  const capacity = opts.capacity || cards[0].capacity || 50;
  const total = cards.length;
  const keep = Math.ceil(total / capacity);
  const target = (n) => (n < keep ? capacity : n === keep ? total - capacity * (keep - 1) : 0);

  const byBin = new Map();
  for (const c of cards) {
    if (!byBin.has(c.bin)) byBin.set(c.bin, []);
    byBin.get(c.bin).push(c);
  }
  const maxBin = Math.max(keep, ...byBin.keys());

  // Step 1: pulls
  const stack = [];
  const pulls = [];
  for (let n = 1; n <= maxBin; n++) {
    const list = byBin.get(n) || [];
    const t = target(n);
    if (list.length <= t) continue;
    const taken = list.slice(t);
    pulls.push({
      bin: n,
      all: t === 0,
      count: taken.length,
      binCount: list.length,
      cards: taken,
      staysLast: t > 0 ? list[t - 1] : null, // last card left in the bin
      stackFrom: stack.length + 1,
      stackTo: stack.length + taken.length,
    });
    stack.push(...taken);
  }

  // Step 2: fills
  const fills = [];
  let next = 0;
  for (let n = 1; n <= keep; n++) {
    const have = Math.min((byBin.get(n) || []).length, target(n));
    const need = target(n) - have;
    if (need <= 0) continue;
    const add = stack.slice(next, next + need);
    if (add.length < need) throw new Error(`Plan error: stack ran out at bin ${n}`);
    fills.push({
      bin: n,
      have,
      count: need,
      cards: add,
      afterCard: have > 0 ? byBin.get(n)[have - 1] : null, // card the new ones go behind
      stackFrom: next + 1,
      stackTo: next + need,
    });
    next += need;
  }
  if (next !== stack.length) throw new Error(`Plan error: ${stack.length - next} stack cards left over`);

  // What sits next to each split point in the stack, for the walk-through
  fills.forEach((f, i) => {
    const following = fills[i + 1];
    f.lastCard = f.cards[f.cards.length - 1];
    f.lastCopies = runCopies(f.cards, true);
    f.nextBin = following ? following.bin : null;
    f.nextCard = following ? following.cards[0] : null;
    f.nextCopies = following ? runCopies(following.cards, false) : 0;
    f.sameCard = !!(following && sameCardKey(f.lastCard) === sameCardKey(f.nextCard));
  });
  pulls.forEach((p) => {
    p.firstCard = p.cards[0];
    p.lastCard = p.cards[p.cards.length - 1];
    p.firstCopies = runCopies(p.cards, false);
    p.lastCopies = runCopies(p.cards, true);
  });

  // Final layout: each kept bin's remaining cards, then the cards added to it
  const addedTo = new Map(fills.map((f) => [f.bin, f.cards]));
  const finalOrder = [];
  for (let n = 1; n <= keep; n++) {
    const stays = (byBin.get(n) || []).slice(0, target(n));
    for (const c of stays) finalOrder.push({ card: c, bin: n, moved: false });
    for (const c of addedTo.get(n) || []) finalOrder.push({ card: c, bin: n, moved: true });
  }
  if (finalOrder.length !== total) throw new Error('Plan error: final layout lost cards');

  return {
    finalOrder,
    box: boxName,
    total,
    capacity,
    keep,
    lastBinTarget: target(keep),
    binsBefore: byBin.size,
    usedBinsBefore: maxBin,
    freedBins: Math.max(maxBin - keep, 0),
    stackSize: stack.length,
    pulls,
    fills,
    fullAlready: [...byBin.entries()].filter(([n, l]) => n <= keep && l.length === target(n)).map(([n]) => n),
  };
}

// ---- updated CSV ------------------------------------------------------------------

const csvField = (v) => {
  const t = v == null ? '' : String(v);
  return /[",\r\n]|^\s|\s$/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
export const toCSV = (rows) => rows.map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';

// The box's rows as they will be after consolidation, in the new order, with
// Bin, Location and Card Order updated, plus a "Previous Location" column
// filled in for moved cards (delete it before re-importing if not wanted).
// Card Order reuses the box's existing Card Order values, so other boxes
// in the file are unaffected.
export function adjustedBoxRows(rows, header, col, plan) {
  const locIdx = col.location;
  const colIdx = header.findIndex((h) => h.trim().toLowerCase() === 'column');
  const rowIdx = header.findIndex((h) => h.trim().toLowerCase() === 'row');
  const orders = plan.finalOrder
    .map((e) => e.card.order)
    .filter((o) => o != null)
    .sort((a, b) => a - b);
  const useOrder = col.order >= 0 && orders.length === plan.finalOrder.length;
  const out = [[...header, 'Previous Location']];
  plan.finalOrder.forEach((e, i) => {
    const r = [...rows[e.card.row]];
    while (r.length < header.length) r.push('');
    const oldBin = r[col.bin];
    const oldLoc = locIdx >= 0 ? r[locIdx] : '';
    r[col.bin] = String(e.bin);
    if (useOrder) r[col.order] = String(orders[i]);
    if (locIdx >= 0) {
      if (/-B\d+$/.test(oldLoc)) r[locIdx] = oldLoc.replace(/-B\d+$/, `-B${e.bin}`);
      else if (colIdx >= 0 && rowIdx >= 0) r[locIdx] = `C${r[colIdx]}-R${r[rowIdx]}-${e.card.box}-B${e.bin}`;
    }
    const moved = String(e.bin) !== String(oldBin).trim();
    r.push(moved ? oldLoc || `Bin ${oldBin}` : '');
    out.push(r);
  });
  return out;
}

// ---- empty a box --------------------------------------------------------------------
//
// Moves whole bin stacks out of one box (by default the least full) into other
// boxes, never splitting a stack:
//   1. Empty bins first, filling the boxes with the most empty bins first so the
//      stacks land in as few boxes as possible. Stacks keep their order.
//   2. Stacks still left go into the partly filled bin they fit best
//      (least room left over), largest stacks first. They go behind the cards
//      already there.
// Stacks that fit nowhere stay put.

function boxLayouts(allCards) {
  const boxes = new Map();
  for (const c of allCards) {
    if (!boxes.has(c.box)) boxes.set(c.box, { name: c.box, capacity: c.capacity || 50, maxSize: c.maxSize, bins: new Map(), count: 0 });
    const b = boxes.get(c.box);
    if (!b.bins.has(c.bin)) b.bins.set(c.bin, []);
    b.bins.get(c.bin).push(c);
    b.count++;
  }
  const order = (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.row - b.row;
  for (const b of boxes.values()) {
    for (const list of b.bins.values()) list.sort(order);
    const used = Math.max(0, ...b.bins.keys());
    b.binCount = Math.max(b.maxSize && b.capacity ? Math.round(b.maxSize / b.capacity) : 0, used);
  }
  return boxes;
}

export function leastFullBox(allCards) {
  let best = null;
  for (const b of boxLayouts(allCards).values()) if (!best || b.count < best.count) best = b;
  return best && best.name;
}

export function buildEmptyBoxPlan(allCards, sourceBox) {
  const boxes = boxLayouts(allCards);
  const src = boxes.get(sourceBox);
  if (!src) throw new Error(`No cards found for box ${sourceBox}`);
  const stacks = [...src.bins.entries()]
    .filter(([, l]) => l.length)
    .sort((a, b) => a[0] - b[0])
    .map(([bin, cards]) => ({ bin, cards }));

  // destination bins, per box
  const dests = [...boxes.values()]
    .filter((b) => b.name !== sourceBox)
    .map((b) => {
      const empty = [];
      const partial = [];
      for (let n = 1; n <= b.binCount; n++) {
        const have = b.bins.get(n)?.length || 0;
        if (have === 0) empty.push(n);
        else if (have < b.capacity) partial.push({ bin: n, have, room: b.capacity - have, last: b.bins.get(n)[have - 1] });
      }
      return { box: b, empty, partial };
    })
    .sort((a, b) => b.empty.length - a.empty.length || a.box.name.localeCompare(b.box.name, undefined, { numeric: true }));

  const moves = [];
  let i = 0;
  for (const d of dests) {
    for (const bin of d.empty) {
      if (i >= stacks.length) break;
      const s = stacks[i];
      if (s.cards.length > d.box.capacity) break; // oversize stack: leave for later
      moves.push({ from: s.bin, cards: s.cards, toBox: d.box.name, toBin: bin, toHave: 0, after: null });
      i++;
    }
  }
  const leftover = stacks.slice(i).sort((a, b) => b.cards.length - a.cards.length);
  const unplaced = [];
  const partials = dests.flatMap((d) => d.partial.map((p) => ({ ...p, box: d.box.name })));
  for (const s of leftover) {
    let best = null;
    for (const p of partials) if (p.room >= s.cards.length && (!best || p.room < best.room)) best = p;
    if (!best) { unplaced.push(s); continue; }
    moves.push({ from: s.bin, cards: s.cards, toBox: best.box, toBin: best.bin, toHave: best.have, after: best.last });
    best.have += s.cards.length;
    best.room -= s.cards.length;
    best.last = s.cards[s.cards.length - 1];
  }

  // walk order: destination box (in the order filled), then bin
  const rank = new Map(dests.map((d, k) => [d.box.name, k]));
  moves.sort((a, b) => rank.get(a.toBox) - rank.get(b.toBox) || a.toBin - b.toBin || a.from - b.from);
  for (const m of moves) {
    m.count = m.cards.length;
    m.firstCard = m.cards[0];
    m.lastCard = m.cards[m.cards.length - 1];
    m.firstCopies = runCopies(m.cards, false);
    m.lastCopies = runCopies(m.cards, true);
  }
  const moved = moves.reduce((n, m) => n + m.count, 0);
  const toBoxes = [...new Set(moves.map((m) => m.toBox))];
  return {
    mode: 'empty',
    box: sourceBox,
    total: src.count,
    stacks: stacks.length,
    moves,
    moved,
    toBoxes: toBoxes.map((name) => ({ name, stacks: moves.filter((m) => m.toBox === name).length, cards: moves.filter((m) => m.toBox === name).reduce((n, m) => n + m.count, 0) })),
    unplaced: unplaced.map((s) => ({ bin: s.bin, count: s.cards.length })).sort((a, b) => a.bin - b.bin),
    stays: unplaced.reduce((n, s) => n + s.cards.length, 0),
  };
}

// Rows for every card that moves, with Box, Bin and Location updated and the
// old location in an added "Previous Location" column. Card Order is left as is.
export function movedCardsRows(rows, header, col, plan, allCards) {
  const lower = header.map((h) => h.trim().toLowerCase());
  const colIdx = lower.indexOf('column');
  const rowIdx = lower.indexOf('row');
  // where each destination box sits, from any of its cards
  const place = new Map();
  for (const c of allCards) {
    if (place.has(c.box)) continue;
    const r = rows[c.row];
    place.set(c.box, { column: colIdx >= 0 ? r[colIdx] : '', row: rowIdx >= 0 ? r[rowIdx] : '' });
  }
  const out = [[...header, 'Previous Location']];
  for (const m of plan.moves) {
    const p = place.get(m.toBox) || { column: '', row: '' };
    for (const c of m.cards) {
      const r = [...rows[c.row]];
      while (r.length < header.length) r.push('');
      const oldLoc = col.location >= 0 ? r[col.location] : `${c.box} bin ${c.bin}`;
      r[col.box] = m.toBox;
      r[col.bin] = String(m.toBin);
      if (colIdx >= 0) r[colIdx] = p.column;
      if (rowIdx >= 0) r[rowIdx] = p.row;
      if (col.location >= 0) r[col.location] = `C${p.column}-R${p.row}-${m.toBox}-B${m.toBin}`;
      r.push(oldLoc);
      out.push(r);
    }
  }
  return out;
}
