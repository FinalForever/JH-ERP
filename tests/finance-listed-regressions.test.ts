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
 assert.equal((edit.match(/existingFlow\??\.flowType === FundFlowType\.SUPPLIER_PAYMENT \? 'finance\.pay' : 'finance\.collect'/g) || []).length, 1);
});
test('PATCH 按流水类型映射记录、收款和付款权限', () => {
 assert.match(edit, /function getPatchPermission\(flowType: FundFlowType \| undefined\): 'finance\.record' \| 'finance\.collect' \| 'finance\.pay'/);
 assert.match(edit, /if \(flowType === FundFlowType\.CUSTOMER_RECEIPT\) return 'finance\.collect'/);
 assert.match(edit, /if \(flowType === FundFlowType\.SUPPLIER_PAYMENT\) return 'finance\.pay'/);
 assert.match(edit, /return 'finance\.record'/);
});
test('PATCH 在备注或附件更新分支之前按流水类型执行授权', () => {
 const patch = edit.slice(edit.indexOf('export async function PATCH'));
 assert.match(patch, /requirePermission\(auth\.user, getPatchPermission\(existingFlow\?\.flowType\)\)/);
 assert.ok(patch.indexOf('requirePermission(auth.user, getPatchPermission(existingFlow?.flowType))') < patch.indexOf('// 行内修改备注或附件'));
 // v2.1.91：remark 判定收敛成 `wantsRemark`（同一判定，另加 sensitive.customerAddress 门禁）
 assert.match(patch, /const wantsRemark = typeof body\.remark === 'string' \|\| body\.remark === null;/);
 assert.match(patch, /if \(Array\.isArray\(body\.attachments\)\)/);
});
test('客户收款核销只接受SALE销售单，拒绝退货单', () => assert.match(allocation, /order\.orderType !== 'SALE'/));
test('新建与修改退货退款锁定账户并阻止负余额', () => {
 assert.match(salesCreate, /await lockFundAccounts\(tx, \[accountId\]\)/);
 assert.match(salesCreate, /d\.orderType === 'RETURN' && round2\(Number\(lockedAccount\.balance\) - receivedAmount\) < 0/);
 // v2.1.81：改单把旧流水账户与新账户合并锁齐，再按「旧流水回滚 + 新流水」净变动校验最终余额
 assert.match(salesEdit, /const lockedAccountIds = await lockFundAccounts\(tx, \[\.\.\.oldFlows\.map\(\(flow\) => flow\.accountId\), newAccountId\]\)/);
 assert.match(salesEdit, /findInsufficientFundAccount\(balancesAfterLock, accountDeltas\)/);
 assert.match(salesEdit, /退款金额超过账户可用余额/);
});
