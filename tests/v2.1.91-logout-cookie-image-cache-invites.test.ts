import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 83–87 项）：退出/改密/关 2FA 清提权与初始化 Cookie、导出内联图片去重、
 * 移动端进货单打印权限与脱敏单价、超管邀请码 no-store 与并发错误映射
 *
 *  83. 退出登录、改密、关闭 2FA 只清会话 Cookie，提权 Cookie 与系统初始化授权仍留在浏览器里。
 *  84. PDF 导出内联图片同一张图重复拉取，重复计入 16MB 上限。
 *  85. 移动端进货单打印只看 `sales.pdf`，与服务端 export/pdf 的放行清单不一致（仓管看不到打印）。
 *  86. 移动端进货/销售详情单价写死 `¥...`，脱敏后显示假 ¥0.00。
 *  87. 超管邀请码接口只有 GET 加 no-store，POST/PATCH/DELETE 的错误响应可被缓存；并发建码/删码 500。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 83. 会话清理

test('v2.1.91 退出登录 / 改密 / 关闭 2FA：会话、提权与系统初始化 Cookie 一起清', () => {
  const logout = codeOnly(read('src/app/api/auth/logout/route.ts'));
  assert.match(logout, /import \{[^}]*clearElevatedCookie[^}]*clearSystemInitCookie[^}]*\} from '@\/lib\/auth';/, 'logout 引入两个清理函数');
  const clear = logout.slice(logout.indexOf('async function responseWithClearedCookies'), logout.indexOf('export async function POST'));
  assert.match(clear, /await clearSessionCookie\(response\);[\s\S]*await clearElevatedCookie\(response\);[\s\S]*await clearSystemInitCookie\(response\);/, '三处 Cookie 一起清');

  for (const [file, fn] of [['src/app/api/auth/password/route.ts', '改密'], ['src/app/api/auth/2fa/route.ts', '关闭 2FA']] as const) {
    const code = codeOnly(read(file));
    assert.match(code, /import \{[^}]*clearElevatedCookie[^}]*clearSystemInitCookie[^}]*\} from '@\/lib\/auth';/, `${fn} 引入清理函数`);
    assert.match(code, /await clearSessionCookie\(response\);\s*\n\s*await clearElevatedCookie\(response\);\s*\n\s*await clearSystemInitCookie\(response\);/, `${fn} 会话失效时同步清提权与初始化授权`);
  }

  // 与超管安全中心的规范一致
  const security = codeOnly(read('src/app/api/superadmin/security/route.ts'));
  assert.match(security, /await clearSessionCookie\(response\);[\s\S]{0,120}await clearElevatedCookie\(response\);/, '超管分支同样规范');
});

// ================================================================ 84. 内联图片缓存

test('v2.1.91 PDF 导出：同一图片地址只拉一次，只计一次体积', () => {
  const code = codeOnly(read('src/lib/export-html-images.ts'));
  const inline = code.slice(code.indexOf('export async function inlineSameOriginUploadImages'));
  assert.match(inline, /const cache = new Map<string, \{ dataUrl: string; byteLength: number \}>\(\);/, '按 URL 建缓存');
  assert.match(inline, /const cached = cache\.get\(url\.href\);\s*\n\s*if \(cached\) \{\s*\n\s*replacements\.set\(image, cached\.dataUrl\);\s*\n\s*continue;\s*\n\s*\}/, '命中缓存直接复用');
  const fetchIndex = inline.indexOf('const result = await fetchAuthorizedUploadImageDataUrl(url, origin, fetcher);');
  const cacheSet = inline.indexOf('cache.set(url.href, { dataUrl: result.dataUrl, byteLength: result.byteLength });');
  const addBytes = inline.indexOf('totalBytes += result.byteLength;');
  assert.ok(fetchIndex > 0 && cacheSet > fetchIndex && addBytes > cacheSet, '仅在未命中时拉取并计入总量');
});

