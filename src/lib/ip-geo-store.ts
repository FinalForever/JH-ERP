/**
 * v2.1.17 IP 归属地库：网页上传 / 删除 / 从网址下载 MMDB，查询顺序可调，热更新（无需重启）。
 * v2.1.18：改由「平台超级管理员」（超级管理台）独占管理；新增 ip2region .xdb（IPv4 / IPv6）上传/下载替换，
 * 按文件头 + 试查询识别，固定文件名 ip2region_v4.xdb / ip2region_v6.xdb；未上传时仍用 ./geoip 目录里的 xdb。
 *
 * 存储目录：<UPLOAD_DIR>/.system/geoip（Docker 中为 /app/uploads/.system/geoip，宿主机 ./uploads/.system/geoip）。
 * ./uploads 卷已由容器入口脚本交给应用用户，不需要用户手动 chmod；可用 GEOIP_UPLOAD_DIR 覆盖。
 * 固定内部文件名：GeoCN.mmdb、GeoLite2-City.mmdb；查询顺序配置 sources.json。
 * 上传先写入同目录临时文件，用 mmdb-lib 打开并检查 metadata.databaseType 后再 rename 覆盖（原子替换）。
 * /api/uploads/[filename] 只放行 UUID 文件名，不会对外提供该目录中的文件。
 */
import { createWriteStream, existsSync, promises as fsp, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Reader as MmdbReader } from 'mmdb-lib';
import { loadHeaderFromFile, newWithFileOnly, versionFromHeader } from 'ip2region.js';

export type IpDbKind = 'geocn' | 'geolite2-city' | 'ip2region-v4' | 'ip2region-v6';
export const IP_DB_KINDS: IpDbKind[] = ['geocn', 'geolite2-city', 'ip2region-v4', 'ip2region-v6'];
export type IpSourceId = 'geocn' | 'geolite2' | 'ip2region';

export const IP_DB_MAX_BYTES = 200 * 1024 * 1024;
export const IP_DB_FILENAMES: Record<IpDbKind, string> = {
  geocn: 'GeoCN.mmdb',
  'geolite2-city': 'GeoLite2-City.mmdb',
  'ip2region-v4': 'ip2region_v4.xdb',
  'ip2region-v6': 'ip2region_v6.xdb',
};
/** 显示名（短） */
export const IP_DB_NAMES: Record<IpDbKind, string> = {
  geocn: 'GeoCN',
  'geolite2-city': 'GeoLite2-City',
  'ip2region-v4': 'ip2region（IPv4）',
  'ip2region-v6': 'ip2region（IPv6）',
};
export const IP_DB_LABELS: Record<IpDbKind, string> = {
  geocn: 'GeoCN（中国大陆，精确到区 + 运营商）',
  'geolite2-city': 'GeoLite2-City（全球，国家/省州/城市）',
  'ip2region-v4': 'ip2region IPv4（国内省市 + 运营商）',
  'ip2region-v6': 'ip2region IPv6（国内省市 + 运营商）',
};
export const IP_SOURCE_LABELS: Record<IpSourceId, string> = {
  geocn: 'GeoCN',
  geolite2: 'GeoLite2-City',
  ip2region: 'ip2region',
};
export const DEFAULT_IP_SOURCE_ORDER: IpSourceId[] = ['geocn', 'geolite2', 'ip2region'];
/** 「从网址下载」预填地址 */
export const IP_DB_PRESET_URLS: Record<IpDbKind, string> = {
  geocn: 'https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb',
  'geolite2-city': 'https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb',
  // lionsoul2014/ip2region 官方仓库 data 目录（2026-12 核实：ip2region_v4.xdb ≈ 11MB，ip2region_v6.xdb ≈ 36MB）
  'ip2region-v4': 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb',
  'ip2region-v6': 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb',
};
/** 服务器端下载只允许 GitHub 相关域名（防 SSRF），含跳转后的最终地址 */
export function isAllowedIpDbDownloadUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'github.com' || host.endsWith('.github.com') || host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com');
}

export class IpDbDownloadPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IpDbDownloadPolicyError';
  }
}

