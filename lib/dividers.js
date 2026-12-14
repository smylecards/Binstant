// Works out, for each numbered divider, which two cards it sits between.
//
// Physical model: cards sit in each bin in the order they were entered into
// Card Chaos (ascending card id). Divider N marks the start of bin N, so it
// goes after the last card of bin N-1 and before the first card of bin N.
// Divider 1 sits at the front of the box. Empty bins have no cards, so their
// divider sits right next to the following divider; the cards shown are the
// nearest non-empty bins on each side.

export function buildDividers(cards, binCount) {
  const byBin = new Map();
  for (const c of cards) {
    const n = Number(c.bin_number);
    if (!Number.isFinite(n)) continue;
    if (!byBin.has(n)) byBin.set(n, []);
    byBin.get(n).push(c);
  }
  for (const list of byBin.values()) list.sort((a, b) => a.id - b.id);

  const maxBin = Math.max(binCount || 0, ...byBin.keys(), 0);
  const first = (n) => byBin.get(n)?.[0] ?? null;
  const last = (n) => {
    const l = byBin.get(n);
    return l && l.length ? l[l.length - 1] : null;
  };

  // A bin whose id range overlaps a neighbour's was probably refilled later
  // (e.g. during a consolidation), so entry order is a weaker guide there.
  const range = (n) => {
    const l = byBin.get(n);
    return l && l.length ? [l[0].id, l[l.length - 1].id] : null;
  };
  const outOfSequence = new Set();
  let prev = null;
  for (let n = 1; n <= maxBin; n++) {
    const r = range(n);
    if (!r) continue;
    if (prev && prev.r[1] > r[0]) {
      outOfSequence.add(prev.n);
      outOfSequence.add(n);
    }
    prev = { n, r };
  }

  const dividers = [];
  for (let n = 1; n <= maxBin; n++) {
    let b = n - 1;
    while (b >= 1 && !byBin.get(b)?.length) b--;
    let a = n;
    while (a <= maxBin && !byBin.get(a)?.length) a++;
    const emptyBefore = [];
    for (let i = b + 1; i < n; i++) emptyBefore.push(i);
    dividers.push({
      number: n,
      before: b >= 1 ? { bin: b, position: 'last', count: byBin.get(b).length, card: last(b) } : null,
      after: a <= maxBin ? { bin: a, position: 'first', count: byBin.get(a).length, card: first(a) } : null,
      binEmpty: !byBin.get(n)?.length,
      emptyBefore, // bins between the previous card and this divider that are empty
      uncertain: outOfSequence.has(b) || outOfSequence.has(n),
    });
  }
  return dividers;
}
