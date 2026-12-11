import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createA4SalesLayout,
  DEFAULT_TABLE_COLUMNS,
  ensureA4SalesTableColumns,
  ensureAllTableColumns,
  type TableColumnConfig,
} from '../src/lib/print-template';

const LEGACY_A4_SALES_COLUMNS: TableColumnConfig[] = [
  { key: 'lineNo', label: '序号', widthMm: 12, visible: true, align: 'center' },
  { key: 'productName', label: '商品名称', widthMm: 54, visible: true, align: 'left' },
  { key: 'spec', label: '规格', widthMm: 24, visible: true, align: 'left' },
  { key: 'unit', label: '单位', widthMm: 14, visible: true, align: 'center' },
  { key: 'qty', label: '数量', widthMm: 16, visible: true, align: 'right' },
  { key: 'unitPrice', label: '单价', widthMm: 20, visible: true, align: 'right' },
  { key: 'amount', label: '金额', widthMm: 24, visible: true, align: 'right' },
  { key: 'remark', label: '备注', widthMm: 22, visible: true, align: 'left' },
];

test('A4 sales builtin exposes every standard column while retaining its original visible layout', () => {
  const table = createA4SalesLayout().elements.find((element) => element.type === 'table');
  assert.ok(table?.columns);
  assert.deepEqual(table.columns.map((column) => column.key), DEFAULT_TABLE_COLUMNS.map((column) => column.key));
  assert.deepEqual(table.columns.filter((column) => column.visible), LEGACY_A4_SALES_COLUMNS);
  assert.equal(table.columns.filter((column) => !column.visible).length, DEFAULT_TABLE_COLUMNS.length - LEGACY_A4_SALES_COLUMNS.length);
});

test('A4 sales editor compatibility adds missing standard options without changing saved columns', () => {
  const actual = ensureA4SalesTableColumns(LEGACY_A4_SALES_COLUMNS);
  assert.deepEqual(actual.slice(0, LEGACY_A4_SALES_COLUMNS.length), LEGACY_A4_SALES_COLUMNS);
  assert.deepEqual(
    actual.slice(LEGACY_A4_SALES_COLUMNS.length),
    DEFAULT_TABLE_COLUMNS.filter((column) => !LEGACY_A4_SALES_COLUMNS.some((existing) => existing.key === column.key))
      .map((column) => ({ ...column, visible: false })),
  );
  assert.equal(actual.length, DEFAULT_TABLE_COLUMNS.length);
  assert.deepEqual(ensureAllTableColumns(LEGACY_A4_SALES_COLUMNS), LEGACY_A4_SALES_COLUMNS);
});

test('A4 sales compatibility retains custom attributes and treats empty columns as defaults', () => {
  const actual = ensureA4SalesTableColumns(LEGACY_A4_SALES_COLUMNS, [{ id: 'batch', name: '批次' }]);
  assert.deepEqual(actual.at(-1), { key: 'custom_batch', label: '批次', widthMm: 20, visible: false, align: 'left' });
  assert.deepEqual(ensureA4SalesTableColumns(), DEFAULT_TABLE_COLUMNS);
  assert.deepEqual(ensureA4SalesTableColumns([]), DEFAULT_TABLE_COLUMNS);
});
