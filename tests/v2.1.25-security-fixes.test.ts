import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeCspCssValue, sanitizeCspStyleSheet } from '../src/lib/csp-style-sheet';
import { sanitizePdfStyleSheet } from '../src/lib/pdf-sanitize';
import { customerSoftDeleteBlockReason, validateCustomerPatchBody } from '../src/lib/customer-patch';
import { isBootstrapContention } from '../src/lib/superadmin-bootstrap';
import { evaluateAccess, sharedProxyBucketWarning } from '../src/lib/access-guard';
import { assertProductionJwtSecret, isConfiguredJwtSecret, jwtSecretProblem } from '../src/lib/jwt-secret-config';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

// ---------------------------------------------------------------- N8
test('N8: CSS sanitizer rejects image-set / -webkit-image-set / cross-fade / element and other resource functions', () => {
  const blocked = [
    'image-set("/app/uploads/jh_t_tenb/123e4567-e89b-12d3-a456-426614174000.png" 1x)',
    '-webkit-image-set("/etc/passwd" 1x)',
    'cross-fade("/a.png", "/b.png", 50%)',
    '-webkit-cross-fade("/a.png", "/b.png", 50%)',
    'element(#secret)',
    '-moz-element(#secret)',
    'image("/a.png")',
    'paint(worklet)',
    'linear-gradient(red, blue), image-set("/x.png" 1x)',
    'IMAGE-SET("/x.png" 1X)',
  ];
  for (const value of blocked) {
    assert.equal(sanitizeCspCssValue('background-image', value), null, value);
    assert.throws(() => sanitizePdfStyleSheet(`.jh-pdf-1{background-image:${value}!important}`), value);
  }
  assert.equal(sanitizeCspCssValue('cursor', 'image-set("/x.png" 1x), auto'), null);
  assert.equal(sanitizeCspCssValue('background-image', '"/app/uploads/x.png"'), null, 'quoted strings are not images we allow');
  // 仍允许正常值：渐变、none、带引号的字体名
  assert.equal(sanitizeCspCssValue('background-image', 'linear-gradient(rgb(0, 0, 0) 0%, rgb(255, 255, 255) 100%)'), 'linear-gradient(rgb(0, 0, 0) 0%, rgb(255, 255, 255) 100%)');
  assert.equal(sanitizeCspCssValue('background-image', 'radial-gradient(#cbd5e1 1px, transparent 1px)'), 'radial-gradient(#cbd5e1 1px, transparent 1px)');
  assert.equal(sanitizeCspCssValue('background-image', 'none'), 'none');
  assert.equal(sanitizeCspCssValue('font-family', '"Noto Sans CJK SC", sans-serif'), '"Noto Sans CJK SC", sans-serif');
  assert.equal(sanitizeCspCssValue('cursor', 'pointer'), 'pointer');
  assert.equal(sanitizeCspStyleSheet('.jh-csp-0000000000000000{background-image:image-set("/x.png" 1x)!important}'), '');
});

// ---------------------------------------------------------------- N3 / N11
test('N11: PATCH body type validation rejects string/number booleans and malformed fields with an error', () => {
  for (const body of [{ isActive: 'false' }, { isActive: 0 }, { isEnabled: 'false' }, { isEnabled: 1 }, { isEnabled: null }, { creditLimit: '100' }, { creditLimit: Number.NaN }, { name: 5 }, { phone: { x: 1 } }, null, [], 'x']) {
    const result = validateCustomerPatchBody(body);
    assert.equal(result.ok, false, JSON.stringify(body));
  }
  for (const body of [{}, { isActive: false }, { isEnabled: true }, { name: '客户', phone: null, creditLimit: 0 }, { phone: 13800000000 }, { upsertPrice: true, productId: 'p', customPrice: 1 }]) {
    assert.deepEqual(validateCustomerPatchBody(body), { ok: true }, JSON.stringify(body));
  }
});

