import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { performance } from 'node:perf_hooks';
import http from 'node:http';
import https from 'node:https';
import { BASE, check, session, tenantDb } from './lib.mjs';

const ACC = process.argv[2];
const SA_USER = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SA_PASS = process.env.E2E_SUPERADMIN_PASSWORD;
const ADMIN_USER = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
const ADMIN_PASS = process.env.E2E_TENANT_ADMIN_PASSWORD;
const PREFIX = `v2165${Date.now().toString(36).slice(-5)}`;
const STAFF_PASS = 'Probe-Audit-2026!';
if (!ACC || !SA_PASS || !ADMIN_PASS) {
  console.error('需要账套代码及 E2E_SUPERADMIN_PASSWORD、E2E_TENANT_ADMIN_PASSWORD');
  process.exit(2);
}

function base32Decode(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of s.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function base32Encode(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  let encoded = '';
  for (let i = 0; i < bits.length; i += 5) encoded += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return encoded;
}
function totp(secret, offset = 0) {
  const counter = Math.floor(Date.now() / 30000) + offset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const usedTotpCodes = new Set();
async function nextTotp(secret) {
  for (;;) {
    const pos = Date.now() % 30_000;
    const offsets = [0];
    if (pos >= 2000) offsets.push(1);
    if (pos <= 28_000) offsets.push(-1);
    for (const offset of offsets) {
      const code = totp(secret, offset);
      if (!usedTotpCodes.has(code)) {
        usedTotpCodes.add(code);
        return code;
      }
    }
    await sleep(30_000 - (Date.now() % 30_000) + 500);
  }
}
const cookieHeader = (s) => [...s.jar].map(([key, value]) => `${key}=${value}`).join('; ');
async function loadWorkbook(s, path) {
  const response = await fetch(BASE + path, { headers: { origin: BASE, cookie: cookieHeader(s) } });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) return { status: response.status, workbook: null };
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  return { status: response.status, workbook };
}
function collectKeys(value, output = new Set()) {
  if (Array.isArray(value)) for (const item of value) collectKeys(item, output);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      output.add(key);
      collectKeys(child, output);
    }
  }
  return output;
}

// 该脚本仅在可丢弃的隔离账套运行；先清除前轮合成会话，避免默认 PC 设备上限被旧测试状态占满。
const setupTenant = await tenantDb(ACC);
await setupTenant.query('DELETE FROM device_sessions');
await setupTenant.end();
const admin = session();
let r = await admin.call('POST', '/api/auth/login', { account: ACC, username: ADMIN_USER, password: ADMIN_PASS });
check('账套管理员经真实登录 API 成功登录', r.status === 200, `HTTP ${r.status}`);
if (r.status !== 200) throw new Error('账套管理员登录失败，停止专项 API 复测');
const tenant = await tenantDb(ACC);
const query = async (sql, values = []) => (await tenant.query(sql, values)).rows;
const adminRow = (await query('select id from users where username=$1', [ADMIN_USER]))[0];
if (!adminRow?.id) throw new Error('未能从隔离测试账套定位管理员用户');
// 清除上次中断运行遗留的、带有本专项固定前缀的合成夹具。
await query('DELETE FROM audit_logs WHERE username LIKE $1 OR summary LIKE $2 OR summary LIKE $3', ['probev2165%', '%审查探针v2165%', '%ExportProbev2165%']);
await query('DELETE FROM customers WHERE name LIKE $1', ['ExportProbev2165%']);
await query('DELETE FROM users WHERE username LIKE $1', ['probev2165%']);
await query('DELETE FROM roles WHERE name LIKE $1', ['审查探针v2165%']);

