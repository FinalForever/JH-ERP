import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  describeNumberBounds, editorNumberKeyAction, formatEditorNumber, isNumberDraftDirty, parseNumberDraft, sanitizeNumberDraft,
} from '../src/lib/editor-number-input';

const read = (p: string) => readFileSync(p, 'utf8');

test('v2.1.17 草稿解析：只在确认时校验、取整与夹取', () => {
  assert.deepEqual(parseNumberDraft('12', { min: 4.5, max: 60 }), { ok: true, value: 12, clamped: false });
  assert.deepEqual(parseNumberDraft('1', { min: 4.5, max: 60 }), { ok: true, value: 4.5, clamped: true });
  assert.deepEqual(parseNumberDraft('99', { min: 4.5, max: 60 }), { ok: true, value: 60, clamped: true });
  assert.deepEqual(parseNumberDraft('6.257', { min: 0 }), { ok: true, value: 6.26, clamped: true });
  assert.deepEqual(parseNumberDraft('7.9', { integer: true, min: 1, max: 40 }), { ok: true, value: 8, clamped: true });
  assert.deepEqual(parseNumberDraft('.5'), { ok: true, value: 0.5, clamped: false });
  assert.deepEqual(parseNumberDraft('１２。５'), { ok: true, value: 12.5, clamped: false });
  assert.equal(parseNumberDraft('').ok, false);
  assert.equal(parseNumberDraft('-').ok, false);
  const bad = parseNumberDraft('1.2.3');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error, '不是有效数字');
});

test('v2.1.17 草稿状态：显示文本、是否未确认、范围文字、按键', () => {
  assert.equal(formatEditorNumber(4.5), '4.5');
  assert.equal(formatEditorNumber(24), '24');
  assert.equal(formatEditorNumber(0.1 + 0.2), '0.3');
  assert.equal(formatEditorNumber(6, { integer: true }), '6');
  assert.equal(isNumberDraftDirty(null, 6), false);
  assert.equal(isNumberDraftDirty('6', 6), false);
  assert.equal(isNumberDraftDirty(' 6 ', 6), false);
  assert.equal(isNumberDraftDirty('1', 6), true);
  assert.equal(isNumberDraftDirty('', 6), true);
  assert.equal(describeNumberBounds({ min: 4.5, max: 60 }), '4.5–60');
  assert.equal(describeNumberBounds({ min: 0 }), '≥ 0');
  assert.equal(describeNumberBounds({}), '');
  assert.equal(sanitizeNumberDraft('12mm'), '12');
  assert.equal(editorNumberKeyAction('Enter'), 'commit');
  assert.equal(editorNumberKeyAction('Escape'), 'revert');
  assert.equal(editorNumberKeyAction('a'), null);
});

test('v2.1.17 组件：无原生上下箭头、✓ 确认、Enter/Esc、失焦保留草稿并标记未确认', () => {
  const comp = read('src/components/print/EditorNumberInput.tsx');
  assert.match(comp, /type="text"/);
  assert.match(comp, /inputMode="decimal"/);
  assert.doesNotMatch(comp, /type="number"/);
  assert.match(comp, /✓/);
  assert.match(comp, /未确认/);
  assert.match(comp, /data-unconfirmed/);
  assert.match(comp, /editorNumberKeyAction\(e\.key\)/);
  // onChange 只写草稿，不调用 onCommit
  const onChange = comp.slice(comp.indexOf('onChange={(e)'), comp.indexOf('onKeyDown'));
  assert.doesNotMatch(onChange, /onCommit/);
  // 失焦不提交
  const onBlur = comp.slice(comp.indexOf('onBlur'), comp.indexOf('onChange={(e)'));
  assert.doesNotMatch(onBlur, /onCommit|commit\(\)/);
});

test('v2.1.17 编辑器：所有数字输入改用 EditorNumberInput，列表列宽可编辑且保留 ↑↓ 排序', () => {
  const editor = read('src/components/print/PrintTemplateEditor.tsx');
  assert.doesNotMatch(editor, /type="number"/);
  assert.ok((editor.match(/<EditorNumberInput/g) || []).length >= 9);
  for (const label of ['表头行高 (mm)', '明细行高 (mm)', '本页小计行高 (mm)', '合计行高 (mm)', '每页行数', '选中列宽度 (mm)', '纸张宽 (mm)', '纸张高 (mm)']) assert.ok(editor.includes(label), label);
  assert.match(editor, /列宽 \(mm\)/);
  assert.match(editor, /moveColumn\(idx, -1\)/);
  assert.match(editor, /上移此列/);
  assert.match(editor, /data-print-template-editor/);
  const css = read('src/app/globals.css');
  assert.match(css, /\[data-print-template-editor\] input\[type='number'\]::-webkit-inner-spin-button/);
  assert.match(css, /appearance: textfield/);
});
