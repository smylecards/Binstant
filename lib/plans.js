// Builds a consolidation walk-through (steps, summary, images, CSV) from the
// live inventory. The browser only displays it and marks steps done.
import zlib from 'node:zlib';
import { buildPlan, buildFreeSpacePlan, fullInventoryRows, packPlacements, movePlacements, toCSV } from '../public/consolidate-plan.js';
import { resolveImages, cardKey } from './scryfall.js';

export const PLAN_VERSION = 5;
// CSV_KIND marks plans whose CSV is the whole inventory (older plans' CSVs held only some cards)
export const CSV_KIND = 'full';

const slim = (c) => c && { name: c.name, set: c.set, number: c.number, condition: c.condition, printing: c.printing, language: c.language };
const imgKey = (c) => `${c.set}|${c.number}|${c.name}`;

function packSteps(plan) {
  const steps = [];
  for (const p of plan.pulls.filter((x) => !x.all)) {
    steps.push({
      id: `p${p.bin}`, kind: 'pull', bin: p.bin, all: false, count: p.count, binCount: p.binCount,
      stackFrom: p.stackFrom, stackTo: p.stackTo,
      top: { card: slim(p.staysLast), copies: 0, label: `Last card that stays in bin ${p.bin}` },
      bottom: { card: slim(p.firstCard), copies: p.firstCopies, label: p.count === 1 ? 'Card to take' : 'First card to take' },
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
  return { steps, summary };
}

function emptySteps(plan) {
  const steps = plan.moves.map((m) => ({
    id: `m${m.fromBox}#${m.from}`, kind: 'move', fromBox: m.fromBox, from: m.from, toBox: m.toBox, toBin: m.toBin, toHave: m.toHave, count: m.count,
    after: slim(m.after),
    top: { card: slim(m.firstCard), copies: m.firstCopies, label: `First card of ${m.fromBox} bin ${m.from}` },
    bottom: { card: slim(m.lastCard), copies: m.lastCopies, label: `Last card of ${m.fromBox} bin ${m.from}` },
  }));
  const summary = {
    box: 'free space', moved: plan.moved, stacksMoved: plan.stacksMoved, compacted: plan.compacted,
    emptied: plan.emptied, alreadyEmpty: plan.alreadyEmpty, keeper: plan.keeper, fullBoxes: plan.fullBoxes,
    boxesWithFreeBefore: plan.boxesWithFreeBefore, boxesWithFreeAfter: plan.boxesWithFreeAfter,
    freeBins: plan.freeBins, toBoxes: plan.toBoxes,
  };
  return { steps, summary };
}

// Images for every card the steps show, keyed like the browser looks them up.
async function stepImages(steps, resolve) {
  const cards = new Map();
  for (const s of steps) {
    for (const side of [s.top, s.bottom]) {
      const c = side?.card;
      if (c) cards.set(imgKey(c), { card_name: c.name, set_name: c.set || null, card_number: c.number || '' });
    }
  }
  const images = {};
  try {
    const found = await resolve([...cards.values()]);
    for (const [k, rec] of cards) images[k] = found.get(cardKey(rec))?.image || null;
  } catch (err) {
    console.warn('Image lookup failed; the page will retry:', err.message);
  }
  return images;
}

// Card counts per bin, for the boxes named.
function binCounts(cards, names) {
  const out = {};
  for (const n of names) out[n] = {};
  for (const c of cards) {
    const box = out[c.box];
    if (box) box[c.bin] = (box[c.bin] || 0) + 1;
  }
  return out;
}

// After the moves and the Card Chaos update, does the live data match? Compares
// card counts per bin in every box the plan touched.
export function checkPlan(saved, inv) {
  const names = Object.keys(saved.expected || {});
  const actual = binCounts(inv.cards, names);
  const boxes = names.map((name) => {
    const want = saved.expected[name];
    const have = actual[name];
    const bins = [...new Set([...Object.keys(want), ...Object.keys(have)])].map(Number).sort((a, b) => a - b);
    const diffs = bins.filter((n) => (want[n] || 0) !== (have[n] || 0)).map((n) => ({ bin: n, expected: want[n] || 0, actual: have[n] || 0 }));
    const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    return { name, ok: !diffs.length, expected: sum(want), actual: sum(have), diffs: diffs.slice(0, 3), moreDiffs: Math.max(diffs.length - 3, 0) };
  });
  const before = saved.cardChaos?.before?.total ?? null;
  return { at: new Date().toISOString(), source: inv.fetchedAt, ok: boxes.every((b) => b.ok), boxes, totalBefore: before, totalNow: inv.cards.length };
}

// Before deleting or importing: the CSV must hold exactly the cards Card Chaos
// has now, the same ones as when the plan was made. ids is what createPlan saved.
export function precheckPlan(saved, inv, ids) {
  const csvRows = saved.cardChaos?.importRows ?? 0;
  const now = new Map(inv.cards.map((c) => [c.id, c]));
  const planned = new Set();
  const missing = []; // planned, no longer there (sold or removed)
  for (const [id, name, set, box, bin] of ids.cards) {
    planned.add(id);
    if (!now.has(id)) missing.push({ box, bin, name, set });
  }
  const extra = []; // there now, not in the plan (added since)
  for (const c of inv.cards) if (!planned.has(c.id)) extra.push({ box: c.box, bin: c.bin, name: c.name, set: c.set || '' });
  // everything missing is from boxes meant to be deleted: they already were
  const toDelete = new Set((saved.cardChaos?.rebuild || []).map((b) => b.name));
  const alreadyDeleted = missing.length > 0 && !extra.length && missing.every((c) => toDelete.has(c.box));
  return {
    at: new Date().toISOString(),
    source: inv.fetchedAt,
    ok: !missing.length && !extra.length && csvRows === inv.cards.length,
    csvRows,
    liveTotal: inv.cards.length,
    alreadyDeleted,
    missingCount: missing.length,
    extraCount: extra.length,
    missing: missing.slice(0, 5),
    extra: extra.slice(0, 5),
  };
}

// mode 'pack' or 'empty'. Returns { saved, csvGz } where saved is the shared
// walk-through state and csvGz the gzipped CSV for Card Chaos.
export async function createPlan(inv, mode, box, { resolve = resolveImages } = {}) {
  let built;
  let rows;
  let rebuild; // boxes to delete and recreate empty in Card Chaos: [{ name, stays, movesIn }]
  let expected; // card counts per bin afterwards, for every box the plan touches
  if (mode === 'empty') {
    const plan = buildFreeSpacePlan(inv.cards);
    built = emptySteps(plan);
    rows = fullInventoryRows(inv.rows, inv.header, inv.col, inv.cards, movePlacements(plan));
    // the import replaces every box in the file; boxes left with no cards
    // aren't in it, so those are deleted and recreated empty by hand
    rebuild = plan.rebuilt.filter((b) => b.stays + b.movesIn === 0);
    const touched = [...new Set(plan.moves.flatMap((m) => [m.fromBox, m.toBox]))];
    expected = binCounts(inv.cards, touched);
    for (const m of plan.moves) {
      const from = expected[m.fromBox];
      from[m.from] -= m.count;
      if (!from[m.from]) delete from[m.from];
      expected[m.toBox][m.toBin] = (expected[m.toBox][m.toBin] || 0) + m.count;
    }
  } else {
    const plan = buildPlan(inv.cards, box);
    built = packSteps(plan);
    rows = fullInventoryRows(inv.rows, inv.header, inv.col, inv.cards, packPlacements(plan));
    rebuild = [];
    expected = { [plan.box]: {} };
    for (const e of plan.finalOrder) expected[plan.box][e.bin] = (expected[plan.box][e.bin] || 0) + 1;
  }
  const day = new Date().toISOString().slice(0, 10);
  const hasCsv = mode === 'empty' ? built.summary.moved > 0 : built.summary.stackSize > 0;
  const saved = {
    version: PLAN_VERSION,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    mode: mode === 'empty' ? 'empty' : 'pack',
    plan: built.summary,
    steps: built.steps,
    images: await stepImages(built.steps, resolve),
    done: [],
    index: 0,
    source: inv.fetchedAt,
    csvKind: hasCsv ? CSV_KIND : null,
    csvName: hasCsv ? (mode === 'empty' ? `Inventory after free space moves ${day}.csv` : `Inventory after packing ${box} ${day}.csv`) : null,
    // the Card Chaos update after the moves: download, delete + recreate, import, check
    cardChaos: hasCsv ? {
      rebuild: rebuild.map((b) => ({ ...b, settings: inv.boxInfo?.[b.name] || null })),
      importRows: rows.length - 1,
    } : null,
    expected: hasCsv ? expected : null,
    cc: {}, // checklist ticks
    check: null, // last checkPlan result
  };
  const csvGz = hasCsv ? zlib.gzipSync('\ufeff' + toCSV(rows)) : null;
  // every card as it was when planned, to confirm nothing changed before importing
  let idsGz = null;
  if (hasCsv) {
    const cards = inv.cards.map((c) => [c.id, c.name, c.set || '', c.box, c.bin]);
    idsGz = zlib.gzipSync(JSON.stringify({ plan: saved.id, cards }));
    saved.cardChaos.before = { total: inv.cards.length };
  }
  return { saved, csvGz, idsGz };
}
