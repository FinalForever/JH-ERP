import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createIpLocationResolver,
  formatGeoLiteCityRecord,
  formatIp2RegionResult,
  GEOLITE2_CITY_FILENAME,
  type GeoLiteCityRecord,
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
  assert.deepEqual(searchCalls, [{ family: 4, databasePath: path.join('/geoip', 'ip2region_v4.xdb'), ip: '1.2.3.4' }]);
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
  assert.equal(selectedPath, path.join('/geoip', 'ip2region_v6.xdb'));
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
  assert.match(auditRoute, /lookupIpLocation\(ip\)/);
  assert.match(auditRoute, /resolveIpLocation\(l\.ipAddress\)/);
  assert.match(auditView, /来源 IP[\s\S]*?l\.ipAddress[\s\S]*?l\.ipLocation/);
});

test('Compose mounts the administrator-managed GeoIP directory read-only and release tooling excludes it', () => {
  const compose = readFileSync('docker-compose.yaml', 'utf8');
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

const cityRecord = (country: [string, string, string], sub?: [string, string], city?: [string, string]): GeoLiteCityRecord => ({
  country: { iso_code: country[0], names: { en: country[1], ...(country[2] ? { 'zh-CN': country[2] } : {}) } },
  subdivisions: sub ? [{ names: { en: sub[0], ...(sub[1] ? { 'zh-CN': sub[1] } : {}) } }] : undefined,
  city: city ? { names: { en: city[0], ...(city[1] ? { 'zh-CN': city[1] } : {}) } } : undefined,
});

test('formats GeoLite2-City records with zh-CN names first and English fallback', () => {
  assert.equal(formatGeoLiteCityRecord(cityRecord(['US', 'United States', '美国'], ['New York', '纽约州'], ['Syracuse', '锡拉丘兹'])), '美国 纽约州 锡拉丘兹');
  assert.equal(formatGeoLiteCityRecord(cityRecord(['BR', 'Brazil', '巴西'], ['Pernambuco', ''], ['Recife', ''])), '巴西 伯南布哥州 Recife');
  assert.equal(formatGeoLiteCityRecord(cityRecord(['HK', 'Hong Kong', '香港'])), '中国香港');
  assert.equal(formatGeoLiteCityRecord({ registered_country: { iso_code: 'JP', names: { en: 'Japan' } } }), '日本');
  assert.equal(formatGeoLiteCityRecord(null), null);
  assert.equal(formatGeoLiteCityRecord({}), null);
});

test('prefers GeoLite2-City.mmdb when present and caches the reader', async () => {
  let readerCreations = 0;
  let searcherCalls = 0;
  const lookups: string[] = [];
  const resolve = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: () => true,
    createMmdbReader: (databasePath) => {
      readerCreations += 1;
      assert.equal(databasePath, path.join('/geoip', GEOLITE2_CITY_FILENAME));
      return { get: (ip) => { lookups.push(ip); return cityRecord(['US', 'United States', '美国'], ['California', '加利福尼亚州'], ['Mountain View', '山景城']); } };
    },
    createSearcher: () => ({ search: async () => { searcherCalls += 1; return '中国|广东省|深圳市|电信|CN'; } }),
    warn: () => undefined,
  });
  assert.equal(await resolve('8.8.8.8'), '美国 加利福尼亚州 山景城');
  assert.equal(await resolve('2606:4700:4700::1111'), '美国 加利福尼亚州 山景城');
  assert.equal(await resolve('8.8.8.8'), '美国 加利福尼亚州 山景城');
  assert.equal(readerCreations, 1);
  assert.deepEqual(lookups, ['8.8.8.8', '2606:4700:4700::1111']);
  assert.equal(searcherCalls, 0);
});

