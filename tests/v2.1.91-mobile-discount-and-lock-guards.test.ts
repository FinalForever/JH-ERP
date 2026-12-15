import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测：移动端折扣解析回归、客户导入锁后重读 `is_active`、员工改名 `purchase_returns` 锁序
 *
 *  1. 移动端（`mobile/app/src/lib/order-lines.ts`）v2.1.90 为了保住合法的 `0%`（免单）把 `|| 100` 换成
 *     `Number.isFinite(Number(x))`，但 `Number(null) === 0`、`Number('') === 0`、`Number('   ') === 0`
 *     都是「有限数」，于是「没有折扣数据」被当成 0%（整单/整行免费）。现在统一走 `resolveDiscountPercent`：
 *     只在 `null` / `undefined` / 空串（含纯空白）/ 非有限数时回退 100，合法的 `0` / `'0'` 原样保留。
 *     本文件钉住 5 个调用点（`buildLine` 客户上次折扣、`lineAmount`、`salesTotals`、`toSalesItemPayload`、
 *     `SalesEditor` 回填整单折扣）的实际数值行为与源码形态。
 *  2. `POST /api/customers/import` 更新批次：`is_active` 的判定原本只看事务外 `getCustomerSearchRows`
 *     的快照，加锁前客户被并发软删除时这批更新会写进看不见的档案。现在 `lockCustomers` 之后持锁重读，
 *     命中已删除客户就整批抛错回滚。
 *  3. `PATCH /api/users` 员工改名：改名会 `updateMany` 改 `purchase_returns.operator_name`，但锁只取了
 *     `sales_orders → purchase_orders → fund_flows`。现在补上 `purchase_returns`，严格保持
 *     `sales_orders → purchase_orders → purchase_returns → fund_flows`。
 *
 * 真库（PGlite）行为验证在 `tests/v2.1.91-discount-and-import-rename-integration.test.ts`。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

/** 去掉行注释与块注释，避免注释里提到的旧写法被当成代码断言（如本文件文档里就写了 `Number.isFinite(Number(x))`） */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 1. resolveDiscountPercent

test('v2.1.91 resolveDiscountPercent：没有折扣数据回退 100，合法 0 / "0" 原样保留', async () => {
  const { resolveDiscountPercent } = await import('../mobile/app/src/lib/order-lines');

  const cases: Array<[unknown, number, string]> = [
    // 「确实没有折扣数据」→ 100%
    [null, 100, 'null'],
    [undefined, 100, 'undefined'],
    ['', 100, "空串 ''"],
    ['   ', 100, '纯空格'],
    ['\t\n ', 100, '制表/换行'],
    [NaN, 100, 'NaN'],
    [Infinity, 100, 'Infinity'],
    [-Infinity, 100, '-Infinity'],
    ['abc', 100, "非数字 'abc'"],
    ['85%', 100, "'85%' 不是合法数值"],
    [{}, 100, '对象'],
    // 合法折扣（含 0%，不吞回 100）
    [0, 0, '数字 0'],
    ['0', 0, "字符串 '0'"],
    [' 0 ', 0, "带空格 '0'"],
    [0.0, 0, '浮点 0'],
    [85, 85, '数字 85'],
    ['85', 85, "字符串 '85'"],
    [99.5, 99.5, '99.5'],
    [100, 100, '100'],
    ['100', 100, "字符串 '100'"],
  ];

  for (const [input, expected, label] of cases) {
    assert.equal(resolveDiscountPercent(input), expected, `${label} 应解析为 ${expected}`);
  }

  // 显式对照：`Number.isFinite(Number(x))` 的旧判定在这三种输入上都返回 0，正是本次回归
  for (const blank of [null, '', '   ']) {
    assert.equal(Number.isFinite(Number(blank)), true, '旧判定把「没有折扣」也算成有限数（这是回归的成因）');
    assert.equal(Number(blank), 0);
    assert.equal(resolveDiscountPercent(blank), 100, '新判定必须回退 100，不能落成 0%');
  }
});

