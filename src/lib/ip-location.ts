import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import {
  IPv4,
  IPv6,
  loadHeaderFromFile,
  newWithFileOnly,
  versionFromHeader,
  type Searcher,
} from 'ip2region.js';
import { Reader as MmdbReader, type CityResponse } from 'mmdb-lib';
import { ipInCidrs, normalizeIp, parseCidrList } from './access-guard';
import { cnDivisionParts } from './cn-divisions';
import {
  activeIpSources, getIpDbStoreDir, ipDbPath, ipGeoGeneration, normalizeIpSourceConfig, readIpSourceConfig,
  type IpSourceConfig, type IpSourceId,
} from './ip-geo-store';

type IpFamily = 4 | 6;
type SearcherLike = { search: (ip: string) => string | Promise<string>; close?: () => void };
type SearcherFactory = (family: IpFamily, databasePath: string) => SearcherLike;
/** Subset of a MaxMind GeoLite2-City / GeoIP2-City record used for display. */
type MmdbNames = Partial<Record<string, string>>;
export type GeoLiteCityRecord = {
  country?: { iso_code?: string; names?: MmdbNames };
  registered_country?: { iso_code?: string; names?: MmdbNames };
  subdivisions?: Array<{ iso_code?: string; names?: MmdbNames }>;
  city?: { names?: MmdbNames };
};
type MmdbReaderLike = { get: (ip: string) => GeoLiteCityRecord | null };
type MmdbReaderFactory = (databasePath: string) => MmdbReaderLike | Promise<MmdbReaderLike>;
type IpLocationResolverOptions = {
  databaseDirectory?: string;
  /** Full path of GeoLite2-City.mmdb; defaults to GEOLITE2_CITY_DB or <databaseDirectory>/GeoLite2-City.mmdb. */
  mmdbPath?: string;
  fileExists?: (databasePath: string) => boolean;
  createSearcher?: SearcherFactory;
  createMmdbReader?: MmdbReaderFactory;
  /** v2.1.17：网页上传库目录；null 表示不使用（测试） */
  storeDir?: string | null;
  createGeoCnReader?: (databasePath: string) => GeoCnReaderLike | Promise<GeoCnReaderLike>;
  getSourceConfig?: () => IpSourceConfig;
  generation?: () => number;
  warn?: (message: string) => void;
};

