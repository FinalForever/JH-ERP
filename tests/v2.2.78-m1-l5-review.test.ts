// v2.2.78 全面审查 M-1 / M-2 / L-1 ~ L-5 回归单测（2026-12-31，版本号仍 2.2.78）
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hasPermission } from '../src/lib/permissions';
import { calculateWeightedVariantCost, calculateWeightedVariantCost4 } from '../src/lib/product-cost';
import { calculatePurchaseInventoryPosting } from '../src/lib/purchase-inventory';
import { PATCH as PURCHASE_PATCH } from '../src/app/api/purchases/[id]/route';
import { decodeTotpSetupTicket, encodeTotpSetupTicket } from '../src/lib/totp-setup-ticket';

const read = (p: string) => readFileSync(p, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

type SessionSubject = Parameters<typeof hasPermission>[0];
const calculatePurchaseCost = (PURCHASE_PATCH as unknown as {
  calculatePurchaseCost: (
    initialQty: number,
    initialCost: number,
    entries: { qty: number; unitRate: number; unitPrice: number; orderDate: Date }[],
  ) => { costPrice: number; purchasePrice: number };
}).calculatePurchaseCost;

// 旧浮点 + EPSILON 口径（只用于证明半边界确实存在浮点误差，不是被测代码）
function legacyFloatWeighted4(variants: { stockQty: number; initialCost: number }[]): number {
  let totalStock = 0;
  let totalValue = 0;
  for (const v of variants) {
    totalStock += v.stockQty;
    totalValue += v.stockQty * v.initialCost;
  }
  const value = totalValue / totalStock;
  return (Math.sign(value) * Math.round(Math.abs(value) * 10000 * (1 + Number.EPSILON))) / 10000 || 0;
}

// ---------------------------------------------------------------- M-1

test('M-1 销售 CSV 导出：receivedAmount 与 unpaidAmount 同样受 sensitive.unpaidAmount 门控', () => {
  const source = codeOnly(read('src/app/api/sales/route.ts'));
  assert.match(
    source,
    /const canViewUnpaidAmount = hasPermission\(auth\.user, 'sensitive\.unpaidAmount'\) \|\| auth\.user\.role === 'ADMIN';/,
    '实收/待收金额统一门控必须用 hasPermission + ADMIN 口径',
  );
  assert.match(source, /canViewUnpaidAmount \? Number\(r\.receivedAmount\)\.toFixed\(2\) : ''/, 'receivedAmount 必须走敏感权限门控');
  assert.match(source, /canViewUnpaidAmount \? Number\(r\.unpaidAmount\)\.toFixed\(2\) : ''/, 'unpaidAmount 保持同一门控');
  assert.doesNotMatch(source, /^\s*Number\(r\.receivedAmount\)\.toFixed\(2\),\s*$/m, '不得再有无门控的实收金额输出');
  assert.match(source, /^\s*Number\(r\.receivableAmount\)\.toFixed\(2\),\s*$/m, '应收金额不受敏感字段门控影响');

  // 自定义 STAFF 角色：只授予 sales.export（无 sensitive.unpaidAmount）→ 两列都为空；管理员正常输出
  const exportOnlyStaff = {
    isSuperAdmin: false, role: 'STAFF', permissions: { 'sales.export': true },
  } as unknown as SessionSubject;
  assert.equal(hasPermission(exportOnlyStaff, 'sales.export'), true);
  assert.equal(hasPermission(exportOnlyStaff, 'sensitive.unpaidAmount'), false);
  const admin = { isSuperAdmin: false, role: 'ADMIN', permissions: {} } as unknown as SessionSubject;
  assert.equal(hasPermission(admin, 'sensitive.unpaidAmount'), true);

  const canView = (user: SessionSubject) => hasPermission(user, 'sensitive.unpaidAmount') || user.role === 'ADMIN';
  const cell = (value: string, visible: boolean) => (visible ? Number(value).toFixed(2) : '');
  const row = { receivedAmount: '68.50', unpaidAmount: '31.50' };
  assert.deepEqual(
    [cell(row.receivedAmount, canView(exportOnlyStaff)), cell(row.unpaidAmount, canView(exportOnlyStaff))],
    ['', ''],
    '仅 sales.export 的自定义角色导出时实收金额与待收金额均为空',
  );
  assert.deepEqual(
    [cell(row.receivedAmount, canView(admin)), cell(row.unpaidAmount, canView(admin))],
    ['68.50', '31.50'],
    '管理员导出两列均为正常数字',
  );
});

// ---------------------------------------------------------------- M-2

test('M-2 多规格加权成本：半分边界与大数值走 BigInt 定点，与 weightedAverageCost4 同口径', () => {
  // 精确值 65.03065：half-up 应为 65.0307；旧的浮点累加 + EPSILON 口径给出 65.0306
  const variants = [
    { stockQty: 8.7, initialCost: 95.0749 },
    { stockQty: 4.85, initialCost: 92.7739 },
    { stockQty: 6.47, initialCost: 3.8344 },
  ];
  assert.equal(legacyFloatWeighted4(variants), 65.0306, '前提：旧浮点口径在该半边界上确实舍错');
  assert.equal(calculateWeightedVariantCost4(variants), 65.0307, 'BigInt half-up 必须给出 65.0307');

  // 与 purchase-inventory.ts weightedAverageCost4 完全同口径（同分子/同分母/同 half-up）
  const smallPosting = calculatePurchaseInventoryPosting({
    beforeQty: 2, currentCost: 1.0001, qty: 2, unitRate: 1, unitPrice: 1.0002,
  });
  assert.equal(smallPosting.weightedCost, 1.0002);
  assert.equal(
    calculateWeightedVariantCost4([{ stockQty: 2, initialCost: 1.0001 }, { stockQty: 2, initialCost: 1.0002 }]),
    smallPosting.weightedCost,
  );

  // 超大数值（中间乘积超过 2^53）：BigInt 不丢精度，结果与加权平均 posting 一致
  const bigVariants = [
    { stockQty: 9007199254.74, initialCost: 1234.5678 },
    { stockQty: 9999999999.99, initialCost: 9999.9999 },
  ];
  const bigPosting = calculatePurchaseInventoryPosting({
    beforeQty: 9007199254.74, currentCost: 1234.5678, qty: 9999999999.99, unitRate: 1, unitPrice: 9999.9999,
  });
  assert.equal(bigPosting.weightedCost, 5846.2057);
  assert.equal(calculateWeightedVariantCost4(bigVariants), bigPosting.weightedCost);

  // 2 位版本半边界：1.005 → half-up 1.01；零库存回退仍按 4 位舍入
  assert.equal(calculateWeightedVariantCost([{ stockQty: 1, initialCost: 1.0 }, { stockQty: 1, initialCost: 1.01 }]), 1.01);
  assert.equal(calculateWeightedVariantCost4([{ stockQty: 0, initialCost: 9.9 }], 1.23456), 1.2346);

  // 库存页父商品成本重算的 4 位版本在改完 product-cost.ts 后自动享受 BigInt 口径
  assert.match(read('src/app/api/inventory/route.ts'), /calculateWeightedVariantCost4\(variants, Number\(p\.cost_price \?\? 0\)\)/);
});

test('M-2 calculatePurchaseCost：采购改单/回滚成本重算统一 BigInt 定点，半分边界与大数值不偏差', () => {
  // 半分边界：1.0001 与 1.0002 加权 = 1.00015 → half-up 1.0002
  const half = calculatePurchaseCost(0, 0, [
    { qty: 1, unitRate: 1, unitPrice: 1.0001, orderDate: new Date('2026-01-01') },
    { qty: 1, unitRate: 1, unitPrice: 1.0002, orderDate: new Date('2026-02-01') },
  ]);
  assert.equal(half.costPrice, 1.0002);
  assert.equal(half.purchasePrice, 1.0002);

  // 非 1 换算率：折算单价与入库数量按 4 位定点 half-up（与 purchase-inventory 同口径）
  const rate = calculatePurchaseCost(0, 0, [
    { qty: 10, unitRate: 3, unitPrice: 100, orderDate: new Date('2026-01-01') },
  ]);
  assert.equal(rate.costPrice, 33.3333);
  assert.equal(rate.purchasePrice, 33.3333);

  // 大数值：中间乘积 > 2^53，BigInt 累加/除法不丢精度
  const big = calculatePurchaseCost(0, 0, [
    { qty: 9007199.25, unitRate: 1, unitPrice: 1234.5678, orderDate: new Date('2026-01-01') },
    { qty: 9999999.99, unitRate: 2, unitPrice: 9999.9999, orderDate: new Date('2026-02-01') },
  ]);
  assert.equal(big.costPrice, 3830.7731);
  assert.equal(big.purchasePrice, 5000);

  // 源码不得再出现浮点 round4(value / qty)
  assert.doesNotMatch(codeOnly(read('src/app/api/purchases/[id]/route.ts')), /round4\(value \/ qty\)/);
});

// ---------------------------------------------------------------- L-1

test('L-1 离线 .env 生成器补齐 SUPERADMIN_SETUP_TOKEN / TENANT_UPLOAD_QUOTA_MB 并同步 v2.2.79', () => {
  const html = read('jh_erp_env.html');
  assert.match(html, /对齐 v2\.2\.79/);
  assert.doesNotMatch(html, /v2\.2\.78/, '版本徽章与 placeholder 不得残留 v2.2.78');
  assert.match(html, /placeholder="如 latest 或 v2\.2\.79"/);
  assert.match(html, /id="SUPERADMIN_SETUP_TOKEN"/);
  assert.match(html, /id="TENANT_UPLOAD_QUOTA_MB"[^>]*value="2048"/);
  const singleLineStart = html.indexOf('const SINGLE_LINE_FIELDS = [');
  const singleLine = html.slice(singleLineStart, html.indexOf('];', singleLineStart));
  assert.match(singleLine, /'SUPERADMIN_SETUP_TOKEN'/);
  assert.match(singleLine, /'TENANT_UPLOAD_QUOTA_MB'/);
  assert.match(html, /'SUPERADMIN_SETUP_TOKEN', quoteIfNeeded\(getVal\('SUPERADMIN_SETUP_TOKEN'\)\)/);
  assert.match(html, /'TENANT_UPLOAD_QUOTA_MB', getVal\('TENANT_UPLOAD_QUOTA_MB'\) \|\| '2048'/);
  // 与后端 setupTokenEnvProblem / check-jwt-secret.mjs 一致的强令牌校验提示（≥32 位、非占位词、非低熵）
  assert.match(html, /const setupProblem = secretStrengthProblem\(setupToken\)/);
  assert.match(html, /SUPERADMIN_SETUP_TOKEN 少于 32 个字符/);
  assert.match(html, /SUPERADMIN_SETUP_TOKEN 包含示例或占位词/);
  assert.match(html, /SUPERADMIN_SETUP_TOKEN 熵太低/);
  assert.match(html, /TENANT_UPLOAD_QUOTA_MB 必须是大于 0 的数字/);
  assert.match(html, /33 项配置/);
  const envExample = read('.env.example');
  assert.match(envExample, /^SUPERADMIN_SETUP_TOKEN=/m);
  assert.match(envExample, /^TENANT_UPLOAD_QUOTA_MB=2048$/m);
});

// ---------------------------------------------------------------- L-2

test('L-2 INSTALL.md 超管初始化令牌说明与 P2 持久化实现一致', () => {
  const install = read('INSTALL.md');
  assert.doesNotMatch(install, /重启会重新生成/, '旧文案与持久化实现矛盾，必须修正');
  assert.match(install, /public\.platform_settings\.superadmin_setup_state/);
  assert.match(install, /重启或多实例仍沿用同一令牌/);
  assert.match(install, /清空 `public\.platform_settings\.superadmin_setup_state` 后重启/);
  assert.match(install, /SUPERADMIN_SETUP_TOKEN`（推荐，≥32 位高熵随机串/);
  const moduleSource = read('src/lib/superadmin-setup-token.ts');
  assert.match(moduleSource, /摘要已持久化，重启\/多实例仍沿用同一令牌/);
  assert.match(moduleSource, /public\.platform_settings\.superadmin_setup_state/);
});

// ---------------------------------------------------------------- L-3

test('L-3 测试脚本 Windows 可移植性：无 new URL(...).pathname、geoip 用 path.join、endsWith 与 python stdout 归一化', () => {
  const files = readdirSync('tests').filter((n) => n.endsWith('.test.ts') || n.endsWith('.test.mjs'));
  const offenders: string[] = [];
  for (const f of files) {
    const s = readFileSync(join('tests', f), 'utf8');
    if (/new URL\([^)]*import\.meta\.url\)\.pathname/.test(s) || /new URL\(import\.meta\.url\)\.pathname/.test(s)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], '不得再用 new URL(...).pathname（Windows 下会带前导斜杠导致 ENOENT）');

  for (const f of [
    'backup-script.test.mjs',
    'backup-security-hardening.test.mjs',
    'v2.1.25-deploy.test.mjs',
    'v2.1.61-hark-backup-gid-shared.test.mjs',
    'v2.1.61-hark-backup-retry-reuse.test.mjs',
    'v2.1.61-hark-backup-uploads-sidecar.test.mjs',
    'v2.1.61-hark-runtime-settings-guard.test.mjs',
    'desktop-idle-lock.test.mjs',
  ]) {
    const s = read(join('tests', f));
    assert.match(s, /fileURLToPath\(new URL\(|fileURLToPath\(import\.meta\.url\)/, `${f} 必须走 fileURLToPath`);
  }

  const geo = read('tests/ip-location.test.ts');
  assert.doesNotMatch(geo, /['"`]\/geoip\//, 'geoip 路径断言不得写死正斜杠字面量');
  assert.match(geo, /path\.join\('\/geoip', 'ip2region_v4\.xdb'\)/);
  assert.match(geo, /path\.join\('\/geoip', 'ip2region_v6\.xdb'\)/);
  assert.match(geo, /path\.join\('\/geoip', GEOLITE2_CITY_FILENAME\)/);

  const offsetGuards = read('tests/v2.1.86-purchase-return-offset-guards.test.ts');
  assert.match(offsetGuards, /const posixFull = full\.replace\(\/\\\\\/g, '\/'\);/);
  assert.match(offsetGuards, /if \(!posixFull\.endsWith\('\.ts'\) \|\| posixFull\.includes\('generated'\)\) continue;/);
  assert.equal((offsetGuards.match(/posixFull\.endsWith\(/g) || []).length, 7, '6 处白名单 + 1 处 .ts 判断');

  assert.match(
    read('tests/v2.1.72-sales-template-and-exit-exclusion.test.mjs'),
    /listing\.stdout\.replace\(\/\\r\\n\/g, '\\n'\)\.trim\(\)\.split\('\\n'\)/,
    'Windows 下 Python 文本模式输出 CRLF，解析前必须把 \\r\\n 归一化为 \\n',
  );
});

// ---------------------------------------------------------------- L-4

test('L-4 2FA 绑定票据：AES-GCM 加密并绑定身份/用途/10 分钟过期，篡改、过期或跨用户都拒绝', () => {
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const now = 1_700_000_000_000;
  const sealed = encodeTotpSetupTicket({ kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456', secret }, now);
  assert.ok(sealed.startsWith('enc:v1:'), '票据必须是 enc:v1 AES-256-GCM 密文');
  assert.equal(sealed.includes(secret), false, '票据 cookie 不含明文 secret');

  assert.deepEqual(
    decodeTotpSetupTicket(sealed, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 1),
    { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456', secret },
  );
  // 10 分钟有效期：到期前有效，到期即失效
  assert.ok(decodeTotpSetupTicket(sealed, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 10 * 60 * 1000 - 1));
  assert.equal(decodeTotpSetupTicket(sealed, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 10 * 60 * 1000), null);
  // 跨用户 / 跨账套 / 跨用途 / 超管票据参数
  assert.equal(decodeTotpSetupTicket(sealed, { kind: 'tenant', userId: 'u2', scopeKey: 'jh_t_a_123456' }, now + 1), null);
  assert.equal(decodeTotpSetupTicket(sealed, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_b_654321' }, now + 1), null);
  assert.equal(decodeTotpSetupTicket(sealed, { kind: 'superadmin', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 1), null);
  // 篡改密文 / 自造明文 / 空值
  const idx = 20;
  const tampered = `${sealed.slice(0, idx)}${sealed[idx] === 'A' ? 'B' : 'A'}${sealed.slice(idx + 1)}`;
  assert.equal(decodeTotpSetupTicket(tampered, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 1), null);
  assert.equal(decodeTotpSetupTicket(secret, { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 1), null);
  assert.equal(decodeTotpSetupTicket('', { kind: 'tenant', userId: 'u1', scopeKey: 'jh_t_a_123456' }, now + 1), null);

  // 两条路由：GET 下发票据，POST enable 只认票据（先校验票据再 verifyTotpCode），成功后清 Cookie
  const tenantRoute = codeOnly(read('src/app/api/auth/2fa/route.ts'));
  assert.match(tenantRoute, /setTotpSetupTicketCookie\(\{ kind: 'tenant', userId: auth\.user\.userId, scopeKey: auth\.user\.tenantSchema, secret: setup\.secret \}\)/);
  assert.match(tenantRoute, /const setupTicket = await readTotpSetupTicketCookie\('tenant', dbUser\.id, auth\.user\.tenantSchema\)/);
  assert.ok(tenantRoute.indexOf('readTotpSetupTicketCookie(') < tenantRoute.indexOf('verifyTotpCode(code, secret)'));
  assert.match(tenantRoute, /clearTotpSetupTicketCookie\('tenant'\)/);
  assert.match(tenantRoute, /submittedSecret && submittedSecret !== secret/);

  const saRoute = codeOnly(read('src/app/api/superadmin/security/route.ts'));
  assert.match(saRoute, /setTotpSetupTicketCookie\(\{ kind: 'superadmin', userId: sa\.id, scopeKey: sa\.id, secret: setup\.secret \}\)/);
  assert.match(saRoute, /const setupTicket = await readTotpSetupTicketCookie\('superadmin', sa\.id, sa\.id\)/);
  assert.ok(saRoute.indexOf('readTotpSetupTicketCookie(') < saRoute.lastIndexOf('verifyTotpCode(code, secret)'));
  assert.match(saRoute, /clearTotpSetupTicketCookie\('superadmin'\)/);
  assert.match(saRoute, /submittedSecret && submittedSecret !== secret/);

  const lib = read('src/lib/totp-setup-ticket.ts');
  assert.match(lib, /httpOnly: true/);
  assert.match(lib, /sameSite: 'strict'/);
  assert.match(lib, /TOTP_SETUP_TICKET_TTL_MS = 10 \* 60 \* 1000/);
  assert.match(lib, /path: totpSetupTicketCookiePath\(payload\.kind\)/);
  assert.match(lib, /maxAge: 0/);
});

// ---------------------------------------------------------------- L-5

test('L-5 超管初始化状态：ensureSetupTokenState 先只读查询，状态已就绪时不进写事务', () => {
  const src = codeOnly(read('src/lib/superadmin-setup-token.ts'));
  const start = src.indexOf('export async function ensureSetupTokenState');
  const end = src.indexOf('export async function ensureSetupTokenLogged');
  assert.ok(start > 0 && end > start);
  const fn = src.slice(start, end);
  const readCheck = fn.indexOf('const currentRow = await publicPrisma.platformSetting.findUnique({');
  const tx = fn.indexOf('await publicPrisma.$transaction(');
  const gate = fn.indexOf('if (!needsWrite) {');
  assert.ok(readCheck > 0, '必须在事务前做一次只读 findUnique');
  assert.ok(gate > readCheck && tx > gate, '只读预检与 needsWrite 门必须在 $transaction 之前');
  assert.match(fn, /const needsWrite = currentRow === null\s*\|\| \(!envToken && !current\.tokenHash\)\s*\|\| \(current\.pendingTotp !== null && current\.pendingTotp\.expiresAt <= Date\.now\(\)\);/);
  assert.match(fn, /applyPersistedSetupStateToMemory\(current, envToken, null\);\s*return \{ source: envToken \? 'env' : 'log', generatedToken: null \};/);
  // 慢路径（行缺失/需生成/需清理过期 pendingTotp）仍在 advisory lock 内 double-check
  const slow = fn.slice(tx);
  assert.match(slow, /pg_advisory_xact_lock/);
  assert.match(slow, /tx\.platformSetting\.upsert\(/);
  assert.match(slow, /const row = await tx\.platformSetting\.findUnique\(/);
  assert.match(slow, /if \(!envToken && !persisted\.tokenHash\) \{/);

  // 只读预检必须在 state 应用到内存之后返回正确的 source/generatedToken
  assert.match(fn, /const \{ persisted, generatedToken \} = result;\s*applyPersistedSetupStateToMemory\(persisted, envToken, generatedToken\);\s*return \{ source: envToken \? 'env' : 'log', generatedToken \};/);
});