test('v2.1.91 buildLine：客户上次折扣缺失按 100%，为 0 时保留免单', async () => {
  const { buildLine } = await import('../mobile/app/src/lib/order-lines');
  const priceRecord = (lastDiscount: unknown) => ({
    customPrice: 100,
    lastSalePrice: 90,
    lastDiscount: lastDiscount as number,
    minSalePrice: null,
    maxSalePrice: null,
  });
  const product = { id: 'p1', name: '测试商品', primaryUnit: '件', retailPrice: 100, wholesalePrice: null };

  for (const missing of [null, undefined, '', '  ']) {
    const line = buildLine({ ...product, customerPrice: priceRecord(missing) }, null, 'sale', { autoFillCustomerPrice: true });
    assert.equal(line.discountPercent, 100, `客户上次折扣为 ${JSON.stringify(missing)} 时应回退 100%`);
    assert.equal(line.priceFromCustomer, true);
    assert.equal(line.unitPrice, 90, '单价仍取客户上次成交价');
  }

  const free = buildLine({ ...product, customerPrice: priceRecord(0) }, null, 'sale', { autoFillCustomerPrice: true });
  assert.equal(free.discountPercent, 0, '客户上次折扣 0%（免单）必须保留');

  const noCustomerPrice = buildLine(product, null, 'sale');
  assert.equal(noCustomerPrice.discountPercent, 100, '没有客户价记录时也是 100%');
});

test('v2.1.91 行金额与整单合计：null/空串折扣按原价，0% 折扣按 0 元', async () => {
  const { lineAmount, salesTotals, toSalesItemPayload } = await import('../mobile/app/src/lib/order-lines');
  const lineOf = (over: Record<string, unknown>) => ({
    key: 'k', productId: 'p1', variantId: null, productName: 'x', spec: '', skuCode: '', barcode: '',
    unit: '件', unitRate: 1, unitOptions: [{ unit: '件', rate: 1 }], basePrice: 100, priceFromCustomer: false,
    qty: 2, unitPrice: 100, discountPercent: 100, stockQty: null, remark: '', ...over,
  }) as never;

  // 行折扣
  for (const missing of [null, undefined, '', '   ', NaN]) {
    assert.equal(lineAmount(lineOf({ discountPercent: missing }), true), 200, `行折扣 ${JSON.stringify(missing)} 应按原价 200`);
  }
  assert.equal(lineAmount(lineOf({ discountPercent: 0 }), true), 0, '行折扣 0% 应为 0 元');
  assert.equal(lineAmount(lineOf({ discountPercent: '0' }), true), 0, "行折扣 '0' 应为 0 元");
  assert.equal(lineAmount(lineOf({ discountPercent: '85' }), true), 170, "行折扣 '85' 应为 170");
  assert.equal(lineAmount(lineOf({ discountPercent: null }), false), 200, '关闭行折扣时恒按原价');

  // 整单折扣
  const fullPrice = lineOf({ discountPercent: 100 });
  for (const missing of [null, undefined, '', '   ', NaN]) {
    const totals = salesTotals([fullPrice], { orderType: 'SALE', discountPercent: missing as unknown as number });
    assert.equal(totals.goodsAmount, 200);
    assert.equal(totals.discountedAmount, 200, `整单折扣 ${JSON.stringify(missing)} 不应把应收算成 0`);
    assert.equal(totals.receivable, 200);
  }
  assert.equal(salesTotals([fullPrice], { orderType: 'SALE', discountPercent: 0 }).discountedAmount, 0, '整单 0% 仍为 0');
  assert.equal(salesTotals([fullPrice], { orderType: 'SALE', discountPercent: '0' as unknown as number }).discountedAmount, 0);
  assert.equal(salesTotals([fullPrice], { orderType: 'SALE', discountPercent: 50 }).discountedAmount, 100);
  assert.equal(salesTotals([fullPrice], { orderType: 'SALE' }).discountedAmount, 200, '不传整单折扣按原价');

  // 提交给服务端的明细
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: null })).discountPercent, 100);
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: '' })).discountPercent, 100);
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: NaN })).discountPercent, 100);
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: 0 })).discountPercent, 0);
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: '0' })).discountPercent, 0);
  assert.equal(toSalesItemPayload(lineOf({ discountPercent: 0 }), false).discountPercent, 100, '关闭行折扣时提交 100');
});

