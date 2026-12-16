// v2.2.00 移动端回归：本批 10 项审查清单里的移动端部分（第 10 项）
//
// 10. `ui.tsx` 的 ScanButton 增加 `busyRef = useRef(false)` 同步重入闩：
//     onClick 入口同步判锁并置 true，finally 中复位 false（busy state 拦不住同一 tick 的连点）。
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

test('v2.2.00 #10 ScanButton 用 busyRef 同步闩防连点重复打开相机', () => {
  const code = codeOnly(read('../app/src/components/ui.tsx'));
  const block = sliceBetween(code, 'export function ScanButton(', 'export function SearchBar(');
  assert.match(block, /const busyRef = useRef\(false\);/, '缺 busyRef');
  const guard = block.indexOf('if (busyRef.current) return;');
  const lock = block.indexOf('busyRef.current = true;');
  assert.ok(guard >= 0, 'onClick 入口缺同步判锁');
  assert.ok(lock > guard, 'onClick 入口缺同步上锁');
  assert.ok(lock < block.indexOf('setBusy(true);'), '先上锁再置 state');
  assert.match(block, /finally \{\s*busyRef\.current = false;\s*setBusy\(false\);/, 'finally 必须复位 ref 与 state');
  assert.doesNotMatch(block, /if \(busy\) return;/, '旧的异步 state 判定要换掉');
  assert.match(block, /disabled=\{busy\}/, '按钮仍按 busy 置灰');
});