// 登录时序：未知用户名与已知用户错密码均应走 bcrypt cost-12 校验路径。
const timings = { missing: [], wrong: [] };
for (let i = 0; i < 3; i++) {
  const missingStart = performance.now();
  const missing = await session().call('POST', '/api/auth/login', {
    account: ACC, username: `absent${PREFIX}${i}`, password: 'Wrong-Password-2026!',
  });
  timings.missing.push(performance.now() - missingStart);
  const wrongStart = performance.now();
  const wrong = await session().call('POST', '/api/auth/login', {
    account: ACC, username: ADMIN_USER, password: `${ADMIN_PASS}-wrong-${i}`,
  });
  timings.wrong.push(performance.now() - wrongStart);
  check(`F1 登录时序样本 ${i + 1}：未知用户与错密码均为 401`, missing.status === 401 && wrong.status === 401, `${missing.status}/${wrong.status}`);
  await sleep(20);
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const timingDelta = Math.abs(median(timings.missing) - median(timings.wrong));
check('F1 登录时序中位数差不超过 200ms', timingDelta <= 200, `未知用户=${median(timings.missing).toFixed(1)}ms，已知用户错密码=${median(timings.wrong).toFixed(1)}ms，差=${timingDelta.toFixed(1)}ms`);

// 角色管理属于敏感操作：先按真实管理员流程检查状态并完成二次验证。
r = await admin.call('GET', '/api/auth/reauth');
check('管理员二次验证状态接口可用', r.status === 200, `HTTP ${r.status}`);
if (r.status !== 200) throw new Error('无法读取管理员二次验证状态，停止角色权限探针');
if (r.body?.totpEnabled) throw new Error('隔离管理员已启用 TOTP；当前专项夹具只接受未启用 TOTP 的合成管理员');
r = await admin.call('POST', '/api/auth/reauth', { password: ADMIN_PASS });
check('角色管理前通过真实管理员密码二次验证', r.status === 200 && r.body?.elevated === true, `HTTP ${r.status}`);
if (r.status !== 200 || r.body?.elevated !== true) throw new Error('管理员二次验证失败，停止角色权限探针');

// 创建最小权限员工角色和合成用户，走真实角色/用户 API。
const permissions = {
  'customers.view': true,
  'customers.export': true,
  'sales.export': true,
  'purchases.view': true,
  'finance.view': true,
  'sensitive.customerDebt': true,
};
r = await admin.call('POST', '/api/roles', {
  name: `审查探针${PREFIX}`, description: '仅用于隔离 v2.1.65 API 安全复测', baseRole: 'STAFF', permissions,
});
check('通过真实 API 创建最小权限测试角色', r.status === 201, `HTTP ${r.status}`);
if (r.status !== 201 || !r.body?.role?.id) throw new Error(`测试角色创建失败：HTTP ${r.status}`);
const roleId = r.body.role.id;
r = await admin.call('POST', '/api/users', {
  username: `probe${PREFIX}`, name: 'v2.1.65合成权限探针', password: STAFF_PASS, role: 'STAFF', customRoleId: roleId,
});
check('通过真实 API 创建合成权限探针员工', r.status === 201, `HTTP ${r.status}`);
if (r.status !== 201) throw new Error(`测试员工创建失败：HTTP ${r.status}`);
const staffUserId = r.body.user.id;
const staff = session();
r = await staff.call('POST', '/api/auth/login', { account: ACC, username: `probe${PREFIX}`, password: STAFF_PASS });
check('合成员工经真实登录 API 成功登录', r.status === 200, `HTTP ${r.status}`);
if (r.status !== 200) throw new Error('测试员工登录失败，停止专项权限复测');

// 用户更新只允许 newPassword；旧 password 字段明确拒绝且不得改动凭据。
r = await admin.call('PATCH', '/api/users', { id: staffUserId, password: 'Attempted-Password-2026!' });
check('F2 管理员 PATCH /api/users 的 password 字段返回 400', r.status === 400, `HTTP ${r.status}`);
const staffStillWorks = await session().call('POST', '/api/auth/login', { account: ACC, username: `probe${PREFIX}`, password: STAFF_PASS });
check('F2 被拒绝的 password 字段未改变员工原密码', staffStillWorks.status === 200, `HTTP ${staffStillWorks.status}${staffStillWorks.body?.error ? ` ${staffStillWorks.body.error}` : ''}`);

// 敏感财务/联系方式在接口及导出中按敏感权限剔除。
r = await staff.call('GET', '/api/finance?page=1&pageSize=10');
check('财务只读角色可读取财务流水 API', r.status === 200, `HTTP ${r.status}`);
check('财务只读角色看不到账户总余额敏感字段', r.status === 200 && !Object.hasOwn(r.body?.summary || {}, 'totalBalance'), `summary fields=${Object.keys(r.body?.summary || {}).join(',')}`);
const accountRow = (await query('select id from fund_accounts where is_active=true order by is_default desc limit 1'))[0];
if (accountRow?.id) {
  r = await staff.call('POST', '/api/finance', { flowType: 'SUPPLIER_PAYMENT', accountId: accountRow.id, amount: 1, supplierId: 'permission-probe' });
  check('无 finance.pay 权限的员工不能创建供应商付款流水', r.status === 403, `HTTP ${r.status}`);
} else {
  check('无 finance.pay 权限的员工不能创建供应商付款流水（测试账户存在可用资金账户）', false, '隔离账套未找到资金账户');
}

r = await admin.call('POST', '/api/customers', {
  name: `ExportProbe${PREFIX}`, contact: '合成联系人', phone: '55501019999', address: '合成地址 123', remark: '合成客户备注',
});
check('创建带合成敏感字段的 Excel 客户样本', r.status === 201 && Boolean(r.body?.customer?.id), `HTTP ${r.status}`);
const customerId = r.body?.customer?.id;
r = await staff.call('GET', `/api/customers?q=${encodeURIComponent(`ExportProbe${PREFIX}`)}&pageSize=10`);
const listedCustomer = (r.body?.items || []).find((item) => item.id === customerId);
check('客户列表接口对无敏感权限员工剔除联系人/电话/地址/备注', r.status === 200 && listedCustomer != null && !['contact', 'phone', 'address', 'remark'].some((key) => Object.hasOwn(listedCustomer, key)), `HTTP ${r.status}`);
const customersXlsx = await loadWorkbook(staff, '/api/export/excel?type=customers');
const customerSheet = customersXlsx.workbook?.getWorksheet('客户欠款表');
const customerHeaders = customerSheet ? customerSheet.getRow(1).values.slice(1).map((value) => String(value ?? '')) : [];
const customerDataRow = customerSheet
  ? Array.from({ length: customerSheet.rowCount - 1 }, (_, i) => customerSheet.getRow(i + 2)).find((row) => row.getCell(1).value === `ExportProbe${PREFIX}`)
  : null;
const cellFor = (row, header) => {
  const index = customerHeaders.indexOf(header);
  return index < 0 ? undefined : row?.getCell(index + 1).value;
};
// v2.1.75：未授权的敏感列不再以空列形式占位，而是整列不出现在表头里。
const forbiddenCustomerHeaders = ['联系人', '联系电话', '收货地址', '备注'];
check('客户 Excel 导出允许 customers.export，且含合成客户行', customersXlsx.status === 200 && Boolean(customerDataRow), `HTTP ${customersXlsx.status}`);
check('客户 Excel 未授权时不输出联系人、电话、地址和客户备注明文',
  customersXlsx.status === 200 && Boolean(customerDataRow)
    && !forbiddenCustomerHeaders.some((header) => customerHeaders.includes(header))
    && customerHeaders.includes('客户名称')
    && cellFor(customerDataRow, '客户名称') === `ExportProbe${PREFIX}`,
  `headers=${customerHeaders.join('|')}`);
const salesXlsx = await loadWorkbook(staff, '/api/export/excel?type=sales');
const salesHeaders = salesXlsx.workbook?.worksheets[0]?.getRow(1).values.slice(1).map((value) => String(value ?? '')) || [];
check('销售 Excel 单价列不再被 purchasePrice 敏感权限错误隐藏', salesXlsx.status === 200 && (salesHeaders.includes('单价') || salesHeaders.includes('原价/单价')), `HTTP ${salesXlsx.status} headers=${salesHeaders.join('|')}`);

// 采购退货来源单只读接口：敏感的进价、待付金额、供应商欠款不得进入员工 JSON。
const supplierRow = (await query('select id from suppliers order by created_at asc limit 1'))[0];
if (supplierRow?.id) {
  r = await staff.call('GET', `/api/purchases/returns?sourceOrders=1&supplierId=${encodeURIComponent(supplierRow.id)}`);
  const sourceOrders = r.body?.sourceOrders || [];
  const serializedKeys = collectKeys(sourceOrders);
  check('采购退货来源单 API 返回成功', r.status === 200, `HTTP ${r.status} sourceOrders=${sourceOrders.length}`);
  check('员工无敏感权限时来源单 JSON 不含进价、待付额或供应商欠款', r.status === 200
    && !['unitPrice', 'unpaidAmount', 'supplierPayableBalance'].some((key) => serializedKeys.has(key)), `sourceOrders=${sourceOrders.length} keys=${[...serializedKeys].join(',')}`);
} else {
  check('采购退货来源单 API 敏感字段过滤（隔离账套存在合成供应商）', false, '未找到供应商样本');
}

// 默认和受支持的非默认账套设置值通过真实 API 读取、保存、复读，并恢复默认。
const settingsGet = await admin.call('GET', '/api/settings');
const defaultSettings = settingsGet.body?.settings;
check('账套系统设置默认值：价格精度=2、数量精度=2、舍入规则=NONE', settingsGet.status === 200
  && defaultSettings?.priceDecimals === 2 && defaultSettings?.qtyDecimals === 2 && defaultSettings?.roundingRule === 'NONE',
  `HTTP ${settingsGet.status} price=${defaultSettings?.priceDecimals} qty=${defaultSettings?.qtyDecimals} rounding=${defaultSettings?.roundingRule}`);
if (settingsGet.status === 200 && defaultSettings) {
  r = await admin.call('PATCH', '/api/settings', { priceDecimals: 3, qtyDecimals: 3 });
  const nonDefault = await admin.call('GET', '/api/settings');
  check('账套价格/数量精度合法非默认值 3 可保存且持久化', r.status === 200 && nonDefault.body?.settings?.priceDecimals === 3 && nonDefault.body?.settings?.qtyDecimals === 3, `PATCH=${r.status} GET=${nonDefault.body?.settings?.priceDecimals}/${nonDefault.body?.settings?.qtyDecimals}`);
  const restore = await admin.call('PATCH', '/api/settings', { priceDecimals: defaultSettings.priceDecimals, qtyDecimals: defaultSettings.qtyDecimals });
  const restored = await admin.call('GET', '/api/settings');
  check('账套精度设置复原为默认值', restore.status === 200 && restored.body?.settings?.priceDecimals === 2 && restored.body?.settings?.qtyDecimals === 2, `HTTP ${restore.status}`);
} else {
  check('账套设置合法非默认值及复原', false, '读取默认设置失败');
}

// 非法日期、TRACE 与内网 SMTP 目标。
r = await admin.call('GET', '/api/finance?dateFrom=2026-02-30');
check('财务 API 将不存在的日历日期明确拒绝为 400', r.status === 400, `HTTP ${r.status}`);
r = await admin.call('GET', '/api/export/excel?type=sales&startDate=2026-02-30');
check('Excel API 将不存在的日历日期明确拒绝为 400', r.status === 400, `HTTP ${r.status}`);
const traceUrl = new URL('/api/health', BASE);
const traceClient = traceUrl.protocol === 'https:' ? https.request : http.request;
const traceStatus = await new Promise((resolve, reject) => {
  const traceRequest = traceClient(traceUrl, { method: 'TRACE' }, (response) => {
    response.resume();
    resolve(response.statusCode);
  });
  traceRequest.once('error', reject);
  traceRequest.end();
});
check('TRACE 方法返回 501', traceStatus === 501, `HTTP ${traceStatus}`);
r = await admin.call('POST', '/api/notifications/tenant/test', {
  channel: 'email', smtpHost: '127.0.0.1', smtpPort: 587, smtpSecure: false,
  smtpUsername: '', smtpPassword: '', emailFrom: 'probe@example.invalid', emailTo: 'probe@example.invalid',
});
check('SMTP 测试在发信前拒绝 127.0.0.1 内网目标', r.status === 400 && /非公用|公网|内网|私网|地址/i.test(r.body?.error || ''), `HTTP ${r.status}`);

// 运行时设置默认值、合法非默认值持久化及退休备份字段拒绝。
const sa = session();
r = await sa.call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: SA_PASS });
check('超管经真实登录 API 成功登录', r.status === 200, `HTTP ${r.status}`);
if (r.status !== 200) throw new Error('超管登录失败，停止平台运行时设置复测');
const runtimeGet = await sa.call('GET', '/api/superadmin/runtime-settings');
const runtimeDefault = runtimeGet.body?.settings;
check('平台运行时设置默认值：PDF 5MiB/并发2、孤儿清理72小时/30天', runtimeGet.status === 200
  && runtimeDefault?.pdf?.exportMaxBodyBytes === 5 * 1024 * 1024
  && runtimeDefault?.pdf?.renderConcurrency === 2
  && runtimeDefault?.uploadCleanup?.minAgeHours === 72
  && runtimeDefault?.uploadCleanup?.trashDays === 30,
  `HTTP ${runtimeGet.status}`);
