/**
 * v2.1.18 IP 归属地库：
 * - 由平台超级管理员（PlatformAdmin，独立登录「超级管理台」）独占管理；账套管理员（含主账套）无入口、接口 403；
 * - ip2region .xdb（IPv4 / IPv6）可上传 / 下载替换：按文件头 + 官方 searcher 试查询识别，固定文件名，热更新，
 *   未上传时仍用 ./geoip（IP2REGION_DB_DIR）内置文件兜底；
 * - 页面在接口失败时也完整显示下载区与查询顺序，错误显式提示。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  IP_DB_FILENAMES, IP_DB_KINDS, IP_DB_PRESET_URLS, bumpIpGeoGeneration, deleteIpDatabase, inspectXdbFile, ipDbPath,
  isAllowedIpDbDownloadUrl, isIpDbKind, listIpDatabases, looksLikeMmdb, saveIpDatabaseFromStream,
} from '../src/lib/ip-geo-store';
import { createIpLocationResolver } from '../src/lib/ip-location';
import {
  IP_DEFAULT_ORDER, IP_DEFAULT_URLS, IP_KIND_NAMES, IP_SOURCE_NAMES, describeHttpError, validateIpDbFile,
} from '../src/components/modules/IpDatabaseManager';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'jh-ipdb18-'));

/**
 * 生成极小但结构真实的 ip2region xdb（结构 3.0）：256B 文件头 + 256×256×8 向量索引 + 区域数据 + 1 条覆盖全部地址的段索引。
 * IPv4 段索引 14 字节（起止 IP 小端 + 数据长度 u16 + 数据指针 u32）；IPv6 段索引 38 字节（起止 IP 大端）。
 */
function buildXdb(family: 4 | 6, region: string, createdAt = 1795500917): Buffer {
  const header = Buffer.alloc(256);
  const vectorSize = 256 * 256 * 8;
  const data = Buffer.from(region, 'utf8');
  const dataPtr = 256 + vectorSize;
  const segPtr = dataPtr + data.length;
  const ipBytes = family === 4 ? 4 : 16;
  const seg = Buffer.alloc(ipBytes * 2 + 6);
  // start = 0（全 0），end = 全 FF
  seg.fill(0xff, ipBytes, ipBytes * 2);
  seg.writeUInt16LE(data.length, ipBytes * 2);
  seg.writeUInt32LE(dataPtr, ipBytes * 2 + 2);
  header.writeUInt16LE(3, 0); // structure 3.0
  header.writeUInt16LE(1, 2); // index policy
  header.writeUInt32LE(createdAt, 4);
  header.writeUInt32LE(segPtr, 8);
  header.writeUInt32LE(segPtr, 12);
  header.writeUInt16LE(family === 4 ? 4 : 6, 16);
  header.writeUInt16LE(4, 18);
  const vector = Buffer.alloc(vectorSize);
  for (let i = 0; i < 256 * 256; i++) { vector.writeUInt32LE(segPtr, i * 8); vector.writeUInt32LE(segPtr, i * 8 + 4); }
  return Buffer.concat([header, vector, data, seg]);
}