export const GEOLITE2_CITY_FILENAME = 'GeoLite2-City.mmdb';
const COUNTRY_NAME_ALIASES: Record<string, string> = {
  'united states': '美国', 'united states of america': '美国', usa: '美国', 'u.s.a.': '美国',
  brazil: '巴西', brasil: '巴西', 'united kingdom': '英国', 'great britain': '英国',
  canada: '加拿大', mexico: '墨西哥', germany: '德国', deutschland: '德国', france: '法国',
  japan: '日本', 'south korea': '韩国', 'korea, republic of': '韩国', singapore: '新加坡',
  australia: '澳大利亚', india: '印度', russia: '俄罗斯', 'russian federation': '俄罗斯',
  netherlands: '荷兰', spain: '西班牙', italy: '意大利', portugal: '葡萄牙',
  switzerland: '瑞士', sweden: '瑞典', norway: '挪威', denmark: '丹麦', finland: '芬兰',
  ireland: '爱尔兰', newzealand: '新西兰', 'new zealand': '新西兰', 'hong kong': '中国香港',
  taiwan: '中国台湾', '中国': '中国', '中国大陆': '中国', '中国香港': '中国香港', '中国台湾': '中国台湾',
};
const PLACE_NAME_ALIASES: Record<string, string> = {
  alabama: '阿拉巴马州', alaska: '阿拉斯加州', arizona: '亚利桑那州', arkansas: '阿肯色州',
  california: '加利福尼亚州', colorado: '科罗拉多州', connecticut: '康涅狄格州', delaware: '特拉华州',
  'district of columbia': '哥伦比亚特区', florida: '佛罗里达州', georgia: '佐治亚州', hawaii: '夏威夷州',
  idaho: '爱达荷州', illinois: '伊利诺伊州', indiana: '印第安纳州', iowa: '艾奥瓦州',
  kansas: '堪萨斯州', kentucky: '肯塔基州', louisiana: '路易斯安那州', maine: '缅因州',
  maryland: '马里兰州', massachusetts: '马萨诸塞州', michigan: '密歇根州', minnesota: '明尼苏达州',
  mississippi: '密西西比州', missouri: '密苏里州', montana: '蒙大拿州', nebraska: '内布拉斯加州',
  nevada: '内华达州', 'new hampshire': '新罕布什尔州', 'new jersey': '新泽西州', 'new mexico': '新墨西哥州',
  'new york': '纽约州', 'north carolina': '北卡罗来纳州', 'north dakota': '北达科他州', ohio: '俄亥俄州',
  oklahoma: '俄克拉何马州', oregon: '俄勒冈州', pennsylvania: '宾夕法尼亚州', 'rhode island': '罗得岛州',
  'south carolina': '南卡罗来纳州', 'south dakota': '南达科他州', tennessee: '田纳西州', texas: '得克萨斯州',
  utah: '犹他州', vermont: '佛蒙特州', virginia: '弗吉尼亚州', washington: '华盛顿州',
  'west virginia': '西弗吉尼亚州', wisconsin: '威斯康星州', wyoming: '怀俄明州',
  pernambuco: '伯南布哥州', 'distrito federal': '联邦区', 'sao paulo': '圣保罗州', 'são paulo': '圣保罗州',
  'rio de janeiro': '里约热内卢州', 'minas gerais': '米纳斯吉拉斯州', parana: '巴拉那州', 'paraná': '巴拉那州',
  bahia: '巴伊亚州', ceara: '塞阿拉州', 'ceará': '塞阿拉州', amazonas: '亚马孙州', para: '帕拉州', 'pará': '帕拉州',
  ontario: '安大略省', quebec: '魁北克省', 'québec': '魁北克省', 'british columbia': '不列颠哥伦比亚省',
  alberta: '艾伯塔省', manitoba: '马尼托巴省', saskatchewan: '萨斯喀彻温省',
  'san jose': '圣何塞', 'mountain view': '山景城', 'los angeles': '洛杉矶', 'new york city': '纽约',
  'san francisco': '旧金山', seattle: '西雅图', chicago: '芝加哥', houston: '休斯敦', austin: '奥斯汀',
  dallas: '达拉斯', miami: '迈阿密', boston: '波士顿', london: '伦敦', paris: '巴黎', tokyo: '东京',
  sydney: '悉尼', toronto: '多伦多', vancouver: '温哥华',
};
const REGION_DISPLAY_NAMES = new Intl.DisplayNames(['zh-CN'], { type: 'region' });

function translatePlaceName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\u3400-\u9fff]/u.test(trimmed)) return trimmed;
  return PLACE_NAME_ALIASES[trimmed.toLowerCase()] || trimmed;
}

function translateCountryName(value: string, countryCode: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\u3400-\u9fff]/u.test(trimmed)) return trimmed;
  const alias = COUNTRY_NAME_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  const code = countryCode.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) {
    try {
      const localized = REGION_DISPLAY_NAMES.of(code);
      if (localized && localized !== code) return localized;
    } catch {
      // Keep the source name when the runtime cannot localize an unknown region code.
    }
  }
  return trimmed;
}

const NON_PUBLIC_IP_RANGES = parseCidrList([
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', '::1/128', '::ffff:0:0/96', '100::/64', '2001:2::/48', '2001:10::/28',
  '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8',
].join(','));

function normalizeMappedIpv6(ip: string): string {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (dotted && isIP(dotted[1]) === 4) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex) return ip;
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
}

/** Normalize the server-verified address, including IPv4-mapped IPv6, before querying the database. */
export function normalizeIpForGeoLookup(raw: string): { ip: string; family: IpFamily; isPublic: boolean } | null {
  let ip = normalizeIp(raw);
  if (!ip) return null;
  ip = normalizeMappedIpv6(ip);
  const familyValue = isIP(ip);
  if (familyValue !== 4 && familyValue !== 6) return null;
  return {
    ip,
    family: familyValue,
    isPublic: !ipInCidrs(ip, NON_PUBLIC_IP_RANGES),
  };
}

/** ip2region returns country|province|city|ISP|country-code; show the most useful location parts only. */
export function formatIp2RegionResult(region: string): string | null {
  const parts = region.split('|');
  if (parts.length < 3) return null;
  const isPlaceholder = (value: string) => /^(?:0|unknown|n\/a|内网ip|局域网|保留地址|reserved|-)$/i.test(value.trim());
  const country = translateCountryName(parts[0], parts[4] || '');
  const locationParts = [country, translatePlaceName(parts[1]), translatePlaceName(parts[2])]
    .filter((value) => value && !isPlaceholder(value));
  const uniqueParts = [...new Set(locationParts)];
  return uniqueParts.length ? uniqueParts.join(' ') : null;
}

