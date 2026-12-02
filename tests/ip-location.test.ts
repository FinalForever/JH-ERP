import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createIpLocationResolver,
  formatIp2RegionResult,
  normalizeIpForGeoLookup,
} from '../src/lib/ip-location';

test('normalizes IPv4-mapped IPv6 and rejects malformed addresses', () => {
  assert.deepEqual(normalizeIpForGeoLookup('::ffff:8.8.8.8'), { ip: '8.8.8.8', family: 4, isPublic: true });
  assert.deepEqual(normalizeIpForGeoLookup('::ffff:0808:0808'), { ip: '8.8.8.8', family: 4, isPublic: true });
  assert.equal(normalizeIpForGeoLookup('untrusted-peer'), null);
  assert.equal(normalizeIpForGeoLookup('300.1.2.3'), null);
});

test('filters local, reserved, and documentation addresses before any database lookup', async () => {
  let searchCalls = 0;
  const resolve = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: () => true,
    createSearcher: () => ({ search: async () => { searchCalls += 1; return '中国|广东省|深圳市|电信|CN'; } }),
    warn: () => undefined,
  });
  assert.equal(await resolve('10.0.0.8'), '内网/保留 IP（无法定位）');
  assert.equal(await resolve('203.0.113.10'), '内网/保留 IP（无法定位）');
  assert.equal(await resolve('fd00::1'), '内网/保留 IP（无法定位）');
  assert.equal(searchCalls, 0);
});

test('selects the IPv4 xdb and formats city, province, and country from local results', async () => {
  const searchCalls: Array<{ family: number; databasePath: string; ip: string }> = [];
  const resolve = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: () => true,
    createSearcher: (family, databasePath) => ({
      search: async (ip) => {
        searchCalls.push({ family, databasePath, ip });
        return '中国|广东省|深圳市|电信|CN';
      },
    }),
    warn: () => undefined,
  });
  assert.equal(await resolve('1.2.3.4'), '中国 广东省 深圳市');
  assert.equal(await resolve('1.2.3.4'), '中国 广东省 深圳市');
  assert.deepEqual(searchCalls, [{ family: 4, databasePath: '/geoip/ip2region_v4.xdb', ip: '1.2.3.4' }]);
});

test('translates Brazilian region and English country/state/city names into Chinese', () => {
  assert.equal(formatIp2RegionResult('Brazil|Pernambuco|0|0|BR'), '巴西 伯南布哥州');
  assert.equal(formatIp2RegionResult('United States|California|Mountain View|ISP|US'), '美国 加利福尼亚州 山景城');
});

test('selects the IPv6 xdb for public IPv6 clients', async () => {
  let selectedPath = '';
  let searchedIp = '';
  const resolve = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: () => true,
    createSearcher: (_family, databasePath) => {
      selectedPath = databasePath;
      return { search: async (ip) => { searchedIp = ip; return 'United States|California|San Jose|ISP|US'; } };
    },
    warn: () => undefined,
  });
  assert.equal(await resolve('2606:4700:4700::1111'), '美国 加利福尼亚州 圣何塞');
  assert.equal(selectedPath, '/geoip/ip2region_v6.xdb');
  assert.equal(searchedIp, '2606:4700:4700::1111');
});

test('does not block login when the database is missing, has no match, or throws during lookup', async () => {
  const warnings: string[] = [];
  const missing = createIpLocationResolver({
    databaseDirectory: '/missing',
    fileExists: () => false,
    warn: (message) => warnings.push(message),
  });
  assert.equal(await missing('8.8.8.8'), '未定位（未配置离线 IP 库）');
  assert.equal(await missing('8.8.4.4'), '未定位（未配置离线 IP 库）');
  assert.equal(warnings.length, 1);

  const unmatched = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: () => true,
    createSearcher: () => ({ search: async () => '0|0|0|0|0' }),
    warn: () => undefined,
  });
  assert.equal(await unmatched('8.8.8.8'), '未定位（数据库无匹配）');
  assert.equal(formatIp2RegionResult('0|0|0|0|0'), null);

  const failed = createIpLocationResolver({
    databaseDirectory: '/broken',
    fileExists: () => true,
    createSearcher: () => ({ search: async () => { throw new Error('synthetic read error'); } }),
    warn: (message) => warnings.push(message),
  });
  assert.equal(await failed('8.8.8.8'), '未定位（离线 IP 数据库不可用）');
  assert.equal(await failed('8.8.4.4'), '未定位（离线 IP 数据库不可用）');
  assert.equal(warnings.filter((message) => message.includes('synthetic read error')).length, 1);
});

test('login notifications query only the server-resolved client IP and no request GeoIP headers', () => {
  const route = readFileSync('src/app/api/auth/login/route.ts', 'utf8');
  const auditRoute = readFileSync('src/app/api/audit-logs/route.ts', 'utf8');
  const auditView = readFileSync('src/components/modules/AuditLogsView.tsx', 'utf8');
  assert.match(route, /const ip = getClientIp\(req\)/);
  assert.match(route, /lookupIpLocation\(ip\)/);
  assert.match(route, /lookupIpLocation\(input\.ip\)/);
  assert.doesNotMatch(route, /x-vercel-ip-city|cf-ipcity|x-vercel-ip-country|cf-ipcountry/i);
  assert.match(auditRoute, /lookupIpLocation\(l\.ipAddress\)/);
  assert.match(auditView, /来源 IP[\s\S]*?l\.ipAddress[\s\S]*?l\.ipLocation/);
});

test('Compose mounts the administrator-managed GeoIP directory read-only and release tooling excludes it', () => {
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const ignore = readFileSync('.gitignore', 'utf8');
  const dockerIgnore = readFileSync('.dockerignore', 'utf8');
  const packager = readFileSync('scripts/package-release.py', 'utf8');
  const install = readFileSync('INSTALL.md', 'utf8');
  const currentInstall = install.slice(0, install.indexOf('## 十五、'));
  const geoipSetup = currentInstall.slice(currentInstall.indexOf('登录通知地点定位库'), currentInstall.indexOf('## 二、'));
  assert.match(compose, /IP2REGION_DB_DIR: \$\{IP2REGION_DB_DIR:-\/app\/geoip\}/);
  assert.doesNotMatch(compose, /geoip-init|busybox:1\.37\.0/);
  assert.doesNotMatch(compose, /geoip-init:/);
  assert.match(compose, /source: \.\/geoip[\s\S]*?target: \$\{IP2REGION_DB_DIR:-\/app\/geoip\}[\s\S]*?read_only: true/);
  assert.doesNotMatch(compose, /chmod\s+777/);
  assert.match(currentInstall, /chown 1001:1001[\s\S]*?chmod 750[\s\S]*?chmod 640/);
  assert.match(currentInstall, /SSH[\s\S]*?UID\/GID 1001/);
  assert.doesNotMatch(geoipSetup, /(?:^|\n)\s*(?:sudo\s+)?chmod\s+777\b/m);
  assert.doesNotMatch(currentInstall, /docker run --rm busybox|geoip-init:/);
  assert.match(ignore, /^\/geoip\/$/m);
  assert.match(dockerIgnore, /^\/geoip$/m);
  assert.match(packager, /"geoip"/);
});
