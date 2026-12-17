// v2.2.05 回归：本批 5 项里的服务端与 Web 前端部分（第 1、4 项）
//
// 1. `POST /api/sales/import`（`src/app/api/sales/import/route.ts`）：
//    - `ProductImportInfo` 带上 `purchasePrice`（多规格取 `variant.purchasePrice`、单规格取 `product.purchasePrice`，
//      本次新建档的商品按 0）；
//    - `applyLedger === '1'` 时按单据编号前缀分别核 `sales.create` / `sales.return.create` / `sales.quote.create`
//      （旧代码只查 `sales.import`，只有导入权限的账号可以拿一份 Excel 绕开开单权限批量建单）；
//    - `applyLedger` 下的 `SALE` 单在没有 `sensitive.belowPurchase` 时逐行核「折后基础单位成交价」，
//      违规抛 `BelowPurchasePriceError` → 外层 403（文案只带 Excel 行号，不回传进货价）。
// 4. `SuperAdminWorkspace` 审计日志「时间」列改走 `formatBusinessDateTime`（UTC+8），解析不了的值回退原切片。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { belowPurchaseEffectiveUnitPrice, firstBelowPurchaseLineNo } from '../src/lib/below-purchase-guard';
import { formatBusinessDateTime } from '../src/lib/business-date';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) || []).length;

// ================================================================ 1. 销售导入：进货价、开单权限、低于进货价闸门

test('v2.2.05 #1 导入匹配结果带上进货价：多规格取 variant.purchasePrice，单规格取 product.purchasePrice', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));

  // 匹配结果类型里必须有 purchasePrice（跟着 cost 一起带出）
  assert.match(
    code,
    /type ProductImportInfo = \{ id: string; cost: number; purchasePrice: number;/,
    'ProductImportInfo 要带 purchasePrice',
  );

  const register = sliceBetween(code, 'const registerExistingProduct = (', 'for (const p of existingProducts) registerExistingProduct(p);');
  assert.match(
    register,
    /purchasePrice: Number\(variant\.purchasePrice \|\| 0\)/,
    '多规格要按规格取进货价',
  );
  assert.match(
    register,
    /purchasePrice: Number\(p\.purchasePrice \|\| 0\)/,
    '单规格要按商品档案取进货价',
  );
  // cost 仍取「期初成本优先」，不要把进货价混进成本口径
  assert.match(register, /cost: Number\(variant\.initialCost \|\| variant\.purchasePrice \|\| 0\)/);
  assert.match(register, /cost: Number\(p\.costPrice \|\| p\.purchasePrice \|\| 0\)/);

  // 本批新建档案的商品没有进货价，按 0（不参与校验）
  assert.match(code, /prodInfo = \{ id: newProd\.id, cost: 0, purchasePrice: 0,/, '新建档商品进货价按 0');

  // 行级把进货价与 Excel 行号记在并列数组里（与 `resolvedItems` 同下标）——
  // 不能加进 `PreparedImportItem`：那份对象最后整份交给 `salesOrderItem.create`，多一个字段 Prisma 会报 Unknown argument。
  const push = sliceBetween(code, 'resolvedItems.push({', 'const totalQty = round2');
  assert.ok(push.includes('unitRate: resolvedUnit.rate,'), '行级数据要先带出换算率');
  assert.ok(push.includes('discountPercent: it.discountPercent,'), '行级数据要先带出行折扣');
  assert.doesNotMatch(push, /rowNo:|purchasePrice:/, '行级临时字段不能进 create 的对象');
  assert.match(code, /const linePurchasePrices: number\[\] = \[\];/, '进货价要单独收集');
  assert.match(code, /const lineRowNos: number\[\] = \[\];/, 'Excel 行号要单独收集');
  assert.match(code, /linePurchasePrices\.push\(prodInfo\.purchasePrice\);/, '逐行收集进货价');
  assert.match(code, /lineRowNos\.push\(it\.rowNo\);/, '逐行收集 Excel 行号');
});

