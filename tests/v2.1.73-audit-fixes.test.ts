import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  decodeIpDatabaseUploadFilename,
  fetchAllowedIpDbDownload,
  IpDbDownloadPolicyError,
} from '../src/lib/ip-geo-store';

const source = (file: string) => readFileSync(file, 'utf8');

test('v2.1.73 #1：供应商应付汇总、排序与联系人搜索由各自权限控制', () => {
  const route = source('src/app/api/suppliers/route.ts');
  const security = source('src/lib/security.ts');
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.supplierDebt'\)/);
  assert.match(route, /canViewSupplierDebt\s*\?\s*prisma\.supplier\.aggregate/);
  assert.match(route, /\.\.\.\(canViewSupplierDebt \? \{ totalPayable:/);
  assert.match(route, /canViewSupplierPhone \? \[\{ contact:/);
  assert.match(route, /const orderBy = canViewSupplierDebt/);
  assert.match(security, /totalPayable: 'sensitive\.supplierDebt'/);
});

test('v2.1.73 #2：角色改权同步撤销设备会话，删除角色前锁行并拒绝仍绑定成员', () => {
  const route = source('src/app/api/roles/route.ts');
  const roleUpdate = route.slice(route.indexOf('export async function PATCH'), route.indexOf('export async function DELETE'));
  assert.match(roleUpdate, /accessChanged\s*\? await tx\.user\.findMany/);
  assert.match(roleUpdate, /sessionVersion: \{ increment: 1 \}/);
  assert.match(roleUpdate, /tx\.deviceSession\.updateMany\([\s\S]*?revokedAt: null[\s\S]*?revokedAt: new Date\(\)/);
  assert.match(route, /FROM "roles" WHERE "id" = \$\{id\} FOR UPDATE/);
  assert.match(route, /tx\.user\.count\(\{ where: \{ customRoleId: id \} \}\)/);
  assert.match(route, /status: 409/);
  assert.match(route, /请先迁移成员后再删除/);
  assert.match(route, /writeAuditLog\([\s\S]*?\}, tx\)/);

  const tenantUsers = source('src/app/api/tenants/[id]/users/route.ts');
  for (const actionBlock of [
    tenantUsers.slice(tenantUsers.indexOf("if (action === 'reset_password')"), tenantUsers.indexOf('// 2.')),
    tenantUsers.slice(tenantUsers.indexOf("if (action === 'reset_2fa')"), tenantUsers.indexOf('// 3.')),
    tenantUsers.slice(tenantUsers.indexOf("if (action === 'toggle_active'"), tenantUsers.indexOf('return NextResponse.json({ error: \'无效的操作类型\'')),
  ]) {
    assert.match(actionBlock, /tp\.\$transaction\(async \(tx\)/);
    assert.match(actionBlock, /sessionVersion: \{ increment: 1 \}/);
    assert.match(actionBlock, /tx\.deviceSession\.updateMany\([\s\S]*?revokedAt: null[\s\S]*?revokedAt: new Date\(\)/);
  }
});

test('v2.1.73 #3：保留加密字段查询的解密匹配与 ID 回查完整结果路径', () => {
  const prisma = source('src/lib/prisma.ts');
  const scanModule = source('src/lib/encrypted-search.ts');
  // 解密后精确匹配（分批扫描路径在 encrypted-search.ts，distinct/cursor 回退路径在 prisma.ts）
  assert.match(prisma, /matchesDecryptedWhere\(model, row, originalWhere\)/);
  assert.match(scanModule, /matchesDecryptedWhere\(input\.model, row, input\.where\)/);
  // 命中 id 后再回查完整记录（分块避免 id 列表超出参数上限）
  assert.match(prisma, /const detailArgs: Record<string, unknown> = \{ \.\.\.a \}/);
  assert.match(prisma, /for \(const chunk of chunkIds\(pageIds, DETAIL_FETCH_CHUNK\)\)/);
  assert.match(prisma, /where: \{ id: \{ in: chunk \} \}/);
  assert.match(prisma, /decryptResultDeep\(chunkRows, \{ model \}\)/);
  assert.match(prisma, /transactionContext\?\.schema === safe \? transactionContext\.tx : baseClient/);
  assert.match(prisma, /const scan = \(queryArgs: Record<string, unknown>\) => scanFindMany\(queryArgs\)/);
  assert.match(prisma, /encryptedWhereInternalScanStorage\.run\(safe, \(\) => findManyRaw\(queryArgs\)\)/);
  assert.match(prisma, /for \(const chunk of chunkIds\(ids, DETAIL_FETCH_CHUNK\)\)/);
});

test('v2.1.73 #4：无客户欠款权限时网页/移动端不展示筛选且不提交筛选参数', () => {
  const web = source('src/components/modules/CustomersView.tsx');
  const mobile = source('mobile/app/src/pages/Parties.tsx');
  assert.match(web, /canEditCustomerDebt && <label/);
  assert.match(web, /canEditCustomerDebt && appliedFilters\.onlyDebtors \? \{ onlyDebtors: '1' \}/);
  assert.match(web, /onlyDebtors: effectiveOnlyDebtors/);
  assert.match(mobile, /canViewCustomerDebt \? <div/);
  assert.match(mobile, /canViewCustomerDebt && onlyDebtors \? '1' : undefined/);
});

test('v2.1.73 #5：客户/供应商电话搜索与 Excel 电话搜索均检查敏感电话权限', () => {
  const reconciliation = source('src/app/api/finance/reconciliation/route.ts');
  const excel = source('src/app/api/export/excel/route.ts');
  assert.match(reconciliation, /hasPermission\(auth\.user, 'sensitive\.customerPhone'\)/);
  assert.match(reconciliation, /canSearchPartyPhone \? c\.phone/);
  assert.match(reconciliation, /canSearchPartyPhone \? s\.phone/);
  assert.match(excel, /const canSearchCustomerPhone = hasPermission\(auth\.user, 'sensitive\.customerPhone'\)/);
  assert.match(excel, /canSearchCustomerPhone \? \[\{ phone:/);
});

test('v2.1.73 #6：不信任自动重定向，未知域名在发起下一跳请求前被拒绝', async () => {
  const calls: Array<{ url: string; redirect: RequestRedirect }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), redirect: init?.redirect as RequestRedirect });
    return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } });
  };
  await assert.rejects(
    fetchAllowedIpDbDownload('https://github.com/example/data', { fetcher }),
    IpDbDownloadPolicyError,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[0].url, 'https://github.com/example/data');
});

test('v2.1.73 #6：允许的 GitHub 多跳下载受控跟随，且有重定向上限和循环检测', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://raw.githubusercontent.com/org/repo/main/ip.xdb' } });
    return new Response('xdb-content', { status: 200 });
  };
  const response = await fetchAllowedIpDbDownload('https://github.com/org/repo/raw/main/ip.xdb', { fetcher });
  assert.equal(await response.text(), 'xdb-content');
  assert.equal(calls.length, 2);

  const loopFetcher: typeof fetch = async () => new Response(null, { status: 302, headers: { location: 'https://github.com/org/repo' } });
  await assert.rejects(fetchAllowedIpDbDownload('https://github.com/org/repo', { fetcher: loopFetcher }), /循环跳转/);

  let hops = 0;
  const hopFetcher: typeof fetch = async () => {
    hops++;
    return new Response(null, { status: 302, headers: { location: `https://github.com/org/repo/${hops}` } });
  };
  await assert.rejects(fetchAllowedIpDbDownload('https://github.com/org/repo/start', { fetcher: hopFetcher, maxRedirects: 1 }), /次数超过上限/);
  assert.equal(hops, 2);
});

