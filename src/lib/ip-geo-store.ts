/**
 * v2.1.17 IP 归属地库：网页上传 / 删除 / 从网址下载 MMDB，查询顺序可调，热更新（无需重启）。
 *
 * 存储目录：<UPLOAD_DIR>/.system/geoip（Docker 中为 /app/uploads/.system/geoip，宿主机 ./uploads/.system/geoip）。
 * ./uploads 卷已由容器入口脚本交给应用用户，不需要用户手动 chmod；可用 GEOIP_UPLOAD_DIR 覆盖。
 * 固定内部文件名：GeoCN.mmdb、GeoLite2-City.mmdb；查询顺序配置 sources.json。
 * 上传先写入同目录临时文件，用 mmdb-lib 打开并检查 metadata.databaseType 后再 rename 覆盖（原子替换）。
 * /api/uploads/[filename] 只放行 UUID 文件名，不会对外提供该目录中的文件。
 */
import { createWriteStream, existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Reader as MmdbReader } from 'mmdb-lib';

export type IpDbKind = 'geocn' | 'geolite2-city';
export type IpSourceId = 'geocn' | 'geolite2' | 'ip2region';

export const IP_DB_MAX_BYTES = 200 * 1024 * 1024;
export const IP_DB_FILENAMES: Record<IpDbKind, string> = {
  geocn: 'GeoCN.mmdb',
  'geolite2-city': 'GeoLite2-City.mmdb',
};
export const IP_DB_LABELS: Record<IpDbKind, string> = {
  geocn: 'GeoCN（中国大陆，精确到区 + 运营商）',
  'geolite2-city': 'GeoLite2-City（全球，国家/省州/城市）',
};
export const IP_SOURCE_LABELS: Record<IpSourceId, string> = {
  geocn: 'GeoCN',
  geolite2: 'GeoLite2-City',
  ip2region: 'ip2region（内置离线库）',
};
export const DEFAULT_IP_SOURCE_ORDER: IpSourceId[] = ['geocn', 'geolite2', 'ip2region'];
/** 「从网址下载」预填地址 */
export const IP_DB_PRESET_URLS: Record<IpDbKind, string> = {
  geocn: 'https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb',
  'geolite2-city': 'https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb',
};
/** 服务器端下载只允许 GitHub 相关域名（防 SSRF），含跳转后的最终地址 */
export function isAllowedIpDbDownloadUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'github.com' || host.endsWith('.github.com') || host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com');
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

export function describeIpDbFile(filePath: string, source: IpDbInfo['source']): IpDbInfo | null {
  try {
    const buffer = readFileSync(filePath);
    const { kind, meta } = inspectMmdbBuffer(buffer);
    return {
      kind,
      label: IP_DB_LABELS[kind],
      databaseType: String(meta.databaseType || ''),
      sizeBytes: buffer.length,
      buildDate: buildDateOf(meta),
      ipVersion: typeof meta.ipVersion === 'number' ? meta.ipVersion : null,
      source,
      path: filePath,
    };
  } catch {
    return null;
  }
}

/** 兼容旧方式：GEOLITE2_CITY_DB 或 <IP2REGION_DB_DIR|./geoip>/GeoLite2-City.mmdb */
export function legacyGeoLitePath(): string {
  const databaseDirectory = process.env.IP2REGION_DB_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'geoip');
  return (process.env.GEOLITE2_CITY_DB || '').trim() || path.join(databaseDirectory, 'GeoLite2-City.mmdb');
}

export function listIpDatabases(dir = getIpDbStoreDir()): IpDbInfo[] {
  const out: IpDbInfo[] = [];
  for (const kind of Object.keys(IP_DB_FILENAMES) as IpDbKind[]) {
    const file = ipDbPath(kind, dir);
    if (existsSync(file)) {
      const info = describeIpDbFile(file, 'upload');
      if (info) out.push(info);
    }
  }
  if (!out.some((info) => info.kind === 'geolite2-city')) {
    const legacy = legacyGeoLitePath();
    if (existsSync(legacy)) {
      const info = describeIpDbFile(legacy, 'legacy');
      if (info) out.push(info);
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
    const { kind } = inspectMmdbBuffer(readFileSync(tmp));
    const target = ipDbPath(kind, dir);
    await fsp.rename(tmp, target);
    bumpIpGeoGeneration();
    const info = describeIpDbFile(target, 'upload');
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
  return value === 'geocn' || value === 'geolite2-city';
}
