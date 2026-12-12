import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { zipSync, strToU8 } from 'fflate';
import bcrypt from 'bcryptjs';
import { hashPassword, PasswordTooLongError, verifyPassword } from '../src/lib/password-hash';
import { isPasswordWithinBcryptLimit, isValidAccountPassword, passwordByteLength, PASSWORD_MAX_BYTES } from '../src/lib/password-policy';
import {
  BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES,
  DEFAULT_API_MAX_BODY_BYTES,
  precheckRequestBody,
  readFormDataWithLimit,
  RequestBodyTooLargeError,
  requestBodyLimitForPath,
  UPLOAD_ROUTE_MAX_BODY_BYTES,
  XLSX_IMPORT_ROUTE_MAX_BODY_BYTES,
} from '../src/lib/request-body-limit';
import { assertSafeXlsxArchive, assertWorksheetWithinLimits, XlsxLimitError, XLSX_MAX_ROWS } from '../src/lib/xlsx-guard';
import { createMemoryRateLimiter } from '../src/lib/rate-limit-memory';
import { maskInviteCode } from '../src/lib/registration-invite';
import { superAdminCredentialSubject, tenantCredentialSubject } from '../src/lib/sensitive-credential-guard';

// ---------- bcrypt 72 字节 ----------

const base = 'Ab1' + '中'.repeat(23); // 3 + 69 = 72 字节，26 个字符
test('v2.1.54 密码策略：按 UTF-8 字节限制 72，字符数仍为 8–64', () => {
  assert.equal(passwordByteLength(base), PASSWORD_MAX_BYTES);
  assert.ok(isValidAccountPassword(base));
  assert.ok(!isValidAccountPassword(`${base}x`), '73 字节被拒绝');
  assert.ok(!isValidAccountPassword('Ab1' + '中'.repeat(24)), '27 个字符但 75 字节被拒绝（报告中的复现样例）');
  assert.ok(isValidAccountPassword('a1'.repeat(32)), '64 个 ASCII 字符 = 64 字节');
  assert.ok(!isPasswordWithinBcryptLimit('😀'.repeat(19)));
});

test('v2.1.54 hashPassword 拒绝超过 72 字节；verifyPassword 对超长输入一律失败', async () => {
  await assert.rejects(hashPassword(`${base}尾`), PasswordTooLongError);
  // 复现报告场景：两个只在 72 字节之后不同的密码，旧实现都能通过同一哈希
  const p1 = 'Ab1' + '中'.repeat(23) + '甲';
  const p2 = 'Ab1' + '中'.repeat(23) + '乙';
  const legacyHash = await bcrypt.hash(p1, 4);
  assert.ok(await bcrypt.compare(p2, legacyHash), '前提：bcryptjs 确实截断');
  assert.equal(await verifyPassword(p1, legacyHash), false);
  assert.equal(await verifyPassword(p2, legacyHash), false);
  const okHash = await bcrypt.hash(base, 4);
  assert.equal(await verifyPassword(base, okHash), true);
  assert.equal(await verifyPassword('wrong-pass-1', okHash), false);
  assert.equal(await verifyPassword(base, ''), false);
});

test('v2.1.54 源码中不再直接调用 bcrypt.compare / bcrypt.hash（统一走 password-hash）', () => {
  const files = [
    'src/app/api/auth/login/route.ts', 'src/app/api/auth/reauth/route.ts', 'src/app/api/auth/2fa/route.ts',
    'src/app/api/auth/password/route.ts', 'src/app/api/auth/desktop-unlock/route.ts', 'src/app/api/auth/verify-biometric-login/route.ts',
    'src/app/api/settings/system-init/access/route.ts', 'src/app/api/superadmin/security/route.ts', 'src/app/api/superadmin/setup/route.ts',
    'src/app/api/tenants/[id]/users/route.ts', 'src/app/api/users/route.ts', 'src/lib/superadmin-reauth.ts', 'src/lib/tenant.ts',
  ];
  for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), /bcrypt\.(compare|hash)\(/, file);
});

// ---------- 敏感操作重新认证锁定 ----------