/** 每跳都先校验目标主机，再以 manual 模式请求，避免 fetch 自动跟随到不受信任地址。 */
export async function fetchAllowedIpDbDownload(
  initialUrl: string,
  options: { signal?: AbortSignal; fetcher?: typeof fetch; maxRedirects?: number } = {},
): Promise<Response> {
  const fetcher = options.fetcher || fetch;
  const maxRedirects = options.maxRedirects ?? 5;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10) {
    throw new RangeError('IP 库下载重定向上限必须为 0–10');
  }

  let current = initialUrl;
  let redirectsFollowed = 0;
  const visited = new Set<string>();
  while (true) {
    if (!isAllowedIpDbDownloadUrl(current)) {
      throw new IpDbDownloadPolicyError('下载地址跳转到了不允许的域名');
    }
    const normalizedUrl = new URL(current).href;
    if (visited.has(normalizedUrl)) throw new IpDbDownloadPolicyError('下载地址出现循环跳转');
    visited.add(normalizedUrl);

    const response = await fetcher(normalizedUrl, {
      redirect: 'manual',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      const finalUrl = response.url || normalizedUrl;
      if (!isAllowedIpDbDownloadUrl(finalUrl)) {
        await response.body?.cancel().catch(() => {});
        throw new IpDbDownloadPolicyError('下载地址跳转到了不允许的域名');
      }
      return response;
    }

    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location) throw new IpDbDownloadPolicyError('下载地址返回了不完整的重定向');
    if (redirectsFollowed >= maxRedirects) throw new IpDbDownloadPolicyError('下载地址重定向次数超过上限');
    let nextUrl: string;
    try {
      nextUrl = new URL(location, normalizedUrl).href;
    } catch {
      throw new IpDbDownloadPolicyError('下载地址返回了无效的重定向');
    }
    if (!isAllowedIpDbDownloadUrl(nextUrl)) throw new IpDbDownloadPolicyError('下载地址跳转到了不允许的域名');
    current = nextUrl;
    redirectsFollowed++;
  }
}

/** 上传文件名只写入审计摘要；无法解码时保留原值，且去掉控制字符。 */
export function decodeIpDatabaseUploadFilename(raw: string | null): string {
  if (!raw) return '';
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* 保留原值，文件名不参与落盘路径 */ }
  return decoded.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

export interface IpSourceConfig {
  order: IpSourceId[];
  disabled: IpSourceId[];
}

const SOURCE_IDS: IpSourceId[] = ['geocn', 'geolite2', 'ip2region'];

/** 规范化查询顺序：去重、去未知项、补齐缺失项（追加到末尾）；disabled 只保留已知项。 */
export function normalizeIpSourceConfig(raw: unknown): IpSourceConfig {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const order: IpSourceId[] = [];
  for (const id of Array.isArray(rec.order) ? rec.order : []) {
    if (SOURCE_IDS.includes(id as IpSourceId) && !order.includes(id as IpSourceId)) order.push(id as IpSourceId);
  }
  for (const id of DEFAULT_IP_SOURCE_ORDER) if (!order.includes(id)) order.push(id);
  const disabled = [...new Set((Array.isArray(rec.disabled) ? rec.disabled : []).filter((id): id is IpSourceId => SOURCE_IDS.includes(id as IpSourceId)))];
  return { order, disabled };
}

/** 按配置得到实际查询顺序（去掉停用项） */
export function activeIpSources(config: IpSourceConfig): IpSourceId[] {
  return config.order.filter((id) => !config.disabled.includes(id));
}

export function getIpDbStoreDir(): string {
  const override = (process.env.GEOIP_UPLOAD_DIR || '').trim();
  if (override) return override;
  const uploadDir = process.env.UPLOAD_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'uploads');
  return path.join(uploadDir, '.system', 'geoip');
}

export function ipDbPath(kind: IpDbKind, dir = getIpDbStoreDir()): string {
  return path.join(dir, IP_DB_FILENAMES[kind]);
}

const CONFIG_FILENAME = 'sources.json';

// ---- 热更新：进程内全局代号，上传/删除/改顺序后 +1，解析器发现代号变化即丢弃已打开的库与缓存 ----
const GEN_KEY = Symbol.for('jh-erp.ipGeoGeneration');
type GenHolder = { [GEN_KEY]?: number };
export function ipGeoGeneration(): number {
  return (globalThis as GenHolder)[GEN_KEY] || 0;
}
export function bumpIpGeoGeneration(): number {
  const next = ipGeoGeneration() + 1;
  (globalThis as GenHolder)[GEN_KEY] = next;
  return next;
}

export function readIpSourceConfig(dir = getIpDbStoreDir()): IpSourceConfig {
  try {
    return normalizeIpSourceConfig(JSON.parse(readFileSync(path.join(dir, CONFIG_FILENAME), 'utf8')));
  } catch {
    return normalizeIpSourceConfig(null);
  }
}

export async function writeIpSourceConfig(config: IpSourceConfig, dir = getIpDbStoreDir()): Promise<IpSourceConfig> {
  const normalized = normalizeIpSourceConfig(config);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${CONFIG_FILENAME}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(normalized, null, 2));
  await fsp.rename(tmp, path.join(dir, CONFIG_FILENAME));
  bumpIpGeoGeneration();
  return normalized;
}

