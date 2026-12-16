// v2.1.99 移动端回归：12 项全仓审查清单里的移动端部分（第 11、12 项）
//
// 11. `Mine.tsx` 的 BiometricSettings 与 BiometricLoginSettings 各补 `busyRef` 同步闩（toggle / setGrace /
//     enable / disable），宽限时间按钮补 `disabled={busy}`。
// 12. `Finance.tsx` 的对账单导出补 `exportingRef` + `exporting` 状态，导出按钮置灰。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source, pattern) => (source.match(pattern) || []).length;
const minePath = '../app/src/pages/Mine.tsx';
const financePath = '../app/src/pages/Finance.tsx';

// ================================================================ 11. 生物识别设置同步闩

test('v2.1.99 #11 BiometricSettings 的 toggle / setGrace 用 busyRef 同步闩', () => {
  const code = codeOnly(read(minePath));
  const block = sliceBetween(code, 'function BiometricSettings() {', 'function BiometricLoginSettings() {');
  assert.match(block, /const busyRef = useRef\(false\);/, '缺 busyRef');
  assert.match(block, /const toggle = async \(value: boolean\) => \{\s*if \(!status \|\| busyRef\.current\) return;\s*busyRef\.current = true;/, 'toggle 缺同步闩');
  assert.match(block, /const setGrace = async \(seconds: number\) => \{\s*if \(!status \|\| busyRef\.current\) return;\s*busyRef\.current = true;/, 'setGrace 缺同步闩');
  assert.equal(count(block, /busyRef\.current = false;/g), 2, '两个入口都要在 finally 复位');
  assert.equal(count(block, /finally \{\s*busyRef\.current = false;\s*setBusy\(false\);/g), 2, 'finally 里复位 ref 与 state');
  assert.doesNotMatch(block, /if \(!status \|\| busy\) return;/, '旧的异步 state 判定要换掉');
  // 宽限时间按钮置灰
  assert.match(
    block,
    /<button type="button" key=\{sec\} disabled=\{busy\} className=\{status\?\.graceSeconds === sec \? 'on' : ''\} onClick=\{\(\) => void setGrace\(sec\)\}>/,
    '宽限时间按钮必须 disabled={busy}',
  );
});

test('v2.1.99 #11 BiometricLoginSettings 的 enable / disable 用 busyRef 同步闩', () => {
  const code = codeOnly(read(minePath));
  const block = sliceBetween(code, 'function BiometricLoginSettings() {', '  return (');
  assert.match(block, /const busyRef = useRef\(false\);/, '缺 busyRef');
  assert.match(block, /const enable = async \(\) => \{\s*if \(busyRef\.current\) return;/, 'enable 缺同步闩');
  assert.match(block, /const disable = async \(\) => \{\s*if \(busyRef\.current\) return;\s*busyRef\.current = true;/, 'disable 缺同步闩');
  assert.match(block, /busyRef\.current = true;\s*setBusy\(true\);\s*try \{/, 'enable 上锁后才进 try');
  assert.equal(count(block, /finally \{\s*busyRef\.current = false;\s*setBusy\(false\);/g), 2, 'enable / disable 都要在 finally 复位');
  assert.doesNotMatch(block, /if \(busy\) return;/, '旧的异步 state 判定要换掉');
});

// ================================================================ 12. 对账单导出同步闩

test('v2.1.99 #12 ReconciliationDetailPage 导出补 exportingRef 与按钮置灰', () => {
  const code = codeOnly(read(financePath));
  const block = sliceBetween(code, 'export function ReconciliationDetailPage() {');
  assert.match(block, /const exportingRef = useRef\(false\);/, '缺 exportingRef');
  assert.match(block, /const \[exporting, setExporting\] = useState\(false\);/, '缺 exporting 状态');
  const fn = sliceBetween(block, 'async function exportExcel() {', 'return (');
  assert.match(fn, /if \(exportingRef\.current\) return;\s*exportingRef\.current = true;\s*setExporting\(true\);/, '导出入口缺同步闩');
  assert.match(fn, /finally \{\s*exportingRef\.current = false;\s*setExporting\(false\);/, '导出缺 finally 复位');
  assert.equal(count(block, /<button type="button" className="sub accent" disabled=\{exporting\} onClick=\{exportExcel\}>/g), 1, '导出按钮必须 disabled={exporting}');
});
