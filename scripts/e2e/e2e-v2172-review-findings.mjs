import ExcelJS from 'exceljs';
import { session, db, check, BASE, packageVersion, bootstrapSuperAdmin, superAdminLogin, superAdminReauthFields } from './lib.mjs';

const ACC = process.argv[2];
const SUPERADMIN_USERNAME = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SUPERADMIN_PASSWORD = process.env.E2E_SUPERADMIN_PASSWORD;
const TENANT_ADMIN_USERNAME = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
const TENANT_ADMIN_PASSWORD = process.env.E2E_TENANT_ADMIN_PASSWORD;
const STAFF_PASSWORD = process.env.E2E_STAFF_PASSWORD || TENANT_ADMIN_PASSWORD;

if (!ACC || !SUPERADMIN_PASSWORD || !TENANT_ADMIN_PASSWORD || !STAFF_PASSWORD || !process.env.TEST_DATABASE_URL) {
  console.error('需要账号代号、E2E 管理员密码、员工密码和仅限测试的 TEST_DATABASE_URL。');
  process.exit(1);
}

const ok = (r) => r && (r.status === 200 || r.status === 201);
const details = (r) => `${r?.status ?? 'no response'} ${r?.body?.error || ''}`.trim();
const suffix = ACC.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12) || 'test';
const names = {
  debtor: `V2172-Debtor-${suffix}`,
  supplier: `V2172-Supplier-${suffix}`,
  product: `V2172-Subunit-${suffix}`,
  importExisting: `V2172-ImportExisting-${suffix}`,
  duplicate: `V2172-Duplicate-${suffix}`,
  creditZero: `V2172-CreditZero-${suffix}`,
  allowedDebt: `V2172-AllowedDebt-${suffix}`,
};