test('v2.1.73 #6：上传文件名解码异常不再中断，且只清理审计摘要控制字符', () => {
  assert.equal(decodeIpDatabaseUploadFilename('client%20upload.xdb'), 'client upload.xdb');
  assert.equal(decodeIpDatabaseUploadFilename('bad%XY.xdb'), 'bad%XY.xdb');
  assert.equal(decodeIpDatabaseUploadFilename('client%0Aname.xdb'), 'client name.xdb');
});

test('v2.1.73 #7：改密验证启用的 TOTP，并在验证码失败时复用敏感操作锁定', () => {
  const route = source('src/app/api/auth/password/route.ts');
  const ui = source('src/components/modules/SettingsView.tsx');
  assert.match(route, /totpEnabled: true, totpSecret: true/);
  assert.match(route, /dbUser\.totpEnabled && \(!dbUser\.totpSecret \|\| !parsed\.data\.totpCode \|\| !verifyTotpCode/);
  assert.match(route, /recordSensitiveCredentialFailure\(ip, credentialSubject\)/);
  assert.ok(route.indexOf('verifyTotpCode(parsed.data.totpCode') < route.indexOf('clearSensitiveCredentialFailures(ip, credentialSubject)'));
  assert.match(ui, /totpInfo\?\.totpEnabled && <label[^\n]*验证器 6 位动态口令/);
  assert.match(ui, /confirmPassword: '', totpCode: ''/);
  assert.match(ui, /body: JSON\.stringify\(passwordForm\)/);
});
