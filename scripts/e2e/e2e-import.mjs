import ExcelJS from 'exceljs';
import { session, db, check } from './lib.mjs';
// v1.38 客户导入分批：1,234 行（含 34 个重复名称、与已有客户重名 1 个），预期分 3 批提交
const ACC = process.argv[2];
const ADMIN_USERNAME = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.E2E_TENANT_ADMIN_PASSWORD;
if (!ACC || !ADMIN_PASSWORD) {
  console.error('Provide E2E_TENANT_ADMIN_PASSWORD environment variable and an account-code argument.');
  process.exit(1);
}
const u = session();
let r = await u.call('POST', '/api/auth/login', { account: ACC, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
// 自备夹具：导入文件含一行「客户X」，预期按「已存在」计入跳过数。
// 不再依赖 e2e-full 预建该客户——本套件可独立在干净租户上运行（v1.51.9 修复）。
const existingX = await u.call('GET', `/api/customers?q=${encodeURIComponent('客户X')}&pageSize=50`);
if (!(existingX.body.items || []).some((c) => c.name === '客户X')) {
  const createdX = await u.call('POST', '/api/customers', { name: '客户X' });
  if (createdX.status !== 200 && createdX.status !== 201) {
    console.error('e2e-import 无法自备「客户X」夹具：', createdX.status, JSON.stringify(createdX.body).slice(0, 200));
    process.exit(1);
  }
}
const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('客户');
ws.addRow(['客户名称', '联系人', '电话', '地址', '备注']);
for (let i = 1; i <= 1200; i++) ws.addRow([`导入客户${i}`, `联系人${i}`, `1380000${String(i).padStart(4, '0')}`, `地址${i}`, '']);
for (let i = 1; i <= 34; i++) ws.addRow([`导入客户${i}`, '重复', '', '', '']);
ws.addRow(['客户X', '已存在', '', '', '']);
const buf = Buffer.from(await wb.xlsx.writeBuffer());
const fd = new FormData(); fd.append('file', new Blob([buf]), 'c.xlsx'); fd.append('mode', 'skip');
const headers = { origin: process.env.E2E_BASE || 'http://127.0.0.1:3000', cookie: [...u.jar].map(([k, v]) => `${k}=${v}`).join('; ') };
const t = Date.now();
const res = await fetch((process.env.E2E_BASE || 'http://127.0.0.1:3000') + '/api/customers/import', { method: 'POST', headers, body: fd });
const body = await res.json();
console.log('import', res.status, JSON.stringify(body).slice(0, 200), Date.now() - t, 'ms');
check('v1.38 分批导入：新增 1200，跳过 35，无失败批次', res.status === 200 && body.created === 1200 && body.skipped === 35 && body.failedBatches.length === 0, JSON.stringify(body));
const list = await u.call('GET', `/api/customers?q=${encodeURIComponent('导入客户12')}&pageSize=50`);
check('导入后检索索引即时可见', (list.body.items || []).some((c) => c.name === '导入客户1200'), list.body.total);
// 再导一次（更新模式）
const fd2 = new FormData(); fd2.append('file', new Blob([buf]), 'c.xlsx'); fd2.append('mode', 'update');
const res2 = await fetch((process.env.E2E_BASE || 'http://127.0.0.1:3000') + '/api/customers/import', { method: 'POST', headers, body: fd2 });
const body2 = await res2.json();
check('v1.38 更新模式重导：新增 0、更新 1201', res2.status === 200 && body2.created === 0 && body2.updated === 1201, JSON.stringify(body2).slice(0, 200));
