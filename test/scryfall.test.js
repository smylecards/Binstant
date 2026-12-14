import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, setNameCandidates } from '../lib/scryfall.js';

test('cleanName strips collector suffixes and token labels', () => {
  assert.equal(cleanName('Plains (0277)'), 'Plains');
  assert.equal(cleanName('Wall // Spider Double-Sided Token'), 'Wall // Spider');
  assert.equal(cleanName('Elemental (0016) // Gold Double-Sided Token'), 'Elemental // Gold');
  assert.equal(cleanName('Cat Token (008)'), 'Cat');
  assert.equal(cleanName('Inkling // Bird  Double-Sided Token'), 'Inkling // Bird');
});

test('set names map TCGplayer style to Scryfall style', () => {
  assert.ok(setNameCandidates('Commander: Tarkir: Dragonstorm').includes('Tarkir: Dragonstorm Commander'));
  assert.ok(setNameCandidates('Universes Beyond: Fallout').includes('Fallout'));
  assert.ok(setNameCandidates('Magic 2014 (M14)').includes('Magic 2014'));
  assert.deepEqual(setNameCandidates(null), []);
});
