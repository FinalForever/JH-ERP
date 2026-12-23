import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatBusinessDate, isBusinessDateOnly, parseBusinessDate } from '../src/lib/business-date';
import { statementBusinessDate } from '../src/lib/customer-statement';
import { voidPartyBlockReason } from '../src/lib/party-document-guards';

const read = (path: string) => readFileSync(path, 'utf8');
const D = (value: string) => new Date(value);

/**
 * v2.1.90 源码契约与纯函数单测。
 *
 * 覆盖 9 项修复里能脱离数据库验证的部分：
 *   #1/#2 分析榜单与仪表盘净额（路由不再自己聚合/截断，纯函数与真库由 integration 测试兜底）
 *   #3 UTC+8 业务日期（全库 12 处 + 解析口径）
 *   #4 作废写回已软删除往来方（闸门函数与 4 条链路的调用位置）
 *   #5 商品级联同步（多规格不被覆盖）
 *   #6 客户快捷收款 bizDate 口径
 *   #7/#8 超管安全中心 no-store + 事务内会话吊销 + 清 Cookie
 *   #9 reauth / system-init access 的 no-store
 */

// ---------------------------------------------------------------- #3 业务日期

test('v2.1.90 UTC+8 业务日期：凌晨与日界两侧都按北京时间取日', () => {
  assert.equal(formatBusinessDate(D('2026-12-14T16:30:00.000Z')), '2026-12-15', '北京时间 00:30 属于次日（旧 toISOString 给 12-14）');
  assert.equal(formatBusinessDate(D('2026-12-14T15:59:59.999Z')), '2026-12-14', '北京时间 23:59:59 仍是当天');
  assert.equal(formatBusinessDate(D('2026-12-15T04:00:00.000Z')), '2026-12-15', '北京时间中午 12:00 是当天');
  assert.equal(formatBusinessDate(D('2026-12-15T15:59:59.999Z')), '2026-12-15', '北京时间 23:59 仍是当天');
  assert.equal(formatBusinessDate(D('2026-12-15T16:00:00.000Z')), '2026-12-16', '北京时间次日 00:00 是次日');
  assert.equal(formatBusinessDate(D('2026-12-31T16:30:00.000Z')), '2027-01-01', '跨年同样成立');
  assert.equal(formatBusinessDate('invalid'), '', '非法输入不抛错，返回空串');
  assert.equal(statementBusinessDate(D('2026-12-14T16:30:00.000Z')), formatBusinessDate(D('2026-12-14T16:30:00.000Z')), 'statementBusinessDate 是同一个实现');
});

test('v2.1.90 业务日期解析：YYYY-MM-DD 一律按北京时间中午，完整 ISO 原样保留', () => {
  assert.equal(parseBusinessDate('2026-12-15').toISOString(), '2026-12-15T04:00:00.000Z');
  assert.equal(parseBusinessDate('2026-12-15').getTime(), +new Date('2026-12-15T12:00:00+08:00'));
  assert.equal(parseBusinessDate('2026-12-15T00:30:00+08:00').toISOString(), '2026-12-14T16:30:00.000Z', '完整时间戳不重新解释');
  const before = Date.now();
  const now = parseBusinessDate();
  assert.ok(now.getTime() >= before && now.getTime() <= Date.now() + 5, '未传日期取当前时间');
  assert.equal(isBusinessDateOnly('2026-12-15'), true);
  assert.equal(isBusinessDateOnly('2026-12-15T00:30:00+08:00'), false);
});

test('v2.1.90 五份导出/对账源码不再用 UTC 切片，统一走 formatBusinessDate', () => {
  const files = [
    'src/app/api/export/excel/route.ts',
    'src/app/api/finance/orders/export/route.ts',
    'src/app/api/finance/reconciliation/route.ts',
    'src/lib/supplier-reconciliation.ts',
    'src/app/api/sales/route.ts',
  ];
  let calls = 0;
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /toISOString\(\)\.slice\(0, 10\)/, `${file} 仍用 UTC 日期切片`);
    assert.match(source, /formatBusinessDate\(/, `${file} 没有改用共享函数`);
    calls += (source.match(/formatBusinessDate\(/g) || []).length; // import 行没有括号，不计入
  }
  assert.equal(calls, 12, '5 个文件共 12 处业务日期/文件名日期全部替换');
  assert.match(read('src/app/api/finance/orders/export/route.ts'), /收款单列表.*formatBusinessDate\(new Date\(\)\)/);
  assert.match(read('src/app/api/export/excel/route.ts'), /case 'orderDate': rowObj\[col\.key\] = formatBusinessDate\(o\.orderDate\)/);
});

// ---------------------------------------------------------------- #4 作废闸门

test('v2.1.90 作废闸门：只在确实改动余额且往来方已删除时拒绝', () => {
  const customerMessage = /客户已删除，请先恢复客户档案后再作废相关单据/;
  const supplierMessage = /供应商已删除，请先恢复供应商档案后再作废相关单据/;
  assert.match(voidPartyBlockReason('customer', { isActive: false }, -120)!, customerMessage);
  assert.match(voidPartyBlockReason('supplier', { isActive: false }, 99.99)!, supplierMessage);
  assert.equal(voidPartyBlockReason('customer', { isActive: true }, -120), null, '启用中的客户不拦');
  assert.equal(voidPartyBlockReason('customer', { isActive: false }, 0), null, '不改余额（已结清/现金结算）照常作废');
  assert.equal(voidPartyBlockReason('customer', { isActive: false }, 0.005), null, '分位以内视为不改动');
  assert.notEqual(voidPartyBlockReason('customer', { isActive: false }, 0.006), null, '超过 0.005 即拦');
  assert.equal(voidPartyBlockReason('supplier', null, 500), null, '找不到往来方交给调用方自己的「不存在」错误');
});

