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
      const stacks = b.bins.size;
      const slots = Math.max(binCount, usedBins);
      return { name: b.name, count: b.count, capacity, binCount, usedBins, keep, freed: Math.max(usedBins - keep, 0), notFull, stacks, freeBins: slots - stacks };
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

// Gather the free bins into as few boxes as possible, moving whole bin stacks
// (never splitting one) into empty bins. Boxes are ranked by bins in use: the
// fullest get their empty bins filled, the emptiest are emptied, as many as
// there's room for. The one box where the two meet keeps all the remaining free
// bins, and its back bins move into its own gaps so they end up at the end.
export function buildFreeSpacePlan(allCards) {
  const boxes = [...boxLayouts(allCards).values()].map((b) => {
    const stacks = [...b.bins.entries()]
      .filter(([, l]) => l.length)
      .map(([bin, cards]) => ({ bin, cards }))
      .sort((x, y) => x.bin - y.bin);
    const empty = [];
    for (let n = 1; n <= b.binCount; n++) if (!b.bins.get(n)?.length) empty.push(n);
    return { name: b.name, slots: b.binCount, stacks, empty, startStacks: stacks.length, startEmpty: empty.length, count: b.count };
  });
  if (!boxes.length) throw new Error('No cards found.');
  const byName = (x, y) => x.name.localeCompare(y.name, undefined, { numeric: true });
  const order = [...boxes].sort((x, y) => y.stacks.length - x.stacks.length || y.count - x.count || byName(x, y));

  // pair the emptiest box's stacks with the fullest boxes' empty bins
  const taken = new Map(); // source box -> [{ stack, slot }]
  let lo = 0;
  let hi = order.length - 1;
  while (lo < hi) {
    const src = order[hi];
    const dst = order[lo];
    if (!src.stacks.length) { hi--; continue; }
    if (!dst.empty.length) { lo++; continue; }
    const stack = src.stacks.pop(); // from the back, so a box left part full keeps its front
    src.empty.push(stack.bin);
    const slot = { box: dst.name, bin: dst.empty.shift() };
    dst.stacks.push({ bin: slot.bin, cards: stack.cards }); // counts if this box ends up keeping the free bins
    if (!taken.has(src.name)) taken.set(src.name, []);
    taken.get(src.name).push({ stack, slot });
  }
  const keeper = order[lo]; // the one box left with free bins (if any)

  // walk order: emptiest source first, its bins front to back, into the
  // destination bins in the order they were handed out
  const moves = [];
  for (const k of [...taken.keys()]) {
    const pairs = taken.get(k);
    const stacks = pairs.map((p) => p.stack).sort((x, y) => x.bin - y.bin);
    pairs.forEach((p, n) => moves.push({ fromBox: k, from: stacks[n].bin, cards: stacks[n].cards, toBox: p.slot.box, toBin: p.slot.bin, toHave: 0, after: null }));
  }
  // tidy the keeper: its back stacks fill its own gaps, front to back
  let compacted = 0;
  if (keeper) {
    const holes = keeper.empty.slice().sort((x, y) => x - y);
    keeper.stacks.sort((x, y) => x.bin - y.bin);
    while (holes.length && keeper.stacks.length && holes[0] < keeper.stacks[keeper.stacks.length - 1].bin) {
      const hole = holes.shift();
      const stack = keeper.stacks.pop();
      moves.push({ fromBox: keeper.name, from: stack.bin, cards: stack.cards, toBox: keeper.name, toBin: hole, toHave: 0, after: null });
      keeper.stacks.push({ bin: hole, cards: stack.cards });
      keeper.stacks.sort((x, y) => x.bin - y.bin);
      holes.push(stack.bin);
      holes.sort((x, y) => x - y);
      compacted++;
    }
    keeper.empty = holes;
  }
  for (const m of moves) {
    m.count = m.cards.length;
    m.firstCard = m.cards[0];
    m.lastCard = m.cards[m.cards.length - 1];
    m.firstCopies = runCopies(m.cards, false);
    m.lastCopies = runCopies(m.cards, true);
  }

  const emptied = order.slice(lo + 1).filter((b) => b.startStacks > 0).map((b) => ({ name: b.name, stacks: b.startStacks, cards: b.count }));
  const alreadyEmpty = order.slice(lo + 1).filter((b) => b.startStacks === 0).map((b) => b.name);
  const keeperFree = keeper ? keeper.slots - keeper.stacks.length : 0;
  const lastUsed = keeper?.stacks.length ? keeper.stacks[keeper.stacks.length - 1].bin : 0;
  const crossBox = moves.filter((m) => m.fromBox !== m.toBox);
  // Boxes that any bin leaves: in Card Chaos these are deleted and recreated
  // empty, then the CSV puts back what stays in them (and what moved in).
  const original = new Map(boxes.map((b) => [b.name, b]));
  const rebuilt = [...new Set(moves.map((m) => m.fromBox))].map((name) => {
    const out = crossBox.filter((m) => m.fromBox === name).reduce((n, m) => n + m.count, 0);
    const into = crossBox.filter((m) => m.toBox === name).reduce((n, m) => n + m.count, 0);
    return { name, stays: original.get(name).count - out, movesIn: into };
  });
  const toBoxes = [...new Set(crossBox.map((m) => m.toBox))].map((name) => {
    const list = crossBox.filter((m) => m.toBox === name);
    return { name, stacks: list.length, cards: list.reduce((n, m) => n + m.count, 0) };
  });
  return {
    mode: 'empty',
    moves,
    moved: moves.reduce((n, m) => n + m.count, 0),
    stacksMoved: moves.length,
    compacted,
    emptied,
    alreadyEmpty,
    keeper: keeper && keeperFree > 0 ? { name: keeper.name, freeBins: keeperFree, from: lastUsed + 1, to: keeper.slots, contiguous: keeper.empty.every((n) => n > lastUsed) } : null,
    fullBoxes: order.slice(0, lo).length + (keeper && keeperFree === 0 ? 1 : 0),
    boxesWithFreeBefore: boxes.filter((b) => b.startEmpty > 0).length,
    boxesWithFreeAfter: emptied.length + alreadyEmpty.length + (keeper && keeperFree > 0 ? 1 : 0),
    freeBins: boxes.reduce((n, b) => n + b.startEmpty, 0),
    toBoxes,
    rebuilt,
  };
}

