import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ensureBlankRowImmediatelyBelow, ensureMinimumRowsAndTrailingBlank, insertBlankRowImmediatelyBelow } from '../src/lib/line-editor-rows';

type TestRow = { name: string; blank: boolean };
const blank = (index: number): TestRow => ({ name: `blank-${index}`, blank: true });
const line = (name: string): TestRow => ({ name, blank: false });

const salesEditor = readFileSync('src/components/modules/SalesOrderEditor.tsx', 'utf8');
const purchasesEditor = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');

test('editing the eighth filled row creates the expected ninth blank row', () => {
  const rows = Array.from({ length: 8 }, (_, index) => line(`item-${index + 1}`));
  const next = ensureBlankRowImmediatelyBelow(rows, 7, (row) => row.blank, blank);
  assert.equal(next.length, 9);
  assert.equal(next[8].blank, true);
});

test('loading eight document lines appends exactly one trailing blank row', () => {
  const rows = Array.from({ length: 8 }, (_, index) => line(`item-${index + 1}`));
  const next = ensureMinimumRowsAndTrailingBlank(rows, 8, (row) => row.blank, blank);
  assert.equal(next.length, 9);
  assert.equal(next[8].blank, true);
  const unchanged = ensureMinimumRowsAndTrailingBlank(next, 8, (row) => row.blank, blank);
  assert.equal(unchanged.length, 9);
});

test('does not add a duplicate when the following row is already blank', () => {
  const rows = [line('item-1'), blank(1), blank(2)];
  const next = ensureBlankRowImmediatelyBelow(rows, 0, (row) => row.blank, blank);
  assert.equal(next, rows);
  assert.equal(next.length, 3);
});

test('editing a filled middle row does not add an automatic blank row or move later items', () => {
  const rows = [line('item-1'), line('item-2'), line('item-3'), line('item-4')];
  const next = ensureBlankRowImmediatelyBelow(rows, 1, (row) => row.blank, blank);
  assert.equal(next, rows);
  assert.deepEqual(next.map((row) => row.name), ['item-1', 'item-2', 'item-3', 'item-4']);
});

test('Add row inserts directly below the focused third row', () => {
  const rows = [line('item-1'), line('item-2'), line('item-3'), line('item-4')];
  const next = insertBlankRowImmediatelyBelow(rows, 2, blank(3));
  assert.deepEqual(next.map((row) => row.name), ['item-1', 'item-2', 'item-3', 'blank-3', 'item-4']);
});

test('sales and purchase editors capture focused row identity and share insertion/blank logic', () => {
  for (const source of [salesEditor, purchasesEditor]) {
    assert.match(source, /ensureBlankRowImmediatelyBelow/);
    assert.match(source, /ensureMinimumRowsAndTrailingBlank/);
    assert.match(source, /insertBlankRowImmediatelyBelow/);
    assert.match(source, /onFocusCapture=\{\(\) => setFocusedRowKey\(row\.rowKey\)\}/);
    assert.match(source, /data-grid-row-key=\{row\.rowKey\}/);
  }
  assert.match(salesEditor, /ensureAtLeastEightRows/);
  assert.match(purchasesEditor, /ensureAtLeastSixRows/);
});