function pickName(names: MmdbNames | undefined): string {
  if (!names) return '';
  return (names['zh-CN'] || names.en || '').trim();
}

/** GeoLite2-City record → "国家 省/州 城市", preferring zh-CN names and falling back to English (translated where known). */
export function formatGeoLiteCityRecord(record: GeoLiteCityRecord | null | undefined): string | null {
  if (!record || typeof record !== 'object') return null;
  const countrySource = record.country?.names ? record.country : record.registered_country;
  const countryCode = countrySource?.iso_code || '';
  const countryName = pickName(countrySource?.names);
  const translatedCountry = countryName ? translateCountryName(countryName, countryCode) : '';
  // Keep the same naming as the ip2region output (中国香港/中国台湾/中国澳门).
  const country = ({ 香港: '中国香港', 台湾: '中国台湾', 澳门: '中国澳门' } as Record<string, string>)[translatedCountry] || translatedCountry;
  const subdivision = translatePlaceName(pickName(record.subdivisions?.[0]?.names));
  const city = translatePlaceName(pickName(record.city?.names));
  const parts = [...new Set([country, subdivision, city].filter(Boolean))];
  return parts.length ? parts.join(' ') : null;
}

async function defaultCreateMmdbReader(databasePath: string): Promise<MmdbReaderLike> {
  const reader = new MmdbReader<CityResponse>(await readFile(databasePath));
  const type = String(reader.metadata?.databaseType || '');
  if (!/city|country/i.test(type)) throw new Error(`不是 City/Country 类型的 MMDB（${type || '未知类型'}）`);
  return { get: (ip) => reader.get(ip) as unknown as GeoLiteCityRecord | null };
}

function defaultCreateSearcher(family: IpFamily, databasePath: string): Searcher {
  const expectedVersion = family === 4 ? IPv4 : IPv6;
  const header = loadHeaderFromFile(databasePath);
  const actualVersion = versionFromHeader(header);
  if (!actualVersion || actualVersion.id !== expectedVersion.id) {
    throw new Error(`数据库版本与 IPv${family} 不匹配`);
  }
  return newWithFileOnly(expectedVersion, databasePath);
}

/** GeoCN.mmdb record (https://github.com/ljxi/GeoCN): { division_code: 320102, isp: '电信', type?: '宽带' } */
export type GeoCnRecord = { division_code?: number | bigint | string; isp?: string; type?: string };
type GeoCnReaderLike = { get: (ip: string) => GeoCnRecord | null };

/** GeoCN 记录 → { location: "中国 江苏省 南京市 玄武区 电信", detailed }；division_code 为 0 时只有「中国 + 运营商」（不算精确）。 */
export function formatGeoCnRecord(record: GeoCnRecord | null | undefined): { location: string; detailed: boolean } | null {
  if (!record || typeof record !== 'object') return null;
  const parts = cnDivisionParts(record.division_code ?? null);
  const isp = typeof record.isp === 'string' ? record.isp.trim() : '';
  if (!parts.length && !isp && record.division_code === undefined) return null;
  return { location: ['中国', ...parts, isp].filter(Boolean).join(' '), detailed: parts.length > 0 };
}

async function defaultCreateGeoCnReader(databasePath: string): Promise<GeoCnReaderLike> {
  const reader = new MmdbReader<CityResponse>(await readFile(databasePath));
  const type = String(reader.metadata?.databaseType || '');
  if (!/^geocn/i.test(type)) throw new Error(`不是 GeoCN 数据库（${type || '未知类型'}）`);
  return { get: (ip) => reader.get(ip) as unknown as GeoCnRecord | null };
}

type SourceResult = { status: 'missing' | 'error' | 'nomatch' | 'hit'; location?: string; detailed?: boolean };

/**
 * Creates a local-only resolver. v2.1.17: sources are walked in the configured order
 * (default GeoCN → GeoLite2-City → ip2region; adjustable by the platform super admin in 超级管理台 → IP 归属地库), skipping
 * missing/disabled databases and falling through on a miss. A coarse answer (country only)
 * is kept while later sources are tried for a more detailed one.
 * Uploaded databases live in <UPLOAD_DIR>/.system/geoip; GEOLITE2_CITY_DB / ./geoip remain a fallback.
 * Readers are opened lazily and dropped when the store generation changes (upload/delete/reorder → hot reload).
 * Failure to find/read a database never throws to callers and never blocks authentication.
 */