test('v2.1.54 敏感操作二次验证接口都接入独立失败锁定', () => {
  assert.equal(tenantCredentialSubject({ tenantSchema: 'jh_t_a_123456', userId: 'u1' }), 'reauth:jh_t_a_123456:u1');
  assert.equal(tenantCredentialSubject({ tenantSchema: 'public', userId: 'u1' }), 'reauth:public:u1');
  assert.throws(() => tenantCredentialSubject({ tenantSchema: undefined as unknown as string, userId: 'u1' }), /缺少合法账套上下文/);
  assert.equal(superAdminCredentialSubject('Root'), 'superadmin:root');
  for (const file of [
    'src/app/api/auth/reauth/route.ts',
    'src/app/api/settings/system-init/access/route.ts',
    'src/app/api/auth/password/route.ts',
    'src/app/api/auth/2fa/route.ts',
    'src/app/api/auth/verify-biometric-login/route.ts',
    'src/app/api/superadmin/security/route.ts',
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.match(src, /checkSensitiveCredentialLock\(/, file);
    assert.match(src, /recordSensitiveCredentialFailure\(/, file);
  }
});

// ---------- 请求体上限 ----------

function headers(init: Record<string, string>) { return new Headers(init); }

test('v2.1.54 proxy 请求体预检：按路径上限 413，分块无长度 411，GET 放行', () => {
  assert.equal(requestBodyLimitForPath('/api/uploads'), UPLOAD_ROUTE_MAX_BODY_BYTES);
  assert.equal(requestBodyLimitForPath('/api/sales/import'), XLSX_IMPORT_ROUTE_MAX_BODY_BYTES);
  assert.equal(requestBodyLimitForPath('/api/settings/backup/import'), BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES);
  assert.equal(requestBodyLimitForPath('/api/auth/login'), DEFAULT_API_MAX_BODY_BYTES);
  assert.deepEqual(precheckRequestBody('POST', '/api/auth/login', headers({ 'content-length': '100' })), { ok: true });
  assert.deepEqual(precheckRequestBody('POST', '/api/auth/login', headers({ 'content-length': String(DEFAULT_API_MAX_BODY_BYTES + 1) })), { ok: false, status: 413, limitBytes: DEFAULT_API_MAX_BODY_BYTES });
  assert.equal((precheckRequestBody('POST', '/api/uploads', headers({ 'content-length': String(20 * 1024 * 1024) })) as { ok: boolean }).ok, true);
  assert.deepEqual(precheckRequestBody('POST', '/api/uploads', headers({ 'transfer-encoding': 'chunked' })), { ok: false, status: 411, limitBytes: UPLOAD_ROUTE_MAX_BODY_BYTES });
  assert.equal((precheckRequestBody('POST', '/api/uploads', headers({ 'content-length': 'abc' })) as { status?: number }).status, 411);
  assert.deepEqual(precheckRequestBody('GET', '/api/uploads', headers({ 'transfer-encoding': 'chunked' })), { ok: true });
  assert.deepEqual(precheckRequestBody('DELETE', '/api/users', headers({})), { ok: true });
  assert.match(readFileSync('src/proxy.ts', 'utf8'), /precheckRequestBody\(\s*request\.method,\s*pathname,\s*request\.headers/);
});

test('v2.1.54 readFormDataWithLimit：超限即中止，不依赖 Content-Length', async () => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(4096)]), 'a.bin');
  form.append('mode', 'skip');
  const req = new Request('http://x/', { method: 'POST', body: form });
  const parsed = await readFormDataWithLimit(req, 64 * 1024);
  assert.equal(parsed.get('mode'), 'skip');
  assert.equal((parsed.get('file') as File).size, 4096);
  const boundary = 'request-body-limit-regression';
  const chunks = [
    Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="b.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.alloc(70 * 1024, 0x61),
    ]),
    Buffer.concat([Buffer.alloc(130 * 1024, 0x62), Buffer.from(`\r\n--${boundary}--\r\n`)]),
  ];
  let chunksProduced = 0;
  let canceled = false;
  // Use a controllable incoming multipart HTTP stream to retain real cancellation coverage.
  // Node 24's Undici Request(FormData) encoder can enqueue after its generated body is canceled.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksProduced < chunks.length) controller.enqueue(chunks[chunksProduced++]);
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(readFormDataWithLimit({
    headers: new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` }),
    body,
  }, 64 * 1024), RequestBodyTooLargeError);
  assert.equal(canceled, true, '超限后必须取消底层 HTTP 请求体流');
  assert.equal(chunksProduced, 1, '超限后不得继续读取后续正文块');
});
test('v2.1.54 上传 / 导入 / 备份导入路由不再直接 req.formData()', () => {
  for (const file of [
    'src/app/api/uploads/route.ts', 'src/app/api/products/import/route.ts', 'src/app/api/customers/import/route.ts',
    'src/app/api/sales/import/route.ts', 'src/app/api/settings/backup/import/route.ts',
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /req\.formData\(\)/, file);
    assert.match(src, /readFormDataWithLimit\(req, /, file);
  }
  for (const file of ['src/app/api/products/import/route.ts', 'src/app/api/customers/import/route.ts', 'src/app/api/sales/import/route.ts']) {
    const src = readFileSync(file, 'utf8');
    // v2.1.55：改为统一入口 loadGuardedXlsxWorkbook（内部先 assertSafeXlsxArchive 再以受限选项 load）
    assert.match(src, /loadGuardedXlsxWorkbook\(wb, buffer\)/, `${file}：解析前检查压缩包`);
    assert.doesNotMatch(src, /wb\.xlsx\.load\(/, `${file}：不得绕过受限加载入口`);
    assert.match(src, /assertWorksheetWithinLimits\(ws\)/, file);
  }
});

// ---------- XLSX 资源上限 ----------

async function normalWorkbook(rows = 50): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('客户数据');
  ws.addRow(['名称', '电话']);
  for (let i = 0; i < rows; i++) ws.addRow([`客户${i}`, `1380000${i}`]);
  ws.mergeCells('A1:B1');
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function zipWithSheet(sheetXml: string | Uint8Array, level: 0 | 9 = 9): Buffer {
  const data = typeof sheetXml === 'string' ? strToU8(sheetXml) : sheetXml;
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8('<workbook/>'),
    'xl/worksheets/sheet1.xml': [data, { level }],
  }));
}

test('v2.1.54 正常 XLSX 通过检查，ExcelJS 加载后行列检查也通过', async () => {
  const buf = await normalWorkbook();
  await assertSafeXlsxArchive(buf);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  assertWorksheetWithinLimits(wb.worksheets[0]);
});

test('v2.1.54 XLSX：解压炸弹按实际解压字节中止', async () => {
  // 约 0.2MB 压缩包，解压后 210MB 的空白
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const deflater = zlib.createDeflateRaw({ level: 9 });
  const parts: Buffer[] = [];
  deflater.on('data', (c: Buffer) => parts.push(c));
  const done = new Promise((resolve) => deflater.on('end', resolve));
  for (let i = 0; i < 210; i++) deflater.write(chunk);
  deflater.end();
  await done;
  const compressed = Buffer.concat(parts);
  assert.ok(compressed.length < 1024 * 1024);
  // 手工拼一个声明“解压后很小”的条目（中央目录大小不可信）
  const name = Buffer.from('xl/worksheets/sheet1.xml');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(100, 22); local.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(8, 10);
  cen.writeUInt32LE(compressed.length, 20); cen.writeUInt32LE(100, 24); cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(0, 42);
  const cdOffset = local.length + name.length + compressed.length;
  const cd = Buffer.concat([cen, name]);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(cdOffset, 16);
  const bomb = Buffer.concat([local, name, compressed, cd, eocd]);
  await assert.rejects(assertSafeXlsxArchive(bomb), (e: unknown) => e instanceof XlsxLimitError && /解压后超过/.test((e as Error).message));
});

test('v2.1.54 XLSX：超大合并区域、超远行号、超宽列在 ExcelJS 解析前拒绝', async () => {
  const merge = zipWithSheet('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells></worksheet>');
  await assert.rejects(assertSafeXlsxArchive(merge), XlsxLimitError);
  const farRow = zipWithSheet(`<worksheet><sheetData><row r="${XLSX_MAX_ROWS + 1}"><c r="A${XLSX_MAX_ROWS + 1}"><v>1</v></c></row></sheetData></worksheet>`);
  await assert.rejects(assertSafeXlsxArchive(farRow), /行/);
  const wide = zipWithSheet('<worksheet><sheetData><row r="1"><c r="XFD1"><v>1</v></c></row></sheetData></worksheet>');
  await assert.rejects(assertSafeXlsxArchive(wide), /列/);
  // 跨数据块边界的远坐标同样被发现（前面填充 >64KB 的普通单元格）
  const filler = Array.from({ length: 3000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>填充数据${i}</t></is></c></row>`).join('');
  const tail = zipWithSheet(`<worksheet><sheetData>${filler}</sheetData><mergeCells count="1"><mergeCell ref="B2:ZZ90000"/></mergeCells></worksheet>`, 0);
  await assert.rejects(assertSafeXlsxArchive(tail), XlsxLimitError);
  const fillerOk = zipWithSheet(`<worksheet><sheetData>${filler}</sheetData></worksheet>`);
  await assertSafeXlsxArchive(fillerOk);
});

