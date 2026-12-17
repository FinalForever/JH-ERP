import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.81 单测（源码契约 + 纯函数算例）：
 *  1. 全库统一锁序 helper（去重、升序、分块、表名白名单）；
 *  2. 改单/作废的资金与库存终态守卫算例（原退货 10 件、现库存 5 件、改成 8 件）；
 *  3. 四条路由确实按「主单据 → customers/suppliers → products → product_variants → fund_accounts」
 *     加锁，且逐行处理阶段不再单独取锁。
 */

const salesCreate = readFileSync('src/app/api/sales/route.ts', 'utf8');
const salesEdit = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
const salesImport = readFileSync('src/app/api/sales/import/route.ts', 'utf8');
const productsImport = readFileSync('src/app/api/products/import/route.ts', 'utf8');
const purchasesEdit = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');

// ---------------------------------------------------------------- 1. 锁序 helper

test('sortedUniqueIds 去重、丢弃空值并按 id 升序', async () => {
  const { sortedUniqueIds } = await import('../src/lib/row-locks');
  assert.deepEqual(sortedUniqueIds(['b', 'a', 'b', null, undefined, '', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(sortedUniqueIds([]), []);
});

test('行锁 helper 用一条带 ORDER BY id 的语句按升序锁行，并分块避免超长参数', async () => {
  const { lockProducts, lockFundAccounts } = await import('../src/lib/row-locks');
  const calls: Array<{ strings: readonly string[]; values: unknown[] }> = [];
  const tx = {
    $queryRaw: async (sql: { strings: readonly string[]; values: unknown[] }) => {
      calls.push(sql);
      return [];
    },
  } as unknown as Parameters<typeof lockProducts>[0];

  const ids = ['p3', 'p1', 'p2', 'p1'];
  const ordered = await lockProducts(tx, ids);
  assert.deepEqual(ordered, ['p1', 'p2', 'p3'], '去重后按 id 升序返回');
  assert.equal(calls.length, 1);
  const sqlText = calls[0].strings.join('');
  assert.match(sqlText, /FROM products WHERE id IN \(/);
  assert.match(sqlText, /ORDER BY id FOR UPDATE/, '同一语句内按 id 升序取锁（Sort 在 LockRows 之下）');
  assert.deepEqual(calls[0].values, ['p1', 'p2', 'p3'], 'id 全部参数化且已排序');

  // 超过单条上限时分块，但整体顺序仍是升序
  const many = Array.from({ length: 450 }, (_, index) => `id-${String(449 - index).padStart(3, '0')}`);
  calls.length = 0;
  const manyOrdered = await lockFundAccounts(tx, many);
  assert.equal(calls.length, 3, '450 行按 200 分块成 3 条语句');
  const flattened = calls.flatMap((call) => call.values as string[]);
  assert.deepEqual(flattened, [...manyOrdered], '分块后各块首尾相接仍是同一个升序序列');
  assert.match(calls[0].strings.join(''), /FROM fund_accounts WHERE id IN \(/);
});

// ---------------------------------------------------------------- 2. 终态守卫算例

test('回滚旧流水与入账新流水的净变动按账户累加，不再按中间态拒单', async () => {
  const { accumulateAccountDeltas, rollbackAccountDelta, signedAccountDelta, findInsufficientFundAccount } = await import('../src/lib/order-edit-guards');
  assert.equal(rollbackAccountDelta('IN', 80), -80, '收入回滚减少余额');
  assert.equal(rollbackAccountDelta('OUT', 80), 80, '支出回滚增加余额');
  assert.equal(signedAccountDelta('IN', 80), 80);
  assert.equal(signedAccountDelta('OUT', 80), -80);

  // 销售退货改单：原退款 100 回滚(+100)、新退款 80(-80) → 净 +20
  const deltas = accumulateAccountDeltas([
    { accountId: 'acc-1', delta: rollbackAccountDelta('OUT', 100) },
    { accountId: 'acc-1', delta: signedAccountDelta('OUT', 80) },
  ]);
  assert.equal(deltas.get('acc-1'), 20);
  assert.equal(findInsufficientFundAccount(new Map([['acc-1', 50]]), deltas), null, '净 +20 时余额 70 >= 0');

  // 作废已在账户里的收款：余额 50、回滚 -80 → -30，必须拒绝
  const voidDeltas = accumulateAccountDeltas([{ accountId: 'acc-2', delta: rollbackAccountDelta('IN', 80) }]);
  assert.deepEqual(findInsufficientFundAccount(new Map([['acc-2', 50]]), voidDeltas), { accountId: 'acc-2', finalBalance: -30 });
});

test('关闭负库存时按最终库存判负：退货 10 改 8 且现有 5 件不被中间态误拒，改草稿则拒绝', async () => {
  const { findNegativeFinalStock } = await import('../src/lib/order-edit-guards');
  // 中间态：回滚原退货 10 件后 5 - 10 = -5
  const intermediate = findNegativeFinalStock([{ label: '商品“圆凳”', qty: 5 - 10 }]);
  assert.deepEqual(intermediate, { label: '商品“圆凳”', qty: -5 }, '中间态确实为负（旧实现会在这里误拒）');
  // 终态：应用新退货 8 件后 -5 + 8 = 3
  assert.equal(findNegativeFinalStock([{ label: '商品“圆凳”', qty: 5 - 10 + 8 }]), null);
  // 改成草稿 / 删掉商品：只回滚不应用，终态 -5 必须被拦下
  assert.deepEqual(findNegativeFinalStock([{ label: '商品“圆凳”', qty: 5 - 10 }]), { label: '商品“圆凳”', qty: -5 });
  // 多规格：逐个规格与商品合计都要查
  assert.deepEqual(
    findNegativeFinalStock([{ label: '规格“35CM”', qty: 3 }, { label: '规格“40CM”', qty: -1 }, { label: '商品“蒸笼”', qty: 2 }]),
    { label: '规格“40CM”', qty: -1 },
  );
});

// ---------------------------------------------------------------- 3. 路由锁序契约

function indexOfOrFail(source: string, needle: string, label: string) {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

/** 只统计真正发出的 SQL 行锁，注释里提到的 `FOR UPDATE` 不算 */
function countSqlForUpdate(source: string): number {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .filter((line) => line.includes('FOR UPDATE'))
    .length;
}

test('POST /api/sales 先锁 customers，再 lockProducts → lockProductVariants → lockFundAccounts', () => {
  const customerLock = indexOfOrFail(salesCreate, 'FROM customers WHERE id = ${d.customerId} FOR UPDATE', '客户行锁');
  const products = indexOfOrFail(salesCreate, 'await lockProducts(tx, uniqueProdIds)', '商品批量锁');
  indexOfOrFail(salesCreate, 'const uniqueVariantIds = sortedUniqueIds(resolvedItems.map((i) => i.variantId));', '规格 ID 排序去重');
  const variants = indexOfOrFail(salesCreate, 'await lockProductVariants(tx, uniqueVariantIds)', '规格批量锁');
  const accounts = indexOfOrFail(salesCreate, 'await lockFundAccounts(tx, [accountId])', '资金账户锁');
  assert.ok(customerLock < products && products < variants && variants < accounts,
    '锁序必须是 customers → products → product_variants → fund_accounts');
  assert.equal(countSqlForUpdate(salesCreate), 1, '只有 customers 一条确定性 FOR UPDATE，商品/规格/账户都走统一 helper');
});

test('销售改单/作废：合并旧流水账户与新账户后按 id 升序一次锁齐，回滚阶段不再逐行取锁', () => {
  assert.match(salesEdit, /const lockedAccountIds = await lockFundAccounts\(tx, \[\.\.\.oldFlows\.map\(\(flow\) => flow\.accountId\), newAccountId\]\)/);
  assert.match(salesEdit, /await lockFundAccounts\(tx, voidFlows\.map\(\(flow\) => flow\.accountId\)\)/);
  assert.match(salesEdit, /await lockCustomers\(tx, \[oldOrder\.customerId, newCustomerId\]\)/);
  // v2.1.93：开票/打印标记改在事务内先 FOR UPDATE 重读（第三条 sales_orders 锁，只锁一行）
  assert.equal(countSqlForUpdate(salesEdit), 3, '作废 + 改单 + 开票/打印标记各一条 sales_orders 主单据锁');
});

test('销售改单：负库存判定移到「应用完新明细之后、写回库存之前」，且移除回滚阶段误拒', () => {
  assert.doesNotMatch(salesEdit, /改单回滚后规格库存将为负数/);
  assert.doesNotMatch(salesEdit, /回滚后库存 \$\{st\.qty\}，不足以出库/);
  const applyStep = indexOfOrFail(salesEdit, '// 第三步：若新状态为 COMPLETED 且非 QUOTE，应用新库存、新欠款与新资金流水', '第三步');
  const finalCheck = indexOfOrFail(salesEdit, 'findNegativeFinalStock(', '终态库存校验');
  const persist = indexOfOrFail(salesEdit, 'await tx.salesOrderItem.deleteMany({ where: { orderId: id } });', '写回明细');
  assert.ok(applyStep < finalCheck && finalCheck < persist, '终态库存校验必须在应用新明细之后、落库之前');
  assert.match(salesEdit, /if \(!allowNeg\) \{[\s\S]{0,400}findNegativeFinalStock\(\[\{ label: `商品“\$\{st\.name\}”`, qty: st\.qty \}\]\)/,
    '单规格分支必须按最终库存判负（补上改草稿/删商品的终态拦截）');
});

test('销售改单：资金账户按「旧流水回滚 + 新流水」净变动校验最终余额 >= 0', () => {
  const deltas = indexOfOrFail(salesEdit, 'const accountDeltas = accumulateAccountDeltas([', '净变动汇总');
  const rollback = salesEdit.indexOf("delta: rollbackAccountDelta(flow.direction === FundDirection.IN ? 'IN' : 'OUT', Number(flow.amount))", deltas);
  assert.ok(rollback > deltas, '改单路径必须把旧流水回滚计入净变动');
  const newFlow = indexOfOrFail(salesEdit, "delta: signedAccountDelta(oldOrder.orderType === 'RETURN' ? 'OUT' : 'IN', receivedAmount)", '新流水');
  const check = indexOfOrFail(salesEdit, 'findInsufficientFundAccount(balancesAfterLock, accountDeltas)', '余额校验');
  assert.ok(deltas < rollback && rollback < newFlow && newFlow < check);
  assert.match(salesEdit, /作废后资金账户「\$\{accountName\}」余额将为/, '作废路径也要给出明确 400 提示');
});

test('销售导入：先收齐本批 customers/products/variants/fund_accounts 一次加锁，再写单据', () => {
  const customers = indexOfOrFail(salesImport, 'await lockCustomers(tx, prepared.map((entry) => entry.customerId))', '客户批量锁');
  const products = indexOfOrFail(salesImport, 'await lockProducts(tx, batchProductIds)', '商品批量锁');
  const variants = indexOfOrFail(salesImport, 'await lockProductVariants(tx, batchVariantIds)', '规格批量锁');
  const funds = indexOfOrFail(salesImport, 'await lockFundAccounts(tx, prepared.map((entry) => entry.ledgerAccountId))', '资金账户批量锁');
  const firstCreate = indexOfOrFail(salesImport, 'const order = await tx.salesOrder.create({', '建单');
  assert.ok(customers < products && products < variants && variants < funds && funds < firstCreate,
    '导入必须「先锁齐、后建单」，锁序 customers → products → product_variants → fund_accounts');
  assert.equal(countSqlForUpdate(salesImport), 0, '导入不再按 Excel 行序逐条 FOR UPDATE');
  assert.match(salesImport, /prepared\.flatMap\(\(entry\) => entry\.resolvedItems\.map\(\(item\) => item\.productId\)\)/, '商品集合来自本批全部明细');
});

test('商品导入：单规格更新与多规格更新都先按 id 升序批量锁 products → product_variants', () => {
  const products = indexOfOrFail(productsImport, 'const lockedProductIds = await lockProducts(tx, [...toUpdateList.map((item) => item.id), ...multiExistingIds.values()])', '商品批量锁');
  const variants = indexOfOrFail(productsImport, 'await lockProductVariants(tx, existingVariants.map((variant) => variant.id))', '规格批量锁');
  assert.ok(products < variants);
  assert.equal(countSqlForUpdate(productsImport), 0, '商品导入不再按 Excel 行序逐条 FOR UPDATE');
});

test('进货改单：旧流水账户与新账户合并去重后一次锁齐，且在 products/product_variants 之后', () => {
  const suppliers = indexOfOrFail(purchasesEdit, 'await lockSuppliers(tx, [existing.supplierId, d.supplierId])', '供应商锁');
  const products = indexOfOrFail(purchasesEdit, 'await lockProducts(tx, allProdIds)', '商品锁');
  const variants = indexOfOrFail(purchasesEdit, 'await lockProductVariants(tx, variantIds)', '规格锁');
  const funds = indexOfOrFail(purchasesEdit, 'const lockedAccountIds = await lockFundAccounts(tx, [...oldFlows.map((flow) => flow.accountId), accountId])', '资金账户锁');
  assert.ok(suppliers < products && products < variants && variants < funds);
  assert.equal(countSqlForUpdate(purchasesEdit), 2, '只剩两条 purchase_orders 主单据锁（改单 + 作废各一条）');
});