test('v2.2.05 #1 applyLedger 时按单据类型核开单权限（旧代码只查 sales.import）', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));
  assert.match(code, /import \{ hasPermission, requirePermission \} from '@\/lib\/permissions';/);

  const gate = sliceBetween(code, 'if (applyLedger) {\n      const requiredPermissions = new Set<string>();', 'let customerMapCache');
  // 三种单据类型分别映射到各自的创建权限
  assert.match(gate, /g\.orderNo\.startsWith\('XST'\) \? 'sales\.return\.create'/, 'XST 退货单要 sales.return.create');
  assert.match(gate, /: g\.orderNo\.startsWith\('BJD'\) \? 'sales\.quote\.create'/, 'BJD 报价单要 sales.quote.create');
  assert.match(gate, /: 'sales\.create',/, '其余销售单要 sales.create');
  // 已存在的重复单号不会写入，不该因为重复单要求权限（否则重传历史文件也必须先有开单权限）
  assert.match(gate, /if \(existingOrderNos\.has\(g\.orderNo\) \|\| g\.items\.length === 0\) continue;/, '跳过重复单与空单');
  // 缺权限直接 403（requirePermission 返回 NextResponse）
  assert.match(gate, /const permissionError = requirePermission\(auth\.user, permission\);/, '要按角色核权限键');
  assert.match(gate, /if \(permissionError\) return permissionError;/, '缺权限要中断导入');
  // 勾选与否用 applyLedger 判定，不能反过来把历史归档也拦掉
  assert.match(code, /const applyLedger = formData\.get\('applyLedger'\) === '1';/);
});

test('v2.2.05 #1 applyLedger 的 SALE 单逐行核敏感权限，违规 403 且只给行号', () => {
  const code = codeOnly(read('../src/app/api/sales/import/route.ts'));

  assert.match(
    code,
    /import \{ BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo \} from '@\/lib\/below-purchase-guard';/,
    '要复用 v2.2.04 的闸门（口径只写一份）',
  );
  assert.match(code, /const canBelowPurchase = hasPermission\(auth\.user, BELOW_PURCHASE_PERMISSION\);/, '要查 sensitive.belowPurchase');

  const guard = sliceBetween(code, 'if (applyLedger && orderType === OrderType.SALE && !canBelowPurchase) {', 'const calcDiscounted');
  assert.match(guard, /firstBelowPurchaseLineNo\(/, '缺逐行核算');
  assert.match(guard, /lineNo: lineRowNos\[index\] \?\? item\.lineNo,/, '提示里的行号要用 Excel 行号');
  assert.match(guard, /unitRate: item\.unitRate,/, '换算率要参与核算（按箱导入时才不会差 12 倍）');
  assert.match(guard, /discountPercent: item\.discountPercent,/, '行折扣要参与');
  assert.match(guard, /purchasePrice: linePurchasePrices\[index\] \?\? 0,/, '进货价要按行取');
  assert.match(guard, /g\.discountPercent,/, '整单折扣要参与');
  assert.match(guard, /if \(belowLineNo !== null\) throw new BelowPurchasePriceError\(belowLineNo\);/, '违规要抛出专用错误');

  // 退货单 / 报价单沿用原口径（不改销售毛利，也不该被这条闸门拦）
  assert.doesNotMatch(guard, /OrderType\.RETURN/, '不能顺手把退货单也拦掉');
  assert.doesNotMatch(guard, /OrderType\.QUOTE/, '不能顺手把报价单也拦掉');

  // 批次 catch 先放行这条错误，外层给 403（而不是 400/207「第 N 批失败，重传即可」）。
  // v2.2.11：只在「一张单都没提交」时整份 403；已有批次落库时改记 failedBatch → 207 + 审计日志，
  // 不能把已提交的批次藏起来（预检已把低价行拦在写库之前，这条只剩并发调价的窄窗口）。
  assert.match(
    code,
    /\} catch \(err\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(err instanceof BelowPurchasePriceError && committedBatches === 0\) throw err;/,
    '批次 catch 不能把它折成 failedBatch',
  );
  assert.match(
    code,
    /if \(err instanceof BelowPurchasePriceError\) \{\s*return NextResponse\.json\(\{ error: err\.message \}, \{ status: 403 \}\);/,
    '外层要回 403',
  );
});

test('v2.2.05 #1 按箱导入时闸门比的是「每基本单位」成交价，不是所选单位单价', () => {
  // 商品档案进货价 11 元/个（基本单位），导入行按「箱」填单价 120、换算率 12、无折扣：
  // 每个实际成交 120 ÷ 12 = 10 元 < 11 元 → 必须有 sensitive.belowPurchase。
  // 旧口径（拿 120 直接和 11 比）会当成「高于进货价」放过去，一张按箱的差价单就静默进账。
  const effective = belowPurchaseEffectiveUnitPrice({ unitPrice: 120, unitRate: 12, discountPercent: 100 }, 100);
  assert.equal(effective, 10);
  assert.ok(effective < 11, '按基本单位比价才会发现低于进货价');
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 9, unitPrice: 120, unitRate: 12, discountPercent: 100, purchasePrice: 11 }], 100), 9);
  // 单价 144/箱 → 每基本单位 12 ≥ 11，正常放行
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 9, unitPrice: 144, unitRate: 12, discountPercent: 100, purchasePrice: 11 }], 100), null);
  // 整单折扣同样参与：单价 132/箱（11 元/个）再打整单 95% → 10.45 元/个，低于进货价
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 9, unitPrice: 132, unitRate: 12, discountPercent: 100, purchasePrice: 11 }], 95), 9);
  // 档案没填进货价（0）不参与判断
  assert.equal(firstBelowPurchaseLineNo([{ lineNo: 9, unitPrice: 1, unitRate: 12, discountPercent: 100, purchasePrice: 0 }], 100), null);
});

