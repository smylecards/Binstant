import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, rowsToCards, buildPlan, summarizeBoxes } from '../public/consolidate-plan.js';

// counts[i] = cards in bin i+1; Card Order runs through bins in order
function boxOf(counts, capacity = 5, name = 'E 5001') {
  const cards = [];
  let order = 1;
  counts.forEach((k, i) => {
    for (let j = 0; j < k; j++) cards.push({ row: order, name: `card${order}`, set: 'S', number: String(order), box: name, bin: i + 1, order: order++, capacity, sku: String(order) });
  });
  return cards;
}

test('pulls back bins into one ordered stack and backfills from bin 1 upward', () => {
  // 17 cards, bins of 5 -> keep 4 bins (5,5,5,2)
  const cards = boxOf([3, 5, 4, 1, 2, 2]);
  const plan = buildPlan(cards, 'E 5001');
  assert.equal(plan.keep, 4);
  assert.equal(plan.lastBinTarget, 2);
  assert.equal(plan.stackSize, 4); // bins 5 and 6
  assert.deepEqual(plan.pulls.map((p) => [p.bin, p.all, p.count, p.stackFrom, p.stackTo]), [[5, true, 2, 1, 2], [6, true, 2, 3, 4]]);
  assert.deepEqual(plan.fills.map((f) => [f.bin, f.count, f.stackFrom, f.stackTo]), [[1, 2, 1, 2], [3, 1, 3, 3], [4, 1, 4, 4]]);
  // bin 1 gets the first two cards of bin 5, in order
  assert.deepEqual(plan.fills[0].cards.map((c) => c.order), [14, 15]);
  assert.equal(plan.fills[0].afterCard.order, 3);
  assert.equal(plan.fills[0].nextBin, 3);
  assert.equal(plan.fills[0].nextCard.order, 16);
  assert.deepEqual(plan.fullAlready, [2]);
});

test('a kept bin over its target gives up its back cards first', () => {
  // 11 cards, bins of 5 -> keep 3 (5,5,1); bin 3 has 4 so 3 come off its back
  const cards = boxOf([2, 5, 4]);
  const plan = buildPlan(cards, 'E 5001');
  assert.equal(plan.keep, 3);
  assert.deepEqual(plan.pulls.map((p) => [p.bin, p.all, p.count]), [[3, false, 3]]);
  assert.equal(plan.pulls[0].staysLast.order, 8);
  assert.deepEqual(plan.fills.map((f) => [f.bin, f.count]), [[1, 3]]);
});

test('every kept bin ends at its target and nothing is lost', () => {
  const counts = Array.from({ length: 125 }, (_, i) => (i * 37) % 51);
  const cards = boxOf(counts, 50);
  const plan = buildPlan(cards, 'E 5001');
  const final = new Map();
  for (const c of cards) final.set(c.bin, (final.get(c.bin) || 0) + 1);
  for (const p of plan.pulls) final.set(p.bin, (final.get(p.bin) || 0) - p.count);
  for (const f of plan.fills) final.set(f.bin, (final.get(f.bin) || 0) + f.count);
  for (let n = 1; n <= 125; n++) {
    const want = n < plan.keep ? 50 : n === plan.keep ? plan.lastBinTarget : 0;
    assert.equal(final.get(n) || 0, want, `bin ${n}`);
  }
});

test('copies at a split point are counted on both sides', () => {
  const cards = boxOf([4, 5, 0, 3], 5);
  for (const c of cards.filter((c) => c.bin === 4)) { c.sku = 'X'; c.name = 'Island'; }
  const plan = buildPlan(cards, 'E 5001');
  // stack = 3 Islands; bin 1 takes 1, bin 3 takes 2
  assert.equal(plan.fills[0].sameCard, true);
  assert.equal(plan.fills[0].lastCopies, 1);
  assert.equal(plan.fills[0].nextCopies, 2);
});

test('reads the Card Chaos CSV export format', () => {
  const csv = '\ufeffCard Name,Card #,Set Name,Condition,Printing,Language,Box,Bin,Card Order,Bin Capacity,Max Size,TCGplayer ID\r\n' +
    '"Wall // Spider Double-Sided Token","7 // 25","Commander: Tarkir: Dragonstorm",Near Mint,Normal,English,E 5001,1,2,50,6250,123\r\n' +
    '"Say ""Hi""",1,Foundations,Near Mint,Foil,English,E 5001,1,1,50,6250,456\r\n';
  const { cards, missing } = rowsToCards(parseCSV(csv));
  assert.deepEqual(missing, []);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].name, 'Wall // Spider Double-Sided Token');
  assert.equal(cards[1].name, 'Say "Hi"');
  assert.equal(cards[0].order, 2);
  const [box] = summarizeBoxes(cards);
  assert.equal(box.binCount, 125);
  assert.equal(box.keep, 1);
  assert.equal(buildPlan(cards, 'E 5001').fills.length, 0);
});

test('reports missing columns', () => {
  assert.deepEqual(rowsToCards(parseCSV('Foo,Bar\n1,2\n')).missing, ['name', 'box', 'bin']);
});

