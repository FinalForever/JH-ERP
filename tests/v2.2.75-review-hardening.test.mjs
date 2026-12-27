import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('v2.2.75 R-01/R-05: UAC 提权 fail-closed 且无 %APPDATA% 缓存/结果文件 I/O，showDialog 仅在锁内确认缓存有效时放锁', async () => {
  const nativePrint = read('desktop/native-print.js');
  assert.match(nativePrint, /if \(!job \|\| job\.action !== 'registerForms'\)/);
  assert.match(nativePrint, /if \(!elevatedDir\)/);
  assert.match(nativePrint, /if \(prepared\.expectedCacheHash\) \{\s*return Promise\.resolve\(\{ deferred: true, prepared \}\);\s*\}/);

  const ps1 = read('desktop/native/jh-gdi-print.ps1');
  assert.match(ps1, /if \(\$Action -eq 'registerForms'\)/);
  assert.match(ps1, /\[JhGdiPrint\]::RunRegisterForms\(\$Printer\)/);

  const cs = read('desktop/native/JhGdiPrint.cs');
  assert.match(cs, /public static string RunRegisterForms\(string printer\)/);

  // 运行期校验：非 registerForms 提权请求直接 fail-closed 拒绝，不拉起子进程
  const { runNativePrint } = require(path.join(root, 'desktop/native-print.js'));
  let spawned = false;
  const res = await runNativePrint(
    { action: 'print' },
    {
      fs,
      workDir: '/tmp',
      platform: 'win32',
      elevate: true,
      childProcess: { spawn: () => { spawned = true; } },
    },
  );
  assert.equal(res.ok, false);
  assert.equal(spawned, false);
});

test('v2.2.75 R-02: 超管端 reset_password 与 unlock_login 复用 buildTenantLoginLockKeys', () => {
  const superadminUsers = read('src/app/api/tenants/[id]/users/route.ts');
  const matches = superadminUsers.match(/buildTenantLoginLockKeys\(tenant\.accountCode, tenant\.email, targetUser\.username\)/g) || [];
  assert.equal(matches.length, 2, '超管端 reset_password 与 unlock_login 两处均应调用 buildTenantLoginLockKeys');
});

test('v2.2.75 R-03/R-04/R-06/R-08: 嵌套明细计入 20 万行上限、原生 SQL 在途计数、初始化事务 120s 超时、O(1) 弱 ETag、锁冲突 409 与停用锁定 429', () => {
  const restore = read('src/lib/backup-restore.ts');
  assert.match(restore, /totalRows \+= \(row\.items as BackupRow\[\]\)\.length;/);
  assert.match(restore, /totalRows \+= \(row\.items as BackupRow\[\]\)\.length \+ \(row\.allocations as BackupRow\[\]\)\.length;/);

  const prisma = read('src/lib/prisma.ts');
  assert.match(prisma, /rawSqlMethods = new Set<PropertyKey>\(\['\$queryRaw', '\$executeRaw', '\$queryRawUnsafe', '\$executeRawUnsafe'\]\)/);

  const sysInit = read('src/app/api/settings/system-init/route.ts');
  assert.match(sysInit, /\{ maxWait: 15_000, timeout: 120_000 \}/);

  const uploads = read('src/app/api/uploads/[filename]/route.ts');
  assert.doesNotMatch(uploads, /createHash/);
  assert.match(uploads, /const etag = `W\/"\$\{filename\}-\$\{requestedWidth \?\? 'orig'\}-\$\{contentType\}-\$\{body\.length\.toString\(16\)\}"`;/);
  assert.match(uploads, /ETag: etag,/);
  assert.match(uploads, /return new NextResponse\(null, \{ status: 304, headers \}\);/);

  const backupImport = read('src/app/api/settings/backup/import/route.ts');
  assert.match(backupImport, /正在执行另一个备份或恢复操作/);
  assert.match(backupImport, /status: 409/);

  const login = read('src/app/api/auth/login/route.ts');
  assert.match(login, /if \(fail\.lockedNow\) \{\s*return noStoreJson\(\{ error: loginLockedMessage\(fail\) \}, \{ status: 429 \}\);\s*\}/);
});

