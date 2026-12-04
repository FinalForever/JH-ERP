import { NextRequest, NextResponse } from 'next/server';
import { getClientIp, requireAdmin, type SessionUser } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema } from '@/lib/prisma';
import {
  DEFAULT_IP_SOURCE_ORDER, IP_DB_FILENAMES, IP_DB_LABELS, IP_DB_MAX_BYTES, IP_DB_PRESET_URLS, IP_SOURCE_LABELS,
  deleteIpDatabase, getIpDbStoreDir, isAllowedIpDbDownloadUrl, isIpDbKind, listIpDatabases, normalizeIpSourceConfig,
  readIpSourceConfig, saveIpDatabaseFromStream, writeIpSourceConfig, type IpDbInfo,
} from '@/lib/ip-geo-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 600;

/**
 * v2.1.17 设置 → IP 归属地库（服务器全局，仅主账套管理员）：
 * GET 列表与查询顺序；POST 上传（原始二进制流，application/octet-stream）或 JSON { url } 从网址下载；
 * PUT { order, disabled } 调整查询顺序；DELETE ?kind=geocn|geolite2-city 删除。均写操作日志，热更新无需重启。
 */
async function requirePlatformAdmin(): Promise<{ user: SessionUser; error: null } | { user: null; error: NextResponse }> {
  const auth = await requireAdmin();
  if (auth.error) return auth;
  if ((auth.user.tenantSchema || 'public') !== 'public') {
    return { user: null, error: NextResponse.json({ error: 'IP 归属地库为整台服务器共用，仅主账套管理员可管理' }, { status: 403 }) };
  }
  enterTenantSchema('public');
  return auth;
}

function publicInfo(info: IpDbInfo) {
  return {
    kind: info.kind, label: info.label, databaseType: info.databaseType, sizeBytes: info.sizeBytes,
    buildDate: info.buildDate, ipVersion: info.ipVersion, source: info.source,
    fileName: info.source === 'upload' ? IP_DB_FILENAMES[info.kind] : info.path,
  };
}

function snapshot() {
  const config = readIpSourceConfig();
  return {
    databases: listIpDatabases().map(publicInfo),
    order: config.order,
    disabled: config.disabled,
    defaultOrder: DEFAULT_IP_SOURCE_ORDER,
    sourceLabels: IP_SOURCE_LABELS,
    kindLabels: IP_DB_LABELS,
    presetUrls: IP_DB_PRESET_URLS,
    maxBytes: IP_DB_MAX_BYTES,
    storeDir: getIpDbStoreDir(),
  };
}

const noStore = { 'Cache-Control': 'no-store' };
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;

export async function GET() {
  const auth = await requirePlatformAdmin();
  if (auth.error) return auth.error;
  return NextResponse.json(snapshot(), { headers: noStore });
}

export async function POST(req: NextRequest) {
  const auth = await requirePlatformAdmin();
  if (auth.error) return auth.error;
  const contentType = req.headers.get('content-type') || '';
  let via = '上传';
  let info: IpDbInfo;
  try {
    if (contentType.includes('application/json')) {
      const body = await req.json().catch(() => ({}));
      const url = typeof body?.url === 'string' ? body.url.trim() : '';
      if (!isAllowedIpDbDownloadUrl(url)) {
        return NextResponse.json({ error: '只支持 https 的 GitHub 下载地址（github.com / *.githubusercontent.com）' }, { status: 400 });
      }
      via = `从网址下载 ${url}`;
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) });
      if (!isAllowedIpDbDownloadUrl(res.url || url)) return NextResponse.json({ error: '下载地址跳转到了不允许的域名' }, { status: 400 });
      if (!res.ok || !res.body) return NextResponse.json({ error: `下载失败：HTTP ${res.status}` }, { status: 502 });
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > IP_DB_MAX_BYTES) return NextResponse.json({ error: `文件超过 ${mb(IP_DB_MAX_BYTES)} 上限` }, { status: 413 });
      info = await saveIpDatabaseFromStream(res.body);
    } else {
      const declared = Number(req.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > IP_DB_MAX_BYTES) return NextResponse.json({ error: `文件超过 ${mb(IP_DB_MAX_BYTES)} 上限` }, { status: 413 });
      if (!req.body) return NextResponse.json({ error: '没有收到文件内容' }, { status: 400 });
      const name = decodeURIComponent(req.headers.get('x-file-name') || '');
      if (name) via = `上传 ${name.slice(0, 120)}`;
      info = await saveIpDatabaseFromStream(req.body);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '保存失败';
    return NextResponse.json({ error: `IP 库未更新：${message}` }, { status: 400 });
  }
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'IP_DB_UPLOAD', entityType: 'IpDatabase', entityId: info.kind,
    ipAddress: getClientIp(req), summary: `${via}：${info.databaseType}（${mb(info.sizeBytes)}${info.buildDate ? `，构建 ${info.buildDate.slice(0, 10)}` : ''}）`,
  }).catch(() => {});
  return NextResponse.json({ ...snapshot(), saved: publicInfo(info) }, { headers: noStore });
}

export async function PUT(req: NextRequest) {
  const auth = await requirePlatformAdmin();
  if (auth.error) return auth.error;
  const body = await req.json().catch(() => null);
  const saved = await writeIpSourceConfig(normalizeIpSourceConfig(body));
  const label = (id: keyof typeof IP_SOURCE_LABELS) => `${IP_SOURCE_LABELS[id]}${saved.disabled.includes(id) ? '(停用)' : ''}`;
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'IP_DB_ORDER', entityType: 'IpDatabase', entityId: 'order',
    ipAddress: getClientIp(req), summary: `IP 归属地查询顺序：${saved.order.map(label).join(' → ')}`,
  }).catch(() => {});
  return NextResponse.json(snapshot(), { headers: noStore });
}

export async function DELETE(req: NextRequest) {
  const auth = await requirePlatformAdmin();
  if (auth.error) return auth.error;
  const kind = req.nextUrl.searchParams.get('kind');
  if (!isIpDbKind(kind)) return NextResponse.json({ error: '未知的库类型' }, { status: 400 });
  const removed = await deleteIpDatabase(kind);
  if (!removed) return NextResponse.json({ error: '该库不是网页上传的，或已删除（./geoip 目录中的旧文件请在服务器上处理）' }, { status: 404 });
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'IP_DB_DELETE', entityType: 'IpDatabase', entityId: kind,
    ipAddress: getClientIp(req), summary: `删除 IP 归属地库：${IP_DB_LABELS[kind]}`,
  }).catch(() => {});
  return NextResponse.json(snapshot(), { headers: noStore });
}
