import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { OrderStatus, Prisma } from '../src/generated/prisma/client';
import { lockAndValidateAllocations } from '../src/lib/payment-allocation';

/**
 * v2.1.91 单测：收付款链路拦截已软删除往来方、通知配置局部 PATCH 的 SSRF 闸门、打印模板导入默认锁
 *
 *  1. `src/lib/payment-allocation.ts` 的 `validateLockedAllocations` 过去只读往来方余额，不读 `is_active`：
 *     已软删除的客户/供应商仍可被收款/付款、核销、快捷收款写入，欠款/应付挂在列表与对账都看不到的档案上。
 *     现在锁后重读的一行里带上 `is_active`，命中软删除直接拒绝。四条写入路径都要有闸门：
 *     核销校验（`validateLockedAllocations`）、`POST /api/finance`、`POST /api/customers/[id]/collect`、
 *     `PUT /api/finance/orders/[id]`（目标往来方 + 原往来方已删除时的「改单复活余额」入口）。
 *  2. 通知配置 PATCH 的 webhook DNS/内网校验用「本次 PATCH 之后的开关状态」判定，不再只看请求体里有没有
 *     `notificationWebhookEnabled`——只改 URL 就能绕过 SSRF 闸门。账套与超管两条路由同一口径，SMTP 同步对齐。
 *  3. `POST /api/print-templates/import` 在事务开头按 `docType` 去重升序取 `jh-erp:print-template-default:` 咨询锁，
 *     与「新建模板 / 设默认」共用同一把锁，避免并发导入给同一单类型留下多条默认模板。
 *
 * 真库行为（软删除往来方上的核销、咨询锁在 PostgreSQL 上可执行）在
 * `tests/v2.1.91-party-and-print-guards-integration.test.ts`。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

/** 隔离注释，避免注释里写的旧写法被当成代码断言 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 1. 核销：软删除往来方

function mockAllocationTx(options: {
  partyExists?: boolean;
  /** 不传 = 老替身/老查询没有这一列，不应被当成「已删除」 */
  partyActive?: boolean;
  partyBalance?: number;
  order?: Record<string, unknown> | null;
} = {}) {
  const sqlText = (arg: unknown): string => {
    if (Array.isArray(arg)) return (arg as string[]).join(' ');
    const strings = (arg as { strings?: readonly string[] } | null)?.strings;
    return Array.isArray(strings) ? strings.join(' ') : String(arg);
  };
  return {
    $queryRaw: async (arg: unknown) => {
      const sql = sqlText(arg).toLowerCase();
      if (sql.includes('sales_orders') || sql.includes('purchase_orders')) return [{ id: 'order-1' }];
      if (sql.includes('customers') || sql.includes('suppliers')) {
        if (options.partyExists === false) return [];
        return [{
          id: 'party-1',
          outstanding_balance: options.partyBalance ?? 100,
          ...(options.partyActive === undefined ? {} : { is_active: options.partyActive }),
        }];
      }
      return [];
    },
    salesOrder: {
      findUnique: async () => options.order ?? {
        id: 'order-1',
        orderNo: 'XSD-1',
        status: OrderStatus.COMPLETED,
        orderType: 'SALE',
        customerId: 'party-1',
        unpaidAmount: 60,
      },
    },
    purchaseOrder: {
      findUnique: async () => options.order ?? {
        id: 'order-1',
        orderNo: 'JHD-1',
        status: OrderStatus.COMPLETED,
        supplierId: 'party-1',
        unpaidAmount: 60,
      },
    },
  } as unknown as Prisma.TransactionClient;
}

