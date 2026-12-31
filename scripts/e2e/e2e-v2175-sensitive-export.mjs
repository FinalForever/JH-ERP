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
    name: `E75-${label}-${suffix.slice(-6)}`.slice(0, 30), baseRole: 'STAFF', permissions,
  });
  check(`创建 ${label} 合成角色`, role.status === 201 && Boolean(role.body?.role?.id), info(role));
  if (role.status !== 201) throw new Error(`创建测试角色 ${label} 失败`);
  const username = `e73_${label}_${suffix.slice(-5)}`.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
  const user = await admin.call('POST', '/api/users', {
    username, name: `v2.1.75 ${label}`.slice(0, 32), password: STAFF_PASSWORD,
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
    username, name: `v2.1.75 ${label}`.slice(0, 32), password: STAFF_PASSWORD, role: 'STAFF',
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
  const boot = await bootstrapSuperAdmin(sa, { username: SUPERADMIN_USERNAME, name: 'v2.1.75 合成验收超管', password: SUPERADMIN_PASSWORD });
  const saTotpSecret = boot.totpSecret;
  if (boot.fresh) {
    check('隔离平台库完成超管初始化', boot.status === 201, info(boot));
    if (boot.status !== 201) throw new Error('超管初始化失败');
  }
  let result = await superAdminLogin(sa, { username: SUPERADMIN_USERNAME, password: SUPERADMIN_PASSWORD, totpSecret: saTotpSecret });
  check('超管通过真实登录流程登录', result.status === 200, info(result));
  if (result.status !== 200) throw new Error('超管登录失败');

  const tenantResponse = await sa.call('POST', '/api/tenants', {
    accountCode: ACC, shopName: 'v2.1.75 合成审计账套', adminUsername: TENANT_ADMIN_USERNAME,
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
    name: `E75 high debt ${timestamp}`, phone: '555-992-7378', contact: `SupplierContact-${suffix}`,
    payableBalance: 9000,
  });
  const low = await admin.call('POST', '/api/suppliers', {
    name: `E75 low debt ${timestamp}`, phone: '555-993-7379', contact: `OtherContact-${suffix}`,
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
  await logoutTestSession('phoneallowed', phoneAllowed.loggedIn);

  const customer = await admin.call('POST', '/api/customers', {
    name: `E75 phone customer ${timestamp}`, contact: `CustomerContact-${suffix}`, phone: '555-991-7379', address: 'Synthetic only',
  });
  const customerId = customer.body?.customer?.id || customer.body?.id;
  check('建立手机号搜索侧信道的合成客户', good(customer) && customerId, info(customer));
  if (!customerId) throw new Error('客户测试数据创建失败');
  const lowStockName = `E75 LowStock ${timestamp}`;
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

  const saleProductName = `E75 Search ${timestamp}`;
  const saleSku = `E75-SKU-${suffix}`;
  const saleBarcode = `741${Date.now().toString().slice(-10)}`;
  const saleProduct = await admin.call('POST', '/api/products', {
    name: saleProductName, barcode: saleBarcode, skuCode: saleSku, primaryUnit: '瓶', spec: '500ml bottle',
    remark: `E75-product-${suffix}`,
    initialStock: 50, minStock: 5, stockAlertEnabled: true, purchasePrice: 3, initialCost: 3, retailPrice: 8,
  });
  const saleProductId = saleProduct.body?.product?.id;
  check('通过真实商品 API 创建混合筛选销售商品', saleProduct.status === 201 && saleProductId, info(saleProduct));
  const formulaRemark = '=HYPERLINK("http://example.invalid","synthetic")';
  const salesOrder = await admin.call('POST', '/api/sales', {
    orderType: 'SALE', status: 'COMPLETED', customerId, receivedAmount: 0, remark: formulaRemark,
    items: [{ productId: saleProductId, productName: saleProductName, spec: '500ml bottle', skuCode: saleSku, barcode: saleBarcode, unit: '瓶', unitRate: 1, qty: 1, unitPrice: 8, discountPercent: 100, remark: `E75-line-${suffix}` }],
  });
  const salesOrderId = salesOrder.body?.order?.id;
  const salesOrderNo = salesOrder.body?.order?.orderNo;
  check('通过真实销售开单流程创建至少有 1 元未收余额的合成销售单', salesOrder.status === 201 && salesOrderId && salesOrderNo && Number(salesOrder.body?.order?.unpaidAmount) >= 1, info(salesOrder));

  const matchedSale = await admin.call('GET', `/api/sales?productName=${encodeURIComponent(saleProductName)}&spec=${encodeURIComponent('500ml')}&skuCode=${encodeURIComponent(saleSku)}&barcode=${encodeURIComponent(saleBarcode)}&itemRemark=${encodeURIComponent(`E75-line-${suffix}`)}`);
  check('销售混合查询要求商品 ID、规格、货号、条码和行备注同时匹配', matchedSale.status === 200 && (matchedSale.body?.items || []).some((row) => row.id === salesOrderId), info(matchedSale));
  const missingSale = await admin.call('GET', `/api/sales?productName=${encodeURIComponent(`E75 product does not exist ${suffix}`)}&spec=${encodeURIComponent('500ml')}&skuCode=${encodeURIComponent(saleSku)}&barcode=${encodeURIComponent(saleBarcode)}`);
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
  check('ExcelJS 销售导出将公式前缀备注保存为字符串单元格', adminWorkbookResponse.status === 200 && xlsxRemarkIsText, `HTTP ${adminWorkbookResponse.status} contentType=${adminWorkbookResponse.contentType}`);

  const salesExportReauth = await admin.call('POST', '/api/auth/reauth', { password: TENANT_ADMIN_PASSWORD });
  check('创建导出权限角色前刷新管理员二次验证', salesExportReauth.status === 200 && salesExportReauth.body?.elevated === true, info(salesExportReauth));
  const salesExporter = await createRoleAndStaff(admin, 'salesexport', {
    'sales.view': true, 'sales.export': true, 'sensitive.grossProfit': true,
    'sensitive.unpaidAmount': true, 'sensitive.customerAddress': false,
    'products.export': true, 'finance.view': true, 'finance.export': true,
    'finance.collect': true, 'finance.pay': true, 'purchases.view': true,
  });
  const sensitiveViewer = await createRoleAndStaff(admin, 'remarkallowed', {
    'sales.view': true, 'sales.export': true, 'products.export': true,
    'finance.view': true, 'finance.export': true, 'finance.collect': true,
    'finance.pay': true, 'purchases.view': true, 'sensitive.customerAddress': true,
    // v2.1.91 起 /api/finance/unpaid-orders 还需 sensitive.unpaidAmount，否则 403；
    // 本角色只为验证「有备注权限」这一个变量，补上该权限才能走到备注筛选分支。
    'sensitive.unpaidAmount': true,
  });
  const restrictedCsv = await salesExporter.loggedIn.call('GET', `/api/sales?export=csv&customerId=${encodeURIComponent(customerId)}`);
  check('無 customerAddress 權限員工的 CSV 不含銷售單備註', restrictedCsv.status === 200 && !String(restrictedCsv.body || '').includes('HYPERLINK'), info(restrictedCsv));
  const staffWorkbookResponse = await downloadBytes(salesExporter.loggedIn, `/api/export/excel?type=sales&ids=${encodeURIComponent(salesOrderId)}&cols=orderNo,grossProfit,orderRemark,itemRemark`);
  let staffGrossProfitVisible = false;
  let staffOrderRemarkHidden = false;
  let staffItemRemarkHidden = false;
  let staffNotesAbsent = false;
  if (staffWorkbookResponse.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(staffWorkbookResponse.bytes);
    const sheet = workbook.worksheets[0];
    const headers = sheet?.getRow(1).values || [];
    const profitColumn = headers.findIndex((value) => value === '估算毛利');
    staffGrossProfitVisible = profitColumn > 0 && typeof sheet.getCell(2, profitColumn).value === 'number';
    staffOrderRemarkHidden = !headers.includes('单据备注');
    staffItemRemarkHidden = !headers.includes('行备注');
    staffNotesAbsent = !JSON.stringify(sheet?.getSheetValues() || []).includes(`E75-line-${suffix}`);
  }
  check('获 sensitive.grossProfit 权限的员工能导出毛利', staffWorkbookResponse.status === 200 && staffGrossProfitVisible, `HTTP ${staffWorkbookResponse.status}`);
  check('无 sensitive.customerAddress 权限的员工 Excel 不含单据备注列', staffWorkbookResponse.status === 200 && staffOrderRemarkHidden, `HTTP ${staffWorkbookResponse.status}`);
  check('无 sensitive.customerAddress 权限的员工 Excel 不含行备注列或值', staffWorkbookResponse.status === 200 && staffItemRemarkHidden && staffNotesAbsent, `HTTP ${staffWorkbookResponse.status}`);

  const baselineSales = await salesExporter.loggedIn.call('GET', '/api/sales');
  const hiddenOrderRemarkSearch = await salesExporter.loggedIn.call('GET', `/api/sales?remark=${encodeURIComponent('HYPERLINK')}`);
  const hiddenItemRemarkSearch = await salesExporter.loggedIn.call('GET', `/api/sales?itemRemark=${encodeURIComponent(`E75-line-${suffix}`)}`);
  const restrictedSaleRow = (hiddenOrderRemarkSearch.body?.items || []).find((row) => row.id === salesOrderId);
  check('无备注权限的销售单备注筛选被忽略且结果数不受备注内容影响', hiddenOrderRemarkSearch.status === 200 && restrictedSaleRow && hiddenOrderRemarkSearch.body?.total === baselineSales.body?.total, info(hiddenOrderRemarkSearch));
  check('无备注权限的销售行备注筛选被忽略且保留可见销售记录', hiddenItemRemarkSearch.status === 200 && (hiddenItemRemarkSearch.body?.items || []).some((row) => row.id === salesOrderId), info(hiddenItemRemarkSearch));
  check('无备注权限的销售列表响应不含单据或行备注值', restrictedSaleRow && !('remark' in restrictedSaleRow) && !('remark' in (restrictedSaleRow.items?.[0] || {})), JSON.stringify({ orderKeys: Object.keys(restrictedSaleRow || {}), itemKeys: Object.keys(restrictedSaleRow?.items?.[0] || {}) }));
  const allowedOrderRemarkSearch = await sensitiveViewer.loggedIn.call('GET', `/api/sales?remark=${encodeURIComponent('HYPERLINK')}`);
  const allowedItemRemarkSearch = await sensitiveViewer.loggedIn.call('GET', `/api/sales?itemRemark=${encodeURIComponent(`E75-line-${suffix}`)}`);
  check('有 sensitive.customerAddress 权限可按销售单备注筛选', allowedOrderRemarkSearch.status === 200 && (allowedOrderRemarkSearch.body?.items || []).some((row) => row.id === salesOrderId), info(allowedOrderRemarkSearch));
  check('有 sensitive.customerAddress 权限可按销售行备注筛选', allowedItemRemarkSearch.status === 200 && (allowedItemRemarkSearch.body?.items || []).some((row) => row.id === salesOrderId), info(allowedItemRemarkSearch));

  const adminItemWorkbook = await downloadBytes(admin, `/api/export/excel?type=sales&ids=${encodeURIComponent(salesOrderId)}&cols=orderNo,itemRemark`);
  let adminItemRemarkExported = false;
  if (adminItemWorkbook.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(adminItemWorkbook.bytes);
    const sheet = workbook.worksheets[0];
    const headers = sheet?.getRow(1).values || [];
    const remarkColumn = headers.findIndex((value) => value === '行备注');
    adminItemRemarkExported = remarkColumn > 0 && sheet.getCell(2, remarkColumn).value === `E75-line-${suffix}`;
  }
  check('有 sensitive.customerAddress 权限的销售 XLSX 正常导出行备注', adminItemWorkbook.status === 200 && adminItemRemarkExported, `HTTP ${adminItemWorkbook.status}`);

  const staffProductWorkbook = await downloadBytes(salesExporter.loggedIn, `/api/export/excel?type=products&q=${encodeURIComponent(saleProductName)}`);
  let staffProductRemarkHidden = false;
  let staffProductRemarkValueAbsent = false;
  if (staffProductWorkbook.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(staffProductWorkbook.bytes);
    const sheet = workbook.worksheets[0];
    staffProductRemarkHidden = !(sheet?.getRow(1).values || []).includes('备注');
    staffProductRemarkValueAbsent = !JSON.stringify(sheet?.getSheetValues() || []).includes(`E75-product-${suffix}`);
  }
  check('有 products.export 但无 sensitive.customerAddress 的商品 XLSX 不含备注列或值', staffProductWorkbook.status === 200 && staffProductRemarkHidden && staffProductRemarkValueAbsent, `HTTP ${staffProductWorkbook.status}`);
  const adminProductWorkbook = await downloadBytes(admin, `/api/export/excel?type=products&q=${encodeURIComponent(saleProductName)}`);
  let adminProductRemarkExported = false;
  if (adminProductWorkbook.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(adminProductWorkbook.bytes);
    const sheet = workbook.worksheets[0];
    const headers = sheet?.getRow(1).values || [];
    const remarkColumn = headers.findIndex((value) => value === '备注');
    adminProductRemarkExported = remarkColumn > 0 && sheet.getCell(2, remarkColumn).value === `E75-product-${suffix}`;
  }
  check('管理员商品 XLSX 仍可导出备注字段', adminProductWorkbook.status === 200 && adminProductRemarkExported, `HTTP ${adminProductWorkbook.status}`);

  const purchaseRemark = `E75-purchase-${suffix}`;
  const purchaseOrder = await admin.call('POST', '/api/purchases', {
    supplierId: highId, paidAmount: 0, remark: purchaseRemark,
    items: [{ productId: saleProductId, productName: saleProductName, spec: '500ml bottle', unit: '瓶', qty: 1, unitPrice: 3 }],
  });
  const purchaseOrderId = purchaseOrder.body?.order?.id;
  check('通过真实采购 API 创建带敏感备注的合成采购单', purchaseOrder.status === 201 && purchaseOrderId, info(purchaseOrder));
  if (!purchaseOrderId) throw new Error('采购合成单创建失败，停止未结付款分支测试');
  // v2.1.76：备注为密文且敏感，已从综合关键字 q 移出（避免对整表解密），改用 ?remark= 显式筛选。
  const hiddenPurchaseSearch = await salesExporter.loggedIn.call('GET', `/api/purchases?q=${encodeURIComponent(purchaseRemark)}`);
  const allowedPurchaseSearch = await sensitiveViewer.loggedIn.call('GET', `/api/purchases?q=${encodeURIComponent(purchaseRemark)}`);
  check('无备注权限的采购关键词不命中仅由备注匹配的采购单', hiddenPurchaseSearch.status === 200 && !(hiddenPurchaseSearch.body?.items || []).some((row) => row.id === purchaseOrderId), info(hiddenPurchaseSearch));
  check('有备注权限的采购关键词也不会仅凭备注命中（备注走 ?remark=）', allowedPurchaseSearch.status === 200 && !(allowedPurchaseSearch.body?.items || []).some((row) => row.id === purchaseOrderId), info(allowedPurchaseSearch));
  const hiddenPurchaseRemark = await salesExporter.loggedIn.call('GET', `/api/purchases?remark=${encodeURIComponent(purchaseRemark)}`);
  const allowedPurchaseRemark = await sensitiveViewer.loggedIn.call('GET', `/api/purchases?remark=${encodeURIComponent(purchaseRemark)}`);
  const hiddenRemarkRow = (hiddenPurchaseRemark.body?.items || []).find((row) => row.id === purchaseOrderId);
  check('无备注权限的采购备注筛选被忽略，且售后不暴露备注值', hiddenPurchaseRemark.status === 200 && Boolean(hiddenRemarkRow) && !Object.hasOwn(hiddenRemarkRow, 'remark'), info(hiddenPurchaseRemark));
  check('有备注权限时采购单可按采购备注筛选命中', allowedPurchaseRemark.status === 200 && (allowedPurchaseRemark.body?.items || []).some((row) => row.id === purchaseOrderId), info(allowedPurchaseRemark));

  const receiveUnpaidHidden = await salesExporter.loggedIn.call('GET', `/api/finance/unpaid-orders?kind=RECEIPT&partyId=${encodeURIComponent(customerId)}&remark=${encodeURIComponent('HYPERLINK')}`);
  const receiveUnpaidAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance/unpaid-orders?kind=RECEIPT&partyId=${encodeURIComponent(customerId)}&remark=${encodeURIComponent('HYPERLINK')}`);
  const hiddenUnpaidSale = (receiveUnpaidHidden.body?.items || []).find((row) => row.id === salesOrderId);
  check('无备注权限的未结收款备注筛选被忽略且仍不暴露备注值', receiveUnpaidHidden.status === 200 && hiddenUnpaidSale && !('remark' in hiddenUnpaidSale), info(receiveUnpaidHidden));
  check('有备注权限的未结收款仍可按销售备注筛选', receiveUnpaidAllowed.status === 200 && (receiveUnpaidAllowed.body?.items || []).some((row) => row.id === salesOrderId), info(receiveUnpaidAllowed));
  const payUnpaidHidden = await salesExporter.loggedIn.call('GET', `/api/finance/unpaid-orders?kind=PAYMENT&partyId=${encodeURIComponent(highId)}&remark=${encodeURIComponent(purchaseRemark)}`);
  const payUnpaidAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance/unpaid-orders?kind=PAYMENT&partyId=${encodeURIComponent(highId)}&remark=${encodeURIComponent(purchaseRemark)}`);
  const hiddenUnpaidPurchase = (payUnpaidHidden.body?.items || []).find((row) => row.id === purchaseOrderId);
  check('无备注权限的未结付款备注筛选被忽略且仍不暴露备注值', payUnpaidHidden.status === 200 && hiddenUnpaidPurchase && !('remark' in hiddenUnpaidPurchase), info(payUnpaidHidden));
  check('有备注权限的未结付款仍可按采购备注筛选', payUnpaidAllowed.status === 200 && (payUnpaidAllowed.body?.items || []).some((row) => row.id === purchaseOrderId), info(payUnpaidAllowed));

  const accounts = await admin.call('GET', '/api/finance/accounts');
  let accountId = accounts.body?.items?.[0]?.id;
  if (!accountId) {
    const account = await admin.call('POST', '/api/finance/accounts', { name: `E75 test account ${suffix}`, type: 'CASH', balance: 0, isDefault: true });
    accountId = account.body?.account?.id;
  }
  check('为合成收款单选择账套内资金账户', Boolean(accountId), info(accounts));
  if (!accountId) throw new Error('无法获取或创建测试资金账户，停止收付款分支测试');
  const receiptRemark = `E75-receipt-${suffix}`;
  const receipt = await admin.call('POST', '/api/finance/orders', {
    kind: 'RECEIPT', customerId, accountSplits: [{ accountId, amount: 1 }],
    allocations: [{ orderId: salesOrderId, amount: 1 }], remark: receiptRemark,
  });
  const receiptId = receipt.body?.order?.id;
  check('通过真实收款单 API 生成含敏感备注的资金流水', receipt.status === 201 && receiptId, info(receipt));
  if (!receiptId) throw new Error('收款合成单创建失败，停止收付款查询/导出分支测试');

  const financeOrderHidden = await salesExporter.loggedIn.call('GET', `/api/finance/orders?kind=RECEIPT&q=${encodeURIComponent(receiptRemark)}`);
  const financeOrderAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance/orders?kind=RECEIPT&q=${encodeURIComponent(receiptRemark)}`);
  check('无备注权限的收付款单关键字搜索不命中备注专属内容', financeOrderHidden.status === 200 && !(financeOrderHidden.body?.items || []).some((row) => row.id === receiptId), info(financeOrderHidden));
  check('有备注权限的收付款单关键字搜索仍可命中备注', financeOrderAllowed.status === 200 && (financeOrderAllowed.body?.items || []).some((row) => row.id === receiptId), info(financeOrderAllowed));
  const financeHiddenExport = await downloadBytes(salesExporter.loggedIn, `/api/finance/orders/export?kind=RECEIPT&q=${encodeURIComponent(receiptRemark)}`);
  const financeAllowedExport = await downloadBytes(sensitiveViewer.loggedIn, `/api/finance/orders/export?kind=RECEIPT&q=${encodeURIComponent(receiptRemark)}`);
  let hiddenFinanceRemarkAbsent = false;
  let allowedFinanceRemarkVisible = false;
  if (financeHiddenExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(financeHiddenExport.bytes);
    hiddenFinanceRemarkAbsent = !JSON.stringify(workbook.worksheets[0]?.getSheetValues() || []).includes(receiptRemark);
  }
  if (financeAllowedExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(financeAllowedExport.bytes);
    allowedFinanceRemarkVisible = JSON.stringify(workbook.worksheets[0]?.getSheetValues() || []).includes(receiptRemark);
  }
  check('无备注权限的收付款 XLSX 搜索不命中且导出值脱敏', financeHiddenExport.status === 200 && hiddenFinanceRemarkAbsent, `HTTP ${financeHiddenExport.status}`);
  check('有备注权限的收付款 XLSX 仍可按备注搜索并导出', financeAllowedExport.status === 200 && allowedFinanceRemarkVisible, `HTTP ${financeAllowedExport.status}`);

  const financeFlowHidden = await salesExporter.loggedIn.call('GET', `/api/finance?q=${encodeURIComponent(receiptRemark)}`);
  const financeFlowAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance?q=${encodeURIComponent(receiptRemark)}`);
  check('无备注权限的资金流水搜索不命中备注专属内容', financeFlowHidden.status === 200 && !(financeFlowHidden.body?.items || []).some((row) => row.id === receiptId), info(financeFlowHidden));
  check('有备注权限的资金流水搜索仍可按备注命中', financeFlowAllowed.status === 200 && (financeFlowAllowed.body?.items || []).some((row) => row.id === receiptId), info(financeFlowAllowed));

  const paymentRemark = `E75-payment-${suffix}`;
  const payment = await admin.call('POST', '/api/finance/orders', {
    kind: 'PAYMENT', supplierId: highId, accountSplits: [{ accountId, amount: 1 }],
    allocations: [{ orderId: purchaseOrderId, amount: 1 }], remark: paymentRemark,
  });
  const paymentId = payment.body?.order?.id;
  check('通过真实付款单 API 生成含敏感备注的资金流水', payment.status === 201 && paymentId, info(payment));
  if (!paymentId) throw new Error('付款合成单创建失败，停止付款搜索/导出分支测试');
  const paymentSearchHidden = await salesExporter.loggedIn.call('GET', `/api/finance/orders?kind=PAYMENT&q=${encodeURIComponent(paymentRemark)}`);
  const paymentSearchAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance/orders?kind=PAYMENT&q=${encodeURIComponent(paymentRemark)}`);
  check('无备注权限的付款单关键字搜索不命中备注专属内容', paymentSearchHidden.status === 200 && !(paymentSearchHidden.body?.items || []).some((row) => row.id === paymentId), info(paymentSearchHidden));
  check('有备注权限的付款单关键字搜索仍可命中备注', paymentSearchAllowed.status === 200 && (paymentSearchAllowed.body?.items || []).some((row) => row.id === paymentId), info(paymentSearchAllowed));
  const paymentHiddenExport = await downloadBytes(salesExporter.loggedIn, `/api/finance/orders/export?kind=PAYMENT&q=${encodeURIComponent(paymentRemark)}`);
  const paymentAllowedExport = await downloadBytes(sensitiveViewer.loggedIn, `/api/finance/orders/export?kind=PAYMENT&q=${encodeURIComponent(paymentRemark)}`);
  let hiddenPaymentRemarkAbsent = false;
  let allowedPaymentRemarkVisible = false;
  if (paymentHiddenExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(paymentHiddenExport.bytes);
    hiddenPaymentRemarkAbsent = !JSON.stringify(workbook.worksheets[0]?.getSheetValues() || []).includes(paymentRemark);
  }
  if (paymentAllowedExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(paymentAllowedExport.bytes);
    allowedPaymentRemarkVisible = JSON.stringify(workbook.worksheets[0]?.getSheetValues() || []).includes(paymentRemark);
  }
  check('无备注权限的付款单 XLSX 搜索不命中且导出值脱敏', paymentHiddenExport.status === 200 && hiddenPaymentRemarkAbsent, `HTTP ${paymentHiddenExport.status}`);
  check('有备注权限的付款单 XLSX 仍可按备注搜索并导出', paymentAllowedExport.status === 200 && allowedPaymentRemarkVisible, `HTTP ${paymentAllowedExport.status}`);
  const paymentFlowHidden = await salesExporter.loggedIn.call('GET', `/api/finance?q=${encodeURIComponent(paymentRemark)}`);
  const paymentFlowAllowed = await sensitiveViewer.loggedIn.call('GET', `/api/finance?q=${encodeURIComponent(paymentRemark)}`);
  check('无备注权限的付款资金流水搜索不命中备注专属内容', paymentFlowHidden.status === 200 && !(paymentFlowHidden.body?.items || []).some((row) => row.id === paymentId), info(paymentFlowHidden));
  check('有备注权限的付款资金流水仍可按备注命中', paymentFlowAllowed.status === 200 && (paymentFlowAllowed.body?.items || []).some((row) => row.id === paymentId), info(paymentFlowAllowed));

  await logoutTestSession('salesexport', salesExporter.loggedIn);
  await logoutTestSession('remarkallowed', sensitiveViewer.loggedIn);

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

  const phoneAllowedRecon = session();
  const phoneAllowedReconLogin = await phoneAllowedRecon.call('POST', '/api/auth/login', {
    account: ACC, username: phoneAllowed.username, password: STAFF_PASSWORD,
  });
  check('释放早期设备会话后重新登录 phoneallowed 以运行后续权限断言', phoneAllowedReconLogin.status === 200, info(phoneAllowedReconLogin));
  if (phoneAllowedReconLogin.status !== 200) throw new Error('phoneallowed 后续权限测试登录失败');
  const supplierRecon = await phoneHidden.loggedIn.call('GET', `/api/finance/reconciliation?kind=SUPPLIER&q=${encodeURIComponent('992-737')}&dateFrom=2026-12-01&dateTo=2026-12-31&hideZero=false`);
  check('对账汇总无 customerPhone 时无法按供应商电话筛出目标', supplierRecon.status === 200 && (supplierRecon.body?.items || []).length === 0, info(supplierRecon));
  const allowedRecon = await phoneAllowedRecon.call('GET', `/api/finance/reconciliation?kind=SUPPLIER&q=${encodeURIComponent('992-737')}&dateFrom=2026-12-01&dateTo=2026-12-31&hideZero=false`);
  check('对账汇总有 customerPhone 时可按供应商电话筛出目标', allowedRecon.status === 200 && (allowedRecon.body?.items || []).some((row) => row.id === highId), info(allowedRecon));
  const customerExport = await downloadCustomers(phoneHidden.loggedIn, '991-737');
  let exportContainsCustomer = false;
  if (customerExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(customerExport.bytes);
    exportContainsCustomer = workbook.worksheets[0]?.getColumn(1).values.some((value) => String(value || '').includes(`E75 phone customer ${timestamp}`)) || false;
  }
  check('客户 Excel 搜索无 customerPhone 时不按号码片段命中客户', customerExport.status === 200 && !exportContainsCustomer, `HTTP ${customerExport.status} containsTarget=${exportContainsCustomer}`);
  const allowedExport = await downloadCustomers(phoneAllowedRecon, '991-737');
  let allowedExportContainsCustomer = false;
  if (allowedExport.status === 200) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(allowedExport.bytes);
    allowedExportContainsCustomer = workbook.worksheets[0]?.getColumn(1).values.some((value) => String(value || '').includes(`E75 phone customer ${timestamp}`)) || false;
  }
  check('客户 Excel 搜索有 customerPhone 时可按号码命中客户', allowedExport.status === 200 && allowedExportContainsCustomer, `HTTP ${allowedExport.status} containsTarget=${allowedExportContainsCustomer}`);
  await logoutTestSession('phonematrix', phoneHidden.loggedIn);
  await logoutTestSession('phoneallowed', phoneAllowedRecon);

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
  const newPassword = 'V2175-ResetPwd-123!';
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
    currentPassword: STAFF_PASSWORD, newPassword: 'V2175-TotpChange-123!', confirmPassword: 'V2175-TotpChange-123!',
  });
  check('启用 TOTP 的租户用户改密缺少动态口令时被拒绝', missingTotp.status === 400, info(missingTotp));
  const invalidTotp = await totpUser.loggedIn.call('POST', '/api/auth/password', {
    currentPassword: STAFF_PASSWORD, newPassword: 'V2175-TotpChange-123!', confirmPassword: 'V2175-TotpChange-123!', totpCode: wrongTotp(totp(secret)),
  });
  check('错误动态口令被拒绝并计入敏感操作失败保护', invalidTotp.status === 400, info(invalidTotp));
  const validTotp = await nextTotp(secret);
  const validChange = await totpUser.loggedIn.call('POST', '/api/auth/password', {
    currentPassword: STAFF_PASSWORD, newPassword: 'V2175-TotpChange-123!', confirmPassword: 'V2175-TotpChange-123!', totpCode: validTotp,
  });
  check('正确 TOTP 与当前密码可完成改密且要求重新登录', validChange.status === 200 && validChange.body?.requireRelogin === true, info(validChange));
  const afterTotpChange = session();
  const changedLogin = await afterTotpChange.call('POST', '/api/auth/login', { account: ACC, username: totpUser.username, password: 'V2175-TotpChange-123!' });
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
  console.log(`v2.1.75 审计 E2E 账套：${ACC} / ${tenant.schemaName}；仅使用本轮合成数据。`);
}
main().catch((error) => {
  console.error('v2.1.75 audit E2E aborted:', error?.message || String(error));
  process.exitCode = 1;
});
