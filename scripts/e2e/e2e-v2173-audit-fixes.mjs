import { createHmac } from 'node:crypto';
import ExcelJS from 'exceljs';
import { session, db, check, BASE, packageVersion, bootstrapSuperAdmin, superAdminLogin, superAdminReauthFields } from './lib.mjs';

const ACC = process.argv[2];
const SUPERADMIN_USERNAME = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SUPERADMIN_PASSWORD = process.env.E2E_SUPERADMIN_PASSWORD;
const TENANT_ADMIN_USERNAME = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
const TENANT_ADMIN_PASSWORD = process.env.E2E_TENANT_ADMIN_PASSWORD;
const STAFF_PASSWORD = process.env.E2E_STAFF_PASSWORD || TENANT_ADMIN_PASSWORD;
if (!ACC || !SUPERADMIN_PASSWORD || !TENANT_ADMIN_PASSWORD || !STAFF_PASSWORD || !process.env.TEST_DATABASE_URL) {
  console.error('需要唯一账套代号、E2E 管理员密码、员工密码和仅限测试的 TEST_DATABASE_URL。');
  process.exit(1);
}
const good = (r) => r && (r.status === 200 || r.status === 201);
const info = (r) => `${r?.status ?? 'no response'} ${r?.body?.error || ''}`.trim();
const suffix = ACC.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12) || 'test';
const employeeNames = new Map();

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of text.toUpperCase().replace(/=+$/g, '')) {
    const value = alphabet.indexOf(ch);
    if (value < 0) throw new Error('非法 TOTP 测试密钥');
    bits += value.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(secret, time = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}
function wrongTotp(code) { return `${(Number(code[0]) + 1) % 10}${code.slice(1)}`; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const usedTotpCodes = new Set();
async function nextTotp(secret) {
  for (;;) {
    const pos = Date.now() % 30_000;
    const offsets = [0];
    if (pos >= 2000) offsets.push(1);
    if (pos <= 28_000) offsets.push(-1);
    for (const offset of offsets) {
      const code = totp(secret, Date.now() + offset * 30_000);
      if (!usedTotpCodes.has(code)) {
        usedTotpCodes.add(code);
        return code;
      }
    }
    await sleep(30_000 - (Date.now() % 30_000) + 500);
  }
}
function cookies(s) { return [...s.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
async function createRoleAndStaff(admin, label, permissions) {
  const role = await admin.call('POST', '/api/roles', {
    name: `E73-${label}-${suffix.slice(-6)}`.slice(0, 30), baseRole: 'STAFF', permissions,
  });
  check(`创建 ${label} 合成角色`, role.status === 201 && Boolean(role.body?.role?.id), info(role));
  if (role.status !== 201) throw new Error(`创建测试角色 ${label} 失败`);
  const username = `e73_${label}_${suffix.slice(-5)}`.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
  const user = await admin.call('POST', '/api/users', {
    username, name: `v2.1.73 ${label}`.slice(0, 32), password: STAFF_PASSWORD,
    role: 'STAFF', customRoleId: role.body.role.id,
  });
  check(`创建 ${label} 合成员工`, user.status === 201 && Boolean(user.body?.user?.id), info(user));
  if (user.status !== 201) throw new Error(`创建测试员工 ${label} 失败`);
  employeeNames.set(user.body.user.id, username);
  const loggedIn = session();
  const login = await loggedIn.call('POST', '/api/auth/login', { account: ACC, username, password: STAFF_PASSWORD });
  check(`${label} 员工真实登录并建立设备会话`, login.status === 200, info(login));
  if (login.status !== 200) throw new Error(`员工 ${label} 登录失败`);
  return { roleId: role.body.role.id, userId: user.body.user.id, username, loggedIn };
}
async function createStaff(admin, label) {
  const username = `e73_${label}_${suffix.slice(-5)}`.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
  const user = await admin.call('POST', '/api/users', {
    username, name: `v2.1.73 ${label}`.slice(0, 32), password: STAFF_PASSWORD, role: 'STAFF',
  });
  check(`创建 ${label} 合成员工`, user.status === 201 && Boolean(user.body?.user?.id), info(user));
  if (user.status !== 201) throw new Error(`创建测试员工 ${label} 失败`);
  employeeNames.set(user.body.user.id, username);
  const loggedIn = session();
  const login = await loggedIn.call('POST', '/api/auth/login', { account: ACC, username, password: STAFF_PASSWORD });
  check(`${label} 员工真实登录并建立设备会话`, login.status === 200, info(login));
  if (login.status !== 200) throw new Error(`员工 ${label} 登录失败`);
  return { userId: user.body.user.id, username, loggedIn };
}
async function sessionCounts(schema, userId) {
  const client = await db(schema);
  try {
    const result = await client.query(
      'SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now())::int AS active, count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked FROM device_sessions WHERE user_id = $1',
      [userId],
    );
    return result.rows[0];
  } finally { await client.end(); }
}
async function assertRevoked(label, schema, userId, loggedIn) {
  const counts = await sessionCounts(schema, userId);
  check(`${label} 后无未撤销有效 deviceSession`, counts.active === 0 && counts.revoked >= 1, JSON.stringify(counts));
  const me = await loggedIn.call('GET', '/api/auth/me');
  check(`${label} 后旧 JWT 立即返回 401`, me.status === 401, info(me));
}
async function logoutTestSession(label, loggedIn) {
  const result = await loggedIn.call('POST', '/api/auth/logout');
  check(`${label} 专项断言完成后释放测试设备会话`, result.status === 200 && result.body?.ok === true, info(result));
}
async function downloadCustomers(admin, query) {
  const url = `${BASE}/api/export/excel?type=customers&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { origin: BASE, cookie: cookies(admin) }, redirect: 'manual' });
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, bytes };
}
async function downloadBytes(authenticated, path) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { origin: BASE, cookie: cookies(authenticated) }, redirect: 'manual',
  });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || '' };
}

async function main() {
  const sa = session();
  const boot = await bootstrapSuperAdmin(sa, { username: SUPERADMIN_USERNAME, name: 'v2.1.73 合成验收超管', password: SUPERADMIN_PASSWORD });
  const saTotpSecret = boot.totpSecret;
  if (boot.fresh) {
    check('隔离平台库完成超管初始化', boot.status === 201, info(boot));
    if (boot.status !== 201) throw new Error('超管初始化失败');
  }
  let result = await superAdminLogin(sa, { username: SUPERADMIN_USERNAME, password: SUPERADMIN_PASSWORD, totpSecret: saTotpSecret });
  check('超管通过真实登录流程登录', result.status === 200, info(result));
  if (result.status !== 200) throw new Error('超管登录失败');

  const tenantResponse = await sa.call('POST', '/api/tenants', {
    accountCode: ACC, shopName: 'v2.1.73 合成审计账套', adminUsername: TENANT_ADMIN_USERNAME,
    adminName: '合成账套管理员', adminPassword: TENANT_ADMIN_PASSWORD,
    ...(await superAdminReauthFields(SUPERADMIN_PASSWORD, saTotpSecret)),
  });
  const tenant = tenantResponse.body?.tenant;
  check('通过真实超管 API 创建隔离合成账套', tenantResponse.status === 201 && tenant?.id && tenant?.schemaName, info(tenantResponse));
  if (!tenant?.id || !tenant?.schemaName) throw new Error('创建合成账套失败');

  const admin = session();
  result = await admin.call('POST', '/api/auth/login', {
    account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD,
  });
  check('账套管理员通过真实登录流程登录', result.status === 200, info(result));
  if (result.status !== 200) throw new Error('账套管理员登录失败');
  const uppercaseUnlock = await admin.call('POST', '/api/auth/desktop-unlock', {
    account: ACC, username: TENANT_ADMIN_USERNAME.toUpperCase(), password: TENANT_ADMIN_PASSWORD,
  });
  check('桌面解锁允许当前会话用户名的大小写变体', uppercaseUnlock.status === 200 && uppercaseUnlock.body?.verified === true, info(uppercaseUnlock));
  result = await admin.call('POST', '/api/auth/reauth', { password: TENANT_ADMIN_PASSWORD });
  check('创建角色和员工前完成管理员二次验证', result.status === 200 && result.body?.elevated, info(result));
  if (result.status !== 200) throw new Error('管理员二次验证失败');

  const roleMember = await createRoleAndStaff(admin, 'rolechange', {
    'customers.view': true, 'suppliers.view': true, 'finance.view': true,
    'sensitive.customerDebt': false, 'sensitive.supplierDebt': false, 'sensitive.customerPhone': false,
  });
  const supplierMin = await createRoleAndStaff(admin, 'suppliermin', {
    'suppliers.view': true, 'sensitive.supplierDebt': false, 'sensitive.customerPhone': false,
  });
  const phoneHidden = await createRoleAndStaff(admin, 'phonematrix', {
    'finance.view': true, 'customers.export': true, 'sensitive.customerDebt': true,
    'sensitive.supplierDebt': true, 'sensitive.customerPhone': false,
  });
  const phoneAllowed = await createRoleAndStaff(admin, 'phoneallowed', {
    'finance.view': true, 'customers.export': true, 'suppliers.view': true,
    'sensitive.customerDebt': true, 'sensitive.supplierDebt': true, 'sensitive.customerPhone': true,
  });

  const timestamp = Date.now().toString(36);
  const high = await admin.call('POST', '/api/suppliers', {
    name: `E73 high debt ${timestamp}`, phone: '555-992-7378', contact: `SupplierContact-${suffix}`,
    payableBalance: 9000,
  });
  const low = await admin.call('POST', '/api/suppliers', {
    name: `E73 low debt ${timestamp}`, phone: '555-993-7379', contact: `OtherContact-${suffix}`,
    payableBalance: 10,
  });
  const highId = high.body?.supplier?.id || high.body?.id;
  const lowId = low.body?.supplier?.id || low.body?.id;
  check('建立不同应付额的供应商合成记录', good(high) && highId && good(low) && lowId, `${info(high)}; ${info(low)}`);
  if (!highId || !lowId) throw new Error('供应商测试数据创建失败');
  const tenantDb = await db(tenant.schemaName);
  try {
    await tenantDb.query('UPDATE suppliers SET updated_at = CASE WHEN id = $1 THEN $3::timestamptz WHEN id = $2 THEN $4::timestamptz ELSE updated_at END WHERE id IN ($1, $2)', [highId, lowId, '2020-01-01T00:00:00Z', '2026-12-12T00:00:00Z']);
  } finally { await tenantDb.end(); }
  const supplierList = await supplierMin.loggedIn.call('GET', '/api/suppliers');
  check('无 supplierDebt 权限时供应商列表正常返回', supplierList.status === 200, info(supplierList));
  const rows = supplierList.body?.items || [];
  const highRow = rows.find((row) => row.id === highId);
  const lowRow = rows.find((row) => row.id === lowId);
  check('供应商列表不返回 payableBalance 与顶层 totalPayable', highRow && lowRow && !('payableBalance' in highRow) && !('totalPayable' in supplierList.body), JSON.stringify({ rowKeys: Object.keys(highRow || {}), totalPayable: supplierList.body?.totalPayable }));
  check('无 supplierDebt 权限时排序按更新时间而非欠款高低', rows.findIndex((row) => row.id === lowId) < rows.findIndex((row) => row.id === highId), JSON.stringify(rows.slice(0, 5).map((row) => row.id)));
  const contactSearch = await supplierMin.loggedIn.call('GET', `/api/suppliers?q=${encodeURIComponent(`SupplierContact-${suffix}`)}`);
  check('无 customerPhone 权限时供应商联系人关键词不可检索', contactSearch.status === 200 && (contactSearch.body?.items || []).length === 0, info(contactSearch));
  const supplierAllowedList = await phoneAllowed.loggedIn.call('GET', '/api/suppliers');
  const supplierAllowedRows = supplierAllowedList.body?.items || [];
  check('有 supplierDebt 权限时供应商应付汇总、排序正常', supplierAllowedList.status === 200 && supplierAllowedList.body?.totalPayable !== undefined && Number(supplierAllowedRows[0]?.payableBalance) >= Number(supplierAllowedRows.at(-1)?.payableBalance), JSON.stringify({ totalPayable: supplierAllowedList.body?.totalPayable, first: supplierAllowedRows[0]?.payableBalance, last: supplierAllowedRows.at(-1)?.payableBalance }));
  const allowedContactSearch = await phoneAllowed.loggedIn.call('GET', `/api/suppliers?q=${encodeURIComponent(`SupplierContact-${suffix}`)}`);
  check('有 customerPhone 权限时供应商联系人关键词可检索', allowedContactSearch.status === 200 && (allowedContactSearch.body?.items || []).some((row) => row.id === highId), info(allowedContactSearch));
  await logoutTestSession('suppliermin', supplierMin.loggedIn);

  const customer = await admin.call('POST', '/api/customers', {
    name: `E73 phone customer ${timestamp}`, contact: `CustomerContact-${suffix}`, phone: '555-991-7379', address: 'Synthetic only',
  });
  const customerId = customer.body?.customer?.id || customer.body?.id;
  check('建立手机号搜索侧信道的合成客户', good(customer) && customerId, info(customer));
  if (!customerId) throw new Error('客户测试数据创建失败');
  const lowStockName = `E74 LowStock ${timestamp}`;
  const lowStockBarcode = `740${Date.now().toString().slice(-10)}`;
  const lowStockProduct = await admin.call('POST', '/api/products', {
    name: lowStockName, barcode: lowStockBarcode, primaryUnit: '件', spec: '500ml bottle',
    initialStock: 0, minStock: 5, stockAlertEnabled: true, purchasePrice: 1, retailPrice: 2,
  });
  const lowStockId = lowStockProduct.body?.product?.id;
  check('通过真实商品 API 创建加密字段库存预警商品', lowStockProduct.status === 201 && lowStockId, info(lowStockProduct));
  const dashboard = await admin.call('GET', '/api/dashboard');
  const dashboardLowStock = (dashboard.body?.lowStockProducts || []).find((row) => row.id === lowStockId);
  check('dashboard raw SQL 库存预警返回解密后的商品名和条码', dashboard.status === 200 && dashboardLowStock?.name === lowStockName && dashboardLowStock?.barcode === lowStockBarcode, JSON.stringify(dashboardLowStock || dashboard.body?.lowStockProducts));

  const saleProductName = `E74 Search ${timestamp}`;
  const saleSku = `E74-SKU-${suffix}`;
  const saleBarcode = `741${Date.now().toString().slice(-10)}`;
  const saleProduct = await admin.call('POST', '/api/products', {
    name: saleProductName, barcode: saleBarcode, skuCode: saleSku, primaryUnit: '瓶', spec: '500ml bottle',
    initialStock: 50, minStock: 5, stockAlertEnabled: true, purchasePrice: 3, initialCost: 3, retailPrice: 8,
  });
  const saleProductId = saleProduct.body?.product?.id;
  check('通过真实商品 API 创建混合筛选销售商品', saleProduct.status === 201 && saleProductId, info(saleProduct));
  const formulaRemark = '=HYPERLINK("http://example.invalid","synthetic")';
  const salesOrder = await admin.call('POST', '/api/sales', {
    orderType: 'SALE', status: 'COMPLETED', customerId, receivedAmount: 0, remark: formulaRemark,
    items: [{ productId: saleProductId, productName: saleProductName, spec: '500ml bottle', skuCode: saleSku, barcode: saleBarcode, unit: '瓶', unitRate: 1, qty: 1, unitPrice: 8, discountPercent: 100, remark: `E74-line-${suffix}` }],
  });
  const salesOrderId = salesOrder.body?.order?.id;
  const salesOrderNo = salesOrder.body?.order?.orderNo;
  check('通过真实销售开单流程创建合成销售单', salesOrder.status === 201 && salesOrderId && salesOrderNo, info(salesOrder));

  const matchedSale = await admin.call('GET', `/api/sales?productName=${encodeURIComponent(saleProductName)}&spec=${encodeURIComponent('500ml')}&skuCode=${encodeURIComponent(saleSku)}&barcode=${encodeURIComponent(saleBarcode)}&itemRemark=${encodeURIComponent(`E74-line-${suffix}`)}`);
  check('销售混合查询要求商品 ID、规格、货号、条码和行备注同时匹配', matchedSale.status === 200 && (matchedSale.body?.items || []).some((row) => row.id === salesOrderId), info(matchedSale));
  const missingSale = await admin.call('GET', `/api/sales?productName=${encodeURIComponent(`E74 product does not exist ${suffix}`)}&spec=${encodeURIComponent('500ml')}&skuCode=${encodeURIComponent(saleSku)}&barcode=${encodeURIComponent(saleBarcode)}`);
  check('不存在商品名加相同规格/货号/条码返回 0 条销售单', missingSale.status === 200 && (missingSale.body?.items || []).length === 0 && Number(missingSale.body?.total) === 0, info(missingSale));

  const csvAdmin = await admin.call('GET', `/api/sales?export=csv&customerId=${encodeURIComponent(customerId)}`);
  const csvText = String(csvAdmin.body || '');
  check('CSV 导出对公式前缀备注加文本前缀而不生成公式', csvAdmin.status === 200 && csvText.includes("\"'=HYPERLINK") && !csvText.includes('"=HYPERLINK'), `HTTP ${csvAdmin.status}`);
  const adminWorkbookResponse = await downloadBytes(admin, `/api/export/excel?type=sales&ids=${encodeURIComponent(salesOrderId)}&cols=orderNo,orderRemark`);
  let xlsxRemarkIsText = false;
  if (adminWorkbookResponse.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(adminWorkbookResponse.bytes);
    const remarkCell = workbook.worksheets[0]?.getCell(2, 2);
    // v2.1.91 公式注入防护：以 `=` 开头的文本统一加单引号前缀（src/lib/spreadsheet-text.ts），
    // 导出单元格为 `'=HYPERLINK...` 纯文本，不再是原值 `=HYPERLINK...`。
    xlsxRemarkIsText = remarkCell?.value === `'${formulaRemark}` && typeof remarkCell.value === 'string';
  }
  check('ExcelJS 销售导出将公式前缀备注转义加单引号并保存为字符串单元格', adminWorkbookResponse.status === 200 && xlsxRemarkIsText, `HTTP ${adminWorkbookResponse.status} contentType=${adminWorkbookResponse.contentType}`);

  const salesExportReauth = await admin.call('POST', '/api/auth/reauth', { password: TENANT_ADMIN_PASSWORD });
  check('创建导出权限角色前刷新管理员二次验证', salesExportReauth.status === 200 && salesExportReauth.body?.elevated === true, info(salesExportReauth));
  const salesExporter = await createRoleAndStaff(admin, 'salesexport', {
    'sales.view': true, 'sales.export': true, 'sensitive.grossProfit': true,
    'sensitive.unpaidAmount': true, 'sensitive.customerAddress': false,
  });
  const restrictedCsv = await salesExporter.loggedIn.call('GET', `/api/sales?export=csv&customerId=${encodeURIComponent(customerId)}`);
  check('無 customerAddress 權限員工的 CSV 不含銷售單備註', restrictedCsv.status === 200 && !String(restrictedCsv.body || '').includes('HYPERLINK'), info(restrictedCsv));
  const staffWorkbookResponse = await downloadBytes(salesExporter.loggedIn, `/api/export/excel?type=sales&ids=${encodeURIComponent(salesOrderId)}&cols=orderNo,grossProfit,orderRemark`);
  let staffGrossProfitVisible = false;
  let staffOrderRemarkHidden = false;
  if (staffWorkbookResponse.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(staffWorkbookResponse.bytes);
    const sheet = workbook.worksheets[0];
    const headers = sheet?.getRow(1).values || [];
    const profitColumn = headers.findIndex((value) => value === '估算毛利');
    staffGrossProfitVisible = profitColumn > 0 && typeof sheet.getCell(2, profitColumn).value === 'number';
    staffOrderRemarkHidden = !headers.includes('单据备注');
  }
  check('获 sensitive.grossProfit 权限的员工能导出毛利', staffWorkbookResponse.status === 200 && staffGrossProfitVisible, `HTTP ${staffWorkbookResponse.status}`);
  check('无 sensitive.customerAddress 权限的员工 Excel 不含单据备注列', staffWorkbookResponse.status === 200 && staffOrderRemarkHidden, `HTTP ${staffWorkbookResponse.status}`);
  await logoutTestSession('salesexport', salesExporter.loggedIn);

  const receiptWorkbook = await downloadBytes(admin, '/api/finance/orders/export?kind=RECEIPT');
  check('收款单财务导出实际返回 Excel 文件', receiptWorkbook.status === 200 && receiptWorkbook.contentType.includes('spreadsheetml'), `HTTP ${receiptWorkbook.status} ${receiptWorkbook.contentType}`);
  const reconciliationWorkbook = await downloadBytes(admin, '/api/finance/reconciliation/export?kind=CUSTOMER&dateFrom=2026-12-01&dateTo=2026-12-31');
  check('客户对账财务导出实际返回 Excel 文件', reconciliationWorkbook.status === 200 && reconciliationWorkbook.contentType.includes('spreadsheetml'), `HTTP ${reconciliationWorkbook.status} ${reconciliationWorkbook.contentType}`);
  const auditDb = await db(tenant.schemaName);
  try {
    const rows = await auditDb.query("SELECT entity_type, count(*)::int AS count FROM audit_logs WHERE action = 'DATA_EXPORT' AND entity_type IN ('RECEIPT', 'RECONCILIATION') GROUP BY entity_type");
    const audited = new Map(rows.rows.map((row) => [row.entity_type, row.count]));
    check('收款及对账财务导出均写入 DATA_EXPORT 审计', Number(audited.get('RECEIPT') || 0) >= 1 && Number(audited.get('RECONCILIATION') || 0) >= 1, JSON.stringify([...audited]));
  } finally { await auditDb.end(); }

  const supplierRecon = await phoneHidden.loggedIn.call('GET', `/api/finance/reconciliation?kind=SUPPLIER&q=${encodeURIComponent('992-737')}&dateFrom=2026-12-01&dateTo=2026-12-31&hideZero=false`);
  check('对账汇总无 customerPhone 时无法按供应商电话筛出目标', supplierRecon.status === 200 && (supplierRecon.body?.items || []).length === 0, info(supplierRecon));
  const allowedRecon = await phoneAllowed.loggedIn.call('GET', `/api/finance/reconciliation?kind=SUPPLIER&q=${encodeURIComponent('992-737')}&dateFrom=2026-12-01&dateTo=2026-12-31&hideZero=false`);
  check('对账汇总有 customerPhone 时可按供应商电话筛出目标', allowedRecon.status === 200 && (allowedRecon.body?.items || []).some((row) => row.id === highId), info(allowedRecon));
  const customerExport = await downloadCustomers(phoneHidden.loggedIn, '991-737');
  let exportContainsCustomer = false;
  if (customerExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(customerExport.bytes);
    exportContainsCustomer = workbook.worksheets[0]?.getColumn(1).values.some((value) => String(value || '').includes(`E73 phone customer ${timestamp}`)) || false;
  }
  check('客户 Excel 搜索无 customerPhone 时不按号码片段命中客户', customerExport.status === 200 && !exportContainsCustomer, `HTTP ${customerExport.status} containsTarget=${exportContainsCustomer}`);
  const allowedExport = await downloadCustomers(phoneAllowed.loggedIn, '991-737');
  let allowedExportContainsCustomer = false;
  if (allowedExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(allowedExport.bytes);
    allowedExportContainsCustomer = workbook.worksheets[0]?.getColumn(1).values.some((value) => String(value || '').includes(`E73 phone customer ${timestamp}`)) || false;
  }
  check('客户 Excel 搜索有 customerPhone 时可按号码命中客户', allowedExport.status === 200 && allowedExportContainsCustomer, `HTTP ${allowedExport.status} containsTarget=${allowedExportContainsCustomer}`);
  await logoutTestSession('phonematrix', phoneHidden.loggedIn);
  await logoutTestSession('phoneallowed', phoneAllowed.loggedIn);

  const roleBefore = await sessionCounts(tenant.schemaName, roleMember.userId);
  check('角色权限修改前用户确有活跃设备会话', roleBefore.active >= 1, JSON.stringify(roleBefore));
  const changed = await admin.call('PATCH', '/api/roles', {
    id: roleMember.roleId,
    permissions: { 'customers.view': false, 'suppliers.view': true, 'finance.view': true, 'sensitive.customerDebt': false, 'sensitive.supplierDebt': false, 'sensitive.customerPhone': false },
  });
  check('通过真实 API 修改自定义角色权限', changed.status === 200, info(changed));
  await assertRevoked('角色权限变更', tenant.schemaName, roleMember.userId, roleMember.loggedIn);
  const boundDelete = await admin.call('DELETE', `/api/roles?id=${encodeURIComponent(roleMember.roleId)}`);
  check('仍有成员绑定时删除角色返回 409 且保留角色', boundDelete.status === 409, info(boundDelete));
  const migrate = await admin.call('PATCH', '/api/users', { id: roleMember.userId, role: 'STAFF', roleLabel: null, customRoleId: null });
  check('先将合成员工迁移至基础 STAFF 角色', migrate.status === 200 && migrate.body?.user?.customRoleId === null, info(migrate));
  const deleteAfterMigration = await admin.call('DELETE', `/api/roles?id=${encodeURIComponent(roleMember.roleId)}`);
  check('无绑定成员后可删除自定义角色', deleteAfterMigration.status === 200 && deleteAfterMigration.body?.ok === true, info(deleteAfterMigration));

  const passwordUser = await createStaff(admin, 'resetpassword');
  const passwordSessions = await sessionCounts(tenant.schemaName, passwordUser.userId);
  check('超管改密前目标用户有活跃设备会话', passwordSessions.active >= 1, JSON.stringify(passwordSessions));
  const newPassword = 'V2173-ResetPwd-123!';
  result = await sa.call('PATCH', `/api/tenants/${tenant.id}/users`, { action: 'reset_password', userId: passwordUser.userId, newPassword, ...(await superAdminReauthFields(SUPERADMIN_PASSWORD, saTotpSecret)) });
  check('超管真实 API 成功重置员工密码', result.status === 200, info(result));
  await assertRevoked('超管重置密码', tenant.schemaName, passwordUser.userId, passwordUser.loggedIn);
  const resetLogin = session();
  const newLogin = await resetLogin.call('POST', '/api/auth/login', { account: ACC, username: passwordUser.username, password: newPassword });
  check('密码重置后新密码可重新登录', newLogin.status === 200, info(newLogin));
  await logoutTestSession('resetpassword', resetLogin);

  const totpUser = await createStaff(admin, 'reset2fa');
  const setup = await totpUser.loggedIn.call('GET', '/api/auth/2fa');
  const secret = setup.body?.secret;
  check('员工可读取仅用于合成验收的 TOTP 配置', setup.status === 200 && typeof secret === 'string', info(setup));
  if (!secret) throw new Error('TOTP 测试密钥未生成');
  const code = await nextTotp(secret);
  const enable = await totpUser.loggedIn.call('POST', '/api/auth/2fa', { action: 'enable', password: STAFF_PASSWORD, secret, code });
  check('员工真实启用 TOTP 双因素验证', enable.status === 200 && enable.body?.totpEnabled === true, info(enable));
  const missingTotp = await totpUser.loggedIn.call('POST', '/api/auth/password', {
    currentPassword: STAFF_PASSWORD, newPassword: 'V2173-TotpChange-123!', confirmPassword: 'V2173-TotpChange-123!',
  });
  check('启用 TOTP 的租户用户改密缺少动态口令时被拒绝', missingTotp.status === 400, info(missingTotp));
  const invalidTotp = await totpUser.loggedIn.call('POST', '/api/auth/password', {
    currentPassword: STAFF_PASSWORD, newPassword: 'V2173-TotpChange-123!', confirmPassword: 'V2173-TotpChange-123!', totpCode: wrongTotp(totp(secret)),
  });
  check('错误动态口令被拒绝并计入敏感操作失败保护', invalidTotp.status === 400, info(invalidTotp));
  const validTotp = await nextTotp(secret);
  const validChange = await totpUser.loggedIn.call('POST', '/api/auth/password', {
    currentPassword: STAFF_PASSWORD, newPassword: 'V2173-TotpChange-123!', confirmPassword: 'V2173-TotpChange-123!', totpCode: validTotp,
  });
  check('正确 TOTP 与当前密码可完成改密且要求重新登录', validChange.status === 200 && validChange.body?.requireRelogin === true, info(validChange));
  const afterTotpChange = session();
  const changedLogin = await afterTotpChange.call('POST', '/api/auth/login', { account: ACC, username: totpUser.username, password: 'V2173-TotpChange-123!' });
  check('TOTP 改密后新密码有效且登录继续要求 TOTP', changedLogin.status === 200 && changedLogin.body?.requireTotp === true, info(changedLogin));
  const beforeReset2faDb = await db(tenant.schemaName);
  let sessionVersionBeforeReset2fa;
  try {
    const row = await beforeReset2faDb.query('SELECT session_version FROM users WHERE id = $1', [totpUser.userId]);
    sessionVersionBeforeReset2fa = row.rows[0]?.session_version;
  } finally { await beforeReset2faDb.end(); }
  const reset2fa = await sa.call('PATCH', `/api/tenants/${tenant.id}/users`, { action: 'reset_2fa', userId: totpUser.userId, ...(await superAdminReauthFields(SUPERADMIN_PASSWORD, saTotpSecret)) });
  check('超管真实 API 解绑员工 TOTP', reset2fa.status === 200, info(reset2fa));
  await assertRevoked('超管解绑 2FA', tenant.schemaName, totpUser.userId, totpUser.loggedIn);
  const dbCheck = await db(tenant.schemaName);
  try {
    const row = await dbCheck.query('SELECT totp_enabled, totp_secret, session_version FROM users WHERE id = $1', [totpUser.userId]);
    check('TOTP 解绑已清除开关和密钥并递增 sessionVersion', row.rows[0]?.totp_enabled === false && row.rows[0]?.totp_secret === null && Number(row.rows[0]?.session_version) > Number(sessionVersionBeforeReset2fa), JSON.stringify(row.rows[0]));
  } finally { await dbCheck.end(); }

  const inactiveUser = await createStaff(admin, 'deactivate');
  const inactiveSessions = await sessionCounts(tenant.schemaName, inactiveUser.userId);
  check('超管停用前目标用户有活跃设备会话', inactiveSessions.active >= 1, JSON.stringify(inactiveSessions));
  const inactive = await sa.call('PATCH', `/api/tenants/${tenant.id}/users`, { action: 'toggle_active', userId: inactiveUser.userId, isActive: false, ...(await superAdminReauthFields(SUPERADMIN_PASSWORD, saTotpSecret)) });
  check('超管真实 API 停用员工', inactive.status === 200, info(inactive));
  await assertRevoked('超管停用账号', tenant.schemaName, inactiveUser.userId, inactiveUser.loggedIn);
  const activeCheck = await db(tenant.schemaName);
  try {
    const row = await activeCheck.query('SELECT is_active FROM users WHERE id = $1', [inactiveUser.userId]);
    check('目标员工已停用', row.rows[0]?.is_active === false, JSON.stringify(row.rows[0]));
  } finally { await activeCheck.end(); }

  const version = await admin.call('GET', '/api/version');
  // 版本号跟 package.json 走，不再每次发版改断言
  const expectedVersion = packageVersion();
  check(`隔离 ARM64 服务端报告目标版本 ${expectedVersion}`, version.status === 200 && version.body?.version === expectedVersion, JSON.stringify(version.body));
  console.log(`v2.1.74 审计 E2E 账套：${ACC} / ${tenant.schemaName}；仅使用本轮合成数据。`);
}
main().catch((error) => {
  console.error('v2.1.74 audit E2E aborted:', error?.message || String(error));
  process.exitCode = 1;
});
