import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const sales = readFileSync('src/app/api/sales/route.ts', 'utf8');
const purchases = readFileSync('src/app/api/purchases/route.ts', 'utf8');
const partyGuards = readFileSync('src/lib/party-document-guards.ts', 'utf8');
const users = readFileSync('src/app/api/users/route.ts', 'utf8');
const roleManager = readFileSync('src/components/modules/RolePermissionsManager.tsx', 'utf8');

test('v2.0.8 inactive master data: 新销售单拒绝停用客户/商品/规格，历史退货分支维持兼容', () => {
  assert.match(sales, /SELECT id, name, is_default_walk_in, is_active, is_enabled FROM customers/);
  // v2.1.88：客户 is_active / is_enabled 拆分后判定抽到 src/lib/party-document-guards.ts，路由只调用共享函数
  assert.match(sales, /salesCreateCustomerBlockReason\(d\.orderType, \{/);
  assert.match(partyGuards, /if \(!customer\.isActive\) return '所选客户已删除，不能新建单据；请先恢复客户档案';/);
  assert.match(partyGuards, /if \(orderType !== 'RETURN' && customer\.isEnabled === false\) return '所选客户已停用，不能新建销售单';/);
  assert.match(sales, /d\.orderType !== 'RETURN' && !prod\.isActive/);
  assert.match(sales, /isDisabled: true/);
  assert.match(sales, /d\.orderType !== 'RETURN' && variant\.isDisabled/);
});

test('v2.0.8 inactive master data: 新采购单拒绝停用供应商/商品/规格', () => {
  assert.match(purchases, /SELECT id, name, is_active FROM suppliers/);
  assert.match(purchases, /!sups\[0\]\.is_active/);
  assert.match(purchases, /SELECT id, has_multi_spec, is_active FROM products/);
  assert.match(purchases, /!products\[0\]\.is_active/);
  assert.match(purchases, /initial_cost::float8 AS initial_cost, is_disabled/);
  assert.match(purchases, /if \(rows\[0\]\.is_disabled\)/);
});

test('新员工默认最小权限，管理员角色提升须经授权，编辑已有员工语义不变', () => {
  assert.match(users, /role: z\.enum\(\['ADMIN', 'STAFF'\]\)\.default\('STAFF'\)/);
  const createHandler = users.slice(users.indexOf('export async function POST'), users.indexOf('const updateUserSchema'));
  assert.ok(createHandler.indexOf('await requireElevatedAdmin()') < createHandler.indexOf('await readJsonBody(req)')); // v2.1.58：统一 readJsonBody
  assert.match(createHandler, /role: resolvedRole/);
  assert.match(createHandler, /指定的角色不存在/);
  assert.match(users, /role: z\.enum\(\['ADMIN', 'STAFF'\]\)\.optional\(\)/);
  assert.match(users, /if \(role !== undefined\) \{\s*data\.role = role;/);
  assert.match(roleManager, /roles\.find\(\(r\) => r\.baseRole === 'STAFF'\)/);
  assert.doesNotMatch(roleManager, /roles\[0\]/);
  assert.match(roleManager, /role: 'STAFF'/);
});
