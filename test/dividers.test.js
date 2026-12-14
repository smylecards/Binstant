import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDividers } from '../lib/dividers.js';

const card = (id, bin, name = `c${id}`) => ({ id, bin_number: bin, card_name: name });

test('divider N sits between the last-entered card of bin N-1 and the first-entered card of bin N', () => {
  // ids deliberately out of order in the input: ordering must come from id
  const cards = [card(3, 1), card(1, 1), card(2, 1), card(5, 2), card(4, 2), card(6, 3)];
  const d = buildDividers(cards, 3);
  assert.equal(d.length, 3);
  assert.equal(d[0].before, null); // divider 1: front of box
  assert.equal(d[0].after.card.id, 1);
  assert.equal(d[1].before.card.id, 3);
  assert.equal(d[1].after.card.id, 4);
  assert.equal(d[2].before.card.id, 5);
  assert.equal(d[2].after.card.id, 6);
  assert.ok(d.every((x) => !x.uncertain));
});

test('empty bins point at the nearest non-empty bins', () => {
  const d = buildDividers([card(1, 1), card(2, 4)], 5);
  assert.equal(d.length, 5);
  assert.equal(d[1].binEmpty, true);
  assert.equal(d[1].before.bin, 1);
  assert.equal(d[1].after.bin, 4);
  assert.equal(d[4].binEmpty, true);
  assert.equal(d[4].after, null); // nothing after the last empty bin
});

test('bins whose id ranges overlap are flagged as uncertain', () => {
  const d = buildDividers([card(1, 1), card(10, 2), card(5, 3), card(20, 4)], 4);
  assert.equal(d[2].uncertain, true); // between bins 2 and 3
  assert.equal(d[0].uncertain, false);
});

test('counts copies of the same card at the end and start of bins', () => {
  const c = (id, bin, sku) => ({ id, bin_number: bin, card_name: `card ${sku}`, tcgplayer_id: sku, condition: 'Near Mint', printing: 'Normal', language: 'English', quantity: 1 });
  const cards = [c(1, 1, 'A'), c(2, 1, 'B'), c(3, 1, 'B'), c(4, 1, 'B'), c(5, 2, 'B'), c(6, 2, 'B'), c(7, 2, 'C'), c(8, 3, 'D')];
  const d = buildDividers(cards, 3);
  assert.equal(d[0].after.copies, 1);
  assert.equal(d[1].before.copies, 3); // three B at the end of bin 1
  assert.equal(d[1].after.copies, 2); // two B at the start of bin 2
  assert.equal(d[1].sameCard, true);
  assert.equal(d[2].before.copies, 1);
  assert.equal(d[2].sameCard, false);
});

test('a different condition is not a copy', () => {
  const cards = [
    { id: 1, bin_number: 1, card_name: 'X', tcgplayer_id: '9', condition: 'Near Mint' },
    { id: 2, bin_number: 1, card_name: 'X', tcgplayer_id: '9', condition: 'Lightly Played' },
  ];
  assert.equal(buildDividers(cards, 1)[0].after.copies, 1);
});
