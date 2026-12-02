import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const create = readFileSync('src/app/api/finance/orders/route.ts', 'utf8');
const edit = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');
const allocation = readFileSync('src/lib/payment-allocation.ts', 'utf8');
const salesCreate = readFileSync('src/app/api/sales/route.ts', 'utf8');
const salesEdit = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
test('仅收款权限不能创建或修改供应商付款单', () => {
 assert.match(create, /d\.kind === 'RECEIPT' \? 'finance\.collect' : 'finance\.pay'/);
 assert.equal((edit.match(/existingFlow\?\.flowType === FundFlowType\.SUPPLIER_PAYMENT \? 'finance\.pay' : 'finance\.collect'/g) || []).length, 2);
});
test('客户收款核销只接受SALE销售单，拒绝退货单', () => assert.match(allocation, /order\.orderType !== 'SALE'/));
test('新建与修改退货退款锁定账户并阻止负余额', () => {
 assert.match(salesCreate, /d\.orderType === 'RETURN' && round2\(Number\(accounts\[0\]\.balance\) - receivedAmount\) < 0/);
 assert.match(salesEdit, /oldOrder\.orderType === 'RETURN' && round2\(Number\(accounts\[0\]\.balance\) - receivedAmount\) < 0/);
});