// ================================================================ 85 / 86. 移动端进货单

test('v2.1.91 移动端进货单：打印权限对齐 export/pdf，单价走 Amount 且脱敏不显示假金额', () => {
  const purchases = codeOnly(read('mobile/app/src/pages/Purchases.tsx'));
  assert.match(purchases, /const canExportPdf = can\('sales\.pdf'\) \|\| can\('sales\.print'\) \|\| can\('purchases\.view'\);/, '打印权限与服务端放行清单对齐');
  // v2.1.93：DocumentActions 多了敏感字段门控 props，断言改成「必须邻接传递 canPrint/canPdf」而不是整行字面匹配
  assert.match(purchases, /<DocumentActions order=\{printable\} kind="PURCHASE_ORDER" canPrint=\{canExportPdf\} canPdf=\{canExportPdf\}[\s\S]{0,300}?\/>/, '显式传 canPrint / canPdf');
  assert.doesNotMatch(purchases, /canPdf=\{can\('sales\.pdf'\)\}/, '不再只认 sales.pdf');
  assert.doesNotMatch(purchases, /¥\{money\(item\.unitPrice\)\}/, '单价不再直接拼 ¥');
  assert.match(purchases, /item\.unitPrice !== undefined && item\.unitPrice !== null[\s\S]{0,80}<Amount value=\{item\.unitPrice\} hide=\{hideAmounts\} \/>/, '单价缺失不渲染');
  assert.match(purchases, /item\.amount !== undefined && item\.amount !== null \? <Amount value=\{item\.amount\} hide=\{hideAmounts\} \/> : '—'/, '金额缺失显示破折号');

  const detail = codeOnly(read('mobile/app/src/pages/SalesDetail.tsx'));
  assert.doesNotMatch(detail, /¥\{money\(item\.unitPrice\)\}/, '销售详情单价同样不直接拼 ¥');
  assert.match(detail, /item\.unitPrice !== undefined && item\.unitPrice !== null[\s\S]{0,80}<Amount value=\{item\.unitPrice\} hide=\{hideAmounts\} \/>/, '单价缺失不渲染');
  assert.match(detail, /item\.amount !== undefined && item\.amount !== null \? <Amount value=\{item\.amount\} hide=\{hideAmounts\} \/> : '—'/, '金额缺失显示破折号');
});

// ================================================================ 87. 邀请码接口

test('v2.1.91 超管邀请码：所有写接口返回 no-store，P2002/P2025 归一成 409/404', () => {
  const code = codeOnly(read('src/app/api/superadmin/invites/route.ts'));
  assert.match(code, /function noStoreJson\(body: unknown, status = 200\) \{\s*\n\s*return NextResponse\.json\(body, \{ status, headers: \{ 'Cache-Control': 'no-store' \} \}\);/, '统一 no-store 响应');
  const writes = code.slice(code.indexOf('export async function POST'));
  const jsonReturns = writes.match(/return NextResponse\.json\(/g) || [];
  assert.equal(jsonReturns.length, 0, 'POST/PATCH/DELETE 不再直接返回未禁缓存的 JSON');
  assert.ok((writes.match(/return noStoreJson\(/g) || []).length >= 12, '全部返回分支都走 noStoreJson');
  assert.match(writes, /if \(error instanceof Prisma\.PrismaClientKnownRequestError && error\.code === 'P2002'\) \{\s*\n\s*return noStoreJson\(\{ error: '该邀请码已存在' \}, 409\);/, '并发建码 409');
  assert.match(writes, /if \(error instanceof Prisma\.PrismaClientKnownRequestError && error\.code === 'P2025'\) \{\s*\n\s*return noStoreJson\(\{ error: '邀请码不存在' \}, 404\);/, '并发删码 404');
  assert.match(code, /import \{ Prisma \} from '@\/generated\/prisma\/client';/, '引入 Prisma 错误类型');
});
