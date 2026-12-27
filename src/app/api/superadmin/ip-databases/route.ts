import { NextRequest, NextResponse } from 'next/server';
import { safeErrorMessage } from '@/lib/api-error';
import { withNoStore } from '@/lib/api-cache';
import { getClientIp, requireSuperAdmin, verifyElevatedAccess } from '@/lib/auth';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema } from '@/lib/prisma';
import {
  DEFAULT_IP_SOURCE_ORDER, IP_DB_FILENAMES, IP_DB_KINDS, IP_DB_LABELS, IP_DB_MAX_BYTES, IP_DB_NAMES, IP_DB_PRESET_URLS, IP_SOURCE_LABELS,
  decodeIpDatabaseUploadFilename, deleteIpDatabase, fetchAllowedIpDbDownload, getIpDbStoreDir, IpDbDownloadPolicyError, isAllowedIpDbDownloadUrl, isIpDbKind, listIpDatabases, normalizeIpSourceConfig,
  readIpSourceConfig, saveIpDatabaseFromStream, writeIpSourceConfig, type IpDbInfo,
} from '@/lib/ip-geo-store';
import { readJsonBody } from '@/lib/request-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 600;

/**
 * v2.1.18 超级管理台 → IP 归属地库（整台服务器共用，仅「平台超级管理员」可管理；账套管理员无权访问）。
 * v2.1.17 时放在账套「设置」里、仅允许 public 主账套管理员，导致在其他账套登录的管理员页面 403 且上传静默失败。
 * GET 列表与查询顺序；POST 上传（原始二进制流 application/octet-stream，流式写盘）或 JSON { url } 从网址下载；
 * PUT { order, disabled } 调整查询顺序；DELETE ?kind= 删除网页上传的库。均写平台审计日志，热更新无需重启。
 * 支持 GeoCN / GeoLite2-City（.mmdb）与 ip2region IPv4 / IPv6（.xdb）。
 */
async function guard() {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth;
  enterTenantSchema('public');
  return auth;
}

function publicInfo(info: IpDbInfo) {
  return {
    kind: info.kind, name: IP_DB_NAMES[info.kind], label: info.label, databaseType: info.databaseType, sizeBytes: info.sizeBytes,
    buildDate: info.buildDate, ipVersion: info.ipVersion, source: info.source,
    fileName: info.source === 'upload' ? IP_DB_FILENAMES[info.kind] : info.path,
  };
}

async function snapshot() {
  const config = readIpSourceConfig();
  return {
    databases: (await listIpDatabases()).map(publicInfo),
    kinds: IP_DB_KINDS,
    order: config.order,
    disabled: config.disabled,
    defaultOrder: DEFAULT_IP_SOURCE_ORDER,
    sourceLabels: IP_SOURCE_LABELS,
    kindNames: IP_DB_NAMES,
    kindLabels: IP_DB_LABELS,
    presetUrls: IP_DB_PRESET_URLS,
    maxBytes: IP_DB_MAX_BYTES,
    storeDir: getIpDbStoreDir(),
  };
}

const noStore = { 'Cache-Control': 'no-store' };
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;

async function audit(req: NextRequest, username: string, action: string, entityId: string, summary: string) {
  await writeAuditLog({ username, action, entityType: 'IpDatabase', entityId, ipAddress: getClientIp(req), summary }).catch(() => {});
}

export async function GET() {
  const auth = await guard();
  if (auth.error) return auth.error;
  return NextResponse.json(await snapshot(), { headers: noStore });
}

