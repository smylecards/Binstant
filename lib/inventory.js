// The whole inventory from Card Chaos, shaped like its CSV export so the
// consolidation planner (written for an uploaded CSV) works on live data.
import { rowsToCards, summarizeBoxes } from '../public/consolidate-plan.js';

export const HEADER = ['Card Name', 'Card #', 'Set Name', 'Condition', 'Printing', 'Language', 'Rarity', 'Listing Price',
  'Column', 'Row', 'Box', 'Bin', 'Max Size', 'Bin Capacity', 'Num Rows', 'Card Order', 'Location', 'Import Date',
  'TCGplayer ID', 'Cost ID', 'Acquisition Cost', 'Game'];

const str = (v) => (v == null ? '' : String(v));

// CSV rows (header first) from GET /boxes and the card export. Card Order runs
// across the whole inventory: box name, then bin, then entry order (card id).
export function recordsToRows(boxes, records) {
  const byName = new Map(boxes.map((b) => [b.box_name, b]));
  const sorted = records
    .filter((c) => c.box_name)
    .sort((a, b) => (a.box_name < b.box_name ? -1 : a.box_name > b.box_name ? 1 : 0) || a.bin_number - b.bin_number || a.id - b.id);
  const rows = [HEADER];
  rows.ids = [null]; // Card Chaos card id for each row
  sorted.forEach((c, i) => {
    rows.ids.push(c.id);
    const box = byName.get(c.box_name) || {};
    const col = box.box_column ?? 1;
    const row = box.box_row ?? 1;
    rows.push([
      str(c.card_name), str(c.card_number), str(c.set_name), str(c.condition), str(c.printing), str(c.language), '',
      str(c.listing_price), String(col), String(row), c.box_name, String(c.bin_number), str(box.max_size),
      str(box.bin_capacity), str(box.num_rows), String(i + 1), `C${col}-R${row}-${c.box_name}-B${c.bin_number}`,
      str(c.import_date), str(c.tcgplayer_id), str(c.cost_batch_id), '', 'Magic', // Card Chaos's CSV leaves cost blank
    ]);
  });
  return rows;
}

export function buildInventory(boxes, records) {
  const rows = recordsToRows(boxes, records);
  const { cards, header, col } = rowsToCards(rows);
  for (const c of cards) c.id = rows.ids[c.row];
  // settings to give a box when it's recreated in Card Chaos
  const boxInfo = Object.fromEntries(boxes.map((b) => [b.box_name, {
    maxSize: b.max_size, binCapacity: b.bin_capacity, numRows: b.num_rows, row: b.box_row, column: b.box_column, letterLabels: !!b.letter_bin_labels,
  }]));
  return { fetchedAt: new Date().toISOString(), rows, header, col, cards, boxes: summarizeBoxes(cards), boxInfo };
}