test('v2.1.54 XLSX：拒绝 ZIP64、加密和损坏的压缩包', async () => {
  await assert.rejects(assertSafeXlsxArchive(Buffer.from('PK\u0003\u0004not a zip at all')), XlsxLimitError);
  const ok = await normalWorkbook(2);
  const encrypted = Buffer.from(ok);
  const cdOffset = encrypted.readUInt32LE(encrypted.length - 22 + 16);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(cdOffset + 8) | 1, cdOffset + 8);
  await assert.rejects(assertSafeXlsxArchive(encrypted), /加密/);
});

// ---------- 其他 ----------

test('v2.1.54 进程内限流 Map 有硬性容量上限', () => {
  const limiter = createMemoryRateLimiter(100);
  const now = 1_000_000;
  for (let i = 0; i < 1000; i++) assert.equal(limiter.hit(`ip:${i}`, 5, 60_000, now), true);
  assert.ok(limiter.size() <= 100, `size=${limiter.size()}`);
  // 现有桶仍正常计数
  for (let i = 0; i < 4; i++) limiter.hit('ip:999', 5, 60_000, now);
  assert.equal(limiter.hit('ip:999', 5, 60_000, now), false);
});

test('v2.1.54 审计中的邀请码只保留掩码', () => {
  assert.equal(maskInviteCode('ABCD1234EF'), 'AB****EF');
  assert.equal(maskInviteCode('abc'), '****');
  const register = readFileSync('src/app/api/tenants/register/route.ts', 'utf8');
  assert.match(register, /maskInviteCode\(parsed\.data\.inviteCode/);
  assert.doesNotMatch(register, /inviteCodeUsed = \(parsed\.data\.inviteCode \|\| ''\)\.trim\(\)/);
  const invites = readFileSync('src/app/api/superadmin/invites/route.ts', 'utf8');
  assert.doesNotMatch(invites, /邀请码 \$\{(code|invite\.code|existing\.code)\}/);
});

test('v2.1.54 fflate 升级到不受 GHSA-px8p-9vwx-vf98 影响的 0.8.4', () => {
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).dependencies.fflate, '0.8.4');
  assert.equal(JSON.parse(readFileSync('package-lock.json', 'utf8')).packages['node_modules/fflate'].version, '0.8.4');
  assert.equal(JSON.parse(readFileSync('mobile/package.json', 'utf8')).devDependencies.fflate, '0.8.4');
});