export async function POST(req: NextRequest) {
  const auth = await guard();
  if (auth.error) return auth.error;
  const contentType = req.headers.get('content-type') || '';
  let via = '上传';
  let info: IpDbInfo;
  try {
    if (contentType.includes('application/json')) {
      const jsonBody = await readJsonBody(req, { allowEmpty: true });
      if (!jsonBody.ok) return withNoStore(jsonBody.response);
      const body = jsonBody.body;
      if (!(await verifyElevatedAccess(auth.user))) {
        const reauthError = await verifySuperAdminReauth({
          userId: auth.user.userId,
          ip: getClientIp(req),
          password: body?.password,
          totpCode: body?.totpCode,
          actionLabel: '下载更新 IP 归属地库',
        });
        if (reauthError) return withNoStore(reauthError);
      }
      const url = typeof body?.url === 'string' ? body.url.trim() : '';
      if (!isAllowedIpDbDownloadUrl(url)) {
        return NextResponse.json({ error: '只支持 https 的 GitHub 下载地址（github.com / *.githubusercontent.com）' }, { status: 400, headers: noStore });
      }
      via = `从网址下载 ${url}`;
      let res: Response;
      try {
        res = await fetchAllowedIpDbDownload(url, { signal: AbortSignal.timeout(10 * 60_000) });
      } catch (error) {
        if (error instanceof IpDbDownloadPolicyError) {
          return NextResponse.json({ error: error.message }, { status: 400, headers: noStore });
        }
        console.error('[GEOIP_DOWNLOAD_ERROR]', error);
        const cause = safeErrorMessage(error instanceof Error && error.cause instanceof Error ? error.cause : error, '网络错误');
        return NextResponse.json({ error: `服务器无法连接下载地址：${cause}（服务器需能访问 GitHub；不行时请在本机下载后上传）` }, { status: 502, headers: noStore });
      }
      if (!res.ok || !res.body) return NextResponse.json({ error: `下载失败：HTTP ${res.status}` }, { status: 502, headers: noStore });
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > IP_DB_MAX_BYTES) return NextResponse.json({ error: `文件超过 ${mb(IP_DB_MAX_BYTES)} 上限` }, { status: 413, headers: noStore });
      info = await saveIpDatabaseFromStream(res.body);
    } else {
      if (!(await verifyElevatedAccess(auth.user))) {
        return NextResponse.json(
          { error: '上传 IP 归属地库需要完成超级管理员二次验证', requireReauth: true },
          { status: 403, headers: noStore },
        );
      }
      const declared = Number(req.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > IP_DB_MAX_BYTES) return NextResponse.json({ error: `文件超过 ${mb(IP_DB_MAX_BYTES)} 上限` }, { status: 413, headers: noStore });
      if (!req.body) return NextResponse.json({ error: '没有收到文件内容' }, { status: 400, headers: noStore });
      const name = decodeIpDatabaseUploadFilename(req.headers.get('x-file-name'));
      if (name) via = `上传 ${name.slice(0, 120)}`;
      info = await saveIpDatabaseFromStream(req.body);
      // 浏览器声明的大小与实际收到的不一致：说明请求体被反向代理或框架截断
      if (Number.isFinite(declared) && declared > 0 && declared !== info.sizeBytes) {
        console.warn(`[GEOIP] 上传大小不一致：声明 ${declared}，实际 ${info.sizeBytes}`);
      }
    }
  } catch (error) {
    console.error('[GEOIP_SAVE_ERROR]', error);
    const message = safeErrorMessage(error, '保存失败');
    return NextResponse.json({ error: `IP 库未更新：${message}` }, { status: 400, headers: noStore });
  }
  await audit(req, auth.user.username, 'IP_DB_UPLOAD', info.kind,
    `${via}：${IP_DB_NAMES[info.kind]} ${info.databaseType}（${mb(info.sizeBytes)}${info.buildDate ? `，构建 ${info.buildDate.slice(0, 10)}` : ''}）`);
  return NextResponse.json({ ...(await snapshot()), saved: publicInfo(info) }, { headers: noStore });
}

export async function PUT(req: NextRequest) {
  const auth = await guard();
  if (auth.error) return auth.error;
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: '请求内容无效' }, { status: 400, headers: noStore });
  if (!(await verifyElevatedAccess(auth.user))) {
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: '修改 IP 归属地查询顺序',
    });
    if (reauthError) return withNoStore(reauthError);
  }
  const saved = await writeIpSourceConfig(normalizeIpSourceConfig(body));
  const label = (id: keyof typeof IP_SOURCE_LABELS) => `${IP_SOURCE_LABELS[id]}${saved.disabled.includes(id) ? '(停用)' : ''}`;
  await audit(req, auth.user.username, 'IP_DB_ORDER', 'order', `IP 归属地查询顺序：${saved.order.map(label).join(' → ')}`);
  return NextResponse.json(await snapshot(), { headers: noStore });
}

export async function DELETE(req: NextRequest) {
  const auth = await guard();
  if (auth.error) return auth.error;
  const kind = req.nextUrl.searchParams.get('kind');
  if (!isIpDbKind(kind)) return NextResponse.json({ error: '未知的库类型' }, { status: 400, headers: noStore });
  if (!(await verifyElevatedAccess(auth.user))) {
    const jsonBody = await readJsonBody(req, { allowEmpty: true });
    if (!jsonBody.ok) return withNoStore(jsonBody.response);
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: jsonBody.body.password,
      totpCode: jsonBody.body.totpCode,
      actionLabel: '删除 IP 归属地库',
    });
    if (reauthError) return withNoStore(reauthError);
  }
  const removed = await deleteIpDatabase(kind);
  if (!removed) return NextResponse.json({ error: '该库不是网页上传的，或已删除（./geoip 目录中的文件请在服务器上处理）' }, { status: 404, headers: noStore });
  await audit(req, auth.user.username, 'IP_DB_DELETE', kind, `删除 IP 归属地库：${IP_DB_NAMES[kind]}`);
  return NextResponse.json(await snapshot(), { headers: noStore });
}
