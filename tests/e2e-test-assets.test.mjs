import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(path, 'utf8');
const helper = read('scripts/e2e/lib.mjs');
const purchaseInventory = read('scripts/e2e/e2e-purchase-inventory-history.mjs');
const purchaseReturn = read('scripts/e2e/e2e-purchase-return-accounting.mjs');
const multiworker = read('scripts/e2e/e2e-multiworker-device-invite.mjs');
const superadmin = read('scripts/e2e/e2e-superadmin.mjs');
const testDockerfile = read('Dockerfile.test');
const install = read('INSTALL.md');

function productCreateBodies(source) {
  const marker = ".call('POST', '/api/products',";
  const bodies = [];
  let from = 0;
  while (true) {
    const call = source.indexOf(marker, from);
    if (call < 0) return bodies;
    const start = source.indexOf('{', call + marker.length);
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let i = start; i < source.length; i += 1) {
      const char = source[i];
      const next = source[i + 1];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (char === '/' && next === '/') {
        const end = source.indexOf('\n', i + 2);
        i = end < 0 ? source.length : end;
      } else if (char === '/' && next === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end < 0 ? source.length : end + 1;
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          bodies.push(source.slice(start, i + 1));
          from = i + 1;
          break;
        }
      }
    }
    if (depth !== 0) throw new Error(`商品创建请求对象未闭合，偏移 ${call}`);
  }
}

test('E2E helper 按 account_code 从 public.tenants 解析并校验租户 schema', () => {
  assert.match(helper, /SELECT schema_name FROM tenants WHERE account_code = \$1 AND is_active = true LIMIT 1/);
  assert.match(helper, /jh_t_\[a-z0-9_\]\{3,40\}/);
  assert.match(helper, /return db\(schemaName\)/);
});

test('采购库存与采购退货 E2E 查询租户数据时使用租户 search_path', () => {
  assert.match(purchaseInventory, /tenantDb\(ACCOUNT\)/);
  assert.doesNotMatch(purchaseInventory, /db\('public'\)/);
  assert.match(purchaseReturn, /tenantDb\(ACCOUNT\)/);
  assert.doesNotMatch(purchaseReturn, /public\.(?:fund_accounts|purchase_return_debt_allocations|purchase_orders|suppliers|fund_flows|products|inventory_logs)/);
});

test('双实例 E2E 将账套表写入租户 schema，平台表与邀请码计数仍查 public', () => {
  assert.match(multiworker, /tenant\.query\('UPDATE system_settings/);
  assert.match(multiworker, /tenant\.query\('DELETE FROM device_sessions/);
  assert.match(multiworker, /tenant\.query\("SELECT count\(\*\)::int AS n FROM device_sessions/);
  assert.match(multiworker, /UPDATE public\.platform_settings/);
  assert.match(multiworker, /db\.query\("DELETE FROM public\.login_attempts/);
  assert.match(multiworker, /WHERE key LIKE 'invite-ip:%'/);
  assert.doesNotMatch(multiworker, /invite-ip:127\.0\.0\.1/);
});

test('官方单测镜像安装 bash，超管 E2E 运行说明要求服务端 30 秒轮询', () => {
  // v2.1.78：镜像同时装 curl / unzip，GeoLite 与打包权限用例在官方镜像里不再跳过
  const testImagePackages = (testDockerfile.match(/apk add --no-cache ([^\n]+)/)?.[1] ?? '').split(/\s+/);
  for (const pkg of ['bash', 'libc6-compat', 'curl', 'openssl', 'python3', 'unzip']) {
    assert.ok(testImagePackages.includes(pkg), `官方单测镜像缺少 ${pkg}`);
  }
  assert.match(readFileSync('tests/release-package-permissions.test.mjs', 'utf8'), /spawnSync\('python3'/);
  assert.match(superadmin, /服务端需设置 TENANT_BACKUP_CHECK_INTERVAL_MS=30000/);
  assert.match(install, /TENANT_BACKUP_CHECK_INTERVAL_MS=30000/);
  assert.match(install, /device_sessions/);
  assert.match(install, /登录锁定\/限流记录/);
});

test('备份取回说明保留加密文件权限并提示同时保留 .mac', () => {
  assert.match(install, /sudo cp/);
  assert.match(install, /\.mac/);
  assert.match(install, /不要.*chmod 777|切勿.*chmod 777/);
});

test('所有官方 E2E 商品创建请求都显式传入 API 必填主单位', () => {
  const files = readdirSync('scripts/e2e').filter((name) => name.endsWith('.mjs'));
  let count = 0;
  for (const file of files) {
    const source = read(`scripts/e2e/${file}`);
    const bodies = productCreateBodies(source);
    count += bodies.length;
    for (const [index, body] of bodies.entries()) {
      assert.match(body, /\bprimaryUnit\s*:\s*['"][^'"]+['"]/, `${file} 的第 ${index + 1} 个商品创建请求缺少 primaryUnit`);
    }
  }
  assert.ok(count >= 20, `应扫描到完整商品创建调用，实际为 ${count}`);
});