test('N3: soft-delete (isActive:false) applies the same business checks as DELETE', () => {
  assert.match(String(customerSoftDeleteBlockReason({ isDefaultWalkIn: true, isDefaultWholesale: false, debtBalance: 0 })), /默认/);
  assert.match(String(customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: true, debtBalance: 0 })), /默认/);
  assert.equal(customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: false, debtBalance: 500 }), '该客户尚有未结清欠款 ¥500.00，请先核销结清后再删除');
  // v2.1.85：负数欠款（客户预付/多付）文案改为「账面欠款为 ¥-0.50（预付/多付余额）」，不再说「尚有欠款 -0.50」
  assert.match(String(customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: false, debtBalance: -0.5 })), /账面欠款为 ¥-0\.50（预付\/多付余额）/);
  assert.equal(customerSoftDeleteBlockReason({ isDefaultWalkIn: false, isDefaultWholesale: false, debtBalance: { toString: () => '0' } }), null);
});

test('N3: customer & product PATCH require the delete permission to change the soft-delete flag', () => {
  const customer = read('src/app/api/customers/[id]/route.ts');
  const patch = customer.slice(customer.indexOf('export async function PATCH'), customer.indexOf('export async function DELETE'));
  const del = customer.slice(customer.indexOf('export async function DELETE'));
  assert.match(patch, /validateCustomerPatchBody\(body\)/);
  assert.ok(patch.indexOf('validateCustomerPatchBody(body)') < patch.indexOf('body.upsertPrice'), 'type validation happens first');
  assert.match(patch, /requirePermission\(auth\.user, 'customers\.delete'\)/);
  // v2.1.85：判定改成事务内持锁重读后做（PATCH 与 DELETE 都不再用事务外的 existing 快照）
  assert.match(patch, /await lockCustomers\(tx, \[id\]\);\s*const locked = await tx\.customer\.findUnique\(\{ where: \{ id \} \}\);\s*if \(!locked\)[\s\S]{0,200}customerSoftDeleteBlockReason\(locked\)/);
  assert.match(patch, /softDeleteChange === 'delete' \? 'CUSTOMER_DELETE' : 'CUSTOMER_UPDATE'/);
  assert.doesNotMatch(patch, /if \(typeof body\.isActive === 'boolean'\) data\.isActive = body\.isActive;/);
  assert.match(del, /customerSoftDeleteBlockReason\(locked\)/);
  // 停用 / 启用（isEnabled）保持原语义：只需 customers.edit，默认客户不能停用
  assert.match(patch, /requirePermission\(auth\.user, 'customers\.edit'\)/);
  assert.match(patch, /if \(!body\.isEnabled && \(existing\.isDefaultWalkIn \|\| existing\.isDefaultWholesale\)\)/);

  const product = read('src/app/api/products/[id]/route.ts');
  const productPatch = product.slice(product.indexOf('export async function PATCH'), product.indexOf('export async function DELETE'));
  assert.match(productPatch, /isActive 必须是布尔值 true 或 false/);
  assert.match(productPatch, /requirePermission\(auth\.user, 'products\.delete'\)/);
  assert.match(productPatch, /if \(softDeleteChange === 'delete'\) updateData\.barcode = null;/);
  // v2.1.93：状态切换必须先过权限并落地为明确意图，不再直接写 body.isActive
  assert.match(productPatch, /softDeleteChange = body\.isActive \? 'restore' : 'delete';/);
  assert.match(productPatch, /if \(softDeleteChange\) updateData\.isActive = softDeleteChange === 'restore';/);
  assert.doesNotMatch(productPatch, /if \(typeof body\.isActive === 'boolean'\) updateData\.isActive = body\.isActive;/);
});

