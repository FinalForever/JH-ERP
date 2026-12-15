import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderStatus, PaymentStatus, UserRole } from '../src/generated/prisma/client';
import type { Prisma } from '../src/generated/prisma/client';
import { calculateSalesSettlement } from '../src/lib/sales-settlement';
import { assertSettlementWithinBalance, lockAndValidateAllocations } from '../src/lib/payment-allocation';
import { hasPermission } from '../src/lib/permissions';
import { serializeForRole } from '../src/lib/security';

const settlement = (overrides: Partial<Parameters<typeof calculateSalesSettlement>[0]> = {}) =>
  calculateSalesSettlement({
    orderType: 'SALE',
    status: 'COMPLETED',
    isDefaultWalkIn: false,
    receivableAmount: 100,
    requestedReceivedAmount: 0,
    ...overrides,
  });

test('sales settlement: retail completed sale is always paid in full', () => {
  assert.deepEqual(
    settlement({ isDefaultWalkIn: true, requestedReceivedAmount: 12.5 }),
    { receivedAmount: 100, unpaidAmount: 0, paymentStatus: PaymentStatus.PAID }
  );
});

test('sales settlement: wholesale partial payment keeps exact balance', () => {
  assert.deepEqual(
    settlement({ requestedReceivedAmount: 32.25 }),
    { receivedAmount: 32.25, unpaidAmount: 67.75, paymentStatus: PaymentStatus.PARTIAL }
  );
});

test('sales settlement: drafts preserve planned retail settlement without posting it', () => {
  assert.deepEqual(
    settlement({ status: 'DRAFT', isDefaultWalkIn: true, requestedReceivedAmount: 12.5 }),
    { receivedAmount: 12.5, unpaidAmount: 87.5, paymentStatus: PaymentStatus.PARTIAL }
  );
});

test('sales settlement: quotes keep their value but never create a receipt or debt', () => {
  assert.deepEqual(
    settlement({ orderType: 'QUOTE', requestedReceivedAmount: 0 }),
    { receivedAmount: 0, unpaidAmount: 0, paymentStatus: PaymentStatus.UNPAID }
  );
  assert.throws(
    () => settlement({ orderType: 'QUOTE', requestedReceivedAmount: 1 }),
    /报价单不支持收款或退款/
  );
});

test('sales settlement: overpayment and invalid numbers are rejected', () => {
  assert.throws(() => settlement({ requestedReceivedAmount: 100.01 }), /不能超过单据应收金额/);
  assert.throws(() => settlement({ receivableAmount: Number.NaN }), /单据应收金额无效/);
  assert.throws(() => settlement({ requestedReceivedAmount: -1 }), /实收\/退款金额无效/);
});

test('staff serialization removes sensitive finance and delivery data unless each permission is granted', () => {
  const source = {
    product: { purchasePrice: 12, costPrice: 10, unitCost: 8, grossProfit: 2 },
    customer: { contact: 'Private Contact', phone: '13800000000', address: 'private address', debtBalance: 5, creditLimit: 100 },
    order: { unpaidAmount: 5, receiverPhone: '13900000000', deliveryAddress: 'private delivery' },
    account: { balance: 20 },
  };
  const hidden = serializeForRole(source, UserRole.STAFF, {});
  assert.deepEqual(hidden, { product: {}, customer: {}, order: {}, account: {} });

  const visible = serializeForRole(source, UserRole.STAFF, {
    'sensitive.purchasePrice': true,
    'sensitive.costPrice': true,
    'sensitive.grossProfit': true,
    'sensitive.customerPhone': true,
    'sensitive.customerAddress': true,
    'sensitive.customerDebt': true,
    'sensitive.unpaidAmount': true,
    'sensitive.accountBalance': true,
  });
  assert.deepEqual(visible, source);
});

test('permissions: staff are deny-by-default and admin bypasses business permissions', () => {
  const staff = {
    isSuperAdmin: false,
    role: 'STAFF',
    permissions: { 'purchases.edit': true },
  } as unknown as Parameters<typeof hasPermission>[0];
  const staffWithoutPermission = {
    isSuperAdmin: false,
    role: 'STAFF',
    permissions: {},
  } as unknown as Parameters<typeof hasPermission>[0];
  const admin = {
    isSuperAdmin: false,
    role: 'ADMIN',
    permissions: {},
  } as unknown as Parameters<typeof hasPermission>[0];
  assert.equal(hasPermission(staff, 'purchases.edit'), true);
  assert.equal(hasPermission(staff, 'purchases.void'), false);
  assert.equal(hasPermission(staffWithoutPermission, 'sales.edit'), false);
  assert.equal(hasPermission(admin, 'sales.edit'), true);
});

