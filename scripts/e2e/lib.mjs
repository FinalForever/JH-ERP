import pg from 'pg';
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
