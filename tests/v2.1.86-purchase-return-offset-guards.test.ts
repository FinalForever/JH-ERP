import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { OrderStatus } from '../src/generated/prisma/enums';
import {
  PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE,
  hasActivePurchaseReturnOffset,
} from '../src/lib/purchase-return-offset';

/**
 * v2.1.86 单测：采购退货 FIFO 冲抵的跨单状态机闸门（源码契约 + 判定逻辑）
 *
 * 漏洞：对供应商 S 的进货单 A 退货时，退款优先冲 S 的应付，按日期最早的未付单据 FIFO 分摊，
 * 每笔冲减写一条 `purchaseReturnDebtAllocation`。所以进货单 B 的 `payableAmount` / `unpaidAmount`
 * 可能被**别人**的退货单改小。而 `PUT` / `PATCH /api/purchases/[id]` 旧代码只查
 * `purchaseReturn.sourcePurchaseOrderId = B`，查不到「他单退货冲本单」：
 *   - 改单 B：按新明细重算应付，冲减被抹平；退货单里的 allocation 还在，日后作废退货单再加回来 → 应付虚增。
 *   - 作废 B：按被冲小的 unpaid 回减供应商应付，退货单作废时又按 allocation 补一次 → 同一笔钱减一补一。
 *
 * 这里钉住三件事：
 *  1. 两条路由都在事务里、在各自第一笔业务写入之前调用同一个闸门 `hasActivePurchaseReturnOffset`；
 *  2. 闸门只认**有效**退货单（`return.status !== VOIDED`），已作废退货单留下的分摊不拦；
 *  3. 数据库侧的关系字段与索引确实支持这个查询（关系名 `return`、`purchaseOrderId` 有索引）。
 *
 * 真库行为由 `tests/v2.1.86-purchase-return-offset-guard-integration.test.ts` 在 PGlite 上验证。
 */

const purchaseRoute = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
const helperSource = readFileSync('src/lib/purchase-return-offset.ts', 'utf8');
const schema = readFileSync('prisma/schema.prisma', 'utf8');
const returnsCreate = readFileSync('src/app/api/purchases/returns/route.ts', 'utf8');
const returnsVoid = readFileSync('src/app/api/purchases/returns/[id]/route.ts', 'utf8');

function handlerOf(source: string, name: 'PUT' | 'PATCH'): string {
  const start = source.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `未找到 ${name} 处理器`);
  const rest = source.slice(start + 1);
  const nextHandler = rest.search(/\nexport (async )?function /);
  return nextHandler >= 0 ? rest.slice(0, nextHandler) : rest;
}

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

// ---------------------------------------------------------------- 1. 判定逻辑

test('闸门按「本单 + 有效退货单」查冲抵分摊：一条都没有才放行', async () => {
  const calls: unknown[] = [];
  const stub = (count: number) => ({
    purchaseReturnDebtAllocation: {
      count: async (args: unknown) => {
        calls.push(args);
        return count;
      },
    },
  });

  assert.equal(await hasActivePurchaseReturnOffset(stub(0) as never, 'po_b'), false, '没有冲抵分摊 → 放行');
  assert.equal(await hasActivePurchaseReturnOffset(stub(1) as never, 'po_b'), true, '有冲抵分摊 → 拦下');
  assert.equal(await hasActivePurchaseReturnOffset(stub(3) as never, 'po_b'), true, '多笔分录同样拦下');

  assert.deepEqual(
    calls[0],
    { where: { purchaseOrderId: 'po_b', return: { status: { not: OrderStatus.VOIDED } } } },
    '必须按 purchaseOrderId 查、并按来源退货单状态过滤 VOIDED',
  );
});

test('提示语明确指出原因与下一步（先作废相关退货单）', () => {
  assert.equal(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE, '该进货单已被采购退货冲抵应付，请先作废相关退货单后再操作');
  assert.ok(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE.includes('采购退货冲抵应付'));
  assert.ok(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE.includes('先作废相关退货单'));
});

// ---------------------------------------------------------------- 2. 路由契约

test('PUT 改单：拿到 purchase_orders 行锁后、任何金额写入之前调用闸门', () => {
  const handler = handlerOf(purchaseRoute, 'PUT');
  const lock = indexOfOrFail(handler, 'SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE', 'PUT 行锁');
  const guard = indexOfOrFail(
    handler,
    'if (await hasActivePurchaseReturnOffset(tx, existing.id)) throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);',
    'PUT 冲抵闸门',
  );
  assert.ok(lock < guard, '闸门必须在行锁之后（锁后再读，避免读到未提交/过期状态）');
  for (const [label, needle] of [
    ['应付重算', 'const payableAmount = round2(itemsData.reduce'],
    ['明细重写', 'purchaseOrderItem'],
    ['主单落库', 'const saved = await tx.purchaseOrder.update'],
  ] as const) {
    const write = indexOfOrFail(handler, needle, `PUT ${label}`);
    assert.ok(guard < write, `闸门必须先于「${label}」`);
  }
  assert.equal(
    handler.split('hasActivePurchaseReturnOffset(').length - 1,
    1,
    'PUT 只调用一次闸门（放在所有分支之前，forceOverwrite 也不能绕过）',
  );
});

