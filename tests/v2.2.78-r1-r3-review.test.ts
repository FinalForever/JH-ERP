// v2.2.78 复审收口 R-1 / R-2 / R-3 回归单测（2026-12-31，版本号仍 2.2.78）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sumMoney } from '../src/lib/money';
import { generateTotpSetup, generateTotpSetupForSecret } from '../src/lib/auth';
import { decodeTotpSetupTicket, encodeTotpSetupTicket } from '../src/lib/totp-setup-ticket';

const read = (p: string) => readFileSync(p, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ---------------------------------------------------------------- R-1

test('R-1 三处多规格父库存汇总统一使用 sumMoney（十进制定点累加）', () => {
  const cases: Array<{ file: string; expected: RegExp }> = [
    { file: 'src/app/api/inventory/route.ts', expected: /const parentStockQty = sumMoney\(variants\.map\(\(variant\) => variant\.stockQty\)\);/ },
    { file: 'src/app/api/purchases/route.ts', expected: /const totalStock = sumMoney\(aggregate\.map\(\(v\) => v\.stockQty\)\);/ },
    { file: 'src/app/api/sales/route.ts', expected: /currentQty = sumMoney\(variants\.map\(\(v\) => v\.stockQty\)\);/ },
  ];
  for (const { file, expected } of cases) {
    const source = codeOnly(read(file));
    assert.match(source, /import \{[^}]*\bsumMoney\b[^}]*\} from '@\/lib\/money';/, `${file} 必须从 @/lib/money 引入 sumMoney`);
    assert.match(source, expected, `${file} 多规格父库存汇总必须用 sumMoney`);
    assert.doesNotMatch(source, /round2\(\s*(variants|aggregate)\.reduce\(/, `${file} 不得残留 round2(reduce) 浮点累加`);
  }

  // 行为断言：0.1 + 0.2 无尾差；大数值（> 2^53 分）不丢精度
  assert.equal(sumMoney([0.1, 0.2]), 0.3);
  assert.equal(sumMoney([9007199254.74, 9999999999.99]), 19007199254.73);
  assert.equal(sumMoney(['-1.25', 2.5, 0]), 1.25);
});

// ---------------------------------------------------------------- R-2

test('R-2 Windows tar 测试可移植性：以 basename + cwd 调用 tar -tzf', () => {
  const src = read('tests/v2.1.62-backup-retry.integration.test.mjs');
  assert.match(
    src,
    /spawnSync\('tar', \['-tzf', path\.basename\(decryptedTar\)\], \{ cwd: path\.dirname\(decryptedTar\), encoding: 'utf8' \}\)/,
  );
  assert.doesNotMatch(src, /spawnSync\('tar', \['-tzf', decryptedTar\]/, '不得再向 tar 传带盘符的绝对路径（Windows 下会被当成远程主机）');
});

// ---------------------------------------------------------------- R-3

test('R-3 2FA GET 复用有效同身份票据的 secret，过期/缺失/身份不符才重新生成', async () => {
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const now = 1_700_000_000_000;
  const identity = { kind: 'tenant' as const, userId: 'u1', scopeKey: 'jh_t_a_123456' };
  const sealed = encodeTotpSetupTicket({ ...identity, secret }, now);

  // 同身份有效未过期票据：解码返回同一 secret → GET 复用该 secret，不重新生成/不覆盖票据
  const reused = decodeTotpSetupTicket(sealed, identity, now + 60_000);
  assert.equal(reused?.secret, secret);
  const qr = await generateTotpSetupForSecret('alice', '测试店', reused!.secret);
  assert.equal(qr.secret, secret, '复用票据时 secret 必须保持不变');
  const qrAgain = await generateTotpSetupForSecret('alice', '测试店', secret);
  assert.equal(qrAgain.otpauth, qr.otpauth, '同一 secret 生成的 otpauth 必须一致');
  assert.match(qr.otpauth, /^otpauth:\/\/totp\//);
  assert.match(qr.qrCodeDataUrl, /^data:image\/png;base64,/);

  // 过期 / 身份不符 / 缺失：解码为 null → 调用方生成新 secret 并写入新票据
  assert.equal(decodeTotpSetupTicket(sealed, identity, now + 10 * 60 * 1000), null, '过期票据必须失效');
  assert.equal(decodeTotpSetupTicket(sealed, { ...identity, userId: 'u2' }, now + 1), null, '跨用户票据不得复用');
  assert.equal(decodeTotpSetupTicket(sealed, { ...identity, scopeKey: 'jh_t_b_654321' }, now + 1), null, '跨账套票据不得复用');
  assert.equal(decodeTotpSetupTicket(null, identity, now + 1), null, '缺失票据不得复用');
  const fresh = await generateTotpSetup('alice', '测试店');
  assert.notEqual(fresh.secret, secret, '重新生成必须给出新的 secret');
  assert.equal((await generateTotpSetupForSecret('alice', '测试店', fresh.secret)).otpauth, fresh.otpauth, 'generateTotpSetup 仍按同一构造逻辑');

  // 源码守卫：两条路由 GET 先读票据；有有效票据走 generateTotpSetupForSecret，仅无票据分支才写新票据
  const tenantGet = codeOnly(read('src/app/api/auth/2fa/route.ts')).split('export async function POST')[0];
  assert.match(
    tenantGet,
    /const existingTicket = await readTotpSetupTicketCookie\('tenant', auth\.user\.userId, auth\.user\.tenantSchema\);/,
  );
  assert.ok(
    tenantGet.indexOf('readTotpSetupTicketCookie(') < tenantGet.indexOf('generateTotpSetup('),
    '必须先读取已有票据，再决定是否生成新 secret',
  );
  assert.match(
    tenantGet,
    /if \(existingTicket\) \{\s*setup = await generateTotpSetupForSecret\(user\.username, shopName, existingTicket\.secret\);\s*\} else \{\s*setup = await generateTotpSetup\(user\.username, shopName\);\s*await setTotpSetupTicketCookie\(\{ kind: 'tenant', userId: auth\.user\.userId, scopeKey: auth\.user\.tenantSchema, secret: setup\.secret \}\);\s*\}/,
  );

  const saGet = codeOnly(read('src/app/api/superadmin/security/route.ts')).split('export async function PATCH')[0];
  assert.match(
    saGet,
    /const existingTicket = await readTotpSetupTicketCookie\('superadmin', sa\.id, sa\.id\);/,
  );
  assert.ok(
    saGet.indexOf('readTotpSetupTicketCookie(') < saGet.indexOf('generateTotpSetup('),
    '必须先读取已有票据，再决定是否生成新 secret',
  );
  assert.match(
    saGet,
    /const setup = existingTicket\s*\?\s*await generateTotpSetupForSecret\(sa\.username, issuer, existingTicket\.secret\)\s*:\s*await generateTotpSetup\(sa\.username, issuer\);/,
  );
  assert.match(
    saGet,
    /if \(!existingTicket\) \{\s*await setTotpSetupTicketCookie\(\{ kind: 'superadmin', userId: sa\.id, scopeKey: sa\.id, secret: setup\.secret \}\);\s*\}/,
  );
});