test('v2.2.75 R-07: peer-stamp.cjs 处理 utf16le/ucs2 字符串不产生 NUL 乱码', () => {
  const script = `
    process.stdout.write('Hello UTF16\\n', 'utf16le');
    process.stdout.write('Hello UCS2\\n', 'ucs2');
  `;
  const res = spawnSync(process.execPath, ['-r', path.join(root, 'scripts/peer-stamp.cjs'), '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, JH_LOG_TIMESTAMPS: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes('\u0000'), false, '不应包含 NUL 字节');
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} Hello UTF16$/);
  assert.match(lines[1], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} Hello UCS2$/);
});

test('v2.2.75-fix1 V75-01~V75-05: Windows 参数转义、registerForms 禁文件参、纸型提示兼容、system-init 409 与对账文件名清洗', () => {
  const { quoteWindowsArg } = require(path.join(root, 'desktop/native-print.js'));
  assert.equal(quoteWindowsArg('EPSON LQ-630K'), '"EPSON LQ-630K"');
  assert.equal(quoteWindowsArg('C:\\Printer\\'), '"C:\\Printer\\\\"');
  assert.equal(quoteWindowsArg('A\\"B'), '"A\\\\\\"B"');

  const ps1 = read('desktop/native/jh-gdi-print.ps1');
  assert.match(ps1, /if \(\$Cache -or \$Job -or \$Result -or \$HashOut\)/);
  assert.match(ps1, /if \(\$Result -and \$Action -ne 'registerForms'\)/);

  const mainJs = read('desktop/main.js');
  const devNameChecks = mainJs.match(/deviceName\.length > 256 \|\| \/\[\\u0000-\\u001f\\u007f\]\/\.test\(deviceName\)/g) || [];
  assert.equal(devNameChecks.length, 3, 'print-html、register-paper-forms、print-native 三处均应校验 deviceName 控制字符');
  assert.match(read('desktop/native-print.js'), /`-Printer:\$\{printerName\}`/);

  const ui = read('src/components/print/PaperPrinterSettings.tsx');
  assert.match(ui, /const hasCounts = typeof res\.added === 'number' \|\| typeof res\.existed === 'number';/);
  assert.match(ui, /已完成常用针打纸型注册/);

  const sysInit = read('src/app/api/settings/system-init/route.ts');
  assert.match(sysInit, /正在执行另一个备份或恢复操作/);
  assert.match(sysInit, /status: 409/);

  const reconExport = read('src/app/api/finance/reconciliation/export/route.ts');
  assert.match(reconExport, /\\u0000-\\u001f\\u007f/);
  assert.match(reconExport, /\.slice\(0, 50\)/);
});

