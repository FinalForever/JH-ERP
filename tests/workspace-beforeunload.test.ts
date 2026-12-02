import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workspace = readFileSync('src/components/ErpWorkspace.tsx', 'utf8');

test('未保存工作区标签在刷新或关闭浏览器前触发原生离开确认', () => {
  assert.match(workspace, /tabs\.some\(\(tab\) => tab\.hasUnsavedChanges\)/);
  assert.match(workspace, /window\.addEventListener\('beforeunload', warnBeforeLeaving\)/);
  assert.match(workspace, /event\.preventDefault\(\);\s*event\.returnValue = ''/);
});
