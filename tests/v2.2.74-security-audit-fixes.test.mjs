import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('v2.2.74 F-01/F-02: Prisma LRU 淘汰跟踪在途操作计数，密文非分批扫描带行数上限熔断', () => {
  const prisma = read('src/lib/prisma.ts');
  assert.match(prisma, /const prismaInFlightOps: Map<string, number>/);
  assert.match(prisma, /function beginSchemaOp\(schema: string\): void/);
  assert.match(prisma, /function endSchemaOp\(schema: string\): void/);
  assert.match(prisma, /if \(\(prismaInFlightOps\.get\(candidateKey\) \?\? 0\) > 0\) continue;/);
  assert.match(prisma, /const MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS = 50_000;/);
  assert.match(prisma, /take: MAX_UNBATCHED_ENCRYPTED_SCAN_ROWS \+ 1/);
});

test('v2.2.74 F-04/F-05/F-06/F-20: 重置密码清 tenant/desktop-unlock 锁键、登录清残留提权 Cookie 且绑定设备会话', () => {
  const authCode = read('src/lib/auth.ts');
  assert.match(authCode, /export function buildTenantLoginLockKeys\(/);
  assert.match(authCode, /`user:tenant:\$\{code\}:\$\{uname\}`/);
  assert.match(authCode, /`user:desktop-unlock:\$\{code\}:\$\{uname\}`/);
  assert.match(read('src/app/api/users/route.ts'), /buildTenantLoginLockKeys\(/);
  assert.match(read('src/app/api/tenants/[id]/users/route.ts'), /buildTenantLoginLockKeys\(/);

  const login = read('src/app/api/auth/login/route.ts');
  assert.match(login, /await clearElevatedCookie\(res\);\s*await clearSystemInitCookie\(res\);/);
  assert.match(login, /if \(!tenant\.isActive\) \{\s*await verifyPasswordForUnknownAccount\(password\);\s*const fail = await recordLoginFailure\(ip, lockKey\);/);

  const auth = read('src/lib/auth.ts');
  assert.match(auth, /if \(session\.deviceSessionId && payload\.deviceSessionId !== session\.deviceSessionId\) return false;/);
  assert.match(auth, /if \(session\.sessionId && payload\.sessionId !== session\.sessionId\) return false;/);

  const sysInitAccess = read('src/lib/system-init-access.ts');
  assert.match(sysInitAccess, /\(!principal\.deviceSessionId \|\| payload\.deviceSessionId === principal\.deviceSessionId\)/);
  assert.match(sysInitAccess, /\(!principal\.sessionId \|\| payload\.sessionId === principal\.sessionId\)/);
});

test('v2.2.74 F-09/F-10/F-11/F-13/F-14/F-19/F-21: 备份锁、并行通知、短路附件鉴权与严格 IP 解析', () => {
  const tenantBackup = read('src/lib/tenant-backup.ts');
  assert.match(tenantBackup, /WHERE n\.nspname = \$1 AND c\.relkind = 'r'/);
  assert.match(tenantBackup, /export async function createProtectiveBackupForSchemaUnlocked/);

  for (const rel of ['src/app/api/settings/backup/import/route.ts', 'src/app/api/settings/system-init/route.ts']) {
    const code = read(rel);
    assert.match(code, /withTenantBackupLock\(currentSchema, async \(\) => \{/);
    assert.match(code, /createProtectiveBackupForSchemaUnlocked\(/);
  }

  const backupRestore = read('src/lib/backup-restore.ts');
  assert.match(backupRestore, /MAX_BACKUP_IMPORT_ROWS = 200_000/);
  assert.match(backupRestore, /customerOpeningDebts 记录缺少有效 ID/);

  const backupExport = read('src/app/api/settings/backup/route.ts');
  assert.match(backupExport, /JSON\.stringify\(backupPayload\);/);

  const notifications = read('src/lib/notifications.ts');
  assert.match(notifications, /await Promise\.allSettled\(tasks\)/);

  const backupSh = read('backup/backup.sh');
  assert.match(backupSh, /--connect-timeout 2 --max-time 15/);

  for (const rel of ['src/app/api/notifications/tenant/route.ts', 'src/app/api/superadmin/notifications/route.ts']) {
    assert.match(read(rel), /if \(\(webhookChanged \|\| webhookNewlyEnabled\) && effectiveWebhook\) \{/);
  }

  const uploadAccess = read('src/lib/upload-access.ts');
  assert.match(uploadAccess, /for \(const check of checks\) \{\s*if \(await check\(\)\) return true;\s*\}/);

  const accessGuard = read('src/lib/access-guard.ts');
  assert.match(accessGuard, /if \(xff && \(parseV4\(xff\) !== null \|\| parseV6\(xff\) !== null\)\) return xff;/);

  const importJobs = read('src/lib/import-jobs.ts');
  assert.match(importJobs, /state\.reservations\.clear\(\);/);

  const excelExport = read('src/app/api/export/excel/route.ts');
  assert.match(excelExport, /console\.warn\('\[ERP\]\[EXPORT\] 持久化历史导出文件失败:'/);
});

test('v2.2.74 F-12: peer-stamp.cjs 正确处理跨分片多字节 UTF-8、Uint8Array 与非 UTF-8 编码', () => {
  const script = `
    const chinese = Buffer.from('你好世界\\n', 'utf8');
    process.stdout.write(chinese.subarray(0, 2));
    process.stdout.write(chinese.subarray(2));
    process.stdout.write(new Uint8Array(Buffer.from('第二行\\n', 'utf8')));
    process.stdout.write(Buffer.from('OK\\n', 'utf8').toString('hex'), 'hex');
  `;
  const res = spawnSync(process.execPath, ['-r', path.join(root, 'scripts/peer-stamp.cjs'), '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, JH_LOG_TIMESTAMPS: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /\uFFFD/, '跨分片中文不应出现替换字符 U+FFFD');
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 你好世界$/);
  assert.match(lines[1], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 第二行$/);
  assert.match(lines[2], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} OK$/);
});

test('v2.2.74 F-03/F-15/F-16/F-22/F-23: 桌面端提权只读解包、ZIP 并发占槽、C# 堆栈脱敏与移动端令牌容错', () => {
  const desktopPkg = JSON.parse(read('desktop/package.json'));
  assert.match(desktopPkg.version, /^2\.2\.(7[4-9]|[89]\d)$/);
  assert.deepEqual(desktopPkg.build.asarUnpack, ['native/*.cs', 'native/*.ps1']);

  const nativePrint = read('desktop/native-print.js');
  assert.match(nativePrint, /function resolveElevatedNativeDir\(fs\)/);
  assert.match(nativePrint, /function prepareNativeCache\(fs, dir, hash, deps\)/);
  assert.match(nativePrint, /function spawnElevatedRegisterForms\(job, deps, scriptDir\)/);

  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /let pendingZipDialogs = 0;/);
  assert.match(mainJs, /activeZipTransfers\.size \+ pendingZipDialogs >= MAX_ACTIVE_ZIP_TRANSFERS/);

  const gdiCs = read('desktop/native/JhGdiPrint.cs');
  assert.doesNotMatch(gdiCs, /"detail":/);
  assert.match(gdiCs, /SetHdevmode warning:/);

  const tokenJava = read('mobile/android/app/src/main/java/com/jherp/mobile/TokenStore.java');
  assert.match(tokenJava, /catch \(KeyPermanentlyInvalidatedException e\)/);

  const serverSwift = read('mobile/ios/App/App/ServerStore.swift');
  assert.match(serverSwift, /let addStatus = SecItemAdd\(item as CFDictionary, nil\)/);
  assert.match(serverSwift, /addStatus != errSecSuccess/);
});
