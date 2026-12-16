// v2.1.93 移动端：消息中心「今日经营」权限与假 ¥0.00、首页「最近单据」跳转 403、网页风格进货录入的金额脱敏
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('消息中心「今日经营」：要 sales.view / analytics.view，且未收金额被裁剪时显示 *** 而不是 ¥0.00', () => {
  const src = read('../app/src/pages/Mine.tsx');
  // 权限：整张卡片按销售/经营看板权限显隐
  assert.match(
    src,
    /\{\(can\('sales\.view'\) \|\| can\('analytics\.view'\)\) && data\?\.today \? \(/,
    '无权限时不展示今日经营卡片'
  );
  // MessagesPage 必须拿到 can，否则上面的判断取不到函数
  assert.match(
    src,
    /export function MessagesPage\(\) \{\s*\n\s*const \{ api, navigate, hideAmounts, can \} = useApp\(\);/,
    'MessagesPage 从 useApp 取 can'
  );
  // 服务端在无 sensitive.unpaidAmount 时把字段整个剔除 → 类型可选，渲染 ***
  assert.match(src, /today\?: \{ orderCount: number; salesAmount: number; unpaidAmount\?: number \};/, 'unpaidAmount 可为 undefined');
  assert.match(
    src,
    /未收 \{data\.today\.unpaidAmount === undefined \? <span className="num">\*\*\*<\/span> : <Amount value=\{data\.today\.unpaidAmount\} hide=\{hideAmounts\} \/>\}/,
    '未收：缺字段显示 ***，有值才渲染 Amount'
  );
  assert.doesNotMatch(src, /未收 <Amount value=\{data\.today\.unpaidAmount\}/, '旧写法会把 undefined 渲染成 0.00');
});

test('首页「最近单据」：无 sales.view 时不渲染「全部 ›」，单据项不可点（避免跳 /sales 403）', () => {
  const src = read('../app/src/pages/Home.tsx');
  // 列表本身仍按销售/经营看板权限展示
  assert.match(
    src,
    /\{\(can\('sales\.view'\) \|\| can\('analytics\.view'\)\) && data\?\.recentOrders && data\.recentOrders\.length > 0 \? \(/,
    '列表展示条件不变'
  );
  // 「全部 ›」只在有 sales.view 时出现
  assert.match(
    src,
    /最近单据\{can\('sales\.view'\) \? <button type="button" className="sub" onClick=\{\(\) => navigate\('\/sales'\)\}>全部 ›<\/button> : null\}/,
    '无 sales.view 不显示全部入口'
  );
  // 卡片：有权限才是 button（可跳 /sales/:id），否则是不可点的 div
  assert.match(src, /return can\('sales\.view'\) \? \(\s*\n\s*<button key=\{order\.id\} type="button" className="option" onClick=\{\(\) => navigate\(`\/sales\/\$\{order\.id\}`\)\}>/, '有权限才可点');
  assert.match(src, /\) : \(\s*\n\s*<div key=\{order\.id\} className="option">\{body\}<\/div>\s*\n\s*\);/, '无权限改为展示块');
  // 旧写法：每个卡片无条件 button + 无条件「全部」
  assert.doesNotMatch(src, /最近单据<button type="button" className="sub" onClick=\{\(\) => navigate\('\/sales'\)\}>全部 ›<\/button>/, '旧的无条件入口已移除');
});

test('网页风格进货录入的「本单应付」走 <Amount>，隐藏金额后不再显示真实金额', () => {
  const src = read('../app/src/pages/Purchases.tsx');
  assert.match(
    src,
    /<div className="we-receivable"><span>本单应付<\/span><b className="num"><Amount value=\{total\} hide=\{hideAmounts\} \/><\/b><\/div>/,
    '与同文件紧凑分支（第 262、272 行）同口径'
  );
  assert.doesNotMatch(src, /\{money\(total\)\}/);
  assert.doesNotMatch(src, /import \{[^}]*\bmoney\b[^}]*\} from '\.\.\/lib\/format\.ts';/, 'money 不再使用，import 一并去掉');
});