if (runtimeGet.status === 200 && runtimeDefault) {
  const nonDefaultRuntime = {
    ...runtimeDefault,
    httpAllowedCidrs: [...new Set(`${runtimeDefault.httpAllowedCidrs},127.0.0.0/8,::1/128`.split(',').map((item) => item.trim()).filter(Boolean))].join(','),
    backup: { ...runtimeDefault.backup, diskLowUsedPercent: runtimeDefault.backup.diskLowUsedPercent === 86 ? 87 : 86 },
    pdf: { ...runtimeDefault.pdf, renderConcurrency: runtimeDefault.pdf.renderConcurrency === 3 ? 4 : 3 },
    uploadCleanup: { ...runtimeDefault.uploadCleanup, minAgeHours: 96 },
  };
  r = await sa.call('PATCH', '/api/superadmin/runtime-settings', { ...nonDefaultRuntime, password: SA_PASS });
  const persistedRuntime = await sa.call('GET', '/api/superadmin/runtime-settings');
  check('平台备份阈值/PDF 并发/上传清理合法非默认值可保存并持久化', r.status === 200
    && persistedRuntime.body?.settings?.backup?.diskLowUsedPercent === nonDefaultRuntime.backup.diskLowUsedPercent
    && persistedRuntime.body?.settings?.pdf?.renderConcurrency === nonDefaultRuntime.pdf.renderConcurrency
    && persistedRuntime.body?.settings?.uploadCleanup?.minAgeHours === 96,
    `PATCH=${r.status} GET=${persistedRuntime.body?.settings?.backup?.diskLowUsedPercent}/${persistedRuntime.body?.settings?.pdf?.renderConcurrency}/${persistedRuntime.body?.settings?.uploadCleanup?.minAgeHours}`);
  r = await sa.call('PATCH', '/api/superadmin/runtime-settings', { ...nonDefaultRuntime, backupRetentionDays: 7, password: SA_PASS });
  check('N1 退休备份保留字段被 API 明确拒绝为 400', r.status === 400 && /不支持通过此 API 修改/.test(r.body?.error || ''), `HTTP ${r.status}`);
  r = await sa.call('PATCH', '/api/superadmin/runtime-settings', { ...runtimeDefault, password: SA_PASS });
  const restoredRuntime = await sa.call('GET', '/api/superadmin/runtime-settings');
  check('平台运行时设置复原为本轮测试前的原值', r.status === 200 && JSON.stringify(restoredRuntime.body?.settings) === JSON.stringify(runtimeDefault), `PATCH=${r.status} GET=${restoredRuntime.status}`);
} else {
  check('平台运行时设置合法非默认值与 N1 退休字段检查', false, '读取默认设置失败');
}