test('falls back to ip2region on GeoLite miss, country-only answers, and reader errors', async () => {
  const files = new Set([path.join('/geoip', GEOLITE2_CITY_FILENAME), path.join('/geoip', 'ip2region_v4.xdb')]);
  const miss = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: (p) => files.has(p),
    createMmdbReader: () => ({ get: () => null }),
    createSearcher: () => ({ search: async () => '中国|广东省|深圳市|电信|CN' }),
    warn: () => undefined,
  });
  assert.equal(await miss('1.2.3.4'), '中国 广东省 深圳市');

  const countryOnly = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: (p) => files.has(p),
    createMmdbReader: () => ({ get: () => cityRecord(['CN', 'China', '中国']) }),
    createSearcher: () => ({ search: async () => '中国|江苏省|南京市|电信|CN' }),
    warn: () => undefined,
  });
  assert.equal(await countryOnly('114.114.114.114'), '中国 江苏省 南京市');
  // IPv6 has no xdb here: the GeoLite country-only answer is kept.
  assert.equal(await countryOnly('240e::1'), '中国');

  const warnings: string[] = [];
  let mmdbOpens = 0;
  const broken = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: (p) => files.has(p),
    createMmdbReader: () => { mmdbOpens += 1; throw new Error('synthetic mmdb error'); },
    createSearcher: () => ({ search: async () => '中国|北京|北京市|联通|CN' }),
    warn: (message) => warnings.push(message),
  });
  assert.equal(await broken('1.2.4.8'), '中国 北京 北京市');
  assert.equal(await broken('1.2.4.9'), '中国 北京 北京市');
  assert.equal(mmdbOpens, 1);
  assert.equal(warnings.filter((m) => m.includes('synthetic mmdb error')).length, 1);
});

test('GeoLite only: works without ip2region and reports no match instead of a missing-library message', async () => {
  const only = new Set([path.join('/geoip', GEOLITE2_CITY_FILENAME)]);
  const resolve = createIpLocationResolver({
    databaseDirectory: '/geoip',
    fileExists: (p) => only.has(p),
    createMmdbReader: () => ({ get: (ip) => (ip === '9.9.9.9' ? null : cityRecord(['DE', 'Germany', '德国'], ['Hesse', '黑森州'], ['Frankfurt', '法兰克福'])) }),
    warn: () => undefined,
  });
  assert.equal(await resolve('5.6.7.8'), '德国 黑森州 法兰克福');
  assert.equal(await resolve('9.9.9.9'), '未定位（数据库无匹配）');
});

test('honours an explicit mmdbPath and survives a corrupt GeoLite file with the real reader', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jh-geoip-'));
  const corrupt = path.join(dir, GEOLITE2_CITY_FILENAME);
  writeFileSync(corrupt, 'not an mmdb file');
  const warnings: string[] = [];
  const resolve = createIpLocationResolver({ databaseDirectory: dir, warn: (m) => warnings.push(m) });
  assert.equal(await resolve('8.8.8.8'), '未定位（未配置离线 IP 库）');
  assert.ok(warnings.some((m) => m.includes(corrupt)));

  let opened = '';
  const custom = createIpLocationResolver({
    databaseDirectory: '/geoip',
    mmdbPath: '/data/custom-city.mmdb',
    fileExists: (p) => p === '/data/custom-city.mmdb',
    createMmdbReader: (p) => { opened = p; return { get: () => cityRecord(['JP', 'Japan', '日本'], ['Tokyo', '东京都'], ['Tokyo', '东京']) }; },
    warn: () => undefined,
  });
  assert.equal(await custom('133.242.0.1'), '日本 东京都 东京');
  assert.equal(opened, '/data/custom-city.mmdb');
});

test('real GeoLite2-City.mmdb (optional, set GEOLITE2_TEST_DB) resolves public IPs', { skip: !process.env.GEOLITE2_TEST_DB }, async () => {
  const resolve = createIpLocationResolver({ databaseDirectory: '/nonexistent', mmdbPath: process.env.GEOLITE2_TEST_DB, warn: () => undefined });
  assert.match(await resolve('81.2.69.142'), /^英国/);
  assert.match(await resolve('8.8.8.8'), /^美国/);
});

test('documents GeoLite2-City.mmdb placement and ships a download script', () => {
  const install = readFileSync('INSTALL.md', 'utf8');
  const env = readFileSync('.env.example', 'utf8');
  const script = readFileSync('scripts/download-geolite2.sh', 'utf8');
  assert.match(install, /GeoLite2-City\.mmdb/);
  assert.match(env, /GEOLITE2_CITY_DB/);
  assert.match(script, /P3TERX\/GeoLite\.mmdb\/releases/);
  assert.match(script, /validate-geolite2\.mjs/);
  assert.ok(script.indexOf('validate-geolite2.mjs') < script.indexOf('mv -f "$TMP"'));
  assert.match(readFileSync('docker-compose.yaml', 'utf8'), /GEOLITE2_CITY_DB/);
});