test('updated CSV moves cards to their new bins and keeps other columns', async () => {
  const { adjustedBoxRows, toCSV } = await import('../public/consolidate-plan.js');
  const csv = 'Card Name,Column,Row,Box,Bin,Card Order,Location,Bin Capacity\n' +
    'a,1,1,E,1,10,C1-R1-E-B1,2\n' +
    'b,1,1,E,2,11,C1-R1-E-B2,2\n' +
    'c,1,1,E,3,12,C1-R1-E-B3,2\n' +
    'x,1,1,F,1,13,C1-R1-F-B1,2\n';
  const rows = parseCSV(csv);
  const { cards, header, col } = rowsToCards(rows);
  const plan = buildPlan(cards, 'E');
  // 3 cards, bins of 2 -> bin 1 keeps a and gets c from bin 3; bin 2 keeps b
  const out = adjustedBoxRows(rows, header, col, plan);
  assert.deepEqual(out[0].slice(-1), ['Previous Location']);
  assert.deepEqual(out.slice(1).map((r) => [r[0], r[4], r[5], r[6], r[8]]), [
    ['a', '1', '10', 'C1-R1-E-B1', ''],
    ['c', '1', '11', 'C1-R1-E-B1', 'C1-R1-E-B3'],
    ['b', '2', '12', 'C1-R1-E-B2', ''],
  ]);
  assert.match(toCSV([['a,b', 'q"q']]), /^"a,b","q""q"\r\n$/);
});

const mkBox = (box, counts, cap = 5) => {
  const out = [];
  counts.forEach((k, i) => { for (let j = 0; j < k; j++) out.push({ name: `${box}${i}-${j}`, box, bin: i + 1, order: j, capacity: cap, maxSize: cap * counts.length }); });
  return out;
};

test('free space plan empties the least full boxes and leaves free bins in one box', async () => {
  const { buildFreeSpacePlan } = await import('../public/consolidate-plan.js');
  // 4 boxes of 4 bins. Bins in use: A 3, B 3, C 2, D 1 -> 7 free bins in 4 boxes.
  const cards = [...mkBox('A', [5, 0, 5, 5]), ...mkBox('B', [5, 5, 0, 5]), ...mkBox('C', [5, 0, 0, 5]), ...mkBox('D', [0, 3, 0, 0])];
  cards.forEach((c, k) => (c.row = k + 1));
  const plan = buildFreeSpacePlan(cards);
  // D's stack fills A's gap, C's back stack fills B's gap, and C keeps its
  // bin 1 with the free bins 2-4 together at the back
  assert.deepEqual(plan.moves.map((m) => [m.fromBox, m.from, m.toBox, m.toBin]), [
    ['D', 2, 'A', 2],
    ['C', 4, 'B', 3],
  ]);
  assert.deepEqual(plan.emptied.map((b) => b.name), ['D']);
  assert.deepEqual(plan.keeper, { name: 'C', freeBins: 3, from: 2, to: 4, contiguous: true });
  assert.equal(plan.fullBoxes, 2);
  assert.equal(plan.boxesWithFreeBefore, 4);
  assert.equal(plan.boxesWithFreeAfter, 2);
  assert.equal(plan.moves[0].count, 3);
});

test('free space plan can empty several boxes and closes gaps in the one left', async () => {
  const { buildFreeSpacePlan } = await import('../public/consolidate-plan.js');
  // A full but for 1 gap, B has gaps at 1 and 3, C and D nearly empty
  const cards = [...mkBox('A', [5, 5, 0, 5]), ...mkBox('B', [0, 5, 0, 5]), ...mkBox('C', [2, 0, 0, 0]), ...mkBox('D', [0, 0, 0, 4])];
  cards.forEach((c, k) => (c.row = k + 1));
  const plan = buildFreeSpacePlan(cards);
  assert.deepEqual(plan.emptied.map((b) => b.name).sort(), ['C', 'D']);
  // 9 free bins: C and D empty (8), and B keeps the last one. D's stack fills
  // B's bin 1, then B's bin 4 moves into its gap at bin 3, so bin 4 is free
  assert.equal(plan.keeper.name, 'B');
  assert.deepEqual(plan.keeper, { name: 'B', freeBins: 1, from: 4, to: 4, contiguous: true });
  assert.equal(plan.compacted, 1);
  const last = plan.moves.at(-1);
  assert.deepEqual([last.fromBox, last.from, last.toBox, last.toBin], ['B', 4, 'B', 3]);
  // no bin receives two stacks, and none goes into a bin still holding cards
  const used = new Set(cards.map((c) => `${c.box}|${c.bin}`));
  const seen = new Set();
  for (const m of plan.moves) {
    const k = `${m.toBox}|${m.toBin}`;
    assert.ok(!seen.has(k));
    seen.add(k);
    used.delete(`${m.fromBox}|${m.from}`);
    assert.ok(!used.has(k));
    used.add(k);
  }
});

test('moved-cards CSV rewrites box, bin and location', async () => {
  const { buildFreeSpacePlan, movedCardsRows } = await import('../public/consolidate-plan.js');
  const csv = 'Card Name,Column,Row,Box,Bin,Card Order,Location,Bin Capacity,Max Size\n' +
    'a,1,1,S,1,1,C1-R1-S-B1,2,4\n' +
    'b,2,3,T,1,2,C2-R3-T-B1,2,4\n';
  const rows = parseCSV(csv);
  const { cards, header, col } = rowsToCards(rows);
  const plan = buildFreeSpacePlan(cards);
  const out = movedCardsRows(rows, header, col, plan, cards);
  // two one-card boxes: T (later by name) empties into S's free bin 2
  assert.deepEqual(out[1], ['b', '1', '1', 'S', '2', '2', 'C1-R1-S-B2', '2', '4', 'C2-R3-T-B1']);
});
