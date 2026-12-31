// v2.1.71 客户授信编辑回归：在隔离合成账套中走真实登录、权限、HTTP API 与数据库流程。
// 用法：E2E_SUPERADMIN_PASSWORD=... E2E_TENANT_ADMIN_PASSWORD=... E2E_STAFF_PASSWORD=... TEST_DATABASE_URL=... \
//       node scripts/e2e/e2e-v2171-customer-debt.mjs <唯一小写账套编码>
import { db, check, session, bootstrapSuperAdmin, superAdminLogin, superAdminReauthFields } from './lib.mjs';

const ACC = process.argv[2];
const SA_PASS = process.env.E2E_SUPERADMIN_PASSWORD;
const ADMIN_PASS = process.env.E2E_TENANT_ADMIN_PASSWORD;
const STAFF_PASS = process.env.E2E_STAFF_PASSWORD;
const SA_USER = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const ADMIN_USER = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
if (!ACC || !/^[a-z0-9_]{3,40}$/.test(ACC) || !SA_PASS || !ADMIN_PASS || !STAFF_PASS || !process.env.TEST_DATABASE_URL) {
  console.error('需要唯一的小写账套编码、E2E_SUPERADMIN_PASSWORD、E2E_TENANT_ADMIN_PASSWORD、E2E_STAFF_PASSWORD、TEST_DATABASE_URL');
  process.exit(2);
}