// ---------------------------------------------------------------- N6
test('N6: concurrent superadmin bootstrap uses a try-lock and maps contention to 409 instead of 500', () => {
  assert.equal(isBootstrapContention(new Error('BOOTSTRAP_IN_PROGRESS')), true);
  assert.equal(isBootstrapContention(Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' })), true);
  assert.equal(isBootstrapContention(new Error('BOOTSTRAP_ALREADY_DONE')), false);
  assert.equal(isBootstrapContention(Object.assign(new Error('x'), { code: 'P2002' })), false);
  const route = read('src/app/api/superadmin/setup/route.ts');
  assert.match(route, /SELECT pg_try_advisory_xact_lock\(7812345601\) AS locked/);
  assert.doesNotMatch(route, /SELECT pg_advisory_xact_lock\(7812345601\)/);
  assert.match(route, /if \(!lock\?\.locked\) throw new Error\('BOOTSTRAP_IN_PROGRESS'\)/);
  assert.match(route, /isBootstrapContention\(error\)[\s\S]*?status: 409/);
  assert.match(route, /maxWait: 10_000, timeout: 15_000/);
  // 锁之后仍在同一事务里二次计数，已初始化返回 403
  assert.ok(route.indexOf('pg_try_advisory_xact_lock') < route.indexOf('const count = await tx.platformAdmin.count()'));
});

// ---------------------------------------------------------------- N4 / N5
const WEAK_SECRETS = [
  undefined,
  '',
  'short',
  'x'.repeat(31),
  'dev-only-insecure-secret-change-me',
  'CHANGE_ME_RANDOM_HEX_64_CHARS_FOR_JWT_SIGNING_SECRET',
  'replace-me-with-a-secure-secret',
  'changemeplease0123456789abcdefghij',
  'please_change_me_jwt_secret_32chars_x',
  'a'.repeat(32),
  '1'.repeat(64),
  'ab'.repeat(20),
  'abcd1234'.repeat(5),
  '0123456789abcdefghijklmnopqrstuvwxyz',
  'my-example-jwt-key-0123456789-abcdefghij',
  'placeholder-value-for-production-1234567',
];
const STRONG_SECRETS = [
  '88453750383f55e13192b09e7fae28d971548009c58130d7719244235e458015',
  'Db7FP46ZJD6lfOka5Y4DL4WXeS3K/UEfuNo8twP3Cfw=',
  'e156b59fd67c2367b9031339970c9ac2',
  'gHv5CD_qk8PIrqbnxXK-pfB5KIY1GK2R',
];

test('N5: weak / placeholder JWT secrets are rejected; openssl-style random values are accepted', () => {
  for (const value of WEAK_SECRETS) {
    assert.equal(isConfiguredJwtSecret(value), false, String(value));
    assert.throws(() => assertProductionJwtSecret(value), /openssl rand -hex 32/);
  }
  for (const value of STRONG_SECRETS) {
    assert.equal(jwtSecretProblem(value), null, value);
  }
  let rejected = 0;
  for (let index = 0; index < 3_000; index += 1) {
    if (!isConfiguredJwtSecret(crypto.randomBytes(32).toString('hex'))) rejected += 1;
    if (!isConfiguredJwtSecret(crypto.randomBytes(32).toString('base64'))) rejected += 1;
  }
  assert.ok(rejected <= 2, `random secrets rejected: ${rejected}`);
});

test('N4/N5: entrypoint checker (plain JS) uses identical rules and exits 1 before any database step', async () => {
  const checker = await import(pathToFileURL(join(process.cwd(), 'scripts/check-jwt-secret.mjs')).href) as { jwtSecretProblem: (value: unknown) => string | null };
  for (const value of [...WEAK_SECRETS, ...STRONG_SECRETS]) {
    assert.equal(checker.jwtSecretProblem(value), jwtSecretProblem(value as string | undefined), String(value));
  }
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['scripts/check-jwt-secret.mjs'], { cwd: process.cwd(), encoding: 'utf8', env: { PATH: process.env.PATH || '', NODE_ENV: 'production', ...env } as NodeJS.ProcessEnv });
  const weak = run({ JWT_SECRET: 'please_change_me_jwt_secret_32chars_x' });
  assert.equal(weak.status, 1);
  assert.match(weak.stderr, /拒绝启动/);
  assert.match(weak.stderr, /DATA_ENCRYPTION_KEY 为空/);
  assert.doesNotMatch(weak.stderr + weak.stdout, /please_change_me_jwt_secret_32chars_x/, 'secret value never printed');
  const withDek = run({ JWT_SECRET: 'short-secret-16ch', DATA_ENCRYPTION_KEY: 'f'.repeat(64) });
  assert.equal(withDek.status, 1);
  assert.doesNotMatch(withDek.stderr, /DATA_ENCRYPTION_KEY 为空/);
  assert.equal(run({ JWT_SECRET: STRONG_SECRETS[0] }).status, 0);

  const entrypoint = read('docker-entrypoint.sh');
  const check = entrypoint.indexOf('node ./check-jwt-secret.mjs');
  assert.ok(check > 0 && check < entrypoint.indexOf('db push'), 'JWT check runs before prisma db push');
  assert.match(entrypoint, /if ! node \.\/check-jwt-secret\.mjs; then\s*exit 1\s*fi/);
  assert.match(read('Dockerfile'), /COPY scripts\/check-jwt-secret\.mjs \.\/check-jwt-secret\.mjs/);
  const instrumentation = read('src/instrumentation-node.ts');
  assert.match(instrumentation, /process\.exit\(1\)/);
  const compose = read('docker-compose.yaml');
  const app = compose.slice(compose.indexOf('  app:'), compose.indexOf('\n  db:'));
  assert.match(app, /healthcheck:\s*\n\s*test: \["CMD", "node", "-e", "fetch\('http:\/\/127\.0\.0\.1:3000\/api\/health'\)/);
});

// ---------------------------------------------------------------- MEDIUM-2
test('MEDIUM-2: forwarded headers without an authenticated proxy secret produce an operator warning', () => {
  const headers = new Headers({ 'x-jh-peer': '172.20.0.5', 'x-forwarded-for': '203.0.113.7' });
  const env = { NODE_ENV: 'production', HTTP_ALLOWED_CIDRS: '172.16.0.0/12' };
  const decision = evaluateAccess(headers, env);
  assert.equal(decision.clientIp, '172.20.0.5', 'forwarded header is still not trusted');
  assert.match(String(sharedProxyBucketWarning(headers, decision, false)), /平台设置中未配置有效的代理共享密钥[\s\S]*共用同一个限流/);
  assert.match(String(sharedProxyBucketWarning(headers, decision, true)), /请求未携带正确的 X-JH-Proxy-Secret/);
  const secret = 's'.repeat(12) + 't'.repeat(12);
  const proxied = new Headers({ 'x-jh-peer': '172.20.0.5', 'x-forwarded-for': '203.0.113.7', 'x-jh-proxy-secret': secret });
  assert.equal(sharedProxyBucketWarning(proxied, evaluateAccess(proxied, env, true), true), null);
  const direct = new Headers({ 'x-jh-peer': '192.168.1.9' });
  assert.equal(sharedProxyBucketWarning(direct, evaluateAccess(direct, env), false), null);
  assert.match(read('src/proxy.ts'), /warnSharedProxyBucket\(request\.headers, access,/);
  assert.doesNotMatch(read('docker-entrypoint.sh'), /TRUST_PROXY_HEADERS|PROXY_SHARED_SECRET/);
});

// ---------------------------------------------------------------- I5 (found during v2.1.25 real-machine verification)
test('I5: customer import skips the exported "合计" summary row but keeps a real customer named 合计 with contact info', async () => {
  const { isExportSummaryRow } = await import('../src/lib/import-summary-row');
  assert.equal(isExportSummaryRow('合计', ['', '', '', '', '']), true);
  assert.equal(isExportSummaryRow(' 合 计 ', [null, undefined, '']), true);
  assert.equal(isExportSummaryRow('合计', ['', '13800000000', '', '', '']), false);
  assert.equal(isExportSummaryRow('合计五金店', ['', '', '', '', '']), false);
  assert.equal(isExportSummaryRow('A客户', []), false);
  const route = read('src/app/api/customers/import/route.ts');
  assert.match(route, /isExportSummaryRow\(name, \[values\.contact, values\.phone, values\.address, values\.paymentTerms, values\.remark\]\)\) continue;/);
  const exporter = read('src/app/api/export/excel/route.ts');
  assert.match(exporter, /name: '合计', debtBalance/, 'exporter still writes the summary row this guard is for');
});
