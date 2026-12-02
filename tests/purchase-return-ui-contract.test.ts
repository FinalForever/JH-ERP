import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const manager = readFileSync('src/components/modules/PurchaseReturnManager.tsx', 'utf8');
const purchases = readFileSync('src/components/modules/PurchasesView.tsx', 'utf8');

test('采购退货界面提供来源选择、退货估算、服务端提交和作废确认', () => {
  assert.match(purchases, /采购退货/);
  assert.match(manager, /sourceOrders=1&supplierId=/);
  assert.match(manager, /剩余可退/);
  assert.match(manager, /预估退货金额/);
  assert.match(manager, /预计抵扣供应商欠款/);
  assert.match(manager, /需退款/);
  assert.match(manager, /sourcePurchaseOrderItemId/);
  assert.match(manager, /appConfirm\(/);
  assert.match(manager, /action: 'void'/);
  assert.match(manager, /appAlert\(/);
  assert.doesNotMatch(manager, /window\.(confirm|alert)\(/);
  assert.doesNotMatch(manager, /stockQty|payableBalance\s*:\s*\{/i);
});