async function main() {
  const platform = session();
  const boot = await bootstrapSuperAdmin(platform, { username: SA_USER, name: 'v2.1.71合成平台管理员', password: SA_PASS });
  if (boot.fresh) {
    check('隔离平台首次初始化成功', boot.status === 201 && boot.body?.ok === true, `HTTP ${boot.status}`);
    if (boot.status !== 201) throw new Error('无法初始化合成平台管理员');
  } else {
    check('隔离平台已有可用超管初始化状态', boot.status === 200 && boot.initialized === true, `HTTP ${boot.status}`);
    if (boot.status !== 200 || !boot.initialized) throw new Error('平台初始化状态无效');
  }
  const saTotpSecret = boot.totpSecret;

  let r = await superAdminLogin(platform, { username: SA_USER, password: SA_PASS, totpSecret: saTotpSecret });
  check('平台超管真实登录成功', r.status === 200, `HTTP ${r.status}`);
  if (r.status !== 200) throw new Error('平台超管登录失败');

  r = await platform.call('POST', '/api/tenants', {
    accountCode: ACC, shopName: 'v2.1.71授信权限合成测试店',
    adminUsername: ADMIN_USER, adminName: '合成账套管理员', adminPassword: ADMIN_PASS,
    ...(await superAdminReauthFields(SA_PASS, saTotpSecret)),
  });
  const schema = r.body?.tenant?.schemaName;
  check('通过真实超管 API 创建独立合成账套', r.status === 201 && typeof schema === 'string', `HTTP ${r.status}`);
  if (r.status !== 201 || !schema) throw new Error(`合成账套创建失败：HTTP ${r.status}`);

  const admin = session();
  r = await admin.call('POST', '/api/auth/login', { account: ACC, username: ADMIN_USER, password: ADMIN_PASS });
  check('账套管理员真实登录成功', r.status === 200, `HTTP ${r.status}`);
  if (r.status !== 200) throw new Error('账套管理员登录失败');

  r = await admin.call('POST', '/api/customers', {
    name: `合成授信客户-${ACC}`, phone: '', contact: '', address: '',
    creditLimit: 1250.5, debtBalance: 0, paymentTerms: '', remark: '原始资料',
  });
  const customerId = r.body?.customer?.id;
  check('管理员建立带非零授信额度的合成客户', r.status === 201 && Boolean(customerId), `HTTP ${r.status}`);
  if (r.status !== 201 || !customerId) throw new Error('合成客户创建失败');

  r = await admin.call('POST', '/api/auth/reauth', { password: ADMIN_PASS });
  check('角色权限修改前管理员二次验证通过', r.status === 200 && r.body?.elevated === true, `HTTP ${r.status}`);
  if (r.status !== 200 || r.body?.elevated !== true) throw new Error('管理员二次验证失败');

  const suffix = ACC.slice(-8);
  r = await admin.call('POST', '/api/roles', {
    name: `v2171授信探针${suffix}`, description: '隔离合成 E2E：可编辑普通客户资料但无授信权限', baseRole: 'STAFF',
    permissions: { 'customers.view': true, 'customers.edit': true, 'sensitive.customerDebt': false },
  });
  const roleId = r.body?.role?.id;
  check('通过真实 API 创建无授信权限但可编辑客户的员工角色', r.status === 201 && Boolean(roleId), `HTTP ${r.status}`);
  if (r.status !== 201 || !roleId) throw new Error('合成员工角色创建失败');

  const staffUsername = `debtprobe_${suffix}`;
  r = await admin.call('POST', '/api/users', {
    username: staffUsername, name: '无授信权限合成员工', password: STAFF_PASS, role: 'STAFF', customRoleId: roleId,
  });
  check('通过真实 API 创建无授信权限的合成员工', r.status === 201, `HTTP ${r.status}`);
  if (r.status !== 201) throw new Error('合成员工创建失败');

  const staff = session();
  r = await staff.call('POST', '/api/auth/login', { account: ACC, username: staffUsername, password: STAFF_PASS });
  check('合成员工真实登录成功', r.status === 200, `HTTP ${r.status}`);
  if (r.status !== 200) throw new Error('合成员工登录失败');

  r = await staff.call('GET', `/api/customers/${customerId}`);
  check('员工客户详情响应不包含授信额度', r.status === 200 && !Object.hasOwn(r.body?.customer || {}, 'creditLimit'), `HTTP ${r.status}`);

  const updatedName = `普通资料已更新-${ACC}`;
  r = await staff.call('PATCH', `/api/customers/${customerId}`, {
    name: updatedName, paymentTerms: '月结15天', creditLimit: 0,
  });
  check('旧客户端默认提交 creditLimit: 0 时普通资料 PATCH 成功', r.status === 200, `HTTP ${r.status}${r.body?.error ? ` ${r.body.error}` : ''}`);

  const tenant = await db(schema);
  try {
    const readCreditLimit = async () => (await tenant.query(
      'SELECT credit_limit FROM customers WHERE id = $1', [customerId],
    )).rows[0]?.credit_limit;
    let row;
    const legacyUpdated = await staff.call('GET', `/api/customers/${customerId}`);
    row = await readCreditLimit();
    check('旧客户端 PATCH 已更新普通资料并保留原授信 1250.50',
      r.status === 200 && legacyUpdated.status === 200
        && legacyUpdated.body?.customer?.name === updatedName
        && legacyUpdated.body?.customer?.paymentTerms === '月结15天'
        && !Object.hasOwn(legacyUpdated.body?.customer || {}, 'creditLimit') && Number(row) === 1250.5,
      `PATCH/GET HTTP ${r.status}/${legacyUpdated.status}; creditLimit=${row}`);

    const unauthorizedName = `额度越权被忽略-${ACC}`;
    r = await staff.call('PATCH', `/api/customers/${customerId}`, {
      name: unauthorizedName, paymentTerms: '月结30天', creditLimit: 1,
    });
    const unauthorizedUpdated = await staff.call('GET', `/api/customers/${customerId}`);
    row = await readCreditLimit();
    check('员工直接提交非零越权额度仍成功编辑普通字段且数据库额度不变',
      r.status === 200 && unauthorizedUpdated.status === 200
        && unauthorizedUpdated.body?.customer?.name === unauthorizedName
        && unauthorizedUpdated.body?.customer?.paymentTerms === '月结30天' && Number(row) === 1250.5,
      `PATCH/GET HTTP ${r.status}/${unauthorizedUpdated.status}; creditLimit=${row}`);

    r = await admin.call('PATCH', `/api/customers/${customerId}`, { creditLimit: 1800.75 });
    row = await readCreditLimit();
    check('有 sensitive.customerDebt 权限的管理员可修改授信额度',
      r.status === 200 && Number(row) === 1800.75,
      `HTTP ${r.status} creditLimit=${row}`);
  } finally {
    await tenant.end();
  }
}

main().catch((error) => {
  console.error('E2E fatal:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
