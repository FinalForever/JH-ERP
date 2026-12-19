import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadSavedTenantLogin, saveTenantLogin, SAVED_TENANT_LOGIN_KEY, type LoginCredentialStorage } from '../src/lib/login-credentials';
import { MAX_DECIMAL_12_2, exceedsDecimalLimit } from '../src/lib/order-amount-limits';

/**
 * v2.1.94（第二批）回归单测：31 项清单第一批里的后端 / 核心库部分（第 3–10、12 项）
 *
 *   3. 收付款单金额超限改为 400（不再在 try 外抛错变 500）
 *   4. 经营分析默认 endDate 取东八区当日结束
 *   5. 多规格期初/库存汇总用 `??` 并按 Decimal(12,2) 校验
 *   6. 资金流接口不再克隆请求体做鉴权，先读取 + schema 校验再按 flowType 鉴权
 *   7. 跨账套恢复锁外只取 schemaName，锁内重读记录并解密（TOCTOU）
 *   8. 备份锁连接：非主动关闭时标「锁已丢」
 *   9. schema-provisioner 的 withClient 开 keepAlive、挂 error 监听、前后校验连接
 *  10. localStorage 不再保存登录密码，旧记录就地清除
 *  12. 9 个敏感接口统一 noStoreJson / withNoStore
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 3. 金额上限 → 400

test('v2.1.94-b2 #3 收付款单金额超限返回 400，不再在事务 try 外抛错', () => {
  const code = codeOnly(read('src/app/api/finance/orders/route.ts'));
  assert.match(code, /import \{ MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit \} from '@\/lib\/order-amount-limits';/);
  // 两处校验都在 try 之前直接回 400（旧代码抛 Error，路由的 catch 在 try 里，接不到）
  assert.match(
    code,
    /if \(exceedsDecimalLimit\(totalPayAmount, MAX_DECIMAL_12_2\)\) \{\s*\n\s*return NextResponse\.json\(\{ error: `实收\/实付金额超出可处理范围（单据合计上限 ¥\$\{MAX_DECIMAL_12_2_TEXT\}），请拆成多张单据` \}, \{ status: 400 \}\);\s*\n\s*\}/,
  );
  assert.match(
    code,
    /if \(exceedsDecimalLimit\(totalSettled, MAX_DECIMAL_12_2\)\) \{\s*\n\s*return NextResponse\.json\(\{ error: `结算金额合计超出可处理范围（单据合计上限 ¥\$\{MAX_DECIMAL_12_2_TEXT\}），请拆成多张单据` \}, \{ status: 400 \}\);\s*\n\s*\}/,
  );
  assert.doesNotMatch(code, /^\s*assertDocumentAmountWithinLimit\(/m, '开单里不再有抛错式校验');
  assert.doesNotMatch(code, /assertDocumentAmountWithinLimit/, '多余的 import 也清掉了');
  // 校验必须发生在下单事务之前（否则事务已经回滚 + 500）
  const guardAt = code.indexOf('if (exceedsDecimalLimit(totalPayAmount, MAX_DECIMAL_12_2)) {');
  const txAt = code.indexOf('const created = await prisma.$transaction(');
  assert.ok(guardAt > 0 && guardAt < txAt, '超限判定在事务之前');
  // 超限判定本身：Decimal(12,2) 边界内放行，超出与 NaN 拦下
  assert.equal(exceedsDecimalLimit(MAX_DECIMAL_12_2, MAX_DECIMAL_12_2), false);
  assert.equal(exceedsDecimalLimit(MAX_DECIMAL_12_2 + 0.01, MAX_DECIMAL_12_2), true);
  assert.equal(exceedsDecimalLimit(Number.POSITIVE_INFINITY, MAX_DECIMAL_12_2), true);
});

// ================================================================ 4. 经营分析默认区间

test('v2.1.94-b2 #4 经营分析默认 endDate 是东八区当日 23:59:59.999（不再用 now）', () => {
  const code = codeOnly(read('src/app/api/analytics/route.ts'));
  assert.match(
    code,
    /const endDate = sp\.get\('endDate'\)\s*\n\s*\? new Date\(`\$\{sp\.get\('endDate'\)\}T23:59:59\.999\+08:00`\)\s*\n\s*: new Date\(`\$\{shanghaiToday\}T23:59:59\.999\+08:00`\);/,
  );
  assert.doesNotMatch(code, /: now;/, '默认上界不再是请求时刻');

  // 业务日期统一落当日 12:00+08:00；「今天上午 09:00」用 now 作上界会把今天全部单据排除掉
  const today = '2026-12-16';
  const beforeFix = new Date(`${today}T09:00:00+08:00`); // 相当于旧代码里的 now
  const afterFix = new Date(`${today}T23:59:59.999+08:00`);
  const bizDate = new Date(`${today}T12:00:00+08:00`);
  assert.equal(bizDate > beforeFix, true, '旧口径在中午前漏掉当天单据');
  assert.equal(bizDate <= afterFix, true, '新口径覆盖整个当天');
  assert.equal(afterFix.toISOString(), '2026-12-16T15:59:59.999Z', '东八区当日结束 = UTC 15:59:59.999');
});

// ================================================================ 5. 多规格库存汇总

test('v2.1.94-b2 #5 多规格父级期初/库存汇总用 ?? 且校验 Decimal(12,2)', () => {
  const code = codeOnly(read('src/app/api/products/route.ts'));
  assert.match(code, /const aggregatedInitialStock = d\.hasMultiSpec && d\.variants && d\.variants\.length > 0/);
  assert.match(code, /sumMoney\(d\.variants\.map\(\(v\) => v\.initialStock \?\? v\.stockQty \?\? 0\)\)/, '零库存不能被 || 当成缺失');
  assert.match(code, /sumMoney\(d\.variants\.map\(\(v\) => v\.stockQty \?\? v\.initialStock \?\? 0\)\)/);
  assert.doesNotMatch(code, /v\.initialStock \|\| v\.stockQty \|\| 0/, '旧的 || 汇总已移除');
  assert.match(
    code,
    /if \(exceedsDecimalLimit\(aggregatedInitialStock, MAX_DECIMAL_12_2\) \|\| exceedsDecimalLimit\(aggregatedStockQty, MAX_DECIMAL_12_2\)\) \{\s*\n\s*return NextResponse\.json\(\{ error: `规格期初库存合计超出可处理范围（上限 \$\{MAX_DECIMAL_12_2_TEXT\}），请精简规格或调小数量` \}, \{ status: 400 \}\);/,
  );
  // create 里写的是同一份汇总值
  assert.match(code, /initialStock: aggregatedInitialStock,/);
  assert.match(code, /stockQty: aggregatedStockQty,/);
  // 规格汇总的语义：显式 0 的期初不会被同规格的现存量顶替
  const sum = (rows: Array<{ initialStock?: number; stockQty?: number }>) =>
    rows.reduce((s, v) => s + Number(v.initialStock ?? v.stockQty ?? 0), 0);
  assert.equal(sum([{ initialStock: 0, stockQty: 5 }]), 0);
  assert.equal(sum([{ stockQty: 5 }]), 5);
  assert.equal(sum([{}, { initialStock: 2 }]), 2);
});

// ================================================================ 6. 资金流接口鉴权顺序

test('v2.1.94-b2 #6 资金流 POST 只读一次请求体，schema 校验后才按 flowType 鉴权', () => {
  const code = codeOnly(read('src/app/api/finance/route.ts'));
  const post = code.slice(code.indexOf('export async function POST(req: NextRequest) {'));
  assert.doesNotMatch(post, /req\.clone\(\)/, '不再克隆请求体');
  const readAt = post.indexOf('const jsonBody = await readJsonBody(req);');
  const parseAt = post.indexOf('const parsed = createFlowSchema.safeParse(body);');
  const permAt = post.indexOf("const requiredPermission = d.flowType === 'CUSTOMER_RECEIPT'");
  const tenantAt = post.indexOf('enterTenantSchema(auth.user.tenantSchema);');
  const txAt = post.indexOf('await prisma.$transaction(');
  assert.ok(readAt > 0 && parseAt > readAt, '先读取再校验');
  assert.ok(permAt > parseAt, '鉴权用 schema 校验后的 flowType');
  assert.ok(tenantAt > permAt && txAt > permAt, '鉴权仍在任何租户上下文/事务之前');
  assert.match(post, /if \(permissionError1\) return permissionError1;/, '鉴权失败立刻返回');
});

// ================================================================ 7. 恢复 TOCTOU

test('v2.1.94-b2 #7 恢复备份：锁外只取 schemaName，锁内重读记录并解密文件', () => {
  const code = read('src/lib/tenant-backup.ts');
  const start = code.indexOf('export async function restoreTenantBackup(');
  const body = code.slice(start, code.indexOf('// ---------- 定时任务 ----------', start));
  // 锁外：只查 schemaName
  assert.match(body, /const source = await publicPrisma\.tenantBackup\.findUnique\(\{ where: \{ id: opts\.backupId \}, select: \{ schemaName: true \} \}\);/);
  assert.match(body, /if \(!source\) throw new Error\('备份不存在'\);/);
  // 锁外不得解密备份文件
  const lockCallAt = body.indexOf('return withTenantBackupLocks(lockSchemas, async () => {');
  assert.ok(lockCallAt > 0);
  assert.equal(body.indexOf('readBackupContent(') > lockCallAt, true, '解密在锁内');
  // 锁内：重读记录 + 校验归属 + 解密
  const locked = body.slice(lockCallAt);
  assert.match(locked, /const backup = await publicPrisma\.tenantBackup\.findUnique\(\{ where: \{ id: opts\.backupId \} \}\);/);
  assert.match(locked, /if \(!backup\) throw new Error\('备份不存在或已被删除'\);/);
  assert.match(locked, /if \(backup\.schemaName !== source\.schemaName\) throw new Error\('备份所属账套已变化，请刷新后重试'\);/);
  // 解密在覆盖数据（pre-restore 备份 / 清表）之前
  const decryptAt = locked.indexOf('const { meta, chunks } = await readBackupContent(');
  const preAt = locked.indexOf('const pre = await createTenantBackupUnlocked(');
  assert.ok(decryptAt > 0 && decryptAt < preAt, '先解密校验再开始覆盖');
});

// ================================================================ 8. 备份锁连接

test('v2.1.94-b2 #8 备份锁连接非主动关闭时标成「锁已丢」', () => {
  const code = read('src/lib/tenant-backup.ts');
  const start = code.indexOf('async function acquireTenantBackupDbLock(');
  const body = code.slice(start, code.indexOf('type TenantBackupLockOutcome<T>', start));
  assert.match(body, /let releasing = false;/);
  assert.match(
    body,
    /client\.on\('end', \(\) => \{\s*\n\s*if \(releasing\) return;\s*\n\s*lockLostError = lockLostError \?\? new Error\('备份锁连接已被对端关闭'\);/,
    '对端关闭要先于 error 置位',
  );
  // 所有主动结束都走同一个 releasing 标记
  assert.match(body, /const closeClient = async \(\) => \{\s*\n\s*releasing = true;\s*\n\s*await client\.end\(\)\.catch\(\(\) => undefined\);\s*\n\s*\};/);
  assert.equal(body.match(/client\.end\(\)/g)?.length, 1, '只有 closeClient 里能直接 end（必须先置 releasing）');
  assert.equal(body.match(/closeClient\(\)/g)?.length, 4, 'connect 失败/未取到锁/抛错/释放 都走 closeClient');
  assert.match(body, /await client\.connect\(\);\s*\n\s*\} catch \(err\) \{\s*\n\s*await closeClient\(\);/);
  assert.match(body, /if \(!acquired\) \{\s*\n\s*await closeClient\(\);/);
  // 释放函数仍先解锁再关连接
  assert.match(body, /if \(!lockLostError\) await client\.query\('SELECT pg_advisory_unlock\(hashtext\(\$1\)\)', \[key\]\);/);
  assert.match(body, /finally \{\s*\n\s*await closeClient\(\);/);
});

// ================================================================ 9. provisioner withClient

test('v2.1.94-b2 #9 schema-provisioner withClient 开 keepAlive、挂 error 监听并前后校验连接', () => {
  const code = read('scripts/schema-provisioner.mjs');
  const start = code.indexOf('async function withClient(fn) {');
  const body = code.slice(start, code.indexOf('async function tx(c, fn) {', start));
  assert.match(body, /connectionTimeoutMillis: 10_000, keepAlive: true/);
  assert.match(body, /let connectionError = null;/);
  assert.match(body, /c\.on\('error', \(error\) => \{\s*\n\s*connectionError = error instanceof Error \? error : new Error\(String\(error\)\);/);
  assert.match(body, /const assertConnected = \(\) => \{\s*\n\s*if \(connectionError\) throw new Error\(`数据库连接已断开：\$\{connectionError\.message\}`\);\s*\n\s*\};/);
  const connectAt = body.indexOf('await c.connect();');
  const firstAt = body.indexOf('assertConnected();');
  const callAt = body.indexOf('const value = await fn(c);');
  const secondAt = body.indexOf('assertConnected();', firstAt + 1);
  const endAt = body.indexOf('await c.end()');
  assert.ok(connectAt > 0 && firstAt > connectAt, '连接后先校验');
  assert.ok(callAt > firstAt && secondAt > callAt, 'fn 之后再次校验');
  assert.ok(endAt > secondAt, '结束连接在最后（finally）');
  // 与 prisma-migrator 同一套口径
  const migrator = read('src/lib/prisma-migrator.ts');
  assert.match(migrator, /connectionTimeoutMillis: 10_000, keepAlive: true/);
});

// ================================================================ 10. 登录凭据不含密码

class MemoryStorage implements LoginCredentialStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

test('v2.1.94-b2 #10 localStorage 只存账号与用户名，旧记录里的明文密码被就地清除', () => {
  const storage = new MemoryStorage();
  // 新写入：即使调用方多传字段也不会落盘
  saveTenantLogin(storage, { account: 'store01', username: 'owner', password: 'leaked' } as never);
  const raw = storage.getItem(SAVED_TENANT_LOGIN_KEY) || '';
  assert.doesNotMatch(raw, /leaked|password/);
  assert.deepEqual(JSON.parse(raw), { account: 'store01', username: 'owner' });

  // 旧版本留下的记录：读到后返回不含 password，并把存储改写成只剩两个字段
  storage.setItem(SAVED_TENANT_LOGIN_KEY, JSON.stringify({ account: 'store01', username: 'owner', password: 'old-plain' }));
  assert.deepEqual(loadSavedTenantLogin(storage), { account: 'store01', username: 'owner' });
  const cleaned = storage.getItem(SAVED_TENANT_LOGIN_KEY) || '';
  assert.equal(cleaned.includes('old-plain'), false, '旧密码必须从存储里抹掉');
  assert.deepEqual(JSON.parse(cleaned), { account: 'store01', username: 'owner' });
  // 再读一次仍然是干净记录
  assert.deepEqual(loadSavedTenantLogin(storage), { account: 'store01', username: 'owner' });

  // 登录页不再回填密码、也不再写密码
  const loginPage = codeOnly(read('src/app/login/page.tsx'));
  assert.doesNotMatch(loginPage, /setPassword\(savedLogin\.password\)/);
  assert.match(loginPage, /\? \{ account: cleanAccount, username: username\.trim\(\) \}/);
  assert.doesNotMatch(loginPage, /username: username\.trim\(\), password \}/);
  assert.match(loginPage, /密码不会保存，每次登录需要自己输入/);
});

// ================================================================ 12. 敏感接口 no-store

test('v2.1.94-b2 #12 九个敏感接口所有响应（含早退错误）都带 no-store', () => {
  const files = [
    'src/app/api/settings/system-init/route.ts',
    'src/app/api/settings/system-init/access/route.ts',
    'src/app/api/device-sessions/[id]/route.ts',
    'src/app/api/device-sessions/route.ts',
    'src/app/api/uploads/route.ts',
    'src/app/api/auth/desktop-unlock/route.ts',
    'src/app/api/auth/verify-biometric-login/route.ts',
    'src/app/api/auth/device-recovery/route.ts',
    'src/app/api/superadmin/backups/route.ts',
  ];
  for (const file of files) {
    const code = codeOnly(read(file));
    assert.match(code, /from '@\/lib\/api-cache'/, `${file} 必须用统一禁缓存构造器`);
    assert.doesNotMatch(code, /NextResponse\.json\(/, `${file} 不得再有裸 NextResponse.json`);
    assert.doesNotMatch(code, /return auth\.error;/, `${file} auth.error 也要补 no-store`);
    assert.ok(/noStoreJson|withNoStore/.test(code), `${file} 用 noStoreJson / withNoStore`);
  }
  // 需要写 cookie 的分支：先造禁缓存响应再 set cookie
  const access = codeOnly(read('src/app/api/settings/system-init/access/route.ts'));
  assert.match(access, /const response = noStoreJson\(/);
  assert.match(access, /await setSystemInitCookie\(response, token\);/);
  // 初始化接口把 renewSystemInitAccessCookie 包在 noStoreJson 外面
  const systemInit = codeOnly(read('src/app/api/settings/system-init/route.ts'));
  assert.match(systemInit, /return renewSystemInitAccessCookie\(noStoreJson\(/);
  // 超管备份接口的鉴权失败也走 withNoStore
  const backups = codeOnly(read('src/app/api/superadmin/backups/route.ts'));
  assert.match(backups, /if \(auth\.error\) return withNoStore\(auth\.error\);/);
});