test('v2.2.75-fix3 N-01~N-05: 保留名拦截、会话/防爆破历史清理、邀请码窗口、异步 GeoIP 读盘与移动端 AUTH_PATHS', () => {
  const regSync = read('src/lib/tenant-registry-sync.ts');
  assert.match(regSync, /if \(normalized === 'superadmin'\)/);

  const devSessions = read('src/lib/device-sessions.ts');
  assert.match(devSessions, /tx\.deviceSession\.deleteMany\(/);

  const loginAttempts = read('src/lib/login-attempts.ts');
  assert.match(loginAttempts, /publicPrisma\.loginAttempt\.deleteMany\(/);

  const invite = read('src/lib/registration-invite.ts');
  assert.match(invite, /recordLoginAttemptFailure\(key, INVITE_FAIL_LIMIT, INVITE_LOCK_MINUTES, INVITE_LOCK_MINUTES\)/);

  const ipLoc = read('src/lib/ip-location.ts');
  assert.doesNotMatch(ipLoc, /readFileSync/);
  assert.match(ipLoc, /from 'node:fs\/promises'/);
  assert.match(ipLoc, /const mmdbPending = new Map/);

  const mobileApi = read('mobile/app/src/lib/api.ts');
  for (const p of ['/api/auth/password', '/api/auth/2fa', '/api/auth/device-recovery', '/api/settings/system-init/access']) {
    assert.ok(mobileApi.includes(p), `mobile api AUTH_PATHS 应包含 ${p}`);
  }
});

test('v2.2.75-fix4 F3-01~F3-03: 登录计数并发清理重建、单测 4 参对齐与 GeoIP 异步缓存代次保护', () => {
  const lockoutTest = read('tests/login-attempt-lockout.test.ts');
  assert.ok(lockoutTest.includes('recordLoginAttemptFailure\\(key, INVITE_FAIL_LIMIT, INVITE_LOCK_MINUTES, INVITE_LOCK_MINUTES\\)'));

  const loginAttempts = read('src/lib/login-attempts.ts');
  assert.match(loginAttempts, /updatedAt: \{ lt: staleBefore \}/);
  assert.doesNotMatch(loginAttempts, /登录失败计数行不存在/);
  assert.match(loginAttempts, /if \(!row\) \{[\s\S]*?tx\.loginAttempt\.upsert/);

  const ipLoc = read('src/lib/ip-location.ts');
  assert.match(ipLoc, /Promise\.resolve\(\)\s*\.then\(\(\) => open\(file\)\)/);
  assert.match(ipLoc, /if \(mmdbPending\.get\(file\) === task\) mmdbPending\.delete\(file\);/);
  assert.match(ipLoc, /const lookupGen = seenGeneration;/);
  assert.match(ipLoc, /seenGeneration === lookupGen && generation\(\) === lookupGen/);
});

test('v2.2.75-fix6: notifications 闭包收窄、ip-location prefer-const、停用租户锁定通知与 Prisma 数组事务惰性 PrismaPromise 解包', () => {
  const notif = read('src/lib/notifications.ts');
  assert.match(notif, /const telegramToken = config\.notificationTelegramToken;/);
  assert.match(notif, /const webhookUrl = config\.notificationWebhookUrl;/);

  const ipLoc = read('src/lib/ip-location.ts');
  assert.match(ipLoc, /const task: Promise<MmdbReaderLike \| GeoCnReaderLike \| null> = Promise\.resolve\(\)/);
  assert.doesNotMatch(ipLoc, /let task!:/);

  const login = read('src/app/api/auth/login/route.ts');
  const failures = login.match(/await recordLoginFailure\(ip, lockKey\)/g) || [];
  const notices = login.match(/notifyLoginFailureAtLockout\(\{ lockedNow: fail\.lockedNow/g) || [];
  assert.equal(failures.length, 8);
  assert.equal(notices.length, 8);

  const prisma = read('src/lib/prisma.ts');
  assert.match(prisma, /const rawPrismaPromiseMap = new WeakMap<object, unknown>\(\);/);
  assert.match(prisma, /rawPrismaPromiseMap\.get\(item\) \?\? item/);
});

test('v2.2.75-fix7: 无 sessionId 旧版超管 JWT 保持 fail-closed 401 且 E2E 断言口径一致', () => {
  const auth = read('src/lib/auth.ts');
  assert.match(auth, /if \(!parsed\.sessionId\) return null;/);
  const e2e = read('scripts/e2e/e2e-auth-logout.mjs');
  assert.match(e2e, /legacyLoginCheck\.status === 401/);
});

test('v2.2.75-fix8: 前端/移动端统一十进制 round2，且备份锁文件默认置于权限 700 的 BACKUP_DIR 内', () => {
  for (const rel of [
    'src/components/modules/SalesOrderEditor.tsx',
    'src/components/modules/ProductEditor.tsx',
    'src/components/modules/ProductDetailView.tsx',
  ]) {
    const src = read(rel);
    assert.match(src, /import \{[^}]*\bround2\b[^}]*\} from '@\/lib\/money';/);
    assert.doesNotMatch(src, /Math\.round\([^\n]*\*\s*100\)\s*\/\s*100/);
  }

  const mobileOrderLines = read('mobile/app/src/lib/order-lines.ts');
  assert.doesNotMatch(mobileOrderLines, /Number\.EPSILON/);
  assert.match(mobileOrderLines, /const whole = cents \/ 100n;/);

  const backupSh = read('backup/backup.sh');
  assert.doesNotMatch(backupSh, /\/tmp\/jh-erp-backup\.lock/);
  assert.match(backupSh, /BACKUP_LOCK_FILE="\$\{BACKUP_DIR\}\/\.jh-erp-backup\.lock"/);
  assert.match(backupSh, /chmod 700 "\$BACKUP_DIR"/);
});