/** 由 metadata.databaseType 判断库类型：GeoCN → geocn；*City*（GeoLite2-City / GeoIP2-City / DBIP-City-Lite）→ geolite2-city */
export function detectIpDbKind(databaseType: unknown): IpDbKind | null {
  const type = String(databaseType || '').trim();
  if (/^geocn/i.test(type)) return 'geocn';
  if (/city/i.test(type)) return 'geolite2-city';
  return null;
}

export interface IpDbInfo {
  kind: IpDbKind;
  label: string;
  databaseType: string;
  sizeBytes: number;
  buildDate: string | null;
  ipVersion: number | null;
  source: 'upload' | 'legacy';
  path: string;
}

type MmdbMetaLike = { databaseType?: unknown; buildEpoch?: unknown; ipVersion?: unknown };

function buildDateOf(meta: MmdbMetaLike): string | null {
  const epoch = meta.buildEpoch;
  const date = epoch instanceof Date ? epoch : typeof epoch === 'number' ? new Date(epoch * 1000) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** 打开并校验 MMDB；失败抛出中文错误。返回类型与元数据。 */
export function inspectMmdbBuffer(buffer: Buffer): { kind: IpDbKind; meta: MmdbMetaLike } {
  let reader: MmdbReader<import('mmdb-lib').CityResponse>;
  try {
    reader = new MmdbReader<import('mmdb-lib').CityResponse>(buffer);
  } catch {
    throw new Error('文件不是有效的 MMDB 数据库（无法读取元数据），请确认下载完整且是 .mmdb 文件');
  }
  const meta = reader.metadata as unknown as MmdbMetaLike;
  const kind = detectIpDbKind(meta.databaseType);
  if (!kind) {
    throw new Error(`不支持的数据库类型「${String(meta.databaseType || '未知')}」：仅支持 GeoCN 与 GeoLite2-City / GeoIP2-City`);
  }
  try {
    reader.get('1.1.1.1');
  } catch {
    throw new Error('MMDB 文件已损坏：试查询失败');
  }
  return { kind, meta };
}

/** MaxMind DB 文件末尾 128KB 内有元数据标记 \xAB\xCD\xEFMaxMind.com */
const MMDB_MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')]);
export function looksLikeMmdb(buffer: Buffer): boolean {
  return buffer.subarray(Math.max(0, buffer.length - 128 * 1024)).lastIndexOf(MMDB_MARKER) >= 0;
}

/**
 * 用 ip2region 官方 searcher 校验 .xdb：文件头结构版本（2.0 仅 IPv4 / 3.0 带 ipVersion）+ 试查询。
 * 返回 ip2region-v4 / ip2region-v6 与文件头里的生成时间；失败抛出中文错误。
 */
export async function inspectXdbFile(filePath: string): Promise<{ kind: IpDbKind; createdAt: string | null }> {
  let version: ReturnType<typeof versionFromHeader> = null;
  let createdAt: string | null = null;
  try {
    const header = loadHeaderFromFile(filePath);
    version = versionFromHeader(header);
    if (header.createdAt > 0) {
      const date = new Date(header.createdAt * 1000);
      if (Number.isFinite(date.getTime()) && date.getFullYear() >= 2015) createdAt = date.toISOString();
    }
  } catch {
    version = null;
  }
  if (!version) throw new Error('文件既不是 MMDB，也不是有效的 ip2region .xdb 数据库（文件头不匹配）');
  const kind: IpDbKind = version.id === 6 ? 'ip2region-v6' : 'ip2region-v4';
  const probe = kind === 'ip2region-v6' ? '240e:3b7::1' : '114.114.114.114';
  try {
    const searcher = newWithFileOnly(version, filePath);
    try {
      const region = await searcher.search(probe);
      if (typeof region !== 'string' || !region.includes('|')) throw new Error('bad region');
    } finally {
      try { searcher.close(); } catch { /* ignore */ }
    }
  } catch {
    throw new Error('ip2region .xdb 文件已损坏或不完整：试查询失败');
  }
  return { kind, createdAt };
}

const MMDB_DESCRIBE_CACHE_MAX = 16;
const mmdbDescribeCache = new Map<string, IpDbInfo>();

export async function describeIpDbFile(filePath: string, source: IpDbInfo['source']): Promise<IpDbInfo | null> {
  if (/\.xdb$/i.test(filePath)) {
    try {
      const { kind, createdAt } = await inspectXdbFile(filePath);
      const stat = statSync(filePath);
      return {
        kind, label: IP_DB_LABELS[kind], databaseType: kind === 'ip2region-v6' ? 'ip2region xdb (IPv6)' : 'ip2region xdb (IPv4)',
        sizeBytes: stat.size, buildDate: createdAt || stat.mtime.toISOString(), ipVersion: kind === 'ip2region-v6' ? 6 : 4, source, path: filePath,
      };
    } catch {
      return null;
    }
  }
  try {
    const st = statSync(filePath);
    const cacheKey = `${filePath}|${st.size}|${st.mtimeMs}|${source}`;
    const cached = mmdbDescribeCache.get(cacheKey);
    if (cached) return { ...cached };
    const buffer = readFileSync(filePath);
    const { kind, meta } = inspectMmdbBuffer(buffer);
    const info: IpDbInfo = {
      kind,
      label: IP_DB_LABELS[kind],
      databaseType: String(meta.databaseType || ''),
      sizeBytes: buffer.length,
      buildDate: buildDateOf(meta),
      ipVersion: typeof meta.ipVersion === 'number' ? meta.ipVersion : null,
      source,
      path: filePath,
    };
    if (mmdbDescribeCache.size >= MMDB_DESCRIBE_CACHE_MAX) {
      const oldestKey = mmdbDescribeCache.keys().next().value;
      if (oldestKey !== undefined) mmdbDescribeCache.delete(oldestKey);
    }
    mmdbDescribeCache.set(cacheKey, info);
    return { ...info };
  } catch {
    return null;
  }
}

/** 兼容旧方式：GEOLITE2_CITY_DB 或 <IP2REGION_DB_DIR|./geoip>/GeoLite2-City.mmdb */
export function legacyGeoLitePath(): string {
  const databaseDirectory = process.env.IP2REGION_DB_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'geoip');
  return (process.env.GEOLITE2_CITY_DB || '').trim() || path.join(databaseDirectory, 'GeoLite2-City.mmdb');
}