function cookieHeader(s) {
  return [...s.jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function uploadWorkbook(s, path, workbook, mode = 'update') {
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const form = new FormData();
  form.append('file', new Blob([bytes]), 'v2172-synthetic.xlsx');
  form.append('mode', mode);
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { origin: BASE, cookie: cookieHeader(s) },
    body: form,
    redirect: 'manual',
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

function customerWorkbook(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('客户数据');
  ws.addRow(['客户名称（必填）', '联系人', '联系电话', '详细地址', '期初欠款', '账期', '授信额度', '备注']);
  for (const row of rows) ws.addRow(row);
  return wb;
}

async function findCustomer(admin, name) {
  const r = await admin.call('GET', `/api/customers?q=${encodeURIComponent(name)}&includeDisabled=1&pageSize=50`);
  return (r.body?.items || []).find((item) => item.name === name);
}

async function createRoleAndStaff(admin, key, permissions) {
  const roleName = `E2E72-${key}-${suffix.slice(-5)}`.slice(0, 30);
  const role = await admin.call('POST', '/api/roles', {
    name: roleName,
    baseRole: 'STAFF',
    permissions: {
      'customers.view': false,
      'customers.import': false,
      'products.import': false,
      'sales.import': false,
      'analytics.view': false,
      'finance.collect': false,
      'finance.pay': false,
      'sensitive.customerDebt': false,
      'sensitive.customerPhone': false,
      'sensitive.customerAddress': false,
      ...permissions,
    },
  });
  check(`建立 ${key} 最小权限角色`, role.status === 201 && Boolean(role.body?.role?.id), details(role));
  if (role.status !== 201 || !role.body?.role?.id) throw new Error(`无法创建测试角色 ${key}`);
  const username = `e2e72_${key}_${suffix.slice(-5)}`.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
  const user = await admin.call('POST', '/api/users', {
    username,
    name: `v2172 ${key}`.slice(0, 32),
    password: STAFF_PASSWORD,
    role: 'STAFF',
    customRoleId: role.body.role.id,
  });
  check(`建立 ${key} 合成员工账号`, user.status === 201 && Boolean(user.body?.user?.id), details(user));
  if (user.status !== 201) throw new Error(`无法创建测试员工 ${key}`);
  const s = session();
  const login = await s.call('POST', '/api/auth/login', { account: ACC, username, password: STAFF_PASSWORD });
  check(`${key} 员工真实登录`, login.status === 200, details(login));
  if (login.status !== 200) throw new Error(`测试员工 ${key} 登录失败`);
  return s;
}

async function main() {
  const sa = session();
  const boot = await bootstrapSuperAdmin(sa, { username: SUPERADMIN_USERNAME, name: 'v2.1.72 合成验收超管', password: SUPERADMIN_PASSWORD });
  const saTotpSecret = boot.totpSecret;
  if (boot.fresh) {
    check('全新隔离平台库完成超管初始化', boot.status === 201 && boot.body?.ok === true, details(boot));
    if (boot.status !== 201) throw new Error('超管初始化失败');
  } else {
    check('隔离平台库处于可登录状态', boot.status === 200 && boot.initialized === true, details(boot));
  }
  let r = await superAdminLogin(sa, { username: SUPERADMIN_USERNAME, password: SUPERADMIN_PASSWORD, totpSecret: saTotpSecret });
  check('超管通过真实登录流程登录', r.status === 200, details(r));
  if (r.status !== 200) throw new Error('超管登录失败');

  const tenant = await sa.call('POST', '/api/tenants', {
    accountCode: ACC,
    shopName: 'v2.1.72 合成验收账套',
    adminUsername: TENANT_ADMIN_USERNAME,
    adminName: '合成账套管理员',
    adminPassword: TENANT_ADMIN_PASSWORD,
    ...(await superAdminReauthFields(SUPERADMIN_PASSWORD, saTotpSecret)),
  });
  const schema = tenant.body?.tenant?.schemaName;
  check('经真实超管 API 创建独立合成账套', tenant.status === 201 && Boolean(schema), details(tenant));
  if (tenant.status !== 201 || !schema) throw new Error('创建合成账套失败');

  const admin = session();
  r = await admin.call('POST', '/api/auth/login', {
    account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD,
  });
  check('账套管理员通过真实登录流程登录', r.status === 200, details(r));
  if (r.status !== 200) throw new Error('账套管理员登录失败');

  const product = await admin.call('POST', '/api/products', {
    name: names.product,
    primaryUnit: '件',
    multiUnits: [{ unit: '箱', rate: 12, purchasePrice: 120, wholesalePrice: 200, retailPrice: 240 }],
    initialStock: 40,
    initialCost: 6,
    purchasePrice: 6,
    wholesalePrice: 10,
    retailPrice: 12,
  });
  const productId = product.body?.product?.id;
  check('管理员 API 创建含辅单位进货价的合成商品', ok(product) && Boolean(productId), details(product));
  if (!productId) throw new Error('商品夹具创建失败');

  const debtor = await admin.call('POST', '/api/customers', {
    name: names.debtor,
    creditLimit: 500,
    contact: '合成联系人',
    phone: '555-0101',
    address: 'Synthetic Test Address',
  });
  const debtorId = debtor.body?.customer?.id || debtor.body?.id;
  check('管理员 API 创建合成客户', ok(debtor) && Boolean(debtorId), details(debtor));
  if (!debtorId) throw new Error('客户夹具创建失败');

  const sale = await admin.call('POST', '/api/sales', {
    customerId: debtorId,
    receivedAmount: 0,
    items: [{ productId, productName: names.product, qty: 2, unitPrice: 20 }],
  });
  check('通过销售 API 建立真实合成未结客户单据', sale.status === 201 && Boolean(sale.body?.order?.id), details(sale));

  const supplier = await admin.call('POST', '/api/suppliers', { name: names.supplier });
  const supplierId = supplier.body?.supplier?.id || supplier.body?.id;
  check('管理员 API 创建合成供应商', ok(supplier) && Boolean(supplierId), details(supplier));
  if (!supplierId) throw new Error('供应商夹具创建失败');
  const purchase = await admin.call('POST', '/api/purchases', {
    supplierId,
    paidAmount: 0,
    items: [{ productId, productName: names.product, qty: 1, unitPrice: 8 }],
  });
  check('通过进货 API 建立真实合成未结供应商单据', purchase.status === 201 && Boolean(purchase.body?.order?.id), details(purchase));

  const reauth = await admin.call('POST', '/api/auth/reauth', { password: TENANT_ADMIN_PASSWORD });
  check('创建测试角色前通过管理员密码二次验证', reauth.status === 200 && reauth.body?.elevated === true, details(reauth));
  if (reauth.status !== 200 || reauth.body?.elevated !== true) throw new Error('管理员二次验证失败');

  // v2.1.91 起 GET /api/finance/unpaid-orders 除 kind 对应的 finance.pay / finance.collect 外
  // 还要求 sensitive.unpaidAmount（待核销单据就是「应收 − 已收」，无该权限不得借此反推欠款）。
  // 因此按权限拆成两组角色：带未结金额权限的验证按 kind 的放行与互斥，
  // 仅有 finance.pay 的最小角色单独验证「无 sensitive.unpaidAmount 必须 403」。
  const payOnly = await createRoleAndStaff(admin, 'payonly', { 'finance.pay': true, 'sensitive.unpaidAmount': true });
  const collectOnly = await createRoleAndStaff(admin, 'collectonly', { 'finance.collect': true, 'sensitive.unpaidAmount': true });
  const payNoUnpaid = await createRoleAndStaff(admin, 'paynounpaid', { 'finance.pay': true });

  const paymentAllowed = await payOnly.call('GET', `/api/finance/unpaid-orders?kind=PAYMENT&partyId=${encodeURIComponent(supplierId)}`);
  const paymentDenied = await payOnly.call('GET', `/api/finance/unpaid-orders?kind=RECEIPT&partyId=${encodeURIComponent(debtorId)}`);
  check('具备 finance.pay 与 sensitive.unpaidAmount 的员工可查付款未结单据', paymentAllowed.status === 200 && (paymentAllowed.body?.items || []).length > 0, details(paymentAllowed));
  check('仅有 finance.pay 而无 finance.collect 的员工不能查收款未结单据', paymentDenied.status === 403, details(paymentDenied));
  const receiptAllowed = await collectOnly.call('GET', `/api/finance/unpaid-orders?kind=RECEIPT&partyId=${encodeURIComponent(debtorId)}`);
  const receiptDenied = await collectOnly.call('GET', `/api/finance/unpaid-orders?kind=PAYMENT&partyId=${encodeURIComponent(supplierId)}`);
  check('具备 finance.collect 与 sensitive.unpaidAmount 的员工可查收款未结单据', receiptAllowed.status === 200 && (receiptAllowed.body?.items || []).length > 0, details(receiptAllowed));
  check('仅有 finance.collect 而无 finance.pay 的员工不能查付款未结单据', receiptDenied.status === 403, details(receiptDenied));
  const paymentDeniedByUnpaidPermission = await payNoUnpaid.call('GET', `/api/finance/unpaid-orders?kind=PAYMENT&partyId=${encodeURIComponent(supplierId)}`);
  check('仅有 finance.pay 而无 sensitive.unpaidAmount 的员工查付款未结单据返回 403', paymentDeniedByUnpaidPermission.status === 403, details(paymentDeniedByUnpaidPermission));

  const logoutPay = await payOnly.call('POST', '/api/auth/logout');
  const logoutCollect = await collectOnly.call('POST', '/api/auth/logout');
  const logoutPayNoUnpaid = await payNoUnpaid.call('POST', '/api/auth/logout');
  check('财务权限断言完成后注销 pay-only 测试员工', logoutPay.status === 200 && logoutPay.body?.ok === true, details(logoutPay));
  check('财务权限断言完成后注销 collect-only 测试员工', logoutCollect.status === 200 && logoutCollect.body?.ok === true, details(logoutCollect));
  check('财务权限断言完成后注销无未结金额权限的测试员工', logoutPayNoUnpaid.status === 200 && logoutPayNoUnpaid.body?.ok === true, details(logoutPayNoUnpaid));
  const reauthAgain = await admin.call('POST', '/api/auth/reauth', { password: TENANT_ADMIN_PASSWORD });
  check('继续创建测试角色前刷新管理员密码二次验证', reauthAgain.status === 200 && reauthAgain.body?.elevated === true, details(reauthAgain));
  if (reauthAgain.status !== 200 || reauthAgain.body?.elevated !== true) throw new Error('管理员二次验证刷新失败');

  const noDebt = await createRoleAndStaff(admin, 'nodebt', {
    'customers.view': true,
    'customers.import': true,
    'products.import': true,
    'analytics.view': true,
  });
  const debtReader = await createRoleAndStaff(admin, 'debtreader', {
    'customers.view': true,
    'customers.import': true,
    'analytics.view': true,
    'sensitive.customerDebt': true,
  });
  const phoneOnly = await createRoleAndStaff(admin, 'phoneonly', {
    'customers.view': true,
    'customers.import': true,
    'sensitive.customerPhone': true,
  });
  const salesImporter = await createRoleAndStaff(admin, 'salesimport', { 'sales.import': true });

  const debtListDenied = await noDebt.call('GET', '/api/customers?onlyDebtors=1&pageSize=50');
  const analyticsHidden = await noDebt.call('GET', '/api/analytics');
  check('无客户欠款权限时欠款名单筛选返回 403', debtListDenied.status === 403, details(debtListDenied));
  check('无客户欠款权限时经营分析不返回欠款客户名单', analyticsHidden.status === 200 && Array.isArray(analyticsHidden.body?.debtors) && analyticsHidden.body.debtors.length === 0, JSON.stringify(analyticsHidden.body?.debtors));
  const debtListAllowed = await debtReader.call('GET', '/api/customers?onlyDebtors=1&pageSize=50');
  const analyticsAllowed = await debtReader.call('GET', '/api/analytics');
  check('显式授予 sensitive.customerDebt 后可查看欠款名单', debtListAllowed.status === 200 && (debtListAllowed.body?.items || []).some((c) => c.name === names.debtor), details(debtListAllowed));
  check('显式授予 sensitive.customerDebt 后分析欠款榜含合成客户', analyticsAllowed.status === 200 && (analyticsAllowed.body?.debtors || []).some((c) => c.id === debtorId || c.customerId === debtorId || c.name === names.debtor), details(analyticsAllowed));

  const salesTemplateDenied = await noDebt.call('GET', '/api/sales/import?template=1');
  const salesTemplateAllowed = await salesImporter.call('GET', '/api/sales/import?template=1');
  check('没有 sales.import 的员工不能下载销售导入模板', salesTemplateDenied.status === 403, details(salesTemplateDenied));
  check('授予 sales.import 的员工可下载销售导入模板', salesTemplateAllowed.status === 200, details(salesTemplateAllowed));

  const existing = await admin.call('POST', '/api/customers', {
    name: names.importExisting,
    contact: 'Old Contact',
    phone: '555-0102',
    address: 'Old Synthetic Address',
    remark: 'Old synthetic remark',
    paymentTerms: '旧账期',
    creditLimit: 75,
  });
  const existingId = existing.body?.customer?.id || existing.body?.id;
  check('创建客户导入权限测试夹具', ok(existing) && Boolean(existingId), details(existing));
  if (!existingId) throw new Error('客户导入夹具创建失败');

  const protectedUpdate = await uploadWorkbook(noDebt, '/api/customers/import', customerWorkbook([
    [names.importExisting, 'New Contact', '555-0199', 'New Synthetic Address', '', '30天', '', 'New synthetic remark'],
  ]));
  check('无敏感字段权限的员工仍可走普通客户导入更新', protectedUpdate.status === 200, details(protectedUpdate));
  const protectedAfter = await findCustomer(admin, names.importExisting);
  check('无 customerPhone/customerAddress 权限时导入不覆盖联系人电话地址备注', protectedAfter?.contact === 'Old Contact' && protectedAfter?.phone === '555-0102' && protectedAfter?.address === 'Old Synthetic Address' && protectedAfter?.remark === 'Old synthetic remark', JSON.stringify({ contact: protectedAfter?.contact, phone: protectedAfter?.phone, address: protectedAfter?.address, remark: protectedAfter?.remark }));
  check('无客户欠款权限时普通导入仍可更新非敏感账期', protectedAfter?.paymentTerms === '30天', `paymentTerms=${protectedAfter?.paymentTerms}`);

  const duplicateOpeningDebt = await uploadWorkbook(noDebt, '/api/customers/import', customerWorkbook([
    [names.duplicate, '', '', '', 0, '', '', ''],
    [names.duplicate, '', '', '', 25, '', '', ''],
  ]));
  check('重复待建客户第二行非零期初欠款在事务前被拒绝', duplicateOpeningDebt.status === 400, details(duplicateOpeningDebt));
  check('被拒绝的重复欠款导入未创建客户', !(await findCustomer(admin, names.duplicate)), names.duplicate);
  const explicitZeroCredit = await uploadWorkbook(noDebt, '/api/customers/import', customerWorkbook([
    [names.creditZero, '', '', '', '', '', 0, ''],
  ]));
  check('无客户欠款权限时显式授信额度 0 也被拒绝', explicitZeroCredit.status === 400, details(explicitZeroCredit));
  check('被拒绝的授信导入未创建客户', !(await findCustomer(admin, names.creditZero)), names.creditZero);

  const phoneUpdate = await uploadWorkbook(phoneOnly, '/api/customers/import', customerWorkbook([
    [names.importExisting, 'Phone Authorized Contact', '555-0177', 'Unauthorized Address', '', '30天', '', 'Unauthorized Remark'],
  ]));
  check('仅授予 customerPhone 的员工可导入授权电话字段', phoneUpdate.status === 200, details(phoneUpdate));
  const phoneAfter = await findCustomer(admin, names.importExisting);
  check('customerPhone 单独授权生效且未扩展为地址/备注授权', phoneAfter?.contact === 'Phone Authorized Contact' && phoneAfter?.phone === '555-0177' && phoneAfter?.address === 'Old Synthetic Address' && phoneAfter?.remark === 'Old synthetic remark', JSON.stringify({ contact: phoneAfter?.contact, phone: phoneAfter?.phone, address: phoneAfter?.address, remark: phoneAfter?.remark }));

  const debtImport = await uploadWorkbook(debtReader, '/api/customers/import', customerWorkbook([
    [names.allowedDebt, 'Debt Contact', '555-0188', 'Debt Synthetic Address', 35.5, '月结', 200, 'Debt import'],
  ]));
  check('显式授予 sensitive.customerDebt 后可导入期初欠款与授信额度', debtImport.status === 200 && (debtImport.body?.created || 0) === 1, details(debtImport));
  const allowedDebtCustomer = await findCustomer(admin, names.allowedDebt);
  check('有权导入的客户欠款与授信额度写入合成账套', Number(allowedDebtCustomer?.debtBalance) === 35.5 && Number(allowedDebtCustomer?.creditLimit) === 200, JSON.stringify({ debt: allowedDebtCustomer?.debtBalance, creditLimit: allowedDebtCustomer?.creditLimit }));

  const productImportWb = new ExcelJS.Workbook();
  const productWs = productImportWb.addWorksheet('商品导入模板');
  productWs.addRow([
    '商品名称（必填）', '编号/货号（型号）', '税收分类编码', '规格', '主单位', '辅单位', '换算率',
    '默认销售单位', '默认进货单位', '进货价（主单位）', '批发价（主单位）', '零售价（主单位）',
    '进货价（辅单位）', '批发价（辅单位）', '零售价（辅单位）', '当前库存', '当前成本',
  ]);
  productWs.addRow([names.product, '', '', '', '件', '箱', 12, '箱', '箱', 6, 11, 13, '', 220, 260, '', '',]);
  const productImport = await uploadWorkbook(noDebt, '/api/products/import', productImportWb);
  check('非管理员商品覆盖更新真实调用导入 API 成功', productImport.status === 200, details(productImport));
  const tenantDb = await db(schema);
  try {
    const productRows = await tenantDb.query('SELECT multi_units FROM products WHERE id = $1', [productId]);
    const importedUnits = productRows.rows[0]?.multi_units;
    const firstUnit = Array.isArray(importedUnits) ? importedUnits.find((unit) => unit.unit === '箱') : undefined;
    check('非管理员覆盖更新后数据库保留原辅单位进货价 120', Number(firstUnit?.purchasePrice) === 120, JSON.stringify(firstUnit));
  } finally {
    await tenantDb.end();
  }

  const version = await admin.call('GET', '/api/version');
  // 版本号跟 package.json 走，不再每次发版改断言
  const expectedVersion = packageVersion();
  check(`隔离 ARM64 服务端报告目标版本 ${expectedVersion}`, version.status === 200 && version.body?.version === expectedVersion, JSON.stringify(version.body));
  console.log(`真实 API 验收账套：${ACC} / ${schema}；仅使用合成数据。`);
}

main().catch((err) => {
  console.error('v2.1.72 review E2E aborted:', err?.message || String(err));
  process.exitCode = 1;
});
