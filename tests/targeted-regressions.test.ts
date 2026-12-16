import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { OrderStatus } from '../src/generated/prisma/client';
import type { Prisma } from '../src/generated/prisma/client';
import { generateDocNo } from '../src/lib/sequence';
import { lockAndValidateAllocations } from '../src/lib/payment-allocation';

const importRoute = readFileSync('src/app/api/sales/import/route.ts', 'utf8');

test('sales import: POST and template GET both require sales.import', () => {
  const postBody = importRoute.slice(importRoute.indexOf('export async function POST'));
  const getBody = importRoute.slice(importRoute.indexOf('export async function GET'), importRoute.indexOf('export async function POST'));
  // v2.2.05：导入路由新增 hasPermission（低于进货价开单的 sensitive.belowPurchase 闸门）
  assert.match(importRoute, /import \{ hasPermission, requirePermission \} from '@\/lib\/permissions'/);
  assert.match(postBody, /const auth = await requireAuth\(\);[\s\S]*?requirePermission\(auth\.user, 'sales\.import'\)/);
  assert.match(getBody, /const auth = await requireAuth\(\);[\s\S]*?requirePermission\(auth\.user, 'sales\.import'\)/);
});

function sequenceTx(maxSeq: number, seenSql: string[]) {
  return {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join(' ');
      seenSql.push(sql);
      if (sql.includes('INSERT INTO doc_sequences')) return [{ last_seq: maxSeq + 1 }];
      return [{ max_seq: maxSeq }];
    },
  } as unknown as Prisma.TransactionClient;
}

const fixedDate = new Date('2026-11-26T12:00:00.000Z');

test('document sequence: huge imported suffix is bounded before cast and cannot overflow', async () => {
  const sql: string[] = [];
  const docNo = await generateDocNo(sequenceTx(0, sql), 'XSD', fixedDate);
  assert.equal(docNo, 'XSD202611260001');
  const lookup = sql.find((statement) => statement.includes('FROM (SELECT')) ?? '';
  assert.match(lookup, /length\(digits\) < 10/);
  assert.match(lookup, /digits <= '2147483647'/);
  assert.doesNotMatch(lookup, /CAST\(NULLIF\(regexp_replace/);
  assert.match(sql.find((statement) => statement.includes('INSERT INTO doc_sequences')) ?? '', /ON CONFLICT[\s\S]*GREATEST\(doc_sequences\.last_seq/);
});

test('document sequence: normal imported suffix continues from its maximum', async () => {
  const sql: string[] = [];
  const docNo = await generateDocNo(sequenceTx(42, sql), 'XSD', fixedDate);
  assert.equal(docNo, 'XSD202611260043');
  assert.ok(sql.some((statement) => statement.includes("digits <= '2147483647'")));
});

function allocationTx(orderType: string) {
  /** v2.1.82：锁行走 row-locks 的 `Prisma.sql` 对象形式，这里两种形式都支持 */
  const sqlText = (arg: unknown): string => {
    if (Array.isArray(arg)) return (arg as string[]).join(' ');
    const strings = (arg as { strings?: readonly string[] } | null)?.strings;
    return Array.isArray(strings) ? strings.join(' ') : String(arg);
  };
  return {
    $queryRaw: async (arg: unknown) => {
      const sql = sqlText(arg).toLowerCase();
      if (sql.includes('sales_orders')) return [{ id: 'order-1' }];
      if (sql.includes('customers')) return [{ id: 'customer-1', outstanding_balance: 100 }];
      return [];
    },
    salesOrder: {
      findUnique: async () => ({
        id: 'order-1', orderNo: 'XSD-1', status: OrderStatus.COMPLETED,
        orderType, customerId: 'customer-1', unpaidAmount: 60,
      }),
    },
  } as unknown as Prisma.TransactionClient;
}

test('receipt allocations accept completed SALE and reject QUOTE and RETURN orders', async () => {
  const args = ['RECEIPT' as const, 'customer-1', [{ orderId: 'order-1', amount: 10 }], 10] as const;
  assert.deepEqual(await lockAndValidateAllocations(allocationTx('SALE'), ...args), [{ orderId: 'order-1', amount: 10 }]);
  await assert.rejects(lockAndValidateAllocations(allocationTx('QUOTE'), ...args), /未完成或不可核销/);
  await assert.rejects(lockAndValidateAllocations(allocationTx('RETURN'), ...args), /未完成或不可核销/);
});