/** 旧方式 / 内置兜底的 ip2region 目录（IP2REGION_DB_DIR 或 ./geoip） */
export function legacyIp2RegionPath(family: 4 | 6): string {
  const databaseDirectory = process.env.IP2REGION_DB_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'geoip');
  return path.join(databaseDirectory, `ip2region_v${family}.xdb`);
}

export async function listIpDatabases(dir = getIpDbStoreDir()): Promise<IpDbInfo[]> {
  const out: IpDbInfo[] = [];
  for (const kind of IP_DB_KINDS) {
    const file = ipDbPath(kind, dir);
    if (existsSync(file)) {
      const info = await describeIpDbFile(file, 'upload');
      if (info && info.kind === kind) { out.push(info); continue; }
    }
    const legacy = kind === 'geolite2-city' ? legacyGeoLitePath()
      : kind === 'ip2region-v4' ? legacyIp2RegionPath(4)
        : kind === 'ip2region-v6' ? legacyIp2RegionPath(6) : '';
    if (legacy && existsSync(legacy)) {
      const info = await describeIpDbFile(legacy, 'legacy');
      if (info && info.kind === kind) out.push(info);
    }
  }
  return out;
}

/**
 * 把上传/下载的数据流写入临时文件（超过上限立即中止），校验后原子替换为固定文件名。
 * 返回保存后的库信息；任何失败都会删除临时文件并抛出中文错误。
 */
export async function saveIpDatabaseFromStream(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  options: { dir?: string; maxBytes?: number } = {}
): Promise<IpDbInfo> {
  const dir = options.dir || getIpDbStoreDir();
  const maxBytes = options.maxBytes ?? IP_DB_MAX_BYTES;
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  let received = 0;
  try {
    const source = typeof (body as ReadableStream).getReader === 'function'
      ? Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
      : (body as NodeJS.ReadableStream);
    const limiter = async function* (chunks: AsyncIterable<Buffer | Uint8Array>) {
      for await (const chunk of chunks) {
        received += chunk.length;
        if (received > maxBytes) throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
        yield chunk;
      }
    };
    await pipeline(Readable.from(limiter(source as AsyncIterable<Buffer>)), createWriteStream(tmp));
    if (received === 0) throw new Error('没有收到文件内容');
    const buffer = readFileSync(tmp);
    let kind: IpDbKind;
    if (looksLikeMmdb(buffer)) {
      kind = inspectMmdbBuffer(buffer).kind;
    } else {
      kind = (await inspectXdbFile(tmp)).kind;
    }
    const target = ipDbPath(kind, dir);
    await fsp.rename(tmp, target);
    bumpIpGeoGeneration();
    const info = await describeIpDbFile(target, 'upload');
    if (!info) throw new Error('保存后无法读取数据库');
    return info;
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error instanceof Error ? error : new Error('保存失败');
  }
}

export async function deleteIpDatabase(kind: IpDbKind, dir = getIpDbStoreDir()): Promise<boolean> {
  const file = ipDbPath(kind, dir);
  if (!existsSync(file)) return false;
  await fsp.rm(file, { force: true });
  bumpIpGeoGeneration();
  return true;
}

export function isIpDbKind(value: unknown): value is IpDbKind {
  return IP_DB_KINDS.includes(value as IpDbKind);
}
