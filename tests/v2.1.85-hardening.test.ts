import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { FundFlowType } from '../src/generated/prisma/enums';
import { flowPartyMismatchReason, normalizeFlowParty } from '../src/lib/fund-flow-party';
import { customerSoftDeleteBlockReason } from '../src/lib/customer-patch';
import { supplierSoftDeleteBlockReason } from '../src/lib/supplier-soft-delete';
import { isValidAccountPassword } from '../src/lib/password-policy';
import { generateStrongTempPassword, TEMP_PASSWORD_LENGTH } from '../src/components/SuperAdminWorkspace';

/**
 * v2.1.85 单测：资金往来校验、管理员防自降级、往来方软删除持锁重读与负应付、临时密码 CSPRNG
 *
 *  1. `POST /api/finance` 按 flowType 严格校验往来方：其他收支不许带客户/供应商，收款单不许带供应商，
 *     付款单不许带客户；落库时再按类型归零一次。这三类组合正是 `PATCH /api/finance/orders/[id]` 的
 *     `rollbackFlowEffects` 会拒绝作废的组合——旧代码允许 POST 写进去，写进去就永久作废不了。
 *  2. `PATCH /api/users`：当前管理员不能把自己降级（直接改 role 或经 customRoleId 绑 STAFF 角色都算）。
 *  3. `PATCH /api/roles`：把角色 baseRole 从 ADMIN 改成 STAFF 时，事务内按「咨询锁 → roles 行锁 → users 行锁」
 *     取锁，再拒掉「降级自己」与「账套里没有启用中的 ADMIN」。
 *  4. 客户/供应商软删除统一进 `$transaction`，先 `lockCustomers`/`lockSuppliers` 持锁重读再判余额；
 *     余额按 |余额| <= 0.005 判定，负数（客户预付 / 供应商多付）同样拦截。
 *  5. 超管台临时密码改用 `crypto.getRandomValues`（拒绝采样、无取模偏置），不再用可预测的 `Math.random()`。
 *
 * 锁与事务的真实可执行性由 `tests/v2.1.85-admin-and-soft-delete-integration.test.ts` 在 PGlite（PostgreSQL）
 * 真库上验证；本文件钉住源码契约与纯函数行为。
 */

const financeRoute = readFileSync('src/app/api/finance/route.ts', 'utf8');
const financeOrderRoute = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');
const usersRoute = readFileSync('src/app/api/users/route.ts', 'utf8');
const rolesRoute = readFileSync('src/app/api/roles/route.ts', 'utf8');
const customerDetailRoute = readFileSync('src/app/api/customers/[id]/route.ts', 'utf8');
const suppliersRoute = readFileSync('src/app/api/suppliers/route.ts', 'utf8');
const superAdminUi = readFileSync('src/components/SuperAdminWorkspace.tsx', 'utf8');

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

function functionBody(source: string, signature: string, label: string): string {
  const start = indexOfOrFail(source, signature, label);
  const next = source.indexOf('\nexport ', start + signature.length);
  return source.slice(start, next > 0 ? next : source.length);
}

// ---------------------------------------------------------------- 1. 资金往来校验

test('v2.1.85 资金流水往来方规则：只有收款单可带客户、只有付款单可带供应商', () => {
  // 合法组合
  assert.equal(flowPartyMismatchReason(FundFlowType.CUSTOMER_RECEIPT, { customerId: 'c1' }), null);
  assert.equal(flowPartyMismatchReason(FundFlowType.SUPPLIER_PAYMENT, { supplierId: 's1' }), null);
  assert.equal(flowPartyMismatchReason(FundFlowType.OTHER_IN, {}), null);
  assert.equal(flowPartyMismatchReason(FundFlowType.OTHER_OUT, { customerId: null, supplierId: null }), null);
  // 空串等同于没传（旧客户端会把未选中的下拉传成 ''）
  assert.equal(flowPartyMismatchReason(FundFlowType.OTHER_IN, { customerId: '' }), null);
  assert.equal(flowPartyMismatchReason(FundFlowType.CUSTOMER_RECEIPT, { customerId: 'c1', supplierId: '' }), null);

  // 错配组合：正是作废路由会拒绝的组合
  assert.match(String(flowPartyMismatchReason(FundFlowType.OTHER_IN, { customerId: 'c1' })), /不能关联客户或供应商/);
  assert.match(String(flowPartyMismatchReason(FundFlowType.OTHER_OUT, { supplierId: 's1' })), /不能关联客户或供应商/);
  assert.match(String(flowPartyMismatchReason(FundFlowType.OTHER_OUT, { customerId: 'c1', supplierId: 's1' })), /不能关联/);
  assert.match(String(flowPartyMismatchReason(FundFlowType.CUSTOMER_RECEIPT, { customerId: 'c1', supplierId: 's1' })), /收款单只能关联客户/);
  assert.match(String(flowPartyMismatchReason(FundFlowType.SUPPLIER_PAYMENT, { customerId: 'c1', supplierId: 's1' })), /付款单只能关联供应商/);
  assert.match(String(flowPartyMismatchReason(FundFlowType.SUPPLIER_PAYMENT, { customerId: 'c1' })), /付款单只能关联供应商/);
  // 不由本路由写入的类型一律保守拒绝
  assert.match(String(flowPartyMismatchReason(FundFlowType.TRANSFER, { customerId: 'c1' })), /不能关联客户或供应商/);
});

