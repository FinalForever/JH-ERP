import pg from 'pg';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
export const BASE = process.env.E2E_BASE || 'http://127.0.0.1:3000';
/**
 * 服务端 /api/version 的唯一来源是 package.json（见 src/lib/server-version.ts）。
 * E2E 脚本必须读同一份版本号，否则每次发版都要改断言。
 */
export function packageVersion() {
  return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
}
export function session() {
  const jar = new Map();
  async function call(method, path, body) {
    const headers = { 'content-type': 'application/json', origin: BASE };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, body: j };
  }
  return { call, jar };
}
export async function db(schema) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect(); if (schema) await c.query(`set search_path to "${schema}"`); return c;
}
export async function tenantDb(accountCode) {
  const platform = await db('public');
  let schemaName;
  try {
    const { rows } = await platform.query(
      'SELECT schema_name FROM tenants WHERE account_code = $1 AND is_active = true LIMIT 1',
      [accountCode],
    );
    schemaName = rows[0]?.schema_name;
  } finally {
    await platform.end();
  }
  if (!/^jh_t_[a-z0-9_]{3,40}$/.test(schemaName || '')) {
    throw new Error(`未找到有效的账套 schema：${accountCode}`);
  }
  return db(schemaName);
}
let checkCount = 0;
let failedCount = 0;
export function check(label, ok, extra = '') {
  checkCount++;
  if (!ok) failedCount++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} ${extra}`);
  if (!ok) process.exitCode = 1;
}
process.on('exit', () => console.log(`E2E summary: ${checkCount - failedCount}/${checkCount} passed, ${failedCount} failed`));

// ---------- v2.2.78（H1/M2）：超管首次初始化令牌、强制 2FA 与二次验证辅助 ----------
function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of String(input).replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
export function totpAt(secret, offset = 0) {
  const counter = Math.floor(Date.now() / 30000) + offset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const usedTotpSlots = new Set();

/**
 * v2.2.78（F3）：生成一个本进程尚未消费过的新鲜 6 位 TOTP，供超管登录与二次验证连续使用。
 * 服务端 verifyTotpCode 对同一 secret+code 有 95 秒防重放窗口，而允许 ±1 个 30 秒时间片；
 * 优先用当前时间片，其次 +1/-1 相邻时间片，三者都已消费时等待下一个 30 秒时间片再取。
 */
export async function nextFreshTotp(secret) {
  if (!secret) throw new Error('缺少 TOTP 密钥：请设置 E2E_SUPERADMIN_TOTP_SECRET 或使用本次超管初始化得到的密钥');
  for (;;) {
    for (const offset of [0, 1, -1]) {
      const code = totpAt(secret, offset);
      const key = `${secret}:${code}`;
      if (!usedTotpSlots.has(key)) {
        usedTotpSlots.add(key);
        return code;
      }
    }
    await sleep(30_000 - (Date.now() % 30_000) + 200);
  }
}

/**
 * 首次初始化平台超管（v2.2.78 起需一次性初始化令牌 + 强制 TOTP）：
 * - 环境变量 E2E_SUPERADMIN_SETUP_TOKEN 或 SUPERADMIN_SETUP_TOKEN 必须与服务端一致；
 * - 已初始化的库需提供 E2E_SUPERADMIN_TOTP_SECRET 才能登录/二次验证；
 * - 返回 { status, body, fresh, initialized, totpSecret }。
 */
export async function bootstrapSuperAdmin(sa, { username, name, password }) {
  const setup = await sa.call('GET', '/api/superadmin/setup');
  if (setup.body?.initialized !== false) {
    return {
      status: setup.status, body: setup.body, fresh: false, initialized: setup.body?.initialized === true,
      totpSecret: process.env.E2E_SUPERADMIN_TOTP_SECRET || null,
    };
  }
  const setupToken = process.env.E2E_SUPERADMIN_SETUP_TOKEN || process.env.SUPERADMIN_SETUP_TOKEN;
  if (!setupToken) throw new Error('首次超管初始化需要 E2E_SUPERADMIN_SETUP_TOKEN 或 SUPERADMIN_SETUP_TOKEN 环境变量');
  const init = await sa.call('POST', '/api/superadmin/setup', { action: 'init-totp', setupToken });
  const secret = init.body?.totpSetup?.secret;
  if (init.status !== 200 || !secret) throw new Error(`init-totp failed: HTTP ${init.status} ${JSON.stringify(init.body)}`);
  const created = await sa.call('POST', '/api/superadmin/setup', {
    username, name, password, setupToken, enableTotp: true, totpSecret: secret, totpCode: await nextFreshTotp(secret),
  });
  return { status: created.status, body: created.body, fresh: true, initialized: created.status === 201, totpSecret: secret };
}

/** 超管登录（已强制 2FA）：首次返回 requireTotp 时用 totpSecret 生成动态口令重试。 */
export async function superAdminLogin(sa, { username, password, totpSecret }) {
  let r = await sa.call('POST', '/api/auth/login', { loginType: 'superadmin', username, password });
  if (r.status === 200 && r.body?.requireTotp) {
    if (!totpSecret) throw new Error('超管已开启 2FA：请设置 E2E_SUPERADMIN_TOTP_SECRET 或使用本次初始化得到的密钥');
    r = await sa.call('POST', '/api/auth/login', { loginType: 'superadmin', username, password, totpCode: await nextFreshTotp(totpSecret) });
  }
  return r;
}

/** 超管高危二次验证字段（password + 未消费的新鲜 TOTP）。 */
export async function superAdminReauthFields(password, totpSecret) {
  return { password, ...(totpSecret ? { totpCode: await nextFreshTotp(totpSecret) } : {}) };
}