test('v2.1.54 Compose：端口可绑定指定地址；backup 按配置身份降权运行', () => {
  const compose = readFileSync('docker-compose.yaml', 'utf8');
  // v2.1.58：ports 改为长语法（附件格式），仍默认 0.0.0.0:3000
  assert.match(compose, /- target: 3000\s*\n\s*published: "\$\{APP_PORT:-3000\}"\s*\n\s*host_ip: "\$\{APP_BIND_ADDR:-0\.0\.0\.0\}"/);
  const backup = compose.slice(compose.indexOf('\n  backup:'));
  assert.match(backup, /cap_drop:\s*\n\s*- ALL/);
  assert.match(backup, /init: true/);
  const dockerfile = readFileSync('backup/Dockerfile', 'utf8');
  assert.doesNotMatch(dockerfile, /supercronic/);
  assert.match(dockerfile, /adduser -S -D -H -u 1011 -G backup/);
  const entry = readFileSync('backup/entrypoint.sh', 'utf8');
  assert.match(entry, /prepare_private_role_sql/);
  assert.match(entry, /\/run\/jh-erp-db/);
  assert.match(entry, /JH_ERP_PROV_SQL=.*prov-registry\.sql/);
  assert.match(entry, /exec su-exec "\$BACKUP_USER:\$BACKUP_USER" \/bin\/bash "\$0" "\$@"/);
  assert.match(entry, /BACKUP_UID=.*1011/);
  assert.match(entry, /BACKUP_GID=.*1011/);
  assert.match(entry, /cron_matches_now/);
  for (const script of ['backup/backup.sh', 'backup/restore.sh']) {
    assert.match(readFileSync(script, 'utf8'), /exec su-exec backup:backup "\$0" "\$@"/, script);
  }
  assert.match(readFileSync('backup/backup.sh', 'utf8'), /JH_ERP_PROV_SQL:-\/run\/jh-erp-db\/roles\/prov-registry\.sql/);
  const restore = readFileSync('backup/restore.sh', 'utf8');
  assert.match(restore, /JH_ERP_ROLE_SCRIPT:-\/run\/jh-erp-db\/apply-application-roles\.sh/);
  assert.match(restore, /JH_ERP_ROLES_SQL:-\/run\/jh-erp-db\/roles\/application-roles\.sql/);
});

