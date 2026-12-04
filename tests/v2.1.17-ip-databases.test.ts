import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { cnDivisionParts } from '../src/lib/cn-divisions';
import {
  DEFAULT_IP_SOURCE_ORDER, activeIpSources, bumpIpGeoGeneration, deleteIpDatabase, detectIpDbKind, inspectMmdbBuffer,
  ipDbPath, isAllowedIpDbDownloadUrl, listIpDatabases, normalizeIpSourceConfig, readIpSourceConfig, saveIpDatabaseFromStream,
  writeIpSourceConfig, type IpSourceConfig,
} from '../src/lib/ip-geo-store';
import { createIpLocationResolver, formatGeoCnRecord } from '../src/lib/ip-location';
import { moveIpSource } from '../src/components/modules/IpDatabaseManager';

// ---- 生成极小的 MMDB 测试文件：1 个节点，左（含全部 IPv4 与 ::/1）→ 记录 A，右（8000::/1）→ 记录 B ----
type V = { t: 'str'; v: string } | { t: 'u16' | 'u32' | 'u64'; v: number } | { t: 'map'; v: Array<[string, V]> } | { t: 'arr'; v: V[] };
const str = (v: string): V => ({ t: 'str', v });
const u16 = (v: number): V => ({ t: 'u16', v });
const u32 = (v: number): V => ({ t: 'u32', v });
const u64 = (v: number): V => ({ t: 'u64', v });
const map = (v: Array<[string, V]>): V => ({ t: 'map', v });
const arr = (v: V[]): V => ({ t: 'arr', v });
function ctrl(type: number, size: number): number[] {
  assert.ok(size < 29);
  return type <= 7 ? [(type << 5) | size] : [size, type - 7];
}
function uintBytes(n: number): number[] {
  const out: number[] = [];
  let x = BigInt(n);
  while (x > 0n) { out.unshift(Number(x & 0xffn)); x >>= 8n; }
  return out;
}
function enc(v: V): number[] {
  switch (v.t) {
    case 'str': { const b = [...Buffer.from(v.v, 'utf8')]; return [...ctrl(2, b.length), ...b]; }
    case 'u16': { const b = uintBytes(v.v); return [...ctrl(5, b.length), ...b]; }
    case 'u32': { const b = uintBytes(v.v); return [...ctrl(6, b.length), ...b]; }
    case 'u64': { const b = uintBytes(v.v); return [...ctrl(9, b.length), ...b]; }
    case 'map': return [...ctrl(7, v.v.length), ...v.v.flatMap(([k, val]) => [...enc(str(k)), ...enc(val)])];
    case 'arr': return [...ctrl(11, v.v.length), ...v.v.flatMap(enc)];
  }
}
function buildMmdb(databaseType: string, left: V, right: V, buildEpoch = 1776545460): Buffer {
  const a = enc(left);
  const b = enc(right);
  const nodeCount = 1;
  const rec = (offset: number) => { const n = nodeCount + 16 + offset; return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]; };
  const tree = [...rec(0), ...rec(a.length)];
  const meta = enc(map([
    ['binary_format_major_version', u16(2)],
    ['binary_format_minor_version', u16(0)],
    ['build_epoch', u64(buildEpoch)],
    ['database_type', str(databaseType)],
    ['description', map([])],
    ['ip_version', u16(6)],
    ['languages', arr([])],
    ['node_count', u32(nodeCount)],
    ['record_size', u16(24)],
  ]));
  return Buffer.from([...tree, ...new Array(16).fill(0), ...a, ...b, 0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com'), ...meta]);
}
const geoCnFixture = () => buildMmdb('GeoCN',
  map([['division_code', u32(320102)], ['isp', str('电信')]]),
  map([['division_code', u32(0)], ['isp', str('联通')], ['type', str('宽带')]]));
const cityFixture = () => buildMmdb('GeoLite2-City',
  map([['country', map([['iso_code', str('DE')], ['names', map([['en', str('Germany')], ['zh-CN', str('德国')]])]])],
    ['subdivisions', arr([map([['names', map([['en', str('Hesse'), ], ['zh-CN', str('黑森州')]])]])])],
    ['city', map([['names', map([['en', str('Frankfurt'), ], ['zh-CN', str('法兰克福')]])]])]]),
  map([['country', map([['iso_code', str('CN')], ['names', map([['en', str('China')], ['zh-CN', str('中国')]])]])]]));

const tmp = () => mkdtempSync(path.join(tmpdir(), 'jh-ipdb-'));

test('v2.1.17 行政区划：division_code → 省 市 区（去掉直辖市重复层级）', () => {
  assert.deepEqual(cnDivisionParts(320102), ['江苏省', '南京市', '玄武区']);
  assert.deepEqual(cnDivisionParts(110112n), ['北京市', '通州区']);
  assert.deepEqual(cnDivisionParts(320000), ['江苏省']);
  assert.deepEqual(cnDivisionParts(0), []);
  assert.deepEqual(formatGeoCnRecord({ division_code: 320102n, isp: '电信' }), { location: '中国 江苏省 南京市 玄武区 电信', detailed: true });
  assert.deepEqual(formatGeoCnRecord({ division_code: 0, isp: '联通', type: '宽带' }), { location: '中国 联通', detailed: false });
  assert.equal(formatGeoCnRecord(null), null);
});

test('v2.1.17 MMDB 校验：按 databaseType 识别 GeoCN / City，拒绝其他文件', () => {
  assert.equal(detectIpDbKind('GeoCN'), 'geocn');
  assert.equal(detectIpDbKind('GeoLite2-City'), 'geolite2-city');
  assert.equal(detectIpDbKind('GeoIP2-City'), 'geolite2-city');
  assert.equal(detectIpDbKind('GeoLite2-ASN'), null);
  assert.equal(inspectMmdbBuffer(geoCnFixture()).kind, 'geocn');
  assert.equal(inspectMmdbBuffer(cityFixture()).kind, 'geolite2-city');
  assert.throws(() => inspectMmdbBuffer(Buffer.from('not an mmdb')), /不是有效的 MMDB/);
  assert.throws(() => inspectMmdbBuffer(buildMmdb('GeoLite2-ASN', map([]), map([]))), /不支持的数据库类型「GeoLite2-ASN」/);
});

test('v2.1.17 上传保存：流式写临时文件 → 校验 → 固定文件名原子替换；无效/超限文件不留残留', async () => {
  const dir = tmp();
  const info = await saveIpDatabaseFromStream(Readable.from([geoCnFixture()]), { dir });
  assert.equal(info.kind, 'geocn');
  assert.equal(info.databaseType, 'GeoCN');
  assert.equal(info.buildDate, new Date(1776545460 * 1000).toISOString());
  assert.equal(info.sizeBytes, geoCnFixture().length);
  assert.ok(existsSync(ipDbPath('geocn', dir)));
  assert.equal(path.basename(ipDbPath('geocn', dir)), 'GeoCN.mmdb');
  // Web ReadableStream（Next.js req.body）同样可用
  const web = Readable.toWeb(Readable.from([cityFixture()])) as ReadableStream<Uint8Array>;
  assert.equal((await saveIpDatabaseFromStream(web, { dir })).kind, 'geolite2-city');
  assert.equal(path.basename(ipDbPath('geolite2-city', dir)), 'GeoLite2-City.mmdb');

  await assert.rejects(saveIpDatabaseFromStream(Readable.from([Buffer.from('garbage')]), { dir }), /既不是 MMDB|不是有效的 MMDB/);
  await assert.rejects(saveIpDatabaseFromStream(Readable.from([Buffer.alloc(2048)]), { dir, maxBytes: 1024 }), /超过/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  // 无效上传不会覆盖已有的库
  assert.equal(inspectMmdbBuffer(readFileSync(ipDbPath('geocn', dir))).kind, 'geocn');
  assert.deepEqual((await listIpDatabases(dir)).map((d) => d.kind).sort(), ['geocn', 'geolite2-city']);
  assert.equal(await deleteIpDatabase('geocn', dir), true);
  assert.equal(await deleteIpDatabase('geocn', dir), false);
  assert.deepEqual((await listIpDatabases(dir)).filter((d) => d.source === 'upload').map((d) => d.kind), ['geolite2-city']);
});

test('v2.1.17 查询顺序配置：默认 GeoCN → GeoLite2 → ip2region，去重补齐，停用项跳过', async () => {
  assert.deepEqual(DEFAULT_IP_SOURCE_ORDER, ['geocn', 'geolite2', 'ip2region']);
  assert.deepEqual(normalizeIpSourceConfig(null), { order: ['geocn', 'geolite2', 'ip2region'], disabled: [] });
  assert.deepEqual(normalizeIpSourceConfig({ order: ['ip2region', 'bogus', 'ip2region'], disabled: ['geocn', 'x'] }), { order: ['ip2region', 'geocn', 'geolite2'], disabled: ['geocn'] });
  assert.deepEqual(activeIpSources({ order: ['ip2region', 'geocn', 'geolite2'], disabled: ['geocn'] }), ['ip2region', 'geolite2']);
  const dir = tmp();
  assert.deepEqual(readIpSourceConfig(dir).order, DEFAULT_IP_SOURCE_ORDER);
  await writeIpSourceConfig({ order: ['geolite2', 'geocn', 'ip2region'], disabled: ['ip2region'] }, dir);
  assert.deepEqual(readIpSourceConfig(dir), { order: ['geolite2', 'geocn', 'ip2region'], disabled: ['ip2region'] });
  assert.deepEqual(moveIpSource(['geocn', 'geolite2', 'ip2region'], 2, -1), ['geocn', 'ip2region', 'geolite2']);
  assert.deepEqual(moveIpSource(['geocn', 'geolite2', 'ip2region'], 0, -1), ['geocn', 'geolite2', 'ip2region']);
});

test('v2.1.17 解析器：真实读取上传的 GeoCN / GeoLite2，按配置顺序查询并在无记录时回退', async () => {
  const dir = tmp();
  const geoip = tmp();
  writeFileSync(ipDbPath('geocn', dir), geoCnFixture());
  writeFileSync(ipDbPath('geolite2-city', dir), cityFixture());
  let config: IpSourceConfig = normalizeIpSourceConfig(null);
  let gen = 0;
  let searches = 0;
  const resolve = createIpLocationResolver({
    databaseDirectory: geoip, storeDir: dir, getSourceConfig: () => config, generation: () => gen, warn: () => undefined,
    fileExists: (p) => existsSync(p) || p.endsWith('.xdb'),
    createSearcher: () => ({ search: async () => { searches += 1; return '中国|广东省|深圳市|电信|CN'; } }),
  });
  // IPv4 → 记录 A：GeoCN 精确到区 + ISP
  assert.equal(await resolve('114.114.114.114'), '中国 江苏省 南京市 玄武区 电信');
  // 8000::/1 → GeoCN 只有运营商（不精确）→ GeoLite2 只有国家 → ip2region 给出省市
  assert.equal(await resolve('8a00::1'), '中国 广东省 深圳市');
  assert.equal(searches, 1);

  // 调整顺序：GeoLite2 优先，并停用 GeoCN；改代号即热更新（清缓存、重开库）
  config = { order: ['geolite2', 'ip2region', 'geocn'], disabled: ['geocn'] };
  gen += 1;
  assert.equal(await resolve('114.114.114.114'), '德国 黑森州 法兰克福');
  config = { order: ['ip2region', 'geocn', 'geolite2'], disabled: [] };
  gen += 1;
  assert.equal(await resolve('114.114.114.114'), '中国 广东省 深圳市');

  // 删除 GeoCN 后（热更新）回到 GeoLite2；全部停用时报告未配置
  config = normalizeIpSourceConfig(null);
  writeFileSync(ipDbPath('geocn', dir), 'corrupt');
  gen += 1;
  assert.equal(await resolve('114.114.114.114'), '德国 黑森州 法兰克福');
  config = { order: ['geocn', 'geolite2', 'ip2region'], disabled: ['geocn', 'geolite2', 'ip2region'] };
  gen += 1;
  assert.equal(await resolve('114.114.114.114'), '未定位（未配置离线 IP 库）');
});

test('v2.1.17 默认解析器使用全局代号，bump 后重新读取配置', async () => {
  const dir = tmp();
  writeFileSync(ipDbPath('geolite2-city', dir), cityFixture());
  const resolve = createIpLocationResolver({ databaseDirectory: tmp(), storeDir: dir, warn: () => undefined });
  assert.equal(await resolve('5.6.7.8'), '德国 黑森州 法兰克福');
  await writeIpSourceConfig({ order: ['geocn', 'geolite2', 'ip2region'], disabled: ['geolite2'] }, dir);
  assert.equal(await resolve('5.6.7.8'), '未定位（未配置离线 IP 库）');
  bumpIpGeoGeneration();
});

test('v2.1.17 从网址下载只允许 GitHub https 地址；路由与设置页接线', () => {
  assert.equal(isAllowedIpDbDownloadUrl('https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb'), true);
  assert.equal(isAllowedIpDbDownloadUrl('https://objects.githubusercontent.com/x'), true);
  assert.equal(isAllowedIpDbDownloadUrl('https://release-assets.githubusercontent.com/x'), true);
  assert.equal(isAllowedIpDbDownloadUrl('http://github.com/x'), false);
  assert.equal(isAllowedIpDbDownloadUrl('https://169.254.169.254/latest'), false);
  assert.equal(isAllowedIpDbDownloadUrl('https://github.com.evil.example/x'), false);
  // v2.1.18：接口迁到超级管理台（仅平台超级管理员），账套设置页不再有该入口
  const route = readFileSync('src/app/api/superadmin/ip-databases/route.ts', 'utf8');
  assert.match(route, /requireSuperAdmin/);
  for (const action of ['IP_DB_UPLOAD', 'IP_DB_DELETE', 'IP_DB_ORDER']) assert.match(route, new RegExp(`'${action}'`));
  assert.match(route, /saveIpDatabaseFromStream\(req\.body\)/);
  assert.equal(existsSync('src/app/api/settings/ip-databases/route.ts'), false);
  const nextConfig = readFileSync('next.config.ts', 'utf8');
  assert.match(nextConfig, /proxyClientMaxBodySize: '210mb'/);
  const settings = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
  assert.doesNotMatch(settings, /IpDatabaseManager|'ipdb'/);
  const store = readFileSync('src/lib/ip-geo-store.ts', 'utf8');
  assert.match(store, /path\.join\(uploadDir, '\.system', 'geoip'\)/);
});
