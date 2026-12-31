// Builds a consolidation walk-through (steps, summary, images, CSV) from the
// live inventory. The browser only displays it and marks steps done.
import zlib from 'node:zlib';
import { buildPlan, adjustedBoxRows, buildFreeSpacePlan, movedCardsRows, toCSV } from '../public/consolidate-plan.js';
import { resolveImages, cardKey } from './scryfall.js';

export const PLAN_VERSION = 3;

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

// mode 'pack' or 'empty'. Returns { saved, csvGz } where saved is the shared
// walk-through state and csvGz the gzipped CSV for Card Chaos.
export async function createPlan(inv, mode, box, { resolve = resolveImages } = {}) {
  let built;
  let rows;
  if (mode === 'empty') {
    const plan = buildFreeSpacePlan(inv.cards);
    built = emptySteps(plan);
    rows = movedCardsRows(inv.rows, inv.header, inv.col, plan, inv.cards);
  } else {
    const plan = buildPlan(inv.cards, box);
    built = packSteps(plan);
    rows = adjustedBoxRows(inv.rows, inv.header, inv.col, plan);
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
    csvName: hasCsv ? (mode === 'empty' ? `Free space moves ${day}.csv` : `${box} consolidated ${day}.csv`) : null,
  };
  const csvGz = hasCsv ? zlib.gzipSync('\ufeff' + toCSV(rows)) : null;
  return { saved, csvGz };
}