// 桌面解锁要求请求身份与当前登录会话严格绑定。
r = await admin.call('POST', '/api/auth/desktop-unlock', { account: ACC, username: ADMIN_USER, password: ADMIN_PASS });
check('桌面解锁在身份与当前管理员会话一致时成功', r.status === 200 && r.body?.verified === true, `HTTP ${r.status}`);
r = await staff.call('POST', '/api/auth/desktop-unlock', { account: ACC, username: ADMIN_USER, password: ADMIN_PASS });
check('桌面解锁拒绝借用其他用户会话验证管理员凭据', r.status === 403, `HTTP ${r.status}`);

// 只读取合成超管的 TOTP 启用标志；动态测试密钥由本脚本生成并仅驻留内存。
const superSecurity = (await query('SELECT totp_enabled FROM public.platform_admins WHERE username = $1', [SA_USER]))[0];
if (!superSecurity || superSecurity.totp_enabled) {
  check('超管 TOTP 改密复测前置条件：当前未启用', false, `enabled=${Boolean(superSecurity?.totp_enabled)}`);
} else {
  const secret = base32Encode(crypto.randomBytes(20));
  r = await sa.call('POST', '/api/superadmin/security', { action: 'enable', currentPassword: SA_PASS, secret, code: await nextTotp(secret) });
  check('为超管启用 TOTP', r.status === 200, `HTTP ${r.status}`);
  if (r.status === 200) {
    const newPassword = `V2165!${crypto.randomBytes(18).toString('base64url')}a9`;
    const missingCode = await sa.call('PATCH', '/api/superadmin/security', { currentPassword: SA_PASS, newPassword });
    check('启用 TOTP 后超管无动态口令改密被拒绝', missingCode.status === 400, `HTTP ${missingCode.status}`);
    const change = await sa.call('PATCH', '/api/superadmin/security', { currentPassword: SA_PASS, newPassword, totpCode: await nextTotp(secret) });
    check('启用 TOTP 后超管凭正确动态口令改密成功', change.status === 200, `HTTP ${change.status}`);
    if (change.status === 200) {
      const relogin = session();
      const loggedIn = await relogin.call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: newPassword, totpCode: await nextTotp(secret) });
      check('超管改密后可凭新密码与 TOTP 重新登录', loggedIn.status === 200, `HTTP ${loggedIn.status}`);
      const disable = await relogin.call('POST', '/api/superadmin/security', { action: 'disable', currentPassword: newPassword, code: await nextTotp(secret) });
      check('复测结束后关闭合成超管 TOTP', disable.status === 200, `HTTP ${disable.status}`);
      if (disable.status === 200) {
        const restoreSession = session();
        const currentLogin = await restoreSession.call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: newPassword });
        const restore = currentLogin.status === 200
          ? await restoreSession.call('PATCH', '/api/superadmin/security', { currentPassword: newPassword, newPassword: SA_PASS })
          : { status: currentLogin.status };
        check('复测结束后恢复超管原合成密码', restore.status === 200, `HTTP ${restore.status}`);
        const originalLogin = await session().call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: SA_PASS });
        check('超管原合成密码复原后可重新登录', originalLogin.status === 200, `HTTP ${originalLogin.status}`);
      }
    } else {
      const disable = await sa.call('POST', '/api/superadmin/security', { action: 'disable', currentPassword: SA_PASS, code: await nextTotp(secret) });
      check('改密探针失败后仍清除合成 TOTP', disable.status === 200, `HTTP ${disable.status}`);
    }
  }
}

await query('DELETE FROM audit_logs WHERE username = $1 OR summary LIKE $2 OR entity_id = ANY($3::text[])', [`probe${PREFIX}`, `%${PREFIX}%`, [roleId, staffUserId, customerId].filter(Boolean)]);
if (customerId) await query('DELETE FROM customers WHERE id = $1', [customerId]);
await query('DELETE FROM users WHERE id = $1', [staffUserId]);
await query('DELETE FROM roles WHERE id = $1', [roleId]);
await query('DELETE FROM device_sessions');
check('专项合成角色、员工和客户数据已从隔离账套清理', true);
await tenant.end();
console.log('F1 timings (ms)', JSON.stringify({ missing: timings.missing.map((x) => Number(x.toFixed(1))), wrong: timings.wrong.map((x) => Number(x.toFixed(1))) }));