test('PATCH 作废：拿到行锁后、回滚库存与供应商应付之前调用闸门', () => {
  const handler = handlerOf(purchaseRoute, 'PATCH');
  const lock = indexOfOrFail(handler, 'SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE', 'PATCH 行锁');
  const guard = indexOfOrFail(
    handler,
    'if (await hasActivePurchaseReturnOffset(tx, existing.id)) throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);',
    'PATCH 冲抵闸门',
  );
  assert.ok(lock < guard, '闸门必须在行锁之后');
  const supplierDecrement = indexOfOrFail(handler, 'payableBalance: { decrement: oldUnpaid }', '作废回减供应商应付');
  const statusWrite = indexOfOrFail(handler, 'status: OrderStatus.VOIDED, voidedAt: new Date()', '作废落库');
  assert.ok(guard < supplierDecrement, '闸门必须先于「供应商应付回减」');
  assert.ok(guard < statusWrite, '闸门必须先于「主单置作废」');
  assert.equal(handler.split('hasActivePurchaseReturnOffset(').length - 1, 1, 'PATCH 只调用一次闸门');
});

test('两条路由都保留原有「本单是退货来源」校验，两个方向都拦', () => {
  for (const name of ['PUT', 'PATCH'] as const) {
    const handler = handlerOf(purchaseRoute, name);
    assert.ok(
      handler.includes('sourcePurchaseOrderId: existing.id, status: { not: OrderStatus.VOIDED }'),
      `${name} 仍须拦住「本单自己有有效退货」的情况`,
    );
  }
});

test('闸门走事务客户端 tx，不用全局 prisma（必须在同一事务里读，跟着整笔回滚）', () => {
  assert.ok(purchaseRoute.includes("import { hasActivePurchaseReturnOffset, PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE } from '@/lib/purchase-return-offset';"));
  assert.ok(!purchaseRoute.includes('hasActivePurchaseReturnOffset(prisma'), '闸门不能用全局 prisma 读');
  assert.ok(helperSource.includes("where: { purchaseOrderId, return: { status: { not: OrderStatus.VOIDED } } }"));
  assert.ok(helperSource.includes('Prisma.TransactionClient'), '闸门参数类型必须是事务客户端');
});

// ---------------------------------------------------------------- 3. 数据库关系与索引

test('schema：PurchaseReturnDebtAllocation 关系名为 return，purchaseOrderId 有索引（闸门查询可走索引）', () => {
  const model = schema.slice(
    indexOfOrFail(schema, 'model PurchaseReturnDebtAllocation {', '冲抵分摊模型'),
    indexOfOrFail(schema, '@@map("purchase_return_debt_allocations")', '冲抵分摊表名'),
  );
  assert.ok(model.includes('purchaseOrderId String         @map("purchase_order_id")'));
  assert.ok(model.includes('return          PurchaseReturn @relation(fields: [returnId], references: [id], onDelete: Cascade)'));
  assert.ok(model.includes('purchaseOrder   PurchaseOrder  @relation(fields: [purchaseOrderId], references: [id])'));
  assert.ok(model.includes('@@index([purchaseOrderId])'), '按 purchaseOrderId 查必须有索引');
});

// ---------------------------------------------------------------- 4. 关联链路只读核对

test('冲抵分摊只在退货建单时写入、随退货单级联删除，没有别的路由偷偷删改', async () => {
  const { readdirSync, statSync } = await import('node:fs');
  const path = await import('node:path');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      // Windows 下 path.join 产出反斜杠，统一转成正斜杠再与路由白名单比较
      const posixFull = full.replace(/\\/g, '/');
      if (!posixFull.endsWith('.ts') || posixFull.includes('generated')) continue;
      const source = readFileSync(full, 'utf8');
      if (!source.includes('purchaseReturnDebtAllocation')) continue;
      const allowed =
        posixFull.endsWith('src/app/api/purchases/[id]/route.ts') ||
        posixFull.endsWith('src/app/api/purchases/returns/route.ts') ||
        posixFull.endsWith('src/app/api/purchases/returns/[id]/route.ts') ||
        posixFull.endsWith('src/app/api/settings/backup/import/route.ts') ||
        posixFull.endsWith('src/app/api/settings/system-init/route.ts') ||
        posixFull.endsWith('src/lib/purchase-return-offset.ts');
      if (!allowed) offenders.push(full);
    }
  };
  walk('src/app/api');
  assert.deepEqual(offenders, [], '新增读写冲抵分摊的路由必须一并考虑跨单闸门');

  // 退货建单：先锁齐 FIFO 候选进货单，再为每笔冲减写一条分摊（不会冲到没锁的行上）
  const createGuard = indexOfOrFail(returnsCreate, 'if (debtOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError();', '候选集锁后复查');
  const allocationWrite = indexOfOrFail(returnsCreate, 'purchaseReturnDebtAllocation.create(', '冲抵分摊写入');
  assert.ok(createGuard < allocationWrite, '锁定候选集在前，写分摊在后');

  // 退货作废：按 allocation 逐笔把金额回补给被冲的进货单，再整笔回补供应商应付
  const allocationRestore = indexOfOrFail(returnsVoid, 'payableAmount: true, paidAmount: true, unpaidAmount: true', '作废回补读取');
  const supplierRestore = indexOfOrFail(returnsVoid, 'payableBalance: { increment: order.debtOffsetAmount }', '作废回补供应商');
  assert.ok(allocationRestore < supplierRestore, '先按单据回补，再回补供应商合计');
  assert.ok(
    returnsVoid.includes('const allocationHeaders = await tx.purchaseReturnDebtAllocation.findMany({ where: { returnId: id }, select: { purchaseOrderId: true } });'),
    '作废退货必须先锁齐被冲的进货单（与建单、改单同一锁序）',
  );
});