function mockAllocationTx(options: {
  partyExists?: boolean;
  partyBalance?: number;
  order?: Record<string, unknown> | null;
} = {}) {
  /** v2.1.82：核销锁行改走 row-locks 的 `Prisma.sql` 对象形式，两种调用形式都要能读出 SQL 文本 */
  const sqlText = (arg: unknown): string => {
    if (Array.isArray(arg)) return (arg as string[]).join(' ');
    const strings = (arg as { strings?: readonly string[] } | null)?.strings;
    return Array.isArray(strings) ? strings.join(' ') : String(arg);
  };
  return {
    $queryRaw: async (arg: unknown) => {
      const sql = sqlText(arg).toLowerCase();
      if (sql.includes('sales_orders') || sql.includes('purchase_orders')) return [{ id: 'order-1' }];
      if (sql.includes('customers')) return options.partyExists === false ? [] : [{ id: 'party-1', outstanding_balance: options.partyBalance ?? 100 }];
      if (sql.includes('suppliers')) return options.partyExists === false ? [] : [{ id: 'party-1', outstanding_balance: options.partyBalance ?? 100 }];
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

test('allocation validation: accepts matching completed sales allocation', async () => {
  const result = await lockAndValidateAllocations(
    mockAllocationTx(),
    'RECEIPT',
    'party-1',
    [{ orderId: 'order-1', amount: 40 }],
    40
  );
  assert.deepEqual(result, [{ orderId: 'order-1', amount: 40 }]);
});

test('allocation validation: rejects duplicates, mismatched totals and over-allocation', async () => {
  const tx = mockAllocationTx();
  await assert.rejects(
    lockAndValidateAllocations(tx, 'RECEIPT', 'party-1', [
      { orderId: 'order-1', amount: 10 },
      { orderId: 'order-1', amount: 10 },
    ], 20),
    /核销单据不能重复/
  );
  await assert.rejects(
    lockAndValidateAllocations(tx, 'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 10 }], 11),
    /核销合计必须等于/
  );
  await assert.rejects(
    lockAndValidateAllocations(tx, 'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 61 }], 61),
    /超过销售单.*未收余额/
  );
});

test('allocation validation: rejects mismatched party, incomplete orders and missing counterparties', async () => {
  await assert.rejects(
    lockAndValidateAllocations(
      mockAllocationTx({ order: { id: 'order-1', orderNo: 'XSD-1', status: OrderStatus.COMPLETED, orderType: 'SALE', customerId: 'other-customer', unpaidAmount: 60 } }),
      'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 10 }], 10
    ),
    /所属客户与收款客户不一致/
  );
  await assert.rejects(
    lockAndValidateAllocations(
      mockAllocationTx({ order: { id: 'order-1', orderNo: 'XSD-1', status: OrderStatus.DRAFT, orderType: 'SALE', customerId: 'party-1', unpaidAmount: 60 } }),
      'RECEIPT', 'party-1', [{ orderId: 'order-1', amount: 10 }], 10
    ),
    /未完成或不可核销/
  );
  await assert.rejects(
    lockAndValidateAllocations(mockAllocationTx({ partyExists: false }), 'RECEIPT', 'party-1', [], 10),
    /客户不存在/
  );
});

test('allocation validation: purchase payments require matching supplier and outstanding balance', async () => {
  const result = await lockAndValidateAllocations(
    mockAllocationTx(), 'PAYMENT', 'party-1', [{ orderId: 'order-1', amount: 25 }], 25
  );
  assert.deepEqual(result, [{ orderId: 'order-1', amount: 25 }]);
  await assert.rejects(
    lockAndValidateAllocations(
      mockAllocationTx({ order: { id: 'order-1', orderNo: 'JHD-1', status: OrderStatus.COMPLETED, supplierId: 'wrong-supplier', unpaidAmount: 60 } }),
      'PAYMENT', 'party-1', [{ orderId: 'order-1', amount: 10 }], 10
    ),
    /所属供应商与付款供应商不一致/
  );
});

test('settlement validation: direct receipts and payments cannot exceed party balance', () => {
  assert.doesNotThrow(() => assertSettlementWithinBalance('RECEIPT', 100, 100));
  assert.doesNotThrow(() => assertSettlementWithinBalance('PAYMENT', 25.5, 25.5));
  assert.throws(() => assertSettlementWithinBalance('RECEIPT', 100.01, 100), /超过客户当前欠款余额/);
  assert.throws(() => assertSettlementWithinBalance('PAYMENT', 25.51, 25.5), /超过供应商当前应付欠款余额/);
  assert.throws(() => assertSettlementWithinBalance('RECEIPT', 1, -1), /余额无效/);
});

test('allocation validation: settlement amount is also bounded by aggregate party balance', async () => {
  await assert.rejects(
    lockAndValidateAllocations(mockAllocationTx({ partyBalance: 10 }), 'RECEIPT', 'party-1', [], 10.01),
    /超过客户当前欠款余额/
  );
  await assert.rejects(
    lockAndValidateAllocations(mockAllocationTx({ partyBalance: 10 }), 'PAYMENT', 'party-1', [], 10.01),
    /超过供应商当前应付欠款余额/
  );
});
