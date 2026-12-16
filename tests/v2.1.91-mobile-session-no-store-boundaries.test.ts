import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerSessionCacheReset, resetSessionCaches } from '../mobile/app/src/lib/session-cache';
import { loadDailySales, clearAnalyticsDailyCache } from '../mobile/app/src/lib/daily-sales';

/**
 * v2.1.91 单测（第 40–44 项）：移动端会话缓存与净销售额趋势、敏感接口禁缓存、
 * 备份告警流式限长、价格联想与盘点数量边界、移动端金额遮盖
 *
 *  1. 移动端模块级缓存（商品搜索/分类、销售筛选、分析页每日销售额）跨登出存活：换账号会带着上一个账号的状态。
 *     现在有 `registerSessionCacheReset` 注册表，`AppProvider` 在 logout 与 401 时统一重置；
 *     分析页趋势改为 `SALE − RETURN` 净额。
 *  2. 4 个敏感接口（超管初始化、桌面解锁、设备会话、账套用户）所有返回统一 `private, no-store, max-age=0`。
 *  3. 备份告警入口按 4096 字节**流式**限长（无 Content-Length 的 chunked 也能读，伪造小长度也读不超）。
 *  4. 价格联想 `limit` 非数字回退 15；盘点 `actualQty` 限制非负、两位小数与 Decimal(12,2) 上限。
 *  5. 移动端快捷价格页与「我的」页的金额按 `hideAmounts` 遮盖。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 40. 移动端会话缓存与净销售额

test('v2.1.91 移动端会话缓存注册表：登出与 401 都会重置，模块各自注册清理', () => {
  const registry = read('mobile/app/src/lib/session-cache.ts');
  assert.match(registry, /export function registerSessionCacheReset\(reset: \(\) => void\): void \{/);
  assert.match(registry, /export function resetSessionCaches\(\): void \{/);

  const context = read('mobile/app/src/lib/app-context.tsx');
  assert.match(context, /import \{ resetSessionCaches \} from '\.\/session-cache\.ts';/);
  const unauthorized = context.slice(context.indexOf('onUnauthorized: () => {'), context.indexOf('}), [toast]);'));
  assert.match(unauthorized, /setUser\(null\);/);
  assert.match(unauthorized, /setSettings\(null\);/);
  assert.match(unauthorized, /resetSessionCaches\(\);/);
  const logout = context.slice(context.indexOf('const logout = useCallback'), context.indexOf('const can = useCallback'));
  assert.match(logout, /setUser\(null\);/);
  assert.match(logout, /setSettings\(null\);/);
  assert.match(logout, /resetSessionCaches\(\);/);

  for (const file of ['mobile/app/src/pages/Products.tsx', 'mobile/app/src/pages/SalesList.tsx', 'mobile/app/src/lib/daily-sales.ts']) {
    const source = read(file);
    assert.match(source, /registerSessionCacheReset\(/, `${file} 必须注册会话清理`);
    assert.match(source, /from '\.\.?\/(lib\/)?session-cache(\.ts)?'/, `${file} 必须引入注册表`);
  }
  const products = read('mobile/app/src/pages/Products.tsx');
  assert.match(products, /memory\.q = '';\s*memory\.category = '';\s*memory\.sort = '';\s*memory\.knownCategories\.clear\(\);/);
  const sales = read('mobile/app/src/pages/SalesList.tsx');
  assert.match(sales, /memory\.tab = 'SALE';\s*memory\.q = '';\s*memory\.filters = EMPTY_SALES_FILTERS;/);
});

test('v2.1.91 分析页趋势：按天 SALE − RETURN 净额，缓存可清空且不无限期永久缓存', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const api = {
    get: async (_path: string, query?: Record<string, unknown>) => {
      calls.push(query || {});
      const day = String((query || {}).startDate);
      if (query?.orderType === 'RETURN') return { summary: { receivableAmount: day === '2026-12-02' ? 300 : 0 } };
      return { summary: { receivableAmount: day === '2026-12-02' ? 1000 : 500 } };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  clearAnalyticsDailyCache();
  const points = await loadDailySales(api, ['2026-12-01', '2026-12-02'], '2026-12-31');
  assert.deepEqual(points.map((point) => point.value), [500, 700], '12-02 = 1,000 − 300');
  assert.equal(calls.filter((query) => query.orderType === 'RETURN').length, 2, '每天都要查退货');

  // 历史日期命中缓存（不再发请求）
  const before = calls.length;
  await loadDailySales(api, ['2026-12-01', '2026-12-02'], '2026-12-31');
  assert.equal(calls.length, before, '昨天及更早已经缓存');

  // 会话重置后必须重新取数（换账号不能复用上一个账号的销售额）
  clearAnalyticsDailyCache();
  await loadDailySales(api, ['2026-12-01'], '2026-12-31');
  assert.equal(calls.length, before + 2);

  const libSource = read('mobile/app/src/lib/daily-sales.ts');
  assert.match(libSource, /export function clearAnalyticsDailyCache\(\): void \{/);
  assert.match(libSource, /registerSessionCacheReset\(clearAnalyticsDailyCache\);/);
  assert.match(read('mobile/app/src/pages/Analytics.tsx'), /export \{ clearAnalyticsDailyCache, loadDailySales \} from '\.\.\/lib\/daily-sales\.ts';/);
  const source = libSource;
  assert.match(source, /registerSessionCacheReset\(clearAnalyticsDailyCache\);/);
  assert.match(source, /const DAILY_CACHE_LIMIT = 400;/);
  assert.match(source, /if \(dailyCache\.size >= DAILY_CACHE_LIMIT\) dailyCache\.clear\(\);/);
  // 今天不缓存
  assert.match(source, /if \(day !== today\) \{\s*if \(dailyCache\.size >= DAILY_CACHE_LIMIT\)/);
});

// ================================================================ 41. 敏感接口禁缓存

test('v2.1.91 敏感接口：4 条路由所有返回统一 private, no-store, max-age=0', () => {
  const helper = read('src/lib/api-cache.ts');
  assert.match(helper, /export const NO_STORE_HEADERS: Record<string, string> = \{ 'Cache-Control': 'private, no-store, max-age=0' \};/);
  assert.match(helper, /export function noStoreJson\(body: unknown, init: ResponseInit = \{\}\): NextResponse \{/);

  const files = [
    'src/app/api/superadmin/setup/route.ts',
    'src/app/api/auth/desktop-unlock/route.ts',
    'src/app/api/device-sessions/route.ts',
    'src/app/api/tenants/[id]/users/route.ts',
  ];
  for (const file of files) {
    const source = read(file);
    const code = codeOnly(source);
    assert.match(code, /import \{ noStoreJson(, withNoStore)? \} from '@\/lib\/api-cache';/, `${file} 必须用统一构造器`);
    assert.doesNotMatch(code, /NextResponse\.json\(/, `${file} 不许再绕过 noStoreJson`);
    assert.ok((code.match(/noStoreJson\(/g) || []).length >= 1, `${file} 至少一处返回走 noStoreJson`);
  }
});

// ================================================================ 42. 备份告警流式限长

test('v2.1.91 备份告警：4096 字节流式读取，顺序仍是体积 → 配置 → 验签', () => {
  const source = read('src/app/api/internal/backup-alert/route.ts');
  assert.match(source, /import \{ readBodyTextWithLimit, RequestBodyTooLargeError \} from '@\/lib\/request-body-limit';/);
  assert.match(source, /const BACKUP_ALERT_MAX_BODY_BYTES = 4096;/);
  assert.match(source, /body = await readBodyTextWithLimit\(request, BACKUP_ALERT_MAX_BODY_BYTES\);/);
  assert.doesNotMatch(source, /const contentLength = Number\(request\.headers\.get\('content-length'\)\);/, '不再只看 Content-Length');
  assert.doesNotMatch(source, /await request\.text\(\)/, '不再把整个正文读进内存');
  const size = source.indexOf('readBodyTextWithLimit(request, BACKUP_ALERT_MAX_BODY_BYTES)');
  const config = source.indexOf("if (secret.length < 32 || /CHANGE_ME|REPLACE_WITH/i.test(secret)) {");
  const signature = source.indexOf('verifyBackupAlertSignature({ secret, timestamp, nonce, signature, body })');
  assert.ok(size > 0 && config > size && signature > config, '顺序：读体积 → 配置 503 → 验签 401');
  assert.match(source, /err instanceof RequestBodyTooLargeError[\s\S]{0,120}\{ status: 413/);
  assert.match(source, /if \(body\.length === 0\)[\s\S]{0,120}\{ status: 400/);
});

// ================================================================ 43. 价格联想与盘点边界

test('v2.1.91 价格联想 limit：非数字回退 15，绝不把 NaN 交给 Prisma', () => {
  const source = read('src/app/api/products/quick-price/route.ts');
  const code = codeOnly(source);
  assert.match(code, /const rawLimit = sp\.get\('limit'\)\?\.trim\(\);/);
  assert.match(code, /const parsedLimit = rawLimit \? Number\(rawLimit\) : NaN;/);
  assert.match(code, /const limit = Number\.isFinite\(parsedLimit\) \? Math\.min\(30, Math\.max\(5, Math\.trunc\(parsedLimit\)\)\) : 15;/);
  assert.doesNotMatch(code, /Math\.min\(30, Math\.max\(5, parseInt\(/);
  // 行为等价性：NaN 会被判非有限
  assert.equal(Number.isFinite(Number('abc')), false);
  assert.equal(Number.isFinite(Number('')), true, "空串是 0，路由先 trim 判空、未传/空白回退默认 15，不再钳到 5");
});

test('v2.1.91 盘点 actualQty：非负、两位小数、Decimal(12,2) 上限', () => {
  const source = read('src/app/api/inventory/route.ts');
  const code = codeOnly(source);
  assert.match(code, /actualQty: z\s*\.number\(\)\s*\.min\(0, '盘点库存不能为负数'\)\s*\.max\(9_999_999_999\.99, '盘点库存超出允许范围'\)\s*\.refine\(\(value\) => Number\.isFinite\(value\) && hasAtMostDecimalPlaces\(value, 2\), '盘点库存最多支持两位小数'\),/);
  assert.match(code, /import \{[^}]*hasAtMostDecimalPlaces[^}]*\} from '@\/lib\/input-bounds';/);
});

// ================================================================ 44. 移动端金额遮盖

test('v2.1.91 移动端快捷价格与我的：金额按 hideAmounts 遮盖', () => {
  const quick = read('mobile/app/src/pages/QuickPrice.tsx');
  assert.match(quick, /历史成交 <Amount value=\{product\.historyMinPrice\} hide=\{hideAmounts\} \/> ~ <Amount value=\{product\.historyMaxPrice \?\? product\.historyMinPrice\} hide=\{hideAmounts\} \/>/);
  assert.match(quick, /上次 <b className="danger"><Amount value=\{row\.record\.lastSalePrice\} hide=\{hideAmounts\} \/><\/b>/);
  assert.match(quick, /专属价 <Amount value=\{row\.record\.customPrice\} hide=\{hideAmounts\} \/>/);
  assert.match(quick, /区间 <Amount value=\{row\.record\.minSalePrice\} hide=\{hideAmounts\} \/>~<Amount value=\{row\.record\.maxSalePrice \?\? row\.record\.minSalePrice\} hide=\{hideAmounts\} \/>/);
  assert.doesNotMatch(quick, /¥\{Number\(product\.historyMinPrice\)\.toFixed\(2\)\}/);
  assert.doesNotMatch(quick, /¥\{Number\(row\.record\?\.lastSalePrice\)\.toFixed\(2\)\}/);

  const mine = read('mobile/app/src/pages/Mine.tsx');
  assert.match(mine, /已超额度 \$\{hideAmounts \? '\*\*\*\*' : `¥\$\{Number\(debtor\.creditLimit\)\.toFixed\(2\)\}`\}/);
});

test('v2.1.91 会话缓存注册表行为：reset 会调用每个注册的清理函数', () => {
  let counter = 0;
  registerSessionCacheReset(() => { counter += 1; });
  resetSessionCaches();
  assert.equal(counter, 1);
  resetSessionCaches();
  assert.equal(counter, 2);
});