test('v2.1.91 核销/收款/付款：持锁读到 is_active = false 的往来方一律拒绝', async () => {
  await assert.rejects(
    lockAndValidateAllocations(mockAllocationTx({ partyActive: false }), 'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 40 }], 40),
    /客户已删除，请先恢复客户档案后再收款/,
  );
  await assert.rejects(
    lockAndValidateAllocations(mockAllocationTx({ partyActive: false }), 'PAYMENT', 'party-1', [{ orderId: 'order-1', amount: 25 }], 25),
    /供应商已删除，请先恢复供应商档案后再付款/,
  );

  // 启用中照常放行
  assert.deepEqual(
    await lockAndValidateAllocations(mockAllocationTx({ partyActive: true }), 'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 40 }], 40),
    [{ orderId: 'order-1', amount: 40 }],
  );
  // 行里没有 is_active（旧替身/旧查询）不被当成已删除——闸门只在明确 false 时拦
  assert.deepEqual(
    await lockAndValidateAllocations(mockAllocationTx(), 'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 40 }], 40),
    [{ orderId: 'order-1', amount: 40 }],
  );
});

test('v2.1.91 核销校验源码契约：往来方查询读 is_active，删除闸门先于余额闸门', () => {
  const source = read('src/lib/payment-allocation.ts');
  assert.match(source, /SELECT id, is_active, debt_balance::float8 AS outstanding_balance FROM customers WHERE id = \$\{partyId\}/);
  assert.match(source, /SELECT id, is_active, payable_balance::float8 AS outstanding_balance FROM suppliers WHERE id = \$\{partyId\}/);
  const existence = source.indexOf("if (partyRows.length === 0) throw new Error(kind === 'RECEIPT' ? '客户不存在' : '供应商不存在');");
  const deleted = source.indexOf('if (partyRows[0].is_active === false) {');
  const balance = source.indexOf('assertSettlementWithinBalance(kind, totalSettled, partyRows[0].outstanding_balance);');
  assert.ok(existence >= 0 && deleted > existence && balance > deleted, '顺序：存在性 → 软删除 → 余额');
  assert.match(source, /'客户已删除，请先恢复客户档案后再收款' : '供应商已删除，请先恢复供应商档案后再付款'/);
});

// ================================================================ 1b. 三条写入路由的闸门

test('v2.1.91 POST /api/finance：锁住往来方后校验 is_active', () => {
  const source = read('src/app/api/finance/route.ts');
  assert.match(source, /SELECT id, is_active, debt_balance::float8 AS debt_balance FROM customers WHERE id = \$\{d\.customerId\} FOR UPDATE/);
  assert.match(source, /SELECT id, is_active, payable_balance::float8 AS payable_balance FROM suppliers WHERE id = \$\{d\.supplierId\} FOR UPDATE/);
  assert.match(source, /if \(rows\[0\]\.is_active === false\) throw new Error\('客户已删除，请先恢复客户档案后再收款'\);/);
  assert.match(source, /if \(rows\[0\]\.is_active === false\) throw new Error\('供应商已删除，请先恢复供应商档案后再付款'\);/);
  // 闸门在写账户、写欠款之前
  const customerGuard = source.indexOf("if (rows[0].is_active === false) throw new Error('客户已删除，请先恢复客户档案后再收款');");
  const accountWrite = source.indexOf('const acc = await tx.fundAccount.update({');
  const debtWrite = source.indexOf('data: { debtBalance: { decrement: amount } },');
  assert.ok(customerGuard > 0 && accountWrite > customerGuard && debtWrite > customerGuard);
});

test('v2.1.91 快捷收款：锁客户后校验 is_active，且在写流水之前', () => {
  const source = read('src/app/api/customers/[id]/collect/route.ts');
  const lock = source.indexOf('await lockCustomers(tx, [customerId]);');
  const select = source.indexOf('select: { id: true, name: true, debtBalance: true, isActive: true },');
  const guard = source.indexOf("if (customer.isActive === false) throw new Error('客户已删除，请先恢复客户档案后再收款');");
  const flowCreate = source.indexOf('const fundFlow = await tx.fundFlow.create({');
  assert.ok(lock > 0 && select > lock, '锁客户之后才重读（读的是锁住的行）');
  assert.ok(guard > select && flowCreate > guard, '判定在写资金流水之前');
});

test('v2.1.91 PUT /api/finance/orders/[id]：目标往来方与「原往来方已删除」两道闸门', () => {
  const source = read('src/app/api/finance/orders/[id]/route.ts');
  const patch = source.slice(source.indexOf('export async function PUT'), source.indexOf('export async function PATCH'));
  const partyLock = patch.indexOf('await lockAllocationParty(tx, kind, [snapshot.customerId, snapshot.supplierId, targetPartyId]);');
  const targetRead = patch.indexOf('select: { id: true, isActive: true }');
  const targetGuard = patch.indexOf('if (partyRow.isActive === false) {');
  const originalGuard = patch.indexOf("if (voidPartyBlockReason(isReceipt ? 'customer' : 'supplier', originalParty, oldTotalSettled)) {");
  const rollback = patch.indexOf('await rollbackFlowEffects(tx, existing, { accountBalances: lockedBalance });');
  assert.ok(partyLock > 0 && targetRead > partyLock, '目标往来方在加锁之后重读');
  assert.ok(targetGuard > targetRead, '目标往来方 is_active 闸门');
  assert.ok(originalGuard > targetGuard, '原往来方闸门在目标闸门之后（同一把锁内）');
  assert.ok(rollback > originalGuard, '两道闸门都在回滚账务之前');
  assert.match(patch, /客户已删除，请先恢复客户档案后再修改收款单/);
  assert.match(patch, /原收款客户已删除，请先恢复客户档案后再改单/);
  assert.match(patch, /原付款供应商已删除，请先恢复供应商档案后再改单/);
  assert.match(patch, /const oldTotalSettled = round2\(\s*Number\(snapshot\.amount\) \+ Number\(snapshot\.discountAmount \|\| 0\) \+ Number\(snapshot\.prepayDeduct \|\| 0\),\s*\);/);
});

// ================================================================ 2. 通知配置 SSRF 闸门

test('v2.1.91 通知配置 PATCH：按 effectiveWebhookEnabled 判定，只改 URL 也走 DNS/内网校验', () => {
  for (const file of ['src/app/api/notifications/tenant/route.ts', 'src/app/api/superadmin/notifications/route.ts']) {
    const source = read(file);
    const code = codeOnly(source);
    assert.match(code, /const effectiveWebhookEnabled = parsed\.data\.notificationWebhookEnabled \?\? current\.notificationWebhookEnabled;/, `${file} 缺少 effectiveWebhookEnabled`);
    assert.match(code, /const effectiveSmtpEnabled = parsed\.data\.notificationEmailEnabled \?\? current\.notificationEmailEnabled;/, `${file} 缺少 effectiveSmtpEnabled`);
    assert.match(code, /const smtpNewlyEnabled = effectiveSmtpEnabled === true && current\.notificationEmailEnabled !== true;/, `${file} SMTP 仍看请求体`);
    assert.match(code, /const webhookNewlyEnabled = effectiveWebhookEnabled === true && current\.notificationWebhookEnabled !== true;/, `${file} webhook 仍看请求体`);
    assert.match(code, /if \(\(webhookChanged \|\| webhookNewlyEnabled\) && effectiveWebhookEnabled === true && effectiveWebhook\) \{/, `${file} 校验条件仍可能整段跳过`);
    assert.doesNotMatch(code, /&& parsed\.data\.notificationWebhookEnabled === true && effectiveWebhook/, `${file} 仍用请求体开关判闸门`);
  }
});

// ================================================================ 3. 打印模板导入的默认锁

test('v2.1.91 打印模板导入：事务开头按 docType 去重升序取默认模板咨询锁', () => {
  const source = read('src/app/api/print-templates/import/route.ts');
  const txStart = source.indexOf('const createdList = await prisma.$transaction(async (tx) => {');
  const lockLoop = source.indexOf('for (const docType of Array.from(new Set(validated.map((item) => item.docType))).sort()) {');
  const lockSql = source.indexOf('pg_advisory_xact_lock(hashtext(${defaultLockKey}))');
  const existingRead = source.indexOf('const existing = await tx.printTemplate.findMany({');
  const firstCreate = source.indexOf('const created = await tx.printTemplate.create({');
  assert.ok(txStart > 0, '导入仍在事务内');
  assert.ok(lockLoop > txStart && lockSql > lockLoop, '咨询锁在事务开头、读已有模板之前');
  assert.ok(existingRead > lockLoop && firstCreate > existingRead, '读 default 状态与写入都在锁内');
  assert.match(source, /const defaultLockKey = `jh-erp:print-template-default:\$\{docType\}`;/);
  assert.equal((source.match(/pg_advisory_xact_lock/g) || []).length, 1, '同一事务只取一轮锁');
  // 与新建/设默认用同一把锁名
  for (const file of ['src/app/api/print-templates/route.ts', 'src/app/api/print-templates/[id]/route.ts']) {
    assert.match(read(file), /`jh-erp:print-template-default:\$\{/);
  }
});
