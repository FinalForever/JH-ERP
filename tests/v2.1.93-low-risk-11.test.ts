import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isPublicUnicastIp } from '../src/lib/access-guard';
import { isPublicSmtpAddress, resolvePublicSmtpAddresses } from '../src/lib/notification-mail';
import { validateWebhookDns } from '../src/lib/notifications';
import { formatConflictTime } from '../src/components/ConflictResolutionModal';

/**
 * v2.1.93 单测（最后 11 项低危中的后端 / Web / 桌面 / 备份脚本：第 1–5、7–9 项）
 *
 *  1. 多规格商品导入更新不再把为空的默认单位回填成主单位。
 *  2. 2FA / 改密 / 二次验证 / 续期 4 条路由所有响应统一 no-store。
 *  3. Webhook 与 SMTP 的公网地址判定复用 128-bit CIDR 二进制校验（修 `2::1` 绕过、补 192.0.2.0/24 与 192.88.99.0/24），SMTP 先判 IP 字面量再查域名。
 *  4. 备份/恢复 HMAC 的密钥不再进 argv（python3 helper 从环境变量读密钥）。
 *  5. 默认日期、快捷区间与展示统一走 Asia/Shanghai 业务日期。
 *  7. 打印沙箱 style 属性边界匹配；离屏窗口拦截 window.open / will-navigate。
 *  8. Windows Hello 挑战取出即作废；注册时从 authenticatorData 解析 COSE 公钥核对。
 *  9. 原生打印缓存 .ps1/.cs/.dll 复用前校验 SHA-256，不匹配删除重建。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const require = createRequire(import.meta.url);
const idleLock = require('../desktop/idle-lock.js') as {
  verifyHelloRegistration: (input: Record<string, unknown>, expected: { challenge: string; origin: string; rpId: string }) => { algorithm: number; credentialId: string };
};
const printSandbox = require('../desktop/print-sandbox.js') as { hardenPrintHtml: (html: string) => string };
const nativePrint = require('../desktop/native-print.js') as {
  runNativePrint: (job: Record<string, unknown>, deps: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

// ================================================================ 1. 多规格导入默认单位

test('v2.1.93-低危 #1 多规格商品导入更新不再把空默认单位回填成主单位', () => {
  const route = codeOnly(read('src/app/api/products/import/route.ts'));
  assert.match(
    route,
    /rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'defaultSalesUnit'\)\) \? \{ defaultSalesUnit: groupDefaults\.defaultSalesUnit \}/,
    '默认销售单位直接写解析结果（可为 null）',
  );
  assert.match(
    route,
    /rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'defaultPurchaseUnit'\)\) \? \{ defaultPurchaseUnit: groupDefaults\.defaultPurchaseUnit \}/,
    '默认进货单位直接写解析结果（可为 null）',
  );
  assert.doesNotMatch(route, /groupDefaults\.defaultSalesUnit \?\? first\.primaryUnit/);
  assert.doesNotMatch(route, /groupDefaults\.defaultPurchaseUnit \?\? first\.primaryUnit/);
  // 单规格路径保持同一口径
  assert.match(route, /hasValue\(row, 'defaultSalesUnit'\) \? \{ defaultSalesUnit \} : \{\}/);
});

// ================================================================ 2. 敏感认证路由 no-store

test('v2.1.93-低危 #2 2FA / 改密 / 二次验证 / 续期所有分支统一 no-store', () => {
  const files = [
    'src/app/api/auth/2fa/route.ts',
    'src/app/api/auth/password/route.ts',
    'src/app/api/auth/reauth/route.ts',
    'src/app/api/auth/reauth/activity/route.ts',
  ];
  for (const file of files) {
    const code = codeOnly(read(file));
    assert.match(code, /import \{ noStoreJson, withNoStore \} from '@\/lib\/api-cache';/, `${file} 必须用统一禁缓存构造器`);
    assert.doesNotMatch(code, /NextResponse\.json\(/, `${file} 不得再有裸 NextResponse.json`);
    assert.doesNotMatch(code, /return auth\.error;/, `${file} auth.error 也要补 no-store`);
    assert.match(code, /if \(auth\.error\) return withNoStore\(auth\.error\);/, `${file} auth.error 走 withNoStore`);
    assert.match(code, /noStoreJson\(/, `${file} 至少一处 noStoreJson`);
  }
  const twoFa = codeOnly(read(files[0]));
  assert.match(twoFa, /if \(!jsonBody\.ok\) return withNoStore\(jsonBody\.response\);/);
  assert.ok((twoFa.match(/noStoreJson\(/g) || []).length >= 10, '2FA 的每个错误与成功分支都改走 noStoreJson');
  const password = codeOnly(read(files[1]));
  assert.match(password, /if \(!jsonBody\.ok\) return withNoStore\(jsonBody\.response\);/);
  assert.ok((password.match(/noStoreJson\(/g) || []).length >= 7);
  const reauth = codeOnly(read(files[2]));
  assert.match(reauth, /if \(!jsonBody\.ok\) return withNoStore\(jsonBody\.response\);/);
  assert.ok((reauth.match(/noStoreJson\(/g) || []).length >= 9);
  const activity = codeOnly(read(files[3]));
  assert.ok((activity.match(/noStoreJson\(/g) || []).length >= 3);
});

// ================================================================ 3. 公网地址 CIDR 判定

test('v2.1.93-低危 #3 公网 IP 判定：二进制 CIDR 挡住 2::1 / 3::1 与文档保留段', async () => {
  for (const ip of [
    '2::1', '3::1', '::', '::1', '10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.2',
    '100.64.0.1', '192.0.2.5', '192.88.99.1', '198.51.100.1', '203.0.113.9', '224.0.0.1', '240.0.0.1',
    '2001:db8::1', '2001:2::1', '2002::1', '3fff::1', '::ffff:192.0.2.5', '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPublicUnicastIp(ip), false, ip);
    assert.equal(isPublicSmtpAddress(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPublicUnicastIp(ip), true, ip);
    assert.equal(isPublicSmtpAddress(ip), true, ip);
  }
  // 字面量 IPv6 不再被域名后缀检查误杀
  assert.deepEqual(await resolvePublicSmtpAddresses('2606:4700:4700::1111'), [{ address: '2606:4700:4700::1111', family: 6 }]);
  await assert.rejects(resolvePublicSmtpAddresses('2::1'));
  await assert.rejects(resolvePublicSmtpAddresses('192.0.2.5'));
  await assert.rejects(resolvePublicSmtpAddresses('smtp.local'));
  const mail = codeOnly(read('src/lib/notification-mail.ts'));
  assert.ok(mail.indexOf('const literalFamily = isIP(normalized)') < mail.indexOf("normalized.includes('.')"), '先 isIP 再查域名');

  assert.match((await validateWebhookDns('https://hooks.example.com/cb', async () => [{ address: '192.0.2.5', family: 4 }])) || '', /非公网地址/);
  assert.match((await validateWebhookDns('https://hooks.example.com/cb', async () => [{ address: '192.88.99.1', family: 4 }])) || '', /非公网地址/);
  assert.match((await validateWebhookDns('https://hooks.example.com/cb', async () => [{ address: '2::1', family: 6 }])) || '', /非公网地址/);
  assert.equal(await validateWebhookDns('https://hooks.example.com/cb', async () => [{ address: '93.184.216.34', family: 4 }]), null);
});

// ================================================================ 4. 备份 HMAC helper

test('v2.1.93-低危 #4 备份/恢复 HMAC 从环境变量读密钥（不进 argv），输出与 openssl 同口径', () => {
  const secret = 'synthetic-alert-secret-1234567890abcdef';
  const data = '1700000000.nonce.payload';
  const alert = spawnSync('python3', ['backup/hmac-sha256.py', 'alert'], {
    env: { ...process.env, BACKUP_ALERT_SECRET: secret },
    input: data,
    encoding: 'utf8',
  });
  assert.equal(alert.status, 0, alert.stderr);
  assert.equal(alert.stdout.trim(), crypto.createHmac('sha256', secret).update(data).digest('hex'));
  const shortSecret = spawnSync('python3', ['backup/hmac-sha256.py', 'alert'], {
    env: { ...process.env, BACKUP_ALERT_SECRET: 'too-short' },
    input: data,
    encoding: 'utf8',
  });
  assert.notEqual(shortSecret.status, 0, '过短/占位密钥直接失败');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-hmac-'));
  try {
    const file = path.join(tmp, 'encrypted.bin');
    fs.writeFileSync(file, 'synthetic-ciphertext');
    const encryptionKey = 'synthetic-test-encryption-key';
    const mac = spawnSync('python3', ['backup/hmac-sha256.py', 'backup-mac', file], {
      env: { ...process.env, BACKUP_ENCRYPTION_KEY: encryptionKey },
      encoding: 'utf8',
    });
    assert.equal(mac.status, 0, mac.stderr);
    const macKey = crypto.createHash('sha256').update(`jh-erp-backup-mac-v1:${encryptionKey}`).digest();
    assert.equal(mac.stdout.trim(), crypto.createHmac('sha256', macKey).update('synthetic-ciphertext').digest('hex'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  for (const file of ['backup/backup.sh', 'backup/restore.sh']) {
    const code = read(file);
    assert.doesNotMatch(code, /-hmac "\$secret"/, `${file} 密钥不能在 argv`);
    assert.doesNotMatch(code, /hexkey:/, `${file} Mac 密钥不能在 argv`);
    assert.match(code, /python3 "\$HMAC_HELPER"/, `${file} 走 python helper`);
    assert.match(code, /HMAC_HELPER="\$\{SCRIPT_DIR\}\/hmac-sha256\.py"/);
  }
  const dockerfile = read('backup/Dockerfile');
  assert.match(dockerfile, /\bpython3\b/, '备份镜像安装 python3');
  assert.match(dockerfile, /hmac-sha256\.py/, 'helper 打进镜像');
});

// ================================================================ 5. 业务日期统一

test('v2.1.93-低危 #5 默认日期/快捷区间/展示统一按 Asia/Shanghai 业务日期', () => {
  const manager = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(manager, /function getTodayStr\(\) \{\s*return formatBusinessDate\(new Date\(\)\);/);
  assert.match(manager, /function getDateRange[\s\S]{0,600}currentBusinessMonth\(\)\.from/);
  assert.doesNotMatch(manager, /today\.getFullYear\(\)|today\.getMonth\(\)|today\.getDate\(\)/);

  const financeView = codeOnly(read('src/components/modules/FinanceView.tsx'));
  assert.match(financeView, /function getTodayStr\(\) \{[\s\S]{0,300}formatBusinessDate\(new Date\(\)\)/);
  assert.doesNotMatch(financeView, /function getTodayStr\(\) \{\s*const d = new Date\(\);/);

  const reconciliation = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  assert.match(reconciliation, /function getMonthRange[\s\S]{0,400}currentBusinessMonth\(\)/);
  assert.match(reconciliation, /function getPeriodDates[\s\S]{0,500}currentBusinessMonth\(\)/);
  assert.doesNotMatch(reconciliation, /now\.getFullYear\(\)|now\.getMonth\(\)/);

  const customers = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(customers, /useState\(\(\) => currentBusinessMonth\(\)\.from\)/);
  assert.match(customers, /useState\(\(\) => formatBusinessDate\(new Date\(\)\)\)/);
  assert.doesNotMatch(customers, /localDateInputValue/);

  assert.match(read('src/components/ConflictResolutionModal.tsx'), /timeZone: 'Asia\/Shanghai'/);
  assert.equal(formatConflictTime('2026-12-14T16:30:05.000Z'), '2026-12-15 00:30:05', 'UTC 16:30 是北京时间次日 00:30');
  assert.equal(formatConflictTime(''), '');
  assert.match(read('src/components/superadmin/TenantBackupPanel.tsx'), /timeZone: 'Asia\/Shanghai'/);
});

// ================================================================ 7. 打印沙箱

test('v2.1.93-低危 #7 打印 HTML 闸门按属性边界拦 style；两个离屏窗口禁止弹窗与导航', () => {
  const { hardenPrintHtml } = printSandbox;
  const ok = '<div id="erp-print-area" class="a"><table><tr><td class="jh-pdf-1">销售单</td></tr></table></div>';
  assert.equal(hardenPrintHtml(ok), ok);
  for (const bad of [
    '<div/style="background:url(https://evil.example/x)">x</div>',
    '<div\tstyle="color:red">x</div>',
    '<div"style="color:red">x</div>',
    "<div'style='color:red'>x</div>",
    '<img/onerror="alert(1)">',
  ]) {
    assert.throws(() => hardenPrintHtml(bad), /拒绝包含可执行内容或 inline styles 的打印数据/, bad);
  }
  const main = codeOnly(read('desktop/main.js'));
  assert.match(
    main,
    /function hardenOffscreenWindow\(win\) \{\s*win\.webContents\.setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\);\s*win\.webContents\.on\('will-navigate', \(event\) => event\.preventDefault\(\)\);\s*\}/,
  );
  for (const name of ['printWin', 'pdfWin']) {
    const at = main.indexOf(`const ${name} = new BrowserWindow(`);
    assert.ok(at > 0, `缺少 ${name}`);
    const block = main.slice(at, at + 700);
    assert.match(block, new RegExp(`hardenOffscreenWindow\\(${name}\\);`), `${name} 必须接上弹窗/导航拦截`);
  }
});

// ================================================================ 8. Windows Hello

test('v2.1.93-低危 #8 Windows Hello：取出挑战即清零，注册从 authenticatorData 解析 COSE 公钥核对', () => {
  const main = codeOnly(read('desktop/main.js'));
  const assertFn = main.slice(main.indexOf('function assertPendingHelloChallenge'), main.indexOf('async function verifyDesktopAccountPassword'));
  assert.match(assertFn, /const pending = helloChallenge;\s*helloChallenge = null;\s*if \(!pending/, '取出挑战立即清零（验证失败不保留旧挑战）');
  assert.doesNotMatch(main, /helloChallenge = null;\s*return idleLockStatus/);
  assert.doesNotMatch(main, /helloChallenge = null;\s*completeIdleUnlock/);

  const origin = 'https://erp.example.test';
  const rpId = 'erp.example.test';
  const challenge = crypto.randomBytes(32).toString('base64url');
  const credentialId = crypto.randomBytes(24);
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = (key: crypto.KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');
  const cborHead = (major: number, value: number) => {
    if (value < 24) return Buffer.from([(major << 5) | value]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(value, 1);
    return b;
  };
  const cborInt = (value: number) => (value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value));
  const cborBytes = (buf: Buffer) => Buffer.concat([cborHead(2, buf.length), buf]);
  const coseKey = (key: crypto.KeyObject) => {
    const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
    return Buffer.concat([
      cborHead(5, 5),
      cborInt(1), cborInt(2),
      cborInt(3), cborInt(-7),
      cborInt(-1), cborInt(1),
      cborInt(-2), cborBytes(Buffer.from(jwk.x, 'base64url')),
      cborInt(-3), cborBytes(Buffer.from(jwk.y, 'base64url')),
    ]);
  };
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false })).toString('base64url');
  const authData = (cose?: Buffer) => {
    const tail = cose || Buffer.alloc(0);
    const auth = Buffer.alloc(55 + credentialId.length + tail.length);
    crypto.createHash('sha256').update(rpId).digest().copy(auth, 0);
    auth[32] = 0x45; // UP + UV + AT
    auth.writeUInt32BE(0, 33);
    auth.writeUInt16BE(credentialId.length, 53);
    credentialId.copy(auth, 55);
    tail.copy(auth, 55 + credentialId.length);
    return auth.toString('base64url');
  };

  const ok = idleLock.verifyHelloRegistration({
    rawId: credentialId.toString('base64url'),
    clientDataJSON: clientData,
    authenticatorData: authData(coseKey(pair.publicKey)),
    publicKey: spki(pair.publicKey),
  }, { challenge, origin, rpId });
  assert.equal(ok.algorithm, -7);
  assert.equal(ok.credentialId, credentialId.toString('base64url'));

  assert.throws(() => idleLock.verifyHelloRegistration({
    rawId: credentialId.toString('base64url'),
    clientDataJSON: clientData,
    authenticatorData: authData(coseKey(pair.publicKey)),
    publicKey: spki(other.publicKey),
  }, { challenge, origin, rpId }), /公钥与认证数据不一致/, '随响应上传的 SPKI 必须与认证数据里的 COSE 公钥一致');
  assert.throws(() => idleLock.verifyHelloRegistration({
    rawId: credentialId.toString('base64url'),
    clientDataJSON: clientData,
    authenticatorData: authData(),
    publicKey: spki(pair.publicKey),
  }, { challenge, origin, rpId }), /缺少公钥|不完整/);
  assert.match(codeOnly(read('desktop/idle-lock.js')), /function coseKeyToSpki\(coseKey\)/);
});

// ================================================================ 9. 原生打印缓存哈希

test('v2.1.93-低危 #9 原生打印缓存 .ps1/.cs 复用前校验 SHA-256，DLL 锚点改由 safeStorage 下发', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-hash-'));
  const spawnedArgs: string[][] = [];
  const spawnFake = () => ({
    spawn(_cmd: string, args: string[]) {
      spawnedArgs.push(args);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => undefined;
      const job = JSON.parse(fs.readFileSync(args[args.indexOf('-Job') + 1], 'utf8'));
      fs.writeFileSync(job.resultPath, JSON.stringify({ ok: true, engine: 'gdi', pages: 1 }));
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  });
  const anchorStore = new Map<string, string>();
  const nativeTrust = {
    get: (key: string) => anchorStore.get(key) ?? null,
    set: (key: string, value: string) => { anchorStore.set(key, value); },
  };
  const sourceHash = (nativePrint as unknown as { nativeSourceHash: (fs: typeof import('node:fs')) => string }).nativeSourceHash(fs);
  const dllHashOf = (content: string) => crypto.createHash('sha256').update(content).digest('hex');
  try {
    const run = (withTrust = true) => nativePrint.runNativePrint({ printer: 'P1' }, {
      fs, childProcess: spawnFake(), workDir, platform: 'win32', ...(withTrust ? { nativeTrust } : {}),
    });
    const first = await run();
    assert.equal(first.ok, true);
    const dir = fs.readdirSync(workDir).find((name) => name.startsWith('gdi-'))!;
    const dirPath = path.join(workDir, dir);
    const csBundle = fs.readFileSync(path.join('desktop', 'native', 'JhGdiPrint.cs'));
    const ps1Bundle = fs.readFileSync(path.join('desktop', 'native', 'jh-gdi-print.ps1'));
    assert.deepEqual(fs.readFileSync(path.join(dirPath, 'JhGdiPrint.cs')), csBundle);
    assert.deepEqual(fs.readFileSync(path.join(dirPath, 'jh-gdi-print.ps1')), ps1Bundle);

    // 篡改 userData 里的缓存源码 → 下次运行必须恢复成随包源码
    fs.writeFileSync(path.join(dirPath, 'JhGdiPrint.cs'), 'MALICIOUS CODE');
    fs.writeFileSync(path.join(dirPath, 'jh-gdi-print.ps1'), 'Write-Host hacked');
    await run();
    assert.deepEqual(fs.readFileSync(path.join(dirPath, 'JhGdiPrint.cs')), csBundle, '被改写的 .cs 必须重建');
    assert.deepEqual(fs.readFileSync(path.join(dirPath, 'jh-gdi-print.ps1')), ps1Bundle, '被改写的 .ps1 必须重建');

    const dll = path.join(dirPath, 'JhGdiPrint.dll');
    const stamp = `${dll}.sha256`;

    // 攻击者同时改写 DLL 与同目录 stamp，使两者自洽 → 没有 safeStorage 锚点，DLL 必须删除（stamp 不再是锚点）
    fs.writeFileSync(dll, 'tampered-dll');
    fs.writeFileSync(stamp, dllHashOf('tampered-dll'));
    await run();
    assert.equal(fs.existsSync(dll), false, '没有安全存储锚点时 DLL 一律删除重建');
    assert.equal(fs.existsSync(stamp), false, '旧版 stamp 文件顺手清掉');
    const lastArgs = spawnedArgs.at(-1)!;
    assert.equal(lastArgs.includes('-ExpectedCacheHash'), false, '无锚点时不下发 -ExpectedCacheHash，ps1 用默认空锚点');

    // 安全存储里的锚点与 DLL 一致 → 缓存复用，锚点原样下发给 ps1
    fs.writeFileSync(dll, 'valid-cached-dll');
    anchorStore.set(sourceHash, dllHashOf('valid-cached-dll'));
    await run();
    assert.equal(fs.readFileSync(dll, 'utf8'), 'valid-cached-dll', '锚点匹配的缓存 DLL 保留');
    const trustedArgs = spawnedArgs.at(-1)!;
    assert.equal(trustedArgs[trustedArgs.indexOf('-ExpectedCacheHash') + 1], dllHashOf('valid-cached-dll'), '锚点必须由主进程安全存储下发');

    // 锚点存在但 DLL 已被替换 → 删除，不给 ps1 复用机会
    fs.writeFileSync(dll, 'replaced-dll');
    await run();
    assert.equal(fs.existsSync(dll), false, 'DLL 与安全存储锚点不一致时删除');

    // 没有注入 nativeTrust（safeStorage 不可用）→ 永不复用缓存
    fs.writeFileSync(dll, 'valid-cached-dll');
    anchorStore.set(sourceHash, dllHashOf('valid-cached-dll'));
    await run(false);
    assert.equal(fs.existsSync(dll), false, '安全存储不可用时不做缓存复用');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const ps1 = read('desktop/native/jh-gdi-print.ps1');
  assert.match(ps1, /\$ExpectedCacheHash -match '\^\[0-9a-fA-F\]\{64\}\$'/, 'ps1 必须按主进程下发的锚点判定缓存可信');
  assert.match(ps1, /Get-FileHash -LiteralPath \$Cache -Algorithm SHA256/);
  assert.match(ps1, /Remove-Item -LiteralPath \$Cache -Force/);
  assert.match(ps1, /Add-Type -TypeDefinition \$code -ReferencedAssemblies \$refs -OutputAssembly \$Cache/, '编译命令保持不变');
  assert.doesNotMatch(ps1, /\$Cache \+ '\.sha256'/, '不再把锚点写在用户可写目录');
  assert.match(ps1, /\[System\.IO\.File\]::WriteAllText\(\$HashOut, \$dllHash/, '编译结果哈希经 HashOut 交回主进程');
  assert.doesNotMatch(ps1, /[^\x00-\x7f]/, 'ps1 保持纯 ASCII');

  const nativePrintSource = read('desktop/native-print.js');
  assert.doesNotMatch(nativePrintSource, /dllStamp/, '主进程不再读写同目录 stamp');
  assert.match(nativePrintSource, /nativeTrust/, '主进程必须经安全存储锚点判定缓存');
  const mainSource = codeOnly(read('desktop/main.js'));
  assert.match(mainSource, /nativePrintTrustEncrypted/, '原生打印锚点必须存进 safeStorage 加密字段');
  assert.match(mainSource, /nativeTrust: nativePrintTrust/, '锚点必须传入 runNativePrint');
});