test('v2.1.91 源码契约：移动端 5 处折扣解析全部走 resolveDiscountPercent', () => {
  const orderLines = read('mobile/app/src/lib/order-lines.ts');
  const editor = read('mobile/app/src/pages/SalesEditor.tsx');
  const orderLinesCode = codeOnly(orderLines);
  const editorCode = codeOnly(editor);

  assert.match(orderLines, /export function resolveDiscountPercent\(value: unknown\): number \{/);
  assert.match(orderLines, /if \(value === null \|\| value === undefined\) return 100;/);
  assert.match(orderLines, /if \(typeof value === 'string' && value\.trim\(\) === ''\) return 100;/);
  assert.match(orderLines, /return Number\.isFinite\(num\) \? num : 100;/);

  // 定义 1 处 + 调用 4 处（buildLine / lineAmount / salesTotals / toSalesItemPayload）
  assert.equal((orderLinesCode.match(/resolveDiscountPercent\(/g) || []).length, 5, 'order-lines 里应有 1 处定义 + 4 处调用');
  assert.doesNotMatch(orderLinesCode, /Number\.isFinite\(Number\(/, '代码里不得再出现 Number.isFinite(Number(...)) 形式的折扣兜底');
  assert.doesNotMatch(orderLinesCode, /discountPercent \|\| 100|discountPercent \?\? 100/, '不得再用 || / ?? 兜底折扣');

  // 整单折扣回填与提交
  assert.match(editor, /import \{[^}]*resolveDiscountPercent[^}]*\} from '\.\.\/lib\/order-lines\.ts';/);
  assert.match(editor, /setDiscountPercent\(resolveDiscountPercent\(order\.discountPercent\)\)/);
  assert.doesNotMatch(editorCode, /Number\.isFinite\(Number\(order\.discountPercent\)\)/);
  assert.doesNotMatch(editorCode, /Number\(order\.discountPercent\) \|\| 100/);
  // 保存时直接把 state 交给 salesTotals/toSalesItemPayload，不得在页面里另写一套兜底
  assert.match(editor, /salesTotals\(lines, \{ orderType, discountPercent, freightAmount: freight/);
});

// ================================================================ 2. 客户导入锁后重读 isActive

test('v2.1.91 客户导入更新批次：lockCustomers 之后持锁重读 isActive，命中已删除整批回滚', () => {
  const source = read('src/app/api/customers/import/route.ts');
  const lock = source.indexOf('await lockCustomers(tx, sorted.map((item) => item.id));');
  const reRead = source.indexOf('const lockedRows = await tx.customer.findMany({');
  const guard = source.indexOf('if (deleted) throw new Error(`客户「${deleted.name}」已删除，请先在客户档案中恢复后再导入`);');
  const firstUpdate = source.indexOf('for (const item of sorted) await tx.customer.update(');

  assert.ok(lock > 0, '更新批次必须先 lockCustomers');
  assert.ok(reRead > lock, '重读必须在加锁之后（锁前读到的 isActive 是过期快照）');
  assert.ok(guard > reRead, '判定在重读之后');
  assert.ok(firstUpdate > guard, '判定必须在任何 update 之前，命中即整批回滚');
  assert.match(source, /where: \{ id: \{ in: sorted\.map\(\(item\) => item\.id\) \} \},\s*select: \{ id: true, name: true, isActive: true \}/);
  // 原有的事务外预检保留（快速失败、逐行报错），两道闸门并存
  assert.match(source, /existingById\.get\(existingId\)\?\.isActive === false/);
});

// ================================================================ 3. 员工改名 purchase_returns 锁序

test('v2.1.91 员工改名锁序：sales_orders → purchase_orders → purchase_returns → fund_flows', () => {
  const source = read('src/app/api/users/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));

  const salesLock = patch.indexOf('SELECT id FROM sales_orders WHERE salesperson_id = ${id} OR creator_id = ${id} ORDER BY id FOR UPDATE');
  const purchaseLock = patch.indexOf('SELECT id FROM purchase_orders WHERE creator_id = ${id} ORDER BY id FOR UPDATE');
  const returnLock = patch.indexOf('SELECT id FROM purchase_returns WHERE operator_id = ${id} ORDER BY id FOR UPDATE');
  const flowLock = patch.indexOf('SELECT id FROM fund_flows WHERE salesperson_id = ${id} OR operator_id = ${id} ORDER BY id FOR UPDATE');
  const userWrite = patch.indexOf('const saved = await tx.user.update(');
  const returnUpdateMany = patch.indexOf('tx.purchaseReturn.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } })');

  assert.ok(salesLock > 0 && purchaseLock > salesLock, '锁序：sales_orders → purchase_orders');
  assert.ok(returnLock > purchaseLock, 'purchase_returns 必须在 purchase_orders 之后锁');
  assert.ok(flowLock > returnLock, 'fund_flows 永远最后锁，purchase_returns 必须排在它之前');
  assert.ok(flowLock < userWrite, '历史单据必须在改 users 行之前锁齐');
  assert.ok(returnUpdateMany > userWrite, '改名级联仍在 users 更新之后执行');
  assert.equal((patch.match(/FROM purchase_returns/g) || []).length, 1, 'purchase_returns 一次锁齐，不得出现第二处');
  assert.doesNotMatch(patch, /await Promise\.all\(\[\s*tx\.(?:salesOrder|purchaseOrder|fundFlow)/, '改名级联不再无序并发扫表');

  // 全库锁序文档同步（新增的层级要写在唯一的事实来源里）
  const rowLocks = read('src/lib/row-locks.ts');
  assert.match(rowLocks, /`purchase_returns` 也属于「主单据」层，位置在 `purchase_orders` 之后、`fund_flows` 之前/);
});