test('v2.1.85 资金流水落库归一：跨类型字段一律写 null，不留「作废不了」的组合', () => {
  assert.deepEqual(normalizeFlowParty(FundFlowType.OTHER_IN, { customerId: 'c1', supplierId: 's1' }), {
    customerId: null,
    supplierId: null,
  });
  assert.deepEqual(normalizeFlowParty(FundFlowType.OTHER_OUT, { customerId: 'c1' }), { customerId: null, supplierId: null });
  assert.deepEqual(normalizeFlowParty(FundFlowType.CUSTOMER_RECEIPT, { customerId: 'c1', supplierId: 's1' }), {
    customerId: 'c1',
    supplierId: null,
  });
  assert.deepEqual(normalizeFlowParty(FundFlowType.SUPPLIER_PAYMENT, { customerId: 'c1', supplierId: 's1' }), {
    customerId: null,
    supplierId: 's1',
  });
  assert.deepEqual(normalizeFlowParty(FundFlowType.CUSTOMER_RECEIPT, { customerId: '' }), { customerId: null, supplierId: null });
});

test('v2.1.85 POST /api/finance：校验在事务与任何写入之前，且落库走 normalizeFlowParty', () => {
  const post = functionBody(financeRoute, 'export async function POST(req: NextRequest)', 'POST /api/finance');
  const check = indexOfOrFail(post, 'flowPartyMismatchReason(d.flowType', '往来方校验');
  const transaction = indexOfOrFail(post, 'await prisma.$transaction', '建单事务');
  const normalize = indexOfOrFail(post, '...normalizeFlowParty(', '落库归一');
  assert.ok(check < transaction, '错配往来方必须在开事务之前返回 400（不能先落库再回滚）');
  const rejectBlock = post.slice(check, check + 300);
  assert.match(rejectBlock, /status: 400/, '往来方校验失败必须带 400 状态码');
  assert.ok(normalize > transaction, '落库必须在事务内用 normalizeFlowParty 归零');
  // 旧的「原样落库」写法必须已经不存在
  assert.ok(!post.includes('customerId: d.customerId || null'), '建单不得再原样写入 customerId');
  assert.ok(!post.includes('supplierId: d.supplierId || null'), '建单不得再原样写入 supplierId');
});

test('v2.1.85 作废路由仍然拒绝这三类组合（两条路由口径一致）', () => {
  const rollback = indexOfOrFail(financeOrderRoute, 'async function rollbackFlowEffects(', '回滚函数');
  const body = financeOrderRoute.slice(rollback, rollback + 4000);
  assert.match(body, /\(isOtherIn \|\| isOtherOut\) && \(existing\.customerId \|\| existing\.supplierId \|\| existing\.allocations\.length\)/);
  assert.match(body, /\(isReceipt && existing\.supplierId\) \|\| \(isSupplierPayment && existing\.customerId\)/);
});

// ---------------------------------------------------------------- 2. 管理员防自降级（users）