test('v2.1.54 PDF Chromium：无法启用沙箱时禁止网络解析作为补偿（不能禁用脚本，否则 headless 不出 PDF）', () => {
  const src = readFileSync('src/app/api/export/pdf/route.ts', 'utf8');
  assert.doesNotMatch(src, /'--blink-settings=scriptEnabled=false'/);
  assert.match(src, /'--host-resolver-rules=MAP \* ~NOTFOUND'/);
});

test('v2.1.54 Node 层请求体守卫：PDF 保留 20 MiB 硬上限，先于 Next.js 执行', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const guard = require('../scripts/request-body-guard.cjs');
  for (const p of ['/api/uploads', '/api/products/import', '/api/customers/import', '/api/sales/import', '/api/settings/backup/import', '/api/superadmin/ip-databases', '/api/auth/login', '/api/products']) {
    assert.equal(guard.requestBodyLimitForPath(p, {}), requestBodyLimitForPath(p, {}), p);
  }
  assert.equal(guard.requestBodyLimitForPath('/api/export/pdf', {}), 20 * 1024 * 1024);
  assert.equal(guard.requestBodyLimitForPath('/api/export/pdf', { PDF_EXPORT_MAX_BODY_BYTES: String(2 * 1024 * 1024) }), 20 * 1024 * 1024);
  assert.deepEqual(guard.precheck('POST', '/api/auth/login?x=1', { 'content-length': String(300 * 1024 * 1024) }, {}), { ok: false, status: 413, limitBytes: DEFAULT_API_MAX_BODY_BYTES });
  assert.equal(guard.precheck('POST', '/api/uploads/', { 'transfer-encoding': 'chunked' }, {}).status, 411);
  assert.equal(guard.precheck('POST', '/api/%75ploads', { 'content-length': String(40 * 1024 * 1024) }, {}).ok, true, '编码路径按解码后匹配');
  assert.equal(guard.precheck('GET', '/api/uploads', { 'transfer-encoding': 'chunked' }, {}).ok, true);
  const stamp = readFileSync('scripts/peer-stamp.cjs', 'utf8');
  assert.match(stamp, /bodyGuard\.precheck\(req\.method, req\.url, req\.headers\)/);
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /COPY scripts\/request-body-guard\.cjs \.\/request-body-guard\.cjs/);
});