export function createIpLocationResolver(options: IpLocationResolverOptions = {}): (ip: string) => Promise<string> {
  const databaseDirectory = options.databaseDirectory || process.env.IP2REGION_DB_DIR || path.join(process.cwd(), 'geoip');
  const legacyMmdbPath = options.mmdbPath
    || (options.databaseDirectory ? '' : (process.env.GEOLITE2_CITY_DB || '').trim())
    || path.join(databaseDirectory, GEOLITE2_CITY_FILENAME);
  // 测试传入 databaseDirectory 时默认不读网页上传目录，避免受本机文件影响
  const storeDir = options.storeDir !== undefined ? options.storeDir : (options.databaseDirectory ? null : getIpDbStoreDir());
  const geoCnPath = storeDir ? ipDbPath('geocn', storeDir) : '';
  const uploadedGeoLitePath = storeDir ? ipDbPath('geolite2-city', storeDir) : '';
  const fileExists = options.fileExists || existsSync;
  const createSearcher = options.createSearcher || defaultCreateSearcher;
  const createMmdbReader = options.createMmdbReader || defaultCreateMmdbReader;
  const createGeoCnReader = options.createGeoCnReader || defaultCreateGeoCnReader;
  const getConfig = options.getSourceConfig || (() => (storeDir ? readIpSourceConfig(storeDir) : normalizeIpSourceConfig(null)));
  const generation = options.generation || ipGeoGeneration;
  const warn = options.warn || ((message: string) => console.warn(`[GEOIP] ${message}`));
  const xdbSearchers = new Map<string, SearcherLike>();
  const mmdbReaders = new Map<string, MmdbReaderLike | GeoCnReaderLike>();
  const mmdbPending = new Map<string, Promise<MmdbReaderLike | GeoCnReaderLike | null>>();
  const brokenPaths = new Set<string>();
  const unavailablePaths = new Set<string>();
  const warned = new Set<string>();
  const locationCache = new Map<string, string>();
  let seenGeneration = generation();
  let config = getConfig();
  const rememberLocation = (ip: string, location: string): string => {
    if (locationCache.size >= 2048) locationCache.delete(locationCache.keys().next().value as string);
    locationCache.set(ip, location);
    return location;
  };

  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(message);
  };

  const refreshIfChanged = () => {
    const current = generation();
    if (current === seenGeneration) return;
    seenGeneration = current;
    for (const searcher of xdbSearchers.values()) { try { searcher.close?.(); } catch { /* ignore */ } }
    xdbSearchers.clear();
    mmdbReaders.clear();
    mmdbPending.clear();
    brokenPaths.clear();
    unavailablePaths.clear();
    warned.clear();
    locationCache.clear();
    config = getConfig();
  };

  async function openReader<T extends MmdbReaderLike | GeoCnReaderLike>(
    file: string,
    open: (file: string) => T | Promise<T>,
    label: string,
  ): Promise<T | null> {
    if (brokenPaths.has(file)) return null;
    const existing = mmdbReaders.get(file);
    if (existing) return existing as T;
    const inflight = mmdbPending.get(file);
    if (inflight) return (await inflight) as T | null;
    const gen = seenGeneration;
    const task: Promise<MmdbReaderLike | GeoCnReaderLike | null> = Promise.resolve()
      .then(() => open(file))
      .then((reader) => {
        if (seenGeneration === gen && generation() === gen) mmdbReaders.set(file, reader);
        return reader;
      })
      .catch((error) => {
        if (seenGeneration === gen && generation() === gen) brokenPaths.add(file);
        const reason = error instanceof Error ? error.message : '未知错误';
        warnOnce(`mmdb:${file}`, `无法读取 ${label} 数据库 ${file}：${reason}；改用下一个来源。`);
        return null;
      })
      .finally(() => {
        if (mmdbPending.get(file) === task) mmdbPending.delete(file);
      });
    mmdbPending.set(file, task);
    return (await task) as T | null;
  }

  async function lookupSource(source: IpSourceId, ip: string, family: IpFamily): Promise<SourceResult> {
    if (source === 'geocn') {
      if (!geoCnPath || !fileExists(geoCnPath)) return { status: 'missing' };
      const reader = await openReader(geoCnPath, createGeoCnReader, 'GeoCN');
      if (!reader) return { status: 'missing' };
      try {
        const formatted = formatGeoCnRecord(reader.get(ip));
        return formatted ? { status: 'hit', ...formatted } : { status: 'nomatch' };
      } catch {
        return { status: 'nomatch' };
      }
    }
    if (source === 'geolite2') {
      const file = uploadedGeoLitePath && fileExists(uploadedGeoLitePath) ? uploadedGeoLitePath : (fileExists(legacyMmdbPath) ? legacyMmdbPath : '');
      if (!file) return { status: 'missing' };
      const reader = await openReader(file, createMmdbReader, 'GeoLite2');
      if (!reader) return { status: 'missing' };
      try {
        const location = formatGeoLiteCityRecord(reader.get(ip));
        // GeoLite often has only the country for mainland-China ranges: keep it as a coarse answer.
        return location ? { status: 'hit', location, detailed: location.includes(' ') } : { status: 'nomatch' };
      } catch {
        return { status: 'nomatch' };
      }
    }
    // v2.1.18：超级管理台上传/下载的 ip2region_v4/v6.xdb 优先，未上传时用 ./geoip（IP2REGION_DB_DIR）兜底
    const uploadedXdb = storeDir ? ipDbPath(family === 6 ? 'ip2region-v6' : 'ip2region-v4', storeDir) : '';
    const builtinXdb = path.join(databaseDirectory, `ip2region_v${family}.xdb`);
    const databasePath = uploadedXdb && !unavailablePaths.has(uploadedXdb) && fileExists(uploadedXdb) ? uploadedXdb : builtinXdb;
    if (unavailablePaths.has(databasePath)) return { status: 'error' };
    if (!fileExists(databasePath)) return { status: 'missing' };
    const searcherKey = `${family}:${databasePath}`;
    try {
      let searcher = xdbSearchers.get(searcherKey);
      if (!searcher) {
        searcher = createSearcher(family, databasePath);
        xdbSearchers.set(searcherKey, searcher);
      }
      const fallback = formatIp2RegionResult(await searcher.search(ip));
      return fallback ? { status: 'hit', location: fallback, detailed: fallback.split(' ').length > 1 } : { status: 'nomatch' };
    } catch (error) {
      // v2.2.16：查询异常标记不可用时同步关闭并移除已缓存的句柄，避免文件描述符泄漏
      try { xdbSearchers.get(searcherKey)?.close?.(); } catch { /* ignore */ }
      xdbSearchers.delete(searcherKey);
      unavailablePaths.add(databasePath);
      const reason = error instanceof Error ? error.message : '未知错误';
      warnOnce(`unavailable:${databasePath}`, `无法读取 IPv${family} 数据库 ${databasePath}：${reason}`);
      return { status: 'error' };
    }
  }

  return async (rawIp: string): Promise<string> => {
    refreshIfChanged();
    const lookupGen = seenGeneration;
    const rememberIfCurrent = (ip: string, location: string): string => (
      seenGeneration === lookupGen && generation() === lookupGen
        ? rememberLocation(ip, location)
        : location
    );
    const parsed = normalizeIpForGeoLookup(rawIp);
    if (!parsed) return '未定位';
    const cached = locationCache.get(parsed.ip);
    if (cached) return cached;
    if (!parsed.isPublic) return rememberIfCurrent(parsed.ip, '内网/保留 IP（无法定位）');

    let coarse = '';
    let anyAvailable = false;
    let anyError = false;
    for (const source of activeIpSources(config)) {
      const result = await lookupSource(source, parsed.ip, parsed.family);
      if (result.status === 'hit' || result.status === 'nomatch') anyAvailable = true;
      if (result.status === 'error') anyError = true;
      if (result.status !== 'hit' || !result.location) continue;
      if (result.detailed) return rememberIfCurrent(parsed.ip, result.location);
      if (!coarse) coarse = result.location;
    }
    if (coarse) return rememberIfCurrent(parsed.ip, coarse);
    if (anyAvailable) return rememberIfCurrent(parsed.ip, '未定位（数据库无匹配）');
    if (anyError) return rememberIfCurrent(parsed.ip, '未定位（离线 IP 数据库不可用）');
    warnOnce(`missing:${parsed.family}`, `没有可用的离线 IP 库（GeoCN / GeoLite2-City / IPv${parsed.family} ip2region）；可由超级管理员在「超级管理台 → IP 归属地库」上传。登录通知将显示未定位。`);
    return rememberIfCurrent(parsed.ip, '未定位（未配置离线 IP 库）');
  };
}

export const lookupIpLocation = createIpLocationResolver();
