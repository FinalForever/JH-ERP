import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ENCRYPTED_MODEL_FIELDS } from '../src/lib/crypto-field';
import { ENCRYPTED_MODEL_TABLES, toSnakeColumn } from '../src/lib/encryption-key-binding';
import { generateTotpSetup, verifyTotpCode } from '../src/lib/auth';

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function base32(s: string): Buffer {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of s.replace(/=+$/, '')) bits += a.indexOf(ch).toString(2).padStart(5, '0');
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totp(secret: string, offset = 0): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = crypto.createHmac('sha1', base32(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('v2.0 Prisma 7：新生成器 + prisma.config.ts，运维脚本不再依赖 @prisma/client', () => {
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /provider = "prisma-client"\s*\n\s*output\s*= "..\/src\/generated\/prisma"/);
  assert.doesNotMatch(schema, /url\s*=\s*env\("DATABASE_URL"\)/);
  assert.match(read('prisma.config.ts'), /defineConfig/);
  for (const f of ['prisma/sync-tenant-columns.mjs', 'prisma/reset-superadmin.mjs']) assert.doesNotMatch(read(f), /@prisma\/client/, f);
  assert.match(read('src/lib/prisma.ts'), /new PrismaPg\(/);
  assert.match(read('src/lib/prisma.ts'), /search_path/);
  assert.doesNotMatch(read('docker-entrypoint.sh'), /--skip-generate|pre-push-migrations/);
});

test('v2.0 加密字段的表名/列名映射与 schema.prisma 一致（替代已移除的 Prisma.dmmf）', () => {
  const schema = read('prisma/schema.prisma');
  for (const [model, fields] of Object.entries(ENCRYPTED_MODEL_FIELDS)) {
    const block: string | undefined = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1];
    assert.ok(block, `schema 中找不到 ${model}`);
    assert.match(block!, new RegExp(`@@map\\("${ENCRYPTED_MODEL_TABLES[model]}"\\)`), `${model} 表名`);
    for (const field of fields) {
      const line: string | undefined = block!.split('\n').find((l) => new RegExp(`^\\s+${field}\\s`).test(l));
      assert.ok(line, `${model}.${field} 不存在`);
      const mapped: string = line!.match(/@map\("([^"]+)"\)/)?.[1] ?? field;
      assert.equal(mapped, toSnakeColumn(field), `${model}.${field} 列名`);
    }
  }
});

test('v2.0 浏览器端会用到的公共库只引用枚举，不把 Prisma 服务端客户端打进前端', () => {
  for (const f of ['src/lib/money.ts', 'src/lib/sales-settlement.ts', 'src/lib/payment-allocation.ts', 'src/lib/security.ts', 'src/lib/order-units.ts']) {
    const src = read(f);
    assert.doesNotMatch(src.replace(/import type [^;]+;/g, ''), /from '@\/generated\/prisma\/client'/, f);
  }
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
  for (const f of walk(join(root, 'src/components'))) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /from '@\/generated\/prisma\/client'/, f);
  }
});

test('v2.0 otplib 13：新绑定可验证，旧版 10 字节密钥仍可用，错误/过期口令拒绝', async () => {
  const setup = await generateTotpSetup('alice', '测试店');
  assert.ok(setup.secret.length >= 32);
  assert.match(setup.otpauth, /^otpauth:\/\/totp\//);
  assert.equal(verifyTotpCode(totp(setup.secret), setup.secret), true);
  assert.equal(verifyTotpCode(totp(setup.secret, -1), setup.secret), true);
  assert.equal(verifyTotpCode(totp(setup.secret, -3), setup.secret), false);
  assert.equal(verifyTotpCode('abcdef', setup.secret), false);
  const legacy = 'JBSWY3DPEHPK3PXP';
  assert.equal(verifyTotpCode(totp(legacy), legacy), true);
});

test('v2.0 Tailwind 4 与 PostgreSQL 18 部署配置', () => {
  const css = read('src/app/globals.css');
  assert.match(css, /@import "tailwindcss";/);
  assert.match(css, /@config "..\/..\/tailwind.config.mjs";/);
  assert.match(read('postcss.config.js'), /@tailwindcss\/postcss/);
  const compose = read('docker-compose.yaml');
  assert.match(compose, /image: postgres:18\.7-alpine3\.24/);
  assert.match(compose, /pg18_data:\/var\/lib\/postgresql/);
  assert.match(compose, /\nvolumes:\n  pg18_data:\n/);
  assert.doesNotMatch(compose, /\.\/data\/pg18:/);
  assert.match(read('backup/Dockerfile'), /postgresql18-client/);
  assert.match(read('Dockerfile'), /prisma\.config\.ts/);
});