test('v2.1.90 四条作废链路都在锁住往来方之后调用闸门', () => {
  const cases: Array<[string, RegExp[], RegExp]> = [
    ['src/app/api/finance/orders/[id]/route.ts', [/lockAllocationParty\(/, /voidPartyBlockReason\('customer'/, /voidPartyBlockReason\('supplier'/], /voidSettledAmount/],
    ['src/app/api/sales/[id]/route.ts', [/await lockCustomers\(tx, \[order\.customerId\]\)/, /voidPartyBlockReason\('customer'/, /voidDebtDelta/], /increment: voidDebtDelta/],
    ['src/app/api/purchases/[id]/route.ts', [/await lockSuppliers\(tx, \[existing\.supplierId\]\)/, /voidPartyBlockReason\('supplier'/, /-round2\(Number\(existing\.unpaidAmount\)\)/], /payableBalance: \{ decrement: oldUnpaid \}/],
    ['src/app/api/purchases/returns/[id]/route.ts', [/SELECT id, is_active FROM suppliers WHERE id = \$\{header\.supplierId\} FOR UPDATE/, /voidPartyBlockReason\('supplier'/, /round2\(Number\(order\.debtOffsetAmount\)\)/], /payableBalance: \{ increment: order\.debtOffsetAmount \}/],
  ];
  for (const [file, patterns, mutation] of cases) {
    const source = read(file);
    for (const pattern of patterns) assert.match(source, pattern, `${file} 缺少 ${pattern}`);
    assert.match(source, mutation, `${file} 余额变动路径变了，闸门口径需复核`);
  }
  // 销售作废：闸门必须在写回欠款与回滚库存之前（「先判定、后动手」）
  const sales = read('src/app/api/sales/[id]/route.ts');
  assert.ok(sales.indexOf('voidPartyBlockReason') < sales.indexOf('increment: voidDebtDelta'), '销售欠款写回在闸门之后');
  // 采购退货作废：锁供应商的 SQL 必须真的读 is_active（否则锁后判定读的是过期快照）
  assert.doesNotMatch(read('src/app/api/purchases/returns/[id]/route.ts'), /SELECT id FROM suppliers WHERE id = \$\{header\.supplierId\} FOR UPDATE/);
});

// ---------------------------------------------------------------- #5 商品级联

test('v2.1.90 商品改档级联：进货规格只同步无规格行，盘点多规格名保留后缀', () => {
  const route = read('src/app/api/products/[id]/route.ts');
  assert.match(route, /await syncProductItemSnapshots\(tx, \{/, '路由调用共享 helper（真库测试能直接跑生产代码）');
  assert.match(route, /variantSpecNames: saved\.variants\.map/, '规格名取写库后的当前规格');

  const helper = read('src/lib/product-item-snapshots.ts');
  const specBlock = helper.slice(helper.indexOf('if (change.specChange)'));
  assert.match(specBlock, /purchaseOrderItem\.updateMany\(\{\s*where: \{ productId, variantId: null \}/, '采购明细规格同步必须限定 variantId: null');
  assert.match(specBlock, /salesOrderItem\.updateMany\(\{\s*where: \{ productId, variantId: null \}/, '销售明细同样只同步无规格行');
  assert.match(helper, /stocktakeItem\.updateMany\(\{\s*where: \{ productId, variantId: null \}/, '盘点无规格行改商品名');
  assert.match(helper, /productName: specName \? `\$\{renamed\} - \$\{specName\}` : renamed/, '盘点多规格行按各自规格重新拼名');
  assert.match(helper, /distinct: \['variantId'\]/);
});

// ---------------------------------------------------------------- #6 快捷收款日期

test('v2.1.90 客户快捷收款 bizDate 统一走 parseBusinessDate（北京时间中午）', () => {
  const source = read('src/app/api/customers/[id]/collect/route.ts');
  assert.match(source, /import \{ parseBusinessDate \} from '@\/lib\/business-date'/);
  assert.match(source, /const dateObj = parseBusinessDate\(bizDate\)/);
  assert.doesNotMatch(source, /new Date\(bizDate\)/);
});

// ---------------------------------------------------------------- #1/#2 榜单与仪表盘

test('v2.1.90 分析榜单不在聚合阶段截断，仪表盘改用净额汇总 helper', () => {
  const analytics = read('src/app/api/analytics/route.ts');
  assert.doesNotMatch(analytics, /\.groupBy\(/, 'analytics 路由不再自己聚合（也就不会提前 take 截断）');
  assert.doesNotMatch(analytics, /topProductsRaw|topCustomersRaw|returnProductById|returnCustomerById/, '不再有「先取前 15 毛销售再扣退货」的旧结构');
  assert.match(analytics, /loadSalesTotals\(prisma/);
  assert.match(analytics, /loadTopProductSales\(prisma, \{ startDate, endDate, limit: TOP_RANK_LIMIT \}\)/);
  assert.match(analytics, /loadTopCustomerSales\(prisma, \{ startDate, endDate, limit: TOP_RANK_LIMIT \}\)/);
  assert.match(analytics, /const productIds = rankedProducts\.map\(\(row\) => row\.productId\)/, '名称反查只针对最终 Top 15');

  const dashboard = read('src/app/api/dashboard/route.ts');
  assert.doesNotMatch(dashboard, /salesOrder\.aggregate\(/, '仪表盘不再只聚合 SALE 单');
  assert.match(dashboard, /loadDashboardSalesSummary\(prisma, now\)/);
  assert.match(dashboard, /returnOrderCount: salesSummary\.today\.returnOrderCount/);
  assert.match(dashboard, /grossProfit: salesSummary\.today\.grossProfit/);
  assert.match(dashboard, /emptySalesTotals\(\)/, '无销售权限时返回净额零值');

  const summary = read('src/lib/analytics-summary.ts');
  assert.match(summary, /export async function loadTopProductSales/);
  assert.match(summary, /export async function loadTopCustomerSales/);
  assert.match(summary, /export async function loadSalesTotals/);
  assert.match(summary, /export async function loadDashboardSalesSummary/);
  assert.match(summary, /sort\(\(left, right\) => compareRanked/, '按净额排序');
  assert.match(summary, /\.slice\(0, range\.limit \?\? TOP_RANK_LIMIT\)/, '排序之后才截取前 N');
});

// ---------------------------------------------------------------- #7/#8 超管安全中心

test('v2.1.90 超管安全中心：所有响应 no-store，改密/关 2FA 在事务内吊销会话并清 Cookie', () => {
  const source = read('src/app/api/superadmin/security/route.ts');
  assert.equal((source.match(/NextResponse\.json\(/g) || []).length, 1, '只有 jsonNoStore helper 内部直接构造响应，其余分支都带 no-store');
  assert.match(source, /headers: \{ 'Cache-Control': 'no-store' \}/);
  assert.ok((source.match(/jsonNoStore\(/g) || []).length >= 12, '所有成功与错误分支都走 jsonNoStore');
  assert.match(source, /function withNoStore\(response: NextResponse\)/, 'auth.error / lockedResponse 也补 no-store');
  assert.match(source, /if \(auth\.error\) return withNoStore\(auth\.error\)/);

  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function POST'));
  assert.match(patch, /data\.sessionVersion = \{ increment: 1 \}/);
  assert.match(patch, /publicPrisma\.\$transaction\(async \(tx\) => \{[\s\S]*?tx\.platformAdmin\.update\([\s\S]*?tx\.platformAdminSession\.updateMany\(\{\s*where: \{ platformAdminId: sa\.id, revokedAt: null \}/);
  assert.match(patch, /await clearSessionCookie\(response\)/);
  assert.match(patch, /await clearElevatedCookie\(response\)/);
  assert.match(patch, /requireRelogin: true/);

  const post = source.slice(source.indexOf('export async function POST'));
  assert.match(post, /publicPrisma\.\$transaction\(async \(tx\) => \{[\s\S]*?totpEnabled: false[\s\S]*?tx\.platformAdminSession\.updateMany\(\{\s*where: \{ platformAdminId: sa\.id, revokedAt: null \}/);
  assert.match(post, /await clearSessionCookie\(response\)/);
  assert.match(post, /await clearElevatedCookie\(response\)/);
  // 开启 2FA 不吊销会话（不降权），但响应同样不能缓存
  assert.match(post.slice(post.indexOf("if (action === 'enable')"), post.indexOf("if (!sa.totpEnabled")), /return jsonNoStore\(\{ totpEnabled: true \}\)/);
});

// ---------------------------------------------------------------- #9 reauth / system-init

test('v2.1.90 reauth 与系统初始化二次验证的成功响应都带 no-store（含移动端令牌）', () => {
  const reauth = read('src/app/api/auth/reauth/route.ts');
  const reauthPost = reauth.slice(reauth.indexOf('export async function POST'), reauth.indexOf('export async function DELETE'));
  assert.match(reauthPost, /mobileElevatedToken: token/);
  // v2.1.93：成功分支改走统一 noStoreJson（自动带 private, no-store, max-age=0）
  assert.match(reauthPost, /const res = noStoreJson\([\s\S]{0,200}mobileElevatedToken: token[\s\S]{0,120}\);/);
  const init = read('src/app/api/settings/system-init/access/route.ts');
  const initPost = init.slice(init.indexOf('export async function POST'));
  assert.match(initPost, /mobileSystemInitToken: token/);
  // v2.1.94：成功分支改走统一 noStoreJson（禁缓存头由构造器带）
  assert.match(initPost, /const response = noStoreJson\(\s*\n\s*\{ ok: true, authorized: true[\s\S]{0,120}?\},?\s*\n?\s*\);/);
});

// ---------------------------------------------------------------- #10 商品/客户导入覆盖更新

test('v2.1.90 商品导入覆盖更新：软删除商品与单/多规格跨形态一律拒绝', () => {
  const source = read('src/app/api/products/import/route.ts');
  assert.equal((source.match(/hasMultiSpec: true, isActive: true/g) || []).length, 2, '两处查重查询都补回 isActive');
  // 单规格行：命中软删除 / 多规格商品进 rowErrors（整份拒绝，不部分写入）
  assert.match(source, /oldProduct\.isActive === false[\s\S]{0,200}不能覆盖更新；请先在商品档案中恢复后再导入/);
  assert.match(source, /oldProduct\?\.hasMultiSpec[\s\S]{0,200}单规格行不能覆盖多规格商品/);
  // 多规格分组：在锁齐 products / product_variants 之后、任何写入之前统一判定
  const lock = source.indexOf('const lockedProductIds = await lockProducts(tx,');
  // v2.1.93：闸门改为持锁后重读（不再用锁前快照 currentProducts），入口是 lockedStateById 的新读
  const guard = source.indexOf('const lockedStateById = new Map<string, { id: string; name: string; isActive: boolean; hasMultiSpec: boolean }>();');
  const firstUpdateLoop = source.indexOf('for (let i = 0; i < toUpdateList.length; i += 100)');
  assert.ok(lock > 0 && guard > lock && guard < firstUpdateLoop, '形态闸门必须在锁之后、写之前');
  assert.match(source, /const freshRows = await tx\.product\.findMany\(\{\s*where: \{ id: \{ in: lockedProductIds \} \},\s*select: \{ id: true, name: true, isActive: true, hasMultiSpec: true \}/);
  assert.doesNotMatch(source, /const productStateById = new Map\(currentProducts/);
  assert.match(source, /if \(!state\.isActive\) \{\s*throw new Error\(`商品“\$\{state\.name\}”已删除，不能覆盖更新；请先在商品档案中恢复后再导入`\)/);
  assert.match(source, /if \(state\.hasMultiSpec\) \{\s*throw new Error\(`商品“\$\{state\.name\}”是多规格商品，表格里的单规格行不能覆盖它/);
  assert.match(source, /if \(!state\.hasMultiSpec\) \{\s*throw new Error\(`商品“\$\{state\.name\}”是单规格商品，表格里的多规格分组不能覆盖它/);
});

test('v2.1.90 客户导入覆盖更新：命中软删除客户同样拒绝', () => {
  const source = read('src/app/api/customers/import/route.ts');
  assert.match(source, /const existingById = new Map\(existingList\.map\(\(c\) => \[c\.id, c\]\)\)/);
  assert.match(source, /duplicateMode === 'update' && existingById\.get\(existingId\)\?\.isActive === false[\s\S]{0,220}不能覆盖更新；请先在客户档案中恢复后再导入/);
});

// ---------------------------------------------------------------- #11 用户改名与角色 TOCTOU

test('v2.1.90 用户改名：先按 id 升序锁齐历史主单据再改名，并补同步采购退货/期初欠款经办人', () => {
  const source = read('src/app/api/users/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  const salesLock = patch.indexOf('SELECT id FROM sales_orders WHERE salesperson_id = ${id} OR creator_id = ${id} ORDER BY id FOR UPDATE');
  const purchaseLock = patch.indexOf('SELECT id FROM purchase_orders WHERE creator_id = ${id} ORDER BY id FOR UPDATE');
  const flowLock = patch.indexOf('SELECT id FROM fund_flows WHERE salesperson_id = ${id} OR operator_id = ${id} ORDER BY id FOR UPDATE');
  const userWrite = patch.indexOf('const saved = await tx.user.update(');
  assert.ok(salesLock > 0 && purchaseLock > salesLock && flowLock > purchaseLock, '锁序：sales_orders → purchase_orders → fund_flows，各自 id 升序');
  assert.ok(flowLock < userWrite, '历史单据必须在改 users 行之前锁齐');
  assert.doesNotMatch(patch, /await Promise\.all\(\[\s*tx\.(?:salesOrder|purchaseOrder|fundFlow)/, '改名级联不再无序并发扫表');
  assert.match(patch, /tx\.purchaseReturn\.updateMany\(\{ where: \{ operatorId: id \}, data: \{ operatorName: cleanName \} \}\)/);
  assert.match(patch, /tx\.customerOpeningDebt\.updateMany\(\{ where: \{ operatorId: id \}, data: \{ operatorName: cleanName \} \}\)/);
});

test('v2.1.90 建号/改角色：roles → users 行锁在事务内，角色不存在与并发写不再 500', () => {
  const source = read('src/app/api/users/route.ts');
  const post = source.slice(source.indexOf('export async function POST'), source.indexOf('const updateUserSchema'));
  assert.ok(post.indexOf('await prisma.$transaction') < post.indexOf('SELECT id FROM roles WHERE id = ${parsed.data.customRoleId} FOR UPDATE'), '角色锁在事务内');
  assert.ok(post.indexOf('SELECT id FROM roles') < post.indexOf('SELECT id FROM users WHERE username = ${parsed.data.username} FOR UPDATE'), '锁序：roles → users');
  assert.match(post, /if \(existing\) throw new UserRouteError\(409, '该登录用户名已存在'\)/);

  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  assert.ok(patch.indexOf('SELECT id FROM roles WHERE id = ${customRoleId} FOR UPDATE') < patch.indexOf('SELECT id, username, role FROM users WHERE id = ${id} FOR UPDATE'), '锁序：roles → users（PATCH）');
  assert.match(source, /function userRouteErrorResponse\(err: unknown\): NextResponse/);
  assert.match(source, /err\.code === 'P2002'[\s\S]{0,120}status: 409/, '并发建同名账号仍是 409');
  assert.match(source, /err\.code === 'P2003'[\s\S]{0,120}status: 400/, '角色被并发删除时是业务错误而不是外键 500');
});

// ---------------------------------------------------------------- #12 默认资金账户锁序

test('v2.1.90 资金账户默认切换：POST/PUT 先按 id 升序锁齐账户，PUT 先校验存在（404）', () => {
  const source = read('src/app/api/finance/accounts/route.ts');
  assert.equal((source.match(/await lockFundAccounts\(tx, accountIds\)/g) || []).length, 2, 'POST 与 PUT 都要取账户行锁');
  const segments = source.split('await lockFundAccounts(tx, accountIds);');
  assert.equal(segments.length, 3, 'POST 与 PUT 各一处');
  for (const segment of segments.slice(1)) {
    assert.ok(segment.indexOf('await tx.fundAccount.updateMany({ data: { isDefault: false } })') >= 0, '取消旧默认必须在取锁之后');
  }
  assert.match(source, /const accountIds = \(await tx\.fundAccount\.findMany\(\{ select: \{ id: true \}, orderBy: \{ id: 'asc' \} \}\)\)\.map\(\(row\) => row\.id\)/);
  // v2.1.91：读取目标账户时一并带 isActive / isDefault，用于默认账户两道边界
  assert.match(source, /const target = await tx\.fundAccount\.findUnique\(\{ where: \{ id: d\.id \}, select: \{ id: true, isActive: true, isDefault: true \} \}\)[\s\S]{0,160}FUND_ACCOUNT_NOT_FOUND/);
  assert.match(source, /FUND_ACCOUNT_NOT_FOUND[\s\S]{0,160}status: 404/);
});

// ---------------------------------------------------------------- #13 /api/auth/me 不再整行返回设置

test('v2.1.90 /api/auth/me 只返回公开设置字段（不再整行解密 SystemSetting）', () => {
  const source = read('src/app/api/auth/me/route.ts');
  assert.match(source, /import \{ serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT \} from '@\/lib\/system-settings-response'/);
  assert.match(source, /prisma\.systemSetting\.findUnique\(\{\s*where: \{ id: 1 \},\s*select: SYSTEM_SETTINGS_PUBLIC_SELECT,/);
  assert.match(source, /serializeSystemSettingsForClient\(rawSettings\)/);
  assert.match(source, /rawSettings \? serializeSystemSettingsForClient\(rawSettings\) : null/);
  assert.doesNotMatch(source, /await prisma\.systemSetting\.findUnique\(\{ where: \{ id: 1 \} \}\);/, '不能再无 select 整行读取');
  assert.doesNotMatch(source, /notificationSmtpPassword|notificationWebhookUrl|notificationTelegramToken/, '通知凭据不得出现在响应构造里');
});

// ---------------------------------------------------------------- #14 采购退货权限键 / #16 软删除与形态闸门

test('v2.1.90 采购退货：退款走真实的 finance.pay 权限，并拒软删除供应商与软删除/形态变化商品', () => {
  const source = read('src/app/api/purchases/returns/route.ts');
  assert.doesNotMatch(source, /'finance\.create'/, '旧代码检查的是不存在的权限键，等于对所有人 403');
  assert.match(source, /requirePermission\(auth\.user, 'finance\.pay'\)/);
  assert.match(source, /SELECT id, payable_balance::float8 AS payable_balance, is_active FROM suppliers WHERE id = \$\{header\.supplierId\} FOR UPDATE/);
  assert.match(source, /if \(!suppliers\[0\]\.is_active\) throw new Error\('供应商已删除，请先恢复供应商档案后再退货'\)/);
  assert.match(source, /SELECT id, is_active, has_multi_spec FROM products WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(source, /if \(!state\.isActive\) throw new Error\(`商品“\$\{line\.source\.productName\}”已删除，请先恢复商品档案后再退货`\)/);
  assert.match(source, /if \(state\.hasMultiSpec && !line\.source\.variantId\)/);
  assert.match(source, /if \(!state\.hasMultiSpec && line\.source\.variantId\)/);
  // 闸门必须早于写库（退货单与库存回滚）
  const guard = source.indexOf('if (!state.isActive)');
  assert.ok(guard < source.indexOf('const created = await tx.purchaseReturn.create('), '商品闸门在退货建单之前');
  assert.ok(source.indexOf('if (!suppliers[0].is_active)') < source.indexOf('const created = await tx.purchaseReturn.create('), '供应商闸门在退货建单之前');
});

// ---------------------------------------------------------------- #15 非管理员进货价

test('v2.1.90 非管理员进货价：新建剔除、改档按单位名合并、规格盘点流水成本回退既有成本', () => {
  const post = read('src/app/api/products/route.ts');
  // v2.1.91（第 101 项）：改为按 sensitive.purchasePrice 判定，没有该权限才剔除进货价
  assert.match(post, /const canManagePurchasePrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.purchasePrice'\);/);
  assert.match(post, /return canManagePurchasePrice \? normalized : \(stripPurchasePrice\(normalized\) as typeof normalized\)/);
  assert.match(post, /import \{ stripPurchasePrice \} from '@\/lib\/product-purchase-prices'/);
  // 规格库存 default(0) 会把「只填期初库存」吞成 0
  assert.match(post, /stockQty: z\.number\(\)\.refine\(\(v\) => isDecimalValue\(v, 12, 2\), '规格库存须符合 Decimal\(12,2\) 精度范围'\)\.optional\(\)/);
  assert.doesNotMatch(post, /'规格库存须符合 Decimal\(12,2\) 精度范围'\)\.default\(0\)/);
  assert.match(post, /v\.stockQty \?\? v\.initialStock \?\? 0/, '缺省时仍回退到期初库存');

  const patch = read('src/app/api/products/[id]/route.ts');
  assert.match(patch, /mergeSubUnitPurchasePrices\(incomingUnits, existing\.multiUnits, providedUnitPriceNames\(incomingUnits\), canManagePurchasePrice\)/);
  assert.match(patch, /mergeVariantSubPrices\(v\.subPrices, originalVariant\?\.subPrices, canManagePurchasePrice\)/);
  assert.match(patch, /unitCost: Number\(vData\.initialCost \|\| vData\.purchasePrice \|\| originalVariant\?\.initialCost \|\| originalVariant\?\.purchasePrice \|\| 0\)/, '非管理员的规格盘点流水不能记成 0 成本');
});

test('v2.1.90 辅单位进货价合并函数：非管理员保留既有值，管理员只接受显式给值', async () => {
  const { mergeSubUnitPurchasePrices, providedUnitPriceNames, stripPurchasePrice } = await import('../src/lib/product-purchase-prices');
  const existing = [{ unit: '箱', rate: 6, purchasePrice: 60 }, { unit: '包', rate: 1, purchasePrice: 11 }];
  type Unit = { unit: string; rate: number; purchasePrice?: number };

  const nonAdmin = mergeSubUnitPurchasePrices<Unit>([{ unit: '箱', rate: 6 }, { unit: '包', rate: 1, purchasePrice: 999 }], existing, providedUnitPriceNames([{ unit: '包', purchasePrice: 999 }]), false);
  assert.equal(nonAdmin[0].purchasePrice, 60, '非管理员没传进货价时保留既有值');
  assert.equal(nonAdmin[1].purchasePrice, 11, '非管理员伪造的进货价不被接受');

  const adminExplicit = mergeSubUnitPurchasePrices<Unit>([{ unit: '箱', rate: 6, purchasePrice: 72 }], existing, providedUnitPriceNames([{ unit: '箱', purchasePrice: 72 }]), true);
  assert.equal(adminExplicit[0].purchasePrice, 72, '管理员显式给了就用请求值');

  const adminOmitted = mergeSubUnitPurchasePrices<Unit>([{ unit: '箱', rate: 6 }], existing, providedUnitPriceNames([{ unit: '箱' }]), true);
  assert.equal(adminOmitted[0].purchasePrice, 60, '管理员漏传时也保留既有值，不清零');

  const fresh = mergeSubUnitPurchasePrices<Unit>([{ unit: '箱', rate: 6 }], [], providedUnitPriceNames([]), false);
  assert.equal('purchasePrice' in fresh[0], false, '既没有旧值也没有显式新值时，非管理员不写进货价');
  assert.equal('purchasePrice' in stripPurchasePrice({ unit: '箱', purchasePrice: 5 }), false);
});

// ---------------------------------------------------------------- #17 字段级加密白名单

test('v2.1.90 采购退货与期初欠款补入字段级加密白名单', async () => {
  const crypto = read('src/lib/crypto-field.ts');
  for (const [model, fields] of [
    ['PurchaseReturn', ['remark', 'operatorName', 'ipAddress']],
    ['PurchaseReturnItem', ['productName', 'spec']],
    ['CustomerOpeningDebt', ['operatorName', 'remark']],
  ] as const) {
    for (const field of fields) {
      assert.match(
        crypto,
        new RegExp(`${model}: \\[[^\\]]*'${field}'`),
        `${model}.${field} 必须在 ENCRYPTED_MODEL_FIELDS 里`,
      );
    }
  }
  assert.match(crypto, /PurchaseReturn: \{[^}]*items: 'PurchaseReturnItem'/);
  assert.match(crypto, /PurchaseReturnItem: \{ return: 'PurchaseReturn', sourceItem: 'PurchaseOrderItem' \}/);
  assert.match(crypto, /CustomerOpeningDebt: \{ customer: 'Customer' \}/);
  const { isEncryptedField } = await import('../src/lib/crypto-field');
  assert.equal(isEncryptedField('PurchaseReturn', 'remark'), true);
  assert.equal(isEncryptedField('PurchaseReturnItem', 'productName'), true);
  assert.equal(isEncryptedField('CustomerOpeningDebt', 'operatorName'), true);
  assert.equal(isEncryptedField('PurchaseReturn', 'totalAmount'), false, '金额不加密，仍可按 SQL 汇总/排序');
});

// ---------------------------------------------------------------- #18 供应商 404

test('v2.1.90 供应商改档：事务内锁后重读，不存在返回 404 而不是 P2025 500', () => {
  const source = read('src/app/api/suppliers/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  assert.doesNotMatch(patch, /prisma\.supplier\.findUnique\(\{ where: \{ id: d\.id \} \}\);\s*\n\s*const nameChanged/, '存在性判定不能再放到事务外');
  assert.match(patch, /const snapshot = await tx\.supplier\.findUnique\(\{ where: \{ id: d\.id \}, select: \{ name: true \} \}\);\s*\n\s*if \(!snapshot\) throw new Error\('SUPPLIER_NOT_FOUND'\)/);
  const advisory = patch.indexOf('pg_advisory_xact_lock');
  const orderLock = patch.indexOf('lockPurchaseOrdersOfSupplier(tx, d.id)');
  const supplierLock = patch.indexOf('await lockSuppliers(tx, [d.id])');
  assert.ok(advisory > 0 && advisory < orderLock && orderLock < supplierLock, '锁序：咨询锁 → 历史进货单 → suppliers');
  assert.match(patch, /if \(nameChanged && !mayRename\) throw new Error\('SUPPLIER_RENAME_RETRY'\)/, '并发改名不让锁序倒挂');
  assert.match(patch, /SUPPLIER_NOT_FOUND[\s\S]{0,160}status: 404/);
});

// ---------------------------------------------------------------- #19 备份排除表

test('v2.1.90 账套备份排除平台会话/限流/告警 nonce', () => {
  const source = read('src/lib/tenant-backup.ts');
  for (const table of ['platform_admin_sessions', 'rate_limits', 'backup_alert_nonces']) {
    assert.match(source, new RegExp(`'${table}'`), `${table} 必须在 TENANT_BACKUP_EXCLUDED_TABLES`);
  }
  const block = source.slice(source.indexOf('TENANT_BACKUP_EXCLUDED_TABLES'), source.indexOf('const MAGIC'));
  assert.match(block, /'platform_admin_sessions',\s*\n\s*'rate_limits',\s*\n\s*'backup_alert_nonces',/);
});

// ---------------------------------------------------------------- #20 移动端 CORS

test('v2.1.90 移动端 CORS 放行 Idempotency-Key（采购退货预检）', async () => {
  const source = read('src/lib/mobile-client.ts');
  assert.match(source, /'idempotency-key',/);
  const { MOBILE_CORS_HEADERS, trustedMobilePreflightClient } = await import('../src/lib/mobile-client');
  assert.ok((MOBILE_CORS_HEADERS as readonly string[]).includes('idempotency-key'));
  const baseHeaders = {
    origin: 'capacitor://localhost',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 JHERPMobile/2.1.53 (iOS)',
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization,content-type,idempotency-key,x-jh-client',
  };
  assert.ok(trustedMobilePreflightClient(new Headers(baseHeaders)), '带 Idempotency-Key 的预检必须放行');
  const legacy = new Headers({ ...baseHeaders, 'access-control-request-headers': 'authorization,content-type,x-unknown-header' });
  assert.equal(trustedMobilePreflightClient(legacy), null, '不在白名单的头仍然拒绝（不是放宽成 *）');
});

// ---------------------------------------------------------------- #21 桌面端跨卷 ZIP

test('v2.1.90 桌面端分块 ZIP 导出跨卷 EXDEV 降级为 copyFile', () => {
  const source = read('desktop/main.js');
  const block = source.slice(source.indexOf("ipcMain.handle('finish-image-zip-transfer'"), source.indexOf("ipcMain.handle('abort-image-zip-transfer'"));
  assert.match(block, /try \{\s*fs\.renameSync\(session\.tempPath, session\.filePath\);\s*\} catch \(err\) \{/);
  assert.match(block, /if \(err\?\.code === 'EXDEV'\) \{\s*fs\.copyFileSync\(session\.tempPath, session\.filePath\);/);
  assert.match(block, /\} else \{\s*throw err;\s*\}/, '非 EXDEV 仍然抛出，不能掩盖真实错误');
  assert.ok(block.indexOf('copyFileSync') < block.indexOf('cleanupZipTransferSession(session)'), '复制完成后再清理临时目录');
});

// ---------------------------------------------------------------- #22 前端默认业务日期

test('v2.1.90 前端默认日期用本地时区，不再用 UTC toISOString().slice(0, 10)', async () => {
  for (const file of [
    'src/components/modules/CustomersView.tsx',
    'src/components/modules/PurchasesView.tsx',
    'src/components/modules/SalesOrderEditor.tsx',
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/, `${file} 仍有 UTC 默认日期`);
    if (file.endsWith('CustomersView.tsx')) {
      // v2.1.93：对账单默认区间改用 Asia/Shanghai 业务日（currentBusinessMonth / formatBusinessDate）
      assert.match(source, /currentBusinessMonth\(\)\.from/, `${file} 对账单起始日用业务月`);
      assert.match(source, /formatBusinessDate\(new Date\(\)\)/, `${file} 对账单截止日用业务日期`);
    } else {
      // v2.1.93（第三批）：新建单据默认日期改用业务日（UTC+8），localDateInputValue 仍保留给非单据日期用
      assert.match(source, /formatBusinessDate\(new Date\(\)\)/, `${file} 默认日期用业务日`);
    }
  }
  const { localDateInputValue } = await import('../src/lib/business-date');
  assert.equal(localDateInputValue(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02', '凌晨 03:04 仍是当天（按本地年月日拼）');
  assert.equal(localDateInputValue(new Date(2026, 11, 31, 23, 59, 59)), '2026-12-31', '跨年边界');
  assert.equal(localDateInputValue(new Date(2026, 0, 1, 0, 30)), '2026-01-01', '月初凌晨不会退成上个月最后一天');
});

// ---------------------------------------------------------------- #23 打印标题转义

test('v2.1.90 打印文档 <title> 转义往来方名称与单号', async () => {
  const reconciliation = read('src/components/modules/ReconciliationView.tsx');
  assert.match(reconciliation, /buildReportBrowserPrintHtml\(\{[\s\S]*?title:\s*`\$\{docTitle\}-\$\{detail\.party\.name\}`/);
  const finance = read('src/components/modules/FinanceOrderPrintModal.tsx');
  assert.match(finance, /buildReportBrowserPrintHtml\(\{[\s\S]*?title:\s*order\.flowNo/);
  const printLayout = read('src/lib/print-layout.ts');
  assert.match(printLayout, /<title>\$\{escapeHtmlText\(opts\.title\)\}<\/title>/);
  const { escapeHtmlText } = await import('../src/lib/html-escape');
  assert.equal(escapeHtmlText('</title><script>alert(1)</script>'), '&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(escapeHtmlText(`A&B "C" 'D'`), 'A&amp;B &quot;C&quot; &#39;D&#39;');
  assert.equal(escapeHtmlText(undefined), '');
  const { buildReportBrowserPrintHtml } = await import('../src/lib/print-layout');
  const html = buildReportBrowserPrintHtml({ title: '</title><script>alert(1)</script>', styleCss: '', html: '<div>ok</div>' });
  assert.match(html, /<title>&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/);
});

// ---------------------------------------------------------------- #24 设备会话续期

test('v2.1.90 设备会话续期只认仍在有效期内的记录', () => {
  const source = read('src/lib/device-sessions.ts');
  assert.match(source, /where: \{ id: reusableId, userId, deviceType, revokedAt: null, expiresAt: \{ gt: now \} \}/);
  assert.ok(
    source.indexOf('expiresAt: { gt: now }') < source.indexOf('const current = await tx.deviceSession.count('),
    '过期记录必须落到并发设备上限检查',
  );
});

// ---------------------------------------------------------------- #25 注册开关返回裁剪

test('v2.1.90 超管注册开关只回传两个布尔开关，不下发平台通知凭据', () => {
  const source = read('src/app/api/tenants/route.ts');
  assert.match(source, /platformSetting\.upsert\(\{\s*where: \{ id: 1 \},\s*update: \{ allowPublicRegistration, requireInviteCode \},\s*create: \{ id: 1, allowPublicRegistration, requireInviteCode \},\s*select: \{ allowPublicRegistration: true, requireInviteCode: true \},/);
  const upsert = source.slice(source.indexOf('platformSetting.upsert({'), source.indexOf('enterTenantSchema(\'public\')'));
  assert.doesNotMatch(upsert, /notification|smtp|webhook|telegram/i, '响应体不得包含通知凭据');
});

// ---------------------------------------------------------------- #26 打印模板默认锁与白名单

test('v2.1.90 打印模板：设默认取 docType 咨询锁，paperType 白名单，500 走 safeErrorMessage', () => {
  const list = read('src/app/api/print-templates/route.ts');
  assert.match(list, /const defaultLockKey = `jh-erp:print-template-default:\$\{d\.docType\}`/);
  assert.ok(
    list.indexOf('await prisma.$transaction') < list.indexOf('pg_advisory_xact_lock(hashtext(${defaultLockKey}))'),
    '咨询锁必须在事务内（随事务释放）',
  );
  assert.match(list, /safeErrorMessage\(err, '保存打印模板失败，请重试'\)/);
  assert.doesNotMatch(list, /err instanceof Error \? `保存失败：\$\{err\.message\}`/, '不再回显原始错误');

  const detail = read('src/app/api/print-templates/[id]/route.ts');
  assert.match(detail, /const paperTypes = \['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM'\]/);
  assert.match(detail, /if \(typeof body\.paperType !== 'string' \|\| !paperTypes\.includes\(body\.paperType\)\) \{\s*return NextResponse\.json\(\{ error: '纸张类型无效' \}, \{ status: 400 \}\)/);
  assert.match(detail, /const defaultLockKey = `jh-erp:print-template-default:\$\{existing\.docType\}`/);
  assert.ok(detail.indexOf('await prisma.$transaction') < detail.indexOf('pg_advisory_xact_lock(hashtext(${defaultLockKey}))'));
  assert.match(detail, /safeErrorMessage\(err, '更新打印模板失败，请重试'\)/);
  const paperTypeEnum = read('src/generated/prisma/enums.ts');
  for (const value of ['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM']) {
    assert.match(paperTypeEnum, new RegExp(`PrintPaperType[\\s\\S]{0,200}'${value}'`), `${value} 必须是真实枚举值`);
  }
});

// ---------------------------------------------------------------- #27 默认客户一次锁齐

test('v2.1.90 settings 同时改名两个默认客户：一条 SQL 按全局 id 升序锁齐历史单据', async () => {
  const locks = read('src/lib/row-locks.ts');
  assert.match(
    locks,
    /export function lockSalesOrdersOfCustomers\(tx: Prisma\.TransactionClient, customerIds: ReadonlyArray<string \| null \| undefined>\)/,
  );
  assert.match(locks, /SELECT id FROM sales_orders WHERE customer_id IN \(\$\{Prisma\.join\(chunk\)\}\) ORDER BY id FOR UPDATE/);

  const { lockSalesOrdersOfCustomers } = await import('../src/lib/row-locks');
  const calls: unknown[] = [];
  const fakeTx = { $queryRaw: async (query: unknown) => { calls.push(query); return []; } };
  await lockSalesOrdersOfCustomers(fakeTx as never, ['c2', 'c1', 'c2', null]);
  assert.equal(calls.length, 1, '两个客户一次锁齐（不是分两条语句）');
  const rendered = String((calls[0] as { strings?: string[] }).strings?.join('?') ?? '');
  assert.match(rendered, /customer_id IN \(\?,\?\)/, '两个客户 ID 走同一条 IN');
  assert.match(rendered, /ORDER BY id FOR UPDATE/);

  const settings = read('src/app/api/settings/route.ts');
  assert.match(settings, /await lockSalesOrdersOfCustomers\(tx, renamingCustomers\.map\(\(item\) => item\.row!\.id\)\)/);
  assert.doesNotMatch(settings, /for \(const item of renamingCustomers\) await lockSalesOrdersOfCustomer\(/, '不再按客户逐条锁');
});

// ---------------------------------------------------------------- #28 敏感字段写保护

test('v2.1.90 四个编辑接口：无权限时敏感备注/地址/电话保留旧值', () => {
  const sales = read('src/app/api/sales/[id]/route.ts');
  assert.match(sales, /const canWriteSensitiveText = hasPermission\(auth\.user, 'sensitive\.customerAddress'\)/);
  assert.match(sales, /const canWriteReceiverPhone = hasPermission\(auth\.user, 'sensitive\.customerPhone'\)/);
  assert.match(sales, /deliveryAddress: canWriteSensitiveText \? \(d\.deliveryAddress \?\? oldOrder\.deliveryAddress\) : oldOrder\.deliveryAddress/);
  assert.match(sales, /receiverPhone: canWriteReceiverPhone \? \(d\.receiverPhone \?\? oldOrder\.receiverPhone\) : oldOrder\.receiverPhone/);
  assert.match(sales, /remark: canWriteSensitiveText \? \(d\.remark \?\? oldOrder\.remark\) : oldOrder\.remark/);
  assert.match(sales, /remark: canWriteSensitiveText \? \(row\.remark \|\| null\) : takePreservedRemark\(row\)/, '明细行备注按原明细保留');
  assert.match(sales, /const takePreservedRemark = /);

  const purchases = read('src/app/api/purchases/[id]/route.ts');
  assert.match(purchases, /const canWritePurchaseRemark = hasPermission\(auth\.user, 'sensitive\.customerAddress'\)/);
  assert.match(purchases, /remark: canWritePurchaseRemark \? \(d\.remark \|\| null\) : \(existing\.remark \|\| null\)/);
  assert.match(purchases, /remark: canWritePurchaseRemark \? \(row\.remark \|\| null\) : takePreservedPurchaseRemark\(row\)/);

  const finance = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(finance, /const canWriteFlowRemark = hasPermission\(auth\.user, 'sensitive\.customerAddress'\)/);
  assert.match(finance, /remark: canWriteFlowRemark && d\.remark !== undefined \? \(d\.remark\?\.trim\(\) \|\| null\) : \(existing\.remark \?\? null\)/);

  const products = read('src/app/api/products/[id]/route.ts');
  assert.match(products, /if \(body\.remark !== undefined && hasPermission\(auth\.user, 'sensitive\.customerAddress'\)\) updateData\.remark/);
});

// ---------------------------------------------------------------- #29 图片变体引用

test('v2.1.90 上传孤儿清理把 ?w= 图片变体也算引用', async () => {
  const source = read('src/lib/product-image-orphan-cleanup.ts');
  assert.match(source, /getUploadReferenceCandidates\(url, 'attachment'\)/);
  assert.match(source, /const found = await tx\.\$queryRawUnsafe<Array<\{ found: boolean \}>>\(uploadReferenceSql\(tenantSchema\), referenceCandidates, url\)/);
  const { uploadReferenceSql } = await import('../src/lib/product-image-orphan-cleanup');
  const sql = uploadReferenceSql('jh_t_demo');
  assert.match(sql, /"images" && \$1::text\[\]/);
  assert.match(sql, /"image" = ANY\(\$1::text\[\]\)/);
  assert.match(sql, /"shop_logo_url" = ANY\(\$1::text\[\]\) OR "shop_stamp_url" = ANY\(\$1::text\[\]\)/);
});

// ---------------------------------------------------------------- #30 移动端 0% 折扣

test('v2.1.90 移动端开单保留 0% 折扣（不再被 || 100 吞掉）', async () => {
  const orderLines = read('mobile/app/src/lib/order-lines.ts');
  assert.doesNotMatch(orderLines, /discountPercent \|\| 100|Number\(line\.discountPercent \|\| 100\)|Number\(input\.discountPercent \?\? 100\) \|\| 100/, '不能再用 || 100 兜底折扣');
  // v2.1.91：v2.1.90 的 `Number.isFinite(Number(x))` 兜底会把 null / '' 当成 0%（见 v2.1.91 用例），
  // 统一改走 `resolveDiscountPercent`；这里只钉「0% 是合法折扣」，数值行为由 v2.1.91 用例覆盖。
  assert.match(orderLines, /export function resolveDiscountPercent\(value: unknown\): number/);
  assert.match(orderLines, /discountPercent = resolveDiscountPercent\(customerPrice\?\.lastDiscount\);/);
  const editor = read('mobile/app/src/pages/SalesEditor.tsx');
  assert.doesNotMatch(editor, /Number\(order\.discountPercent\) \|\| 100/);

  const { lineAmount, salesTotals } = await import('../mobile/app/src/lib/order-lines');
  const line = {
    key: 'k', productId: 'p', variantId: null, productName: 'x', spec: '', skuCode: '', barcode: '',
    unit: '件', unitRate: 1, unitOptions: [{ unit: '件', rate: 1 }], basePrice: 100, priceFromCustomer: false,
    qty: 2, unitPrice: 100, discountPercent: 0, stockQty: null, remark: '',
  };
  assert.equal(lineAmount(line as never, true), 0, '0% 折扣行金额必须是 0，不是原价');
  const totals = salesTotals([line as never], { orderType: 'SALE', discountPercent: 100 });
  assert.equal(totals.goodsAmount, 0);
  const zeroOrderDiscount = salesTotals([{ ...line, discountPercent: 100 } as never], { orderType: 'SALE', discountPercent: 0 });
  assert.equal(zeroOrderDiscount.discountedAmount, 0, '整单 0% 折扣同样是 0，不回退成 100%');
});