test('v2.1.85/v2.1.90 PATCH /api/users：角色与目标用户都在事务内加锁重读，自降级一律 400', () => {
  const patch = functionBody(usersRoute, 'export async function PATCH(req: NextRequest)', 'PATCH /api/users');
  // v2.1.90：roleDefinition 查询与权限判定移入事务，锁序 roles FOR UPDATE → users FOR UPDATE
  const transaction = indexOfOrFail(patch, 'await prisma.$transaction', '更新事务');
  const roleLock = indexOfOrFail(patch, 'SELECT id FROM roles WHERE id = ${customRoleId} FOR UPDATE', 'roles 行锁');
  const userLock = indexOfOrFail(patch, 'SELECT id, username, role FROM users WHERE id = ${id} FOR UPDATE', 'users 行锁');
  const resultingRole = indexOfOrFail(patch, 'const resultingRole = customRoleDefinition?.baseRole || role || targetUser.role;', 'resultingRole');
  const guard = indexOfOrFail(patch, "if (id === auth.user.userId && resultingRole !== 'ADMIN')", '自降级拦截');
  const message = indexOfOrFail(patch, '不能降级当前正在使用的管理员账号', '自降级文案');
  const update = indexOfOrFail(patch, 'const saved = await tx.user.update(', '写用户');
  assert.ok(transaction < roleLock, '角色行锁必须在事务内（随事务释放）');
  assert.ok(roleLock < userLock, '锁序：roles → users');
  assert.ok(userLock < resultingRole, '判定必须基于锁后重读的 baseRole / role（消除 TOCTOU）');
  assert.ok(resultingRole < guard && guard < update, '拦截基于最终生效的 resultingRole，且在写库之前');
  assert.ok(message > guard, '拦截必须带明确文案');
  assert.match(patch.slice(guard, guard + 200), /new UserRouteError\(400/, '仍然映射成 400，不是 500');
  // 停用自己原有的拦截不能被顶掉
  assert.match(patch, /if \(id === auth\.user\.userId && isActive === false\)/);
  // 目标用户是 ADMIN、且不是自己时仍然 403（保持原有「不能管理其他管理员」规则）
  assert.match(patch, /if \(id !== auth\.user\.userId && targetUser\.role === 'ADMIN'\)/);
});

// ---------------------------------------------------------------- 3. 角色降级（roles）

test('v2.1.85 PATCH /api/roles：锁序为 咨询锁 → roles 行锁 → users 行锁', () => {
  const patch = functionBody(rolesRoute, 'export async function PATCH(req: NextRequest)', 'PATCH /api/roles');
  const advisory = indexOfOrFail(patch, 'pg_advisory_xact_lock(hashtext(${lockName}))', '角色名咨询锁');
  // v2.1.91：角色读取移入事务，行锁按请求 id 加锁（target 在锁后重读）
  const roleLock = indexOfOrFail(patch, 'SELECT id FROM roles WHERE id = ${parsed.data.id} FOR UPDATE', 'roles 行锁');
  const userLock = indexOfOrFail(patch, "SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE", 'users 行锁');
  assert.ok(advisory < roleLock, '咨询锁必须先于 roles 行锁（v2.1.84 全库锁序）');
  assert.ok(roleLock < userLock, 'roles 行锁必须先于 users 行锁（沿 row-locks.ts 的表序）');
  assert.ok(advisory > indexOfOrFail(patch, 'await prisma.$transaction', '角色更新事务'), '咨询锁必须在事务内，随事务结束释放');
});

test('v2.1.85 PATCH /api/roles：ADMIN→STAFF 时拒掉自降级与清空管理员', () => {
  const patch = functionBody(rolesRoute, 'export async function PATCH(req: NextRequest)', 'PATCH /api/roles');
  const condition = indexOfOrFail(patch, "if (lockedBaseRole === 'ADMIN' && nextBaseRole !== 'ADMIN')", 'ADMIN→STAFF 分支');
  const self = indexOfOrFail(patch, "if (operator?.customRoleId === target.id) throw new Error('ROLE_SELF_DEMOTION');", '自降级');
  const remaining = indexOfOrFail(patch, 'const remainingAdmins = activeAdminRows.filter((row) => !boundUserIds.has(row.id)).length;', '剩余管理员计数');
  const lastAdmin = indexOfOrFail(patch, "if (remainingAdmins < 1) throw new Error('ROLE_LAST_ADMIN');", '最后一名管理员');
  const updateRole = indexOfOrFail(patch, 'const saved = await tx.roleDefinition.update(', '角色更新');
  assert.ok(condition < self && self < lastAdmin, '两种拒绝都必须在 ADMIN→STAFF 分支内');
  assert.ok(remaining < lastAdmin, '必须先算出「改完之后还剩几个启用中的管理员」');
  assert.ok(lastAdmin < updateRole, '判定必须在写角色、批量改成员之前');
  // 计数口径：只算启用中的 ADMIN，并排除绑定在本角色上的用户（他们改完就是 STAFF）
  assert.match(patch, /is_active = true ORDER BY id FOR UPDATE/);
  assert.match(patch, /where: \{ customRoleId: target\.id \}, select: \{ id: true \}/);
  // 两种拒绝都映射成 400，而不是 500
  const catchBlock = patch.slice(patch.indexOf('} catch (err) {'));
  assert.match(catchBlock, /ROLE_SELF_DEMOTION[\s\S]{0,200}status: 400/);
  assert.match(catchBlock, /ROLE_LAST_ADMIN[\s\S]{0,250}status: 400/);
  assert.match(catchBlock, /ROLE_NOT_FOUND[\s\S]{0,120}status: 404/);
});

test('v2.1.85 PATCH /api/roles：系统内置管理员角色仍不能被改成 STAFF', () => {
  assert.match(rolesRoute, /const nextBaseRole = isBuiltInAdmin \? 'ADMIN' : \(parsed\.data\.baseRole \?\? target\.baseRole\);/);
});

// ---------------------------------------------------------------- 4. 客户/供应商软删除

test('v2.1.85 客户软删除：PATCH 与 DELETE 都在事务内持锁重读后再判余额', () => {
  const patch = functionBody(customerDetailRoute, 'export async function PATCH(', 'PATCH /api/customers/[id]');
  const deleteFn = functionBody(customerDetailRoute, 'export async function DELETE(', 'DELETE /api/customers/[id]');

  for (const [label, body] of [['PATCH', patch], ['DELETE', deleteFn]] as const) {
    const tx = indexOfOrFail(body, 'await prisma.$transaction', `${label} 事务`);
    const lock = indexOfOrFail(body, 'await lockCustomers(tx, [id]);', `${label} 客户行锁`);
    const reread = indexOfOrFail(body, 'await tx.customer.findUnique({ where: { id } })', `${label} 持锁重读`);
    const block = indexOfOrFail(body, 'customerSoftDeleteBlockReason(locked)', `${label} 闸门判定`);
    const write = indexOfOrFail(body, 'tx.customer.update(', `${label} 软删除写入`);
    assert.ok(tx < lock && lock < reread && reread < block && block < write, `${label}：事务 → 锁 → 重读 → 判定 → 写入 的顺序不可打乱`);
  }
  // 事务外不得再用旧快照判定（旧代码就是 `customerSoftDeleteBlockReason(existing)`）
  assert.ok(!customerDetailRoute.includes('customerSoftDeleteBlockReason(existing)'), '不得再用事务外读到的 existing 判定欠款');
  // 名称咨询锁（如同时改名）必须先于客户行锁
  const advisory = indexOfOrFail(patch, 'pg_advisory_xact_lock(hashtext(${lockName}))', '客户名咨询锁');
  const lock = indexOfOrFail(patch, 'await lockCustomers(tx, [id]);', '客户行锁');
  assert.ok(advisory < lock, '改名咨询锁必须先于客户行锁（v2.1.84 全库锁序）');
});

test('v2.1.85 供应商软删除：事务内 lockSuppliers 持锁重读，负应付不再漏检', () => {
  const deleteFn = functionBody(suppliersRoute, 'export async function DELETE(', 'DELETE /api/suppliers');
  const tx = indexOfOrFail(deleteFn, 'await prisma.$transaction', '供应商事务');
  const lock = indexOfOrFail(deleteFn, 'await lockSuppliers(tx, [id]);', '供应商行锁');
  const reread = indexOfOrFail(deleteFn, 'await tx.supplier.findUnique({ where: { id } })', '持锁重读');
  const block = indexOfOrFail(deleteFn, 'supplierSoftDeleteBlockReason(locked)', '闸门判定');
  const write = indexOfOrFail(deleteFn, 'tx.supplier.update(', '软删除写入');
  assert.ok(tx < lock && lock < reread && reread < block && block < write, '事务 → 锁 → 重读 → 判定 → 写入');
  // 旧写法（只判 > 0、且用事务外快照）必须已经不在
  assert.ok(!/Number\(existing\.payableBalance\) > 0/.test(suppliersRoute), '不得再只拦正应付');
  // 供应商 PATCH 的入参 schema 本来就不含 isActive，无需（也没有）软删除分支
  const patch = functionBody(suppliersRoute, 'export async function PATCH(req: NextRequest)', 'PATCH /api/suppliers');
  const schemaStart = indexOfOrFail(suppliersRoute, 'const updateSupplierSchema = z.object({', 'updateSupplierSchema');
  const schemaEnd = indexOfOrFail(suppliersRoute, 'export async function PATCH', 'PATCH 起点');
  assert.ok(!suppliersRoute.slice(schemaStart, schemaEnd).includes('isActive'), '供应商 PATCH 不接受 isActive，软删除只走 DELETE');
  // v2.1.91：PATCH 仍不接受 isActive 入参（软删除只走 DELETE），但会读锁定行的 isActive 拦「改已删除供应商」
  assert.ok(!/body\.isActive/.test(patch), 'PATCH 不接受 isActive 入参');
});

test('v2.1.85 往来方软删除闸门：正负余额都拦，|余额| <= 0.005 才放行', () => {
  const customer = (debtBalance: unknown) => customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: false, debtBalance });
  assert.equal(customer(0), null);
  assert.equal(customer(0.004), null, '分位尾差视为已结清');
  assert.equal(customer(-0.004), null);
  assert.equal(customer(500), '该客户尚有未结清欠款 ¥500.00，请先核销结清后再删除');
  assert.match(String(customer(-0.5)), /预付\/多付余额/);
  assert.match(String(customer(-1234.5)), /¥-1234\.50/);
  assert.match(String(customerSoftDeleteBlockReason({ isDefaultWalkIn: true, isDefaultWholesale: false, debtBalance: 0 })), /默认/);
  assert.match(String(customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: true, debtBalance: 0 })), /默认/);
  assert.match(String(customer('abc')), /数据异常/);

  assert.equal(supplierSoftDeleteBlockReason({ payableBalance: 0 }), null);
  assert.equal(supplierSoftDeleteBlockReason({ payableBalance: 0.005 }), null);
  assert.equal(supplierSoftDeleteBlockReason({ payableBalance: 200 }), '该供应商尚有 ¥200.00 应付欠款，结清后再删除');
  assert.match(String(supplierSoftDeleteBlockReason({ payableBalance: -80 })), /预付\/多付余额/);
  assert.match(String(supplierSoftDeleteBlockReason({ payableBalance: -0.01 })), /¥-0\.01/);
  assert.match(String(supplierSoftDeleteBlockReason({ payableBalance: 'abc' })), /数据异常/);
});