// ================================================================ 4. 审计日志时间按东八区展示

test('v2.2.05 #4 审计日志时间走 formatBusinessDateTime，不再直接切 ISO 字符串', () => {
  const code = codeOnly(read('../src/components/SuperAdminWorkspace.tsx'));
  assert.match(code, /import \{ formatBusinessDateTime \} from '@\/lib\/business-date';/, '要引入统一的业务时间格式化');

  const cell = sliceBetween(code, '<td className="py-2 px-3 whitespace-nowrap">', '</td>');
  assert.match(cell, /\{formatAuditLogTime\(l\.createdAt\)\}/, '时间列要按东八区换算');
  assert.equal(count(code, /l\.createdAt\.slice\(0, 16\)/g), 0, '不能再直接切 ISO 字符串（那是 UTC）');

  // 边界值回退：解析不了的时候退回原来的切片，而不是显示空单元格
  const helper = sliceBetween(code, 'function formatAuditLogTime(value: string): string {', '\n}');
  assert.match(helper, /formatBusinessDateTime\(value\) \|\|/, '要以前者为主');
  assert.match(helper, /slice\(0, 16\)\.replace\('T', ' '\)/, '解析失败要回退原切片');
});

test('v2.2.05 #4 北京时间凌晨的审计日志不再显示成前一天', () => {
  // 2026-12-15T16:30Z = 北京时间 2026-12-16 00:30
  assert.equal(formatBusinessDateTime('2026-12-15T16:30:00.000Z'), '2026-12-16 00:30');
  assert.equal('2026-12-15T16:30:00.000Z'.slice(0, 16).replace('T', ' '), '2026-12-15 16:30');
  // 正午不受影响
  assert.equal(formatBusinessDateTime('2026-12-16T04:00:00.000Z'), '2026-12-16 12:00');
  // 解析不了的不抛错（调用方回退到切片）
  assert.equal(formatBusinessDateTime(''), '');
  assert.equal(formatBusinessDateTime('not-a-time'), '');
  // 与 fmt 结果同口径：Date 输入也按 UTC+8
  assert.equal(formatBusinessDateTime(new Date('2026-12-16T20:05:00.000Z')), '2026-12-17 04:05');
});
