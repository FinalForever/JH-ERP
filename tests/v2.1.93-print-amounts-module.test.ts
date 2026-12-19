/**
 * v2.1.93：打印金额「未知 / 脱敏」判定抽到 src/lib/print-amounts.mjs 之后，
 * 既有导入路径（print-geometry）与 Node 直接运行（print-template）都要保持可用。
 *
 * 背景：cf914d8 把 `import { sumKnownAmounts } from './print-geometry'` 写进 print-template.ts，
 * 这条没有扩展名的导入在 Next.js 打包里没问题，但 Node 直接运行时解析不了 ——
 * mobile/tests 下 3 个 import 到 print-template 的单测文件因此整体报 ERR_MODULE_NOT_FOUND。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MASKED_MONEY_TEXT, isKnownAmount, printMoneyText, sumKnownAmounts } from '@/lib/print-geometry';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('v2.1.93 print-amounts：isKnownAmount 只认可下发且有限的金额', () => {
  assert.equal(isKnownAmount(0), true, '真 0 是已知金额');
  assert.equal(isKnownAmount('12.34'), true);
  assert.equal(isKnownAmount(undefined), false);
  assert.equal(isKnownAmount(null), false);
  assert.equal(isKnownAmount(''), false);
  assert.equal(isKnownAmount(Number.NaN), false);
  assert.equal(isKnownAmount('abc'), false);
});

test('v2.1.93 print-amounts：sumKnownAmounts 任一行缺失即整项未知，其余按分四舍五入', () => {
  assert.equal(sumKnownAmounts([1, 2]), 3);
  assert.equal(sumKnownAmounts([0.1, 0.2]), 0.3);
  assert.ok(Number.isNaN(sumKnownAmounts([1, undefined])), '被权限剔除的一行让整项未知');
  assert.ok(Number.isNaN(sumKnownAmounts([1, Number.NaN])), 'NaN 同样视为未知');
  assert.equal(sumKnownAmounts([]), 0, '空集合是 0 而不是未知');
});

test('v2.1.93 print-amounts：printMoneyText 对缺失/脱敏统一输出 ***，真 0 仍是 0.00', () => {
  assert.equal(MASKED_MONEY_TEXT, '***');
  assert.equal(printMoneyText(undefined), '***');
  assert.equal(printMoneyText(null), '***');
  assert.equal(printMoneyText(12.5, true), '***', 'hideAmounts 时印 ***');
  assert.match(printMoneyText(0), /0\.00$/);
});

test('v2.1.93 print-amounts：print-template 只从纯 JS 模块取求和，不再有 Node 解析不了的导入', () => {
  const codeOnly = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  const template = codeOnly(read('../src/lib/print-template.ts'));
  assert.match(template, /import \{ sumKnownAmounts, sumRounded2 \} from '\.\/print-amounts\.mjs';/, '从 .mjs 导入');
  assert.doesNotMatch(template, /from '\.\/print-geometry'/, '不再出现无扩展名导入');
  const geometry = read('../src/lib/print-geometry.ts');
  assert.match(geometry, /export \{ MASKED_MONEY_TEXT, isKnownAmount, sumKnownAmounts \};/, '原有导入路径保持不变');
  assert.doesNotMatch(geometry, /export function sumKnownAmounts/, '实现只有一份（no need to duplicate）');
});
