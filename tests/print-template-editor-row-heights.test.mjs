import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const editor = readFileSync('src/components/print/PrintTemplateEditor.tsx', 'utf8');

test('print template editor only calculates row heights for table elements', () => {
  assert.match(
    editor,
    /const tableRowsMm = el\.type === 'table' \? tableRowHeightsMm\(el\) : null;/,
    'non-table elements must not enter strict table row-height validation'
  );
  assert.match(
    editor,
    /\{el\.type === 'table' && tableRowsMm && \(/,
    'table rendering must be guarded by the table-only row-height result'
  );
});