// The CSV to import after the moves: a row for every card that moved, at its
// new Box, Bin and Location, plus every card that stays in a box being
// recreated (plan.rebuilt), so those boxes come back complete. Each card once,
// in box, bin and stack order, with an added "Previous Location" column.
// Card Order is left as it is.
export function movedCardsRows(rows, header, col, plan, allCards) {
  const lower = header.map((h) => h.trim().toLowerCase());
  const colIdx = lower.indexOf('column');
  const rowIdx = lower.indexOf('row');
  // where each box sits, from any of its cards
  const place = new Map();
  for (const c of allCards) {
    if (place.has(c.box)) continue;
    const r = rows[c.row];
    place.set(c.box, { column: colIdx >= 0 ? r[colIdx] : '', row: rowIdx >= 0 ? r[rowIdx] : '' });
  }
  const final = new Map(); // card -> { box, bin, seq }
  let seq = 0;
  for (const m of plan.moves) for (const c of m.cards) final.set(c, { box: m.toBox, bin: m.toBin, seq: seq++ });
  const rebuilt = new Set((plan.rebuilt || []).map((b) => b.name));
  const order = (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.row - b.row;
  for (const c of [...allCards].filter((c) => rebuilt.has(c.box) && !final.has(c)).sort(order)) {
    final.set(c, { box: c.box, bin: c.bin, seq: -1, stays: true });
  }
  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  const entries = [...final.entries()].sort(([ca, a], [cb, b]) =>
    byName(a.box, b.box) || a.bin - b.bin || (a.stays === b.stays ? 0 : a.stays ? -1 : 1) || (a.stays ? order(ca, cb) : a.seq - b.seq));
  const out = [[...header, 'Previous Location']];
  for (const [c, f] of entries) {
    const p = place.get(f.box) || { column: '', row: '' };
    const r = [...rows[c.row]];
    while (r.length < header.length) r.push('');
    const oldLoc = col.location >= 0 ? r[col.location] : `${c.box} bin ${c.bin}`;
    if (!f.stays) {
      r[col.box] = f.box;
      r[col.bin] = String(f.bin);
      if (colIdx >= 0) r[colIdx] = p.column;
      if (rowIdx >= 0) r[rowIdx] = p.row;
      if (col.location >= 0) r[col.location] = `C${p.column}-R${p.row}-${f.box}-B${f.bin}`;
    }
    r.push(oldLoc);
    out.push(r);
  }
  return out;
}

// The whole inventory as it will be after a plan, for a bulk import that
// replaces every box in the file: every card once, moved cards at their new
// Box, Bin, Column, Row and Location, in box, bin and stack order. Card Order
// is renumbered 1..N in that order, the way Card Chaos numbers its export. An
// added "Previous Location" column is filled in for cards that moved.
// placements: Map(card -> { box, bin, rank }) for cards whose place or order changes.
export function fullInventoryRows(rows, header, col, allCards, placements) {
  const lower = header.map((h) => h.trim().toLowerCase());
  const colIdx = lower.indexOf('column');
  const rowIdx = lower.indexOf('row');
  const place = new Map(); // where each box sits, from any of its cards
  for (const c of allCards) {
    if (place.has(c.box)) continue;
    const r = rows[c.row];
    place.set(c.box, { column: colIdx >= 0 ? r[colIdx] : '', row: rowIdx >= 0 ? r[rowIdx] : '' });
  }
  const entries = allCards.map((c) => {
    const p = placements.get(c);
    const box = p ? p.box : c.box;
    const bin = p ? p.bin : c.bin;
    return { c, box, bin, rank: p ? p.rank : c.order ?? c.row, moved: !!p && (box !== c.box || bin !== c.bin) };
  });
  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  entries.sort((a, b) => byName(a.box, b.box) || a.bin - b.bin || a.rank - b.rank || a.c.row - b.c.row);
  const out = [[...header, 'Previous Location']];
  entries.forEach((e, i) => {
    const r = [...rows[e.c.row]];
    while (r.length < header.length) r.push('');
    const oldLoc = col.location >= 0 ? r[col.location] : `${e.c.box} bin ${e.c.bin}`;
    if (col.order >= 0) r[col.order] = String(i + 1);
    if (e.moved) {
      const p = place.get(e.box) || { column: '', row: '' };
      r[col.box] = e.box;
      r[col.bin] = String(e.bin);
      if (colIdx >= 0) r[colIdx] = p.column;
      if (rowIdx >= 0) r[rowIdx] = p.row;
      if (col.location >= 0) r[col.location] = `C${p.column}-R${p.row}-${e.box}-B${e.bin}`;
    }
    r.push(e.moved ? oldLoc : '');
    out.push(r);
  });
  return out;
}

// Placements for fullInventoryRows from a packed box (buildPlan) ...
export function packPlacements(plan) {
  const m = new Map();
  plan.finalOrder.forEach((e, i) => m.set(e.card, { box: plan.box, bin: e.bin, rank: i }));
  return m;
}
// ... and from bin moves (buildFreeSpacePlan). A moved stack always lands in
// an empty bin, so its own order is all that matters there.
export function movePlacements(plan) {
  const m = new Map();
  let seq = 0;
  for (const mv of plan.moves) for (const c of mv.cards) m.set(c, { box: mv.toBox, bin: mv.toBin, rank: seq++ });
  return m;
}