// ---------------------------------------------------------------- 5. 临时密码

test('v2.1.85 超管台临时密码：用 crypto.getRandomValues（拒绝采样），不出现 Math.random', () => {
  const generator = superAdminUi.slice(
    indexOfOrFail(superAdminUi, 'function webCryptoApi(', 'webCryptoApi'),
    indexOfOrFail(superAdminUi, 'export function SuperAdminWorkspace(', 'SuperAdminWorkspace'),
  );
  assert.match(generator, /api\.getRandomValues\(buffer\)/, '必须用 crypto.getRandomValues 取名');
  assert.match(generator, /const limit = Math\.floor\(0x100000000 \/ max\) \* max;/, '取模必须有拒绝采样上界，避免偏置');
  assert.match(generator, /if \(buffer\[0\] < limit\) out\.push\(buffer\[0\] % max\);/, '只接受落在无偏区间内的取样');
  const generatorCode = generator
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
  assert.ok(!generatorCode.includes('Math.random('), '临时密码不得再来自 Math.random（注释里提到不算）');
  assert.match(generator, /typeof window !== 'undefined' \? window\.crypto : globalThis\.crypto/, '浏览器 window.crypto 与 Node globalThis.crypto 共用');
  assert.match(superAdminUi, /setNewPasswordInput\(generateStrongTempPassword\(\)\)/, 'UI 的「随机生成临时密码」必须走这个生成器');
});

test('v2.1.85 超管台临时密码：12 位、字符集内、必含字母与数字、且每次都不同', () => {
  const allowed = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%';
  const seen = new Set<string>();
  for (let i = 0; i < 300; i += 1) {
    const password = generateStrongTempPassword();
    assert.equal(password.length, TEMP_PASSWORD_LENGTH);
    assert.equal(TEMP_PASSWORD_LENGTH, 12);
    for (const char of password) assert.ok(allowed.includes(char), `出现字符集外字符：${char}`);
    assert.match(password, /[A-Z]/, '必须含大写字母');
    assert.match(password, /[a-z]/, '必须含小写字母');
    assert.match(password, /[0-9]/, '必须含数字');
    assert.match(password, /[!@#$%]/, '必须含符号');
    assert.ok(isValidAccountPassword(password), `生成的临时密码必须符合密码策略：${password}`);
    seen.add(password);
  }
  assert.equal(seen.size, 300, '300 次生成不允许出现重复（12 位、56 字符集的碰撞概率可忽略）');
});