test('v2.1.18 ip2region xdb：文件头 + 试查询识别 IPv4 / IPv6，MMDB 标记检测', async () => {
  const dir = tmp();
  const v4 = path.join(dir, 'a.xdb');
  const v6 = path.join(dir, 'b.xdb');
  writeFileSync(v4, buildXdb(4, '中国|浙江省|杭州市|电信|CN'));
  writeFileSync(v6, buildXdb(6, '中国|广东省|深圳市|移动|CN'));
  assert.deepEqual(await inspectXdbFile(v4), { kind: 'ip2region-v4', createdAt: new Date(1795500917 * 1000).toISOString() });
  assert.equal((await inspectXdbFile(v6)).kind, 'ip2region-v6');
  const junk = path.join(dir, 'c.xdb');
  writeFileSync(junk, Buffer.alloc(600_000));
  await assert.rejects(inspectXdbFile(junk), /文件头不匹配/);
  const truncated = path.join(dir, 'd.xdb');
  writeFileSync(truncated, buildXdb(4, '中国|x|y|z|CN').subarray(0, 300_000));
  await assert.rejects(inspectXdbFile(truncated), /损坏或不完整/);
  assert.equal(looksLikeMmdb(buildXdb(4, 'x|y')), false);
  assert.equal(looksLikeMmdb(Buffer.concat([Buffer.alloc(100), Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com'), Buffer.alloc(50)])), true);
});

test('v2.1.18 上传 .xdb：固定文件名 ip2region_v4.xdb / ip2region_v6.xdb，列表显示大小与生成日期；删除后回落内置 ./geoip', async () => {
  const dir = tmp();
  const legacy = tmp();
  const prev = process.env.IP2REGION_DB_DIR;
  process.env.IP2REGION_DB_DIR = legacy;
  try {
    writeFileSync(path.join(legacy, 'ip2region_v4.xdb'), buildXdb(4, '中国|内置|内置|内置|CN', 1700000000));
    let list = await listIpDatabases(dir);
    assert.deepEqual(list.map((d) => [d.kind, d.source]), [['ip2region-v4', 'legacy']]);

    const info = await saveIpDatabaseFromStream(Readable.from([buildXdb(4, '中国|浙江省|杭州市|电信|CN')]), { dir });
    assert.equal(info.kind, 'ip2region-v4');
    assert.equal(path.basename(ipDbPath('ip2region-v4', dir)), 'ip2region_v4.xdb');
    assert.equal(info.buildDate, new Date(1795500917 * 1000).toISOString());
    const web = Readable.toWeb(Readable.from([buildXdb(6, '中国|广东省|深圳市|移动|CN')])) as ReadableStream<Uint8Array>;
    assert.equal((await saveIpDatabaseFromStream(web, { dir })).kind, 'ip2region-v6');
    list = await listIpDatabases(dir);
    assert.deepEqual(list.map((d) => [d.kind, d.source]), [['ip2region-v4', 'upload'], ['ip2region-v6', 'upload']]);
    assert.ok(list.every((d) => d.sizeBytes > 500_000 && d.buildDate));

    await assert.rejects(saveIpDatabaseFromStream(Readable.from([Buffer.alloc(700_000, 7)]), { dir }), /既不是 MMDB/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);

    assert.equal(await deleteIpDatabase('ip2region-v4', dir), true);
    list = await listIpDatabases(dir);
    assert.deepEqual(list.map((d) => [d.kind, d.source]), [['ip2region-v4', 'legacy'], ['ip2region-v6', 'upload']]);
  } finally {
    if (prev === undefined) delete process.env.IP2REGION_DB_DIR; else process.env.IP2REGION_DB_DIR = prev;
  }
});

test('v2.1.18 解析器：上传的 xdb 优先于 ./geoip 内置，热更新后切换，真实 searcher 查询 IPv4 / IPv6', async () => {
  const store = tmp();
  const builtin = tmp();
  writeFileSync(path.join(builtin, 'ip2region_v4.xdb'), buildXdb(4, '中国|内置省|内置市|电信|CN'));
  let gen = 0;
  const resolve = createIpLocationResolver({
    databaseDirectory: builtin, storeDir: store, generation: () => gen, warn: () => undefined,
    getSourceConfig: () => ({ order: ['ip2region', 'geocn', 'geolite2'], disabled: [] }),
  });
  assert.equal(await resolve('114.114.114.114'), '中国 内置省 内置市');
  writeFileSync(ipDbPath('ip2region-v4', store), buildXdb(4, '中国|浙江省|杭州市|电信|CN'));
  writeFileSync(ipDbPath('ip2region-v6', store), buildXdb(6, '中国|广东省|深圳市|移动|CN'));
  gen += 1;
  assert.equal(await resolve('8.8.8.8'), '中国 浙江省 杭州市');
  assert.equal(await resolve('240e:3b7::1'), '中国 广东省 深圳市');
  bumpIpGeoGeneration();
});

test('v2.1.18 下载地址与种类：GeoCN / GeoLite2-City / ip2region v4/v6 预填 GitHub 地址', () => {
  assert.deepEqual(IP_DB_KINDS, ['geocn', 'geolite2-city', 'ip2region-v4', 'ip2region-v6']);
  assert.equal(IP_DB_FILENAMES['ip2region-v6'], 'ip2region_v6.xdb');
  assert.equal(IP_DB_PRESET_URLS.geocn, 'https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb');
  assert.equal(IP_DB_PRESET_URLS['ip2region-v4'], 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb');
  assert.equal(IP_DB_PRESET_URLS['ip2region-v6'], 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb');
  for (const url of Object.values(IP_DB_PRESET_URLS)) assert.equal(isAllowedIpDbDownloadUrl(url), true);
  // 页面自带同一组默认值（接口不可用时也能显示）
  assert.deepEqual(IP_DEFAULT_URLS, IP_DB_PRESET_URLS);
  assert.equal(isIpDbKind('ip2region-v4'), true);
  assert.equal(isIpDbKind('ip2region'), false);
});

test('v2.1.18 页面纯逻辑：显示名、文件校验（.mmdb/.xdb）、错误提示（413 / 403 / 断开）', () => {
  assert.deepEqual(IP_DEFAULT_ORDER.map((id) => IP_SOURCE_NAMES[id]), ['GeoCN', 'GeoLite2-City', 'ip2region']);
  assert.equal(IP_KIND_NAMES['geolite2-city'], 'GeoLite2-City');
  assert.equal(validateIpDbFile({ name: 'GeoCN.mmdb', size: 9_000_000 }), null);
  assert.equal(validateIpDbFile({ name: 'ip2region_v4.xdb', size: 11_000_000 }), null);
  assert.match(validateIpDbFile({ name: 'a.zip', size: 10 }) || '', /\.mmdb/);
  assert.match(validateIpDbFile({ name: 'a.xdb', size: 300 * 1024 * 1024 }) || '', /上限/);
  assert.equal(describeHttpError(400, JSON.stringify({ error: 'IP 库未更新：xx' })), 'IP 库未更新：xx');
  assert.match(describeHttpError(413, '<html>413 Request Entity Too Large</html>'), /client_max_body_size/);
  assert.match(describeHttpError(403, ''), /超级管理员/);
  assert.match(describeHttpError(0, ''), /网络中断/);
});

test('v2.1.18 权限与接线：仅超级管理台可见；账套设置无入口；proxy 允许超管访问该接口', () => {
  const route = readFileSync('src/app/api/superadmin/ip-databases/route.ts', 'utf8');
  assert.match(route, /requireSuperAdmin\(\)/);
  assert.doesNotMatch(route, /requireAdmin\(\)/);
  const ws = readFileSync('src/components/SuperAdminWorkspace.tsx', 'utf8');
  assert.match(ws, /tab === 'ipdb' && <IpDatabaseManager \/>/);
  assert.match(ws, /<span>IP 归属地库<\/span>/);
  const settings = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
  assert.doesNotMatch(settings, /IP 归属地库/);
  const proxy = readFileSync('src/proxy.ts', 'utf8');
  assert.match(proxy, /pathname\.startsWith\('\/api\/superadmin\/'\)/);
  const ui = readFileSync('src/components/modules/IpDatabaseManager.tsx', 'utf8');
  assert.match(ui, /accept="\.mmdb,\.xdb"/);
  assert.match(ui, /'\/api\/superadmin\/ip-databases'/);
  assert.match(ui, /xhr\.upload\.onprogress/);
  assert.match(ui, /<progress /);
  assert.ok(existsSync('src/app/api/superadmin/ip-databases/route.ts'));
});
