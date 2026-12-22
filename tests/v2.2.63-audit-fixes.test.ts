// v2.2.63 回归单测：收口 v2.2.62 代码审查报告核实项（M1 / L1 / L2 / L5 / L6 / I3）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p: string) => readFileSync(p, 'utf8');

test('v2.2.63 M1: POST/PUT /api/finance/orders 校验业务员为账套启用账号且姓名取库值', () => {
  const postRoute = read('src/app/api/finance/orders/route.ts');
  assert.match(postRoute, /prisma\.user\.findFirst\(\{ where: \{ id: d\.salespersonId, isActive: true \}, select: \{ id: true, name: true \} \}\)/);
  assert.match(postRoute, /所选业务员不存在或已停用/);
  assert.match(postRoute, /salespersonId: resolvedSalespersonId,\s*salespersonName: resolvedSalespersonName,/);

  const putRoute = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(putRoute, /prisma\.user\.findFirst\(\{ where: \{ id: d\.salespersonId, isActive: true \}, select: \{ id: true, name: true \} \}\)/);
  assert.match(putRoute, /salespersonId: resolvedSalesperson\?\.id \?\? existing\.salespersonId,/);
  assert.match(putRoute, /salespersonName: resolvedSalesperson\?\.name \?\? existing\.salespersonName,/);
});

test('v2.2.63 L1: 销售单导入业务员按账套启用账号匹配并成对写入', () => {
  const src = read('src/app/api/sales/import/route.ts');
  assert.match(src, /const activeSalespeople = await tx\.user\.findMany\(/);
  assert.match(src, /salespersonId: matchedSp\?\.id \?\? auth\.user\.userId,/);
  assert.match(src, /salespersonName: matchedSp\?\.name \?\? auth\.user\.name,/);
});

test('v2.2.63 L2: receivedAmount 与 paidAmount 纳入 sensitive.unpaidAmount 脱敏与导出门控', () => {
  const sec = read('src/lib/security.ts');
  assert.match(sec, /'receivedAmount',/);
  assert.match(sec, /'paidAmount',/);
  assert.match(sec, /receivedAmount: 'sensitive\.unpaidAmount'/);
  assert.match(sec, /paidAmount: 'sensitive\.unpaidAmount'/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /c\.key !== 'receivedAmount' \|\| hasPermission\(auth\.user, 'sensitive\.unpaidAmount'\)/);
  assert.match(excel, /case 'receivedAmount': rowObj\[col\.key\] = hasPermission\(auth\.user, 'sensitive\.unpaidAmount'\) \? Number\(o\.receivedAmount\) : '';/);
});

test('v2.2.63 L5: PUT /api/finance/orders/[id] 省略 remark 时保留数据库旧值', () => {
  const putRoute = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(putRoute, /remark: canWriteFlowRemark && d\.remark !== undefined \? \(d\.remark\?\.trim\(\) \|\| null\) : \(existing\.remark \?\? null\),/);
});

test('v2.2.63 L6: PATCH /api/users 切换基础角色未传 customRoleId 时清空旧 customRoleId', () => {
  const src = read('src/app/api/users/route.ts');
  assert.match(src, /if \(customRoleId === undefined && role !== targetUser\.role\) \{\s*data\.customRoleId = null;/);
});

test('v2.2.63 I3: GET /api/uploads/[filename] 对 PDF 附件强制 Content-Disposition: attachment', () => {
  const src = read('src/app/api/uploads/[filename]/route.ts');
  assert.match(src, /if \(contentType === 'application\/pdf'\) \{\s*headers\.set\('Content-Disposition', `attachment; filename="\$\{filename\}"`\);/);
});
