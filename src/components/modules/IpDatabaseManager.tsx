'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Download, RefreshCw, Trash2, Upload } from 'lucide-react';
import { appConfirm } from '@/lib/app-dialog';
import { SuperAdminReauthDialog } from '@/components/superadmin/SuperAdminReauthDialog';
import { formatBusinessDate } from '@/lib/business-date';

export type IpDbKind = 'geocn' | 'geolite2-city' | 'ip2region-v4' | 'ip2region-v6';
export type IpSourceId = 'geocn' | 'geolite2' | 'ip2region';
type DbInfo = { kind: IpDbKind; name?: string; label: string; databaseType: string; sizeBytes: number; buildDate: string | null; ipVersion: number | null; source: 'upload' | 'legacy'; fileName: string };
type Snapshot = {
  databases: DbInfo[];
  order: IpSourceId[];
  disabled: IpSourceId[];
  defaultOrder?: IpSourceId[];
  presetUrls?: Partial<Record<IpDbKind, string>>;
  maxBytes?: number;
};

export const IP_DB_API = '/api/superadmin/ip-databases';

/** 页面自带的默认值：接口失败时也能完整显示下载区与查询顺序（v2.1.17 依赖接口返回，403 时整块消失） */
export const IP_KINDS: IpDbKind[] = ['geocn', 'geolite2-city', 'ip2region-v4', 'ip2region-v6'];
export const IP_KIND_NAMES: Record<IpDbKind, string> = {
  geocn: 'GeoCN',
  'geolite2-city': 'GeoLite2-City',
  'ip2region-v4': 'ip2region（IPv4）',
  'ip2region-v6': 'ip2region（IPv6）',
};
const IP_KIND_HINTS: Record<IpDbKind, string> = {
  geocn: '中国大陆，精确到区 + 运营商（.mmdb）',
  'geolite2-city': '全球，国家 / 省州 / 城市（.mmdb）',
  'ip2region-v4': '国内省市 + 运营商（.xdb）',
  'ip2region-v6': 'IPv6 版（.xdb，约 36MB，可选）',
};
export const IP_DEFAULT_URLS: Record<IpDbKind, string> = {
  geocn: 'https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb',
  'geolite2-city': 'https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb',
  'ip2region-v4': 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb',
  'ip2region-v6': 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb',
};
export const IP_SOURCE_NAMES: Record<IpSourceId, string> = { geocn: 'GeoCN', geolite2: 'GeoLite2-City', ip2region: 'ip2region' };
export const IP_DEFAULT_ORDER: IpSourceId[] = ['geocn', 'geolite2', 'ip2region'];
const SOURCE_KINDS: Record<IpSourceId, IpDbKind[]> = { geocn: ['geocn'], geolite2: ['geolite2-city'], ip2region: ['ip2region-v4', 'ip2region-v6'] };
const DEFAULT_MAX = 200 * 1024 * 1024;

const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
// v2.1.91：构建日期按 Asia/Shanghai 展示（旧代码 iso.slice(0, 10) 取 UTC 日期，凌晨构建会差一天）；无效日期兜底 —
const fmtDate = (iso: string | null) => (iso ? formatBusinessDate(iso) || '—' : '—');

/** 纯逻辑：↑↓ 调整查询顺序 */
export function moveIpSource(order: IpSourceId[], index: number, dir: -1 | 1): IpSourceId[] {
  const target = index + dir;
  if (target < 0 || target >= order.length) return order;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** 纯逻辑：文件选择校验（只接受 .mmdb / .xdb） */
export function validateIpDbFile(file: { name: string; size: number }, maxBytes = DEFAULT_MAX): string | null {
  if (!/\.(mmdb|xdb)$/i.test(file.name)) return '请选择 .mmdb（GeoCN / GeoLite2-City）或 .xdb（ip2region）文件';
  if (file.size <= 0) return '文件是空的';
  if (file.size > maxBytes) return `文件超过 ${fmtSize(maxBytes)} 上限`;
  return null;
}

/** 解析接口错误：JSON { error } 或 HTML（反向代理 413 等）都给出可读中文 */
export function describeHttpError(status: number, bodyText: string): string {
  let message = '';
  try { message = (JSON.parse(bodyText) as { error?: string }).error || ''; } catch { /* not json */ }
  if (message) return message;
  if (status === 413) return '文件太大，被服务器前面的反向代理拒绝（HTTP 413）：请把 Nginx / OpenResty 的 client_max_body_size 调到 200m，或改用「从网址下载」';
  if (status === 401) return '登录已失效，请重新登录超级管理台';
  if (status === 403) return '无权操作：IP 归属地库只能由平台超级管理员管理';
  if (status === 0) return '网络中断或连接被重置（可能是反向代理限制了上传大小或超时）';
  return `操作失败（HTTP ${status}）`;
}

type Toast = { kind: 'ok' | 'err'; text: string } | null;

/** XHR 上传（fetch 没有上传进度） */
function uploadWithProgress(file: File, onProgress: (loaded: number, total: number) => void): Promise<{ status: number; text: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', IP_DB_API);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.lengthComputable ? e.total : file.size);
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText || '' });
    xhr.onerror = () => resolve({ status: 0, text: '' });
    xhr.ontimeout = () => resolve({ status: 0, text: '' });
    xhr.send(file);
  });
}

/**
 * v2.1.18 超级管理台 → IP 归属地库（整台服务器共用，仅平台超级管理员）：
 * 上传（带进度）/ 从网址下载 / 删除 GeoCN、GeoLite2-City（.mmdb）与 ip2region IPv4/IPv6（.xdb），调整查询顺序。
 * 所有错误都以提示条 + 浮动提示显示，不会静默失败；成功后自动刷新列表。热更新，无需重启。
 */
export function IpDatabaseManager({ totpEnabled = false }: { totpEnabled?: boolean }) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ name: string; loaded: number; total: number } | null>(null);
  const [order, setOrder] = useState<IpSourceId[]>(IP_DEFAULT_ORDER);
  const [disabled, setDisabled] = useState<IpSourceId[]>([]);
  const [urls, setUrls] = useState<Record<IpDbKind, string>>(IP_DEFAULT_URLS);
  const [reauthPrompt, setReauthPrompt] = useState<{ title: string; danger: boolean } | null>(null);
  const reauthResolverRef = useRef<((ok: boolean) => void) | null>(null);

  function requestReauth(title: string, danger = false): Promise<boolean> {
    return new Promise((resolve) => {
      reauthResolverRef.current = resolve;
      setReauthPrompt({ title, danger });
    });
  }

  async function handleReauthSubmit(password: string, totpCode: string): Promise<string | null> {
    const res = await fetch('/api/superadmin/reauth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, ...(totpCode ? { totpCode } : {}) }),
    });
    const resData = await res.json().catch(() => ({}));
    if (!res.ok) return resData.error || '二次验证失败，请重试。';
    setReauthPrompt(null);
    const resolve = reauthResolverRef.current;
    reauthResolverRef.current = null;
    resolve?.(true);
    return null;
  }

  function handleReauthClose() {
    setReauthPrompt(null);
    const resolve = reauthResolverRef.current;
    reauthResolverRef.current = null;
    resolve?.(false);
  }
  const fileRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** v2.1.97：删除/下载（call）与上传的同步闩。`busy` 是 state，同一 tick 内的第二次点击看到的还是 null：
   *  双击删除会在确认框里连弹两个框、两个都确认就是两次 DELETE（后一次拿到 404 并覆盖掉成功提示）；
   *  删除与上传并行时后到的响应又会把列表改回去。删除的锁要在 `appConfirm` **之前** 拿。 */
  const busyRef = useRef(false);

  const say = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), kind === 'err' ? 12000 : 6000);
  }, []);
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const apply = useCallback((snap: Snapshot) => {
    setData(snap);
    setOrder(Array.isArray(snap.order) && snap.order.length ? snap.order : IP_DEFAULT_ORDER);
    setDisabled(Array.isArray(snap.disabled) ? snap.disabled : []);
  }, []);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const load = useCallback(async (manual = false) => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    try {
      const res = await fetch(IP_DB_API, { cache: 'no-store', signal: controller.signal });
      const text = await res.text();
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!res.ok) throw new Error(describeHttpError(res.status, text));
      apply(JSON.parse(text) as Snapshot);
      setLoadError('');
      if (manual) say('ok', '已刷新');
    } catch (e) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      const message = e instanceof Error ? e.message : '加载失败';
      setLoadError(`读取 IP 库状态失败：${message}`);
      say('err', `读取 IP 库状态失败：${message}`);
    }
  }, [apply, say]);

  useEffect(() => { void load(); }, [load]);

  async function call(label: string, init: RequestInit, url = IP_DB_API, success = '', alreadyLocked = false) {
    // v2.1.97：入口同步拿锁；alreadyLocked 表示调用方（删除按钮的 onClick，包着 appConfirm）已经拿过了，不重复拿也不释放
    if (!alreadyLocked) {
      if (busyRef.current) return;
      busyRef.current = true;
    }
    setBusy(label);
    try {
      const actionTitle = label.startsWith('del:') ? '确认删除 IP 归属地库' : label.startsWith('dl:') ? '确认下载更新 IP 归属地库' : '确认修改 IP 归属地查询顺序';
      const verified = await requestReauth(actionTitle, label.startsWith('del:'));
      if (!verified) return;
      const res = await fetch(url, init);
      const text = await res.text();
      if (!res.ok) throw new Error(describeHttpError(res.status, text));
      const body = JSON.parse(text) as Snapshot & { saved?: DbInfo };
      apply(body);
      setLoadError('');
      if (body.saved) say('ok', `已更新：${IP_KIND_NAMES[body.saved.kind] || body.saved.kind}（${fmtSize(body.saved.sizeBytes)}，生成 ${fmtDate(body.saved.buildDate)}），立即生效`);
      else if (success) say('ok', success);
    } catch (e) {
      say('err', e instanceof Error ? e.message : '操作失败');
    } finally {
      if (!alreadyLocked) busyRef.current = false;
      setBusy(null);
    }
  }

  async function upload(file: File) {
    const invalid = validateIpDbFile(file, data?.maxBytes || DEFAULT_MAX);
    if (invalid) { say('err', invalid); return; }
    // v2.1.97：上传入口同步拿锁（同一 tick 连选两个文件、或文件框与拖拽同时触发时不并发）
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('upload');
    try {
      const verified = await requestReauth('确认上传 IP 归属地库', false);
      if (!verified) return;
      setProgress({ name: file.name, loaded: 0, total: file.size });
      const res = await uploadWithProgress(file, (loaded, total) => setProgress({ name: file.name, loaded, total }));
      if (res.status < 200 || res.status >= 300) throw new Error(describeHttpError(res.status, res.text));
      const body = JSON.parse(res.text) as Snapshot & { saved?: DbInfo };
      apply(body);
      setLoadError('');
      if (body.saved) say('ok', `上传成功：${IP_KIND_NAMES[body.saved.kind] || body.saved.kind}（${fmtSize(body.saved.sizeBytes)}，生成 ${fmtDate(body.saved.buildDate)}），立即生效`);
    } catch (e) {
      say('err', `上传失败：${e instanceof Error ? e.message : '未知错误'}`);
      void load();
    } finally {
      busyRef.current = false;
      setBusy(null);
      setProgress(null);
    }
  }

  const savedOrder = data?.order?.length ? data.order : IP_DEFAULT_ORDER;
  const savedDisabled = data?.disabled || [];
  const dirty = order.join() !== savedOrder.join() || [...disabled].sort().join() !== [...savedDisabled].sort().join();
  const dbOf = (kind: IpDbKind) => data?.databases?.find((d) => d.kind === kind);
  const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 0;

  return (
    <section className="space-y-4 max-w-3xl" data-ip-database-manager>
      <div>
        <h2 className="text-base font-bold text-slate-800">IP 归属地库</h2>
        <p className="text-slate-500 mt-1 leading-relaxed">用于登录通知、设备会话、操作日志的 IP 归属地显示。整台服务器所有账套共用，仅平台超级管理员可管理；上传或下载后立即生效，无需重启、无需在服务器上放文件或改权限。</p>
      </div>

      {toast && (
        <div
          role={toast.kind === 'err' ? 'alert' : 'status'}
          data-ip-db-toast={toast.kind}
          className={`fixed z-50 bottom-4 right-4 left-4 sm:left-auto sm:max-w-md p-3 rounded-lg shadow-lg border text-sm ${toast.kind === 'err' ? 'bg-red-50 border-red-200 text-red-700' : 'bg-emerald-50 border-emerald-200 text-emerald-700'}`}
        >
          <div className="flex items-start gap-2">
            <span className="flex-1 break-words">{toast.text}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setToast(null)} className="shrink-0 opacity-60 hover:opacity-100">×</button>
          </div>
        </div>
      )}
      {loadError && (
        <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm flex items-center gap-2" role="alert" data-ip-db-load-error>
          <span className="flex-1">{loadError}</span>
          <button type="button" onClick={() => void load(true)} className="px-2 py-1 border border-red-200 rounded-sm hover:bg-red-100">重试</button>
        </div>
      )}

      {/* 已安装的库 */}
      <div className="border border-slate-200 rounded-sm divide-y divide-slate-100" data-ip-db-list>
        {IP_KINDS.map((kind) => {
          const info = dbOf(kind);
          return (
            <div key={kind} className="p-3 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3" data-ip-db={kind}>
              <div className="flex-1 min-w-0">
                <div className="font-semibold text-slate-800">{IP_KIND_NAMES[kind]} <span className="font-normal text-slate-400">· {IP_KIND_HINTS[kind]}</span></div>
                {info ? (
                  <div className="text-slate-500 mt-0.5 break-all" data-ip-db-installed>
                    {fmtSize(info.sizeBytes)} · 生成 {fmtDate(info.buildDate)} · {info.source === 'upload' ? '网页上传/下载' : `服务器内置（${info.fileName}）`}
                  </div>
                ) : <div className="text-slate-400 mt-0.5">未安装</div>}
              </div>
              {info?.source === 'upload' && (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={async () => {
                    // v2.1.97：删除的锁在 appConfirm 之前拿到——确认框还开着时再点一次会弹出第二个框，
                    // 两个都确认就是两次 DELETE。锁自己拿（alreadyLocked）并交回 call 之外释放。
                    if (busyRef.current) return;
                    busyRef.current = true;
                    try {
                      if (!(await appConfirm(`删除网页上传的「${IP_KIND_NAMES[kind]}」？删除后立即按其余来源查询${kind.startsWith('ip2region') ? '（服务器 ./geoip 内置库仍可兜底）' : ''}。`))) return;
                      await call(`del:${kind}`, { method: 'DELETE' }, `${IP_DB_API}?kind=${kind}`, `已删除 ${IP_KIND_NAMES[kind]}，立即生效`, true);
                    } finally {
                      busyRef.current = false;
                    }
                  }}
                  className="self-start sm:self-auto inline-flex items-center gap-1 px-2.5 py-1.5 border border-red-200 text-red-600 rounded-sm hover:bg-red-50 disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />删除
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* 上传 */}
      <div className="space-y-2" data-ip-db-upload>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".mmdb,.xdb"
            className="hidden"
            data-ip-db-file
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f); }}
          />
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-50"
          >
            <Upload className="w-4 h-4" />{busy === 'upload' ? '上传校验中…' : '上传 .mmdb / .xdb 文件'}
          </button>
          <button type="button" onClick={() => void load(true)} disabled={Boolean(busy)} className="inline-flex items-center gap-1 px-3 py-2 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-50">
            <RefreshCw className="w-3.5 h-3.5" />刷新
          </button>
        </div>
        <p className="text-slate-400">自动识别库类型（.mmdb 按文件内 databaseType；.xdb 按 ip2region 文件头 IPv4/IPv6 并试查询），覆盖同类型旧库；最大 {fmtSize(data?.maxBytes || DEFAULT_MAX)}。</p>
        {progress && (
          <div className="space-y-1" data-ip-db-progress>
            <div className="text-slate-600 break-all">{pct < 100 ? `正在上传 ${progress.name}：${fmtSize(progress.loaded)} / ${fmtSize(progress.total)}（${pct}%）` : `已上传 ${progress.name}，服务器校验中…`}</div>
            <progress className="w-full h-2 accent-brand-500" max={100} value={pct} />
          </div>
        )}
      </div>

      {/* 从网址下载 */}
      <div className="space-y-2 pt-2 border-t border-slate-100" data-ip-db-download>
        <div className="font-semibold text-slate-700">从网址下载</div>
        <p className="text-slate-500 leading-relaxed">由服务器直接从 GitHub 下载（不受反向代理上传大小限制）；只允许 https 的 github.com / githubusercontent.com 地址。</p>
        {IP_KINDS.map((kind) => (
          <div key={kind} className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2" data-ip-db-url={kind}>
            <span className="sm:w-32 shrink-0 text-slate-700">{IP_KIND_NAMES[kind]}</span>
            <input
              type="url"
              value={urls[kind]}
              aria-label={`${IP_KIND_NAMES[kind]} 下载地址`}
              onChange={(e) => setUrls((prev) => ({ ...prev, [kind]: e.target.value }))}
              className="flex-1 min-w-0 px-2 py-1.5 border border-slate-300 rounded-sm font-mono text-[11px]"
            />
            <button
              type="button"
              disabled={Boolean(busy) || !urls[kind].trim()}
              onClick={() => void call(`dl:${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: urls[kind].trim() }) })}
              className="shrink-0 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />{busy === `dl:${kind}` ? '下载中…' : (dbOf(kind)?.source === 'upload' ? '重新下载' : '下载')}
            </button>
          </div>
        ))}
      </div>

      {/* 查询顺序 */}
      <div className="space-y-2 pt-2 border-t border-slate-100">
        <div className="font-semibold text-slate-700">查询顺序</div>
        <p className="text-slate-500 leading-relaxed">按顺序查询，跳过未安装或停用的库；某个库查不到（或只有国家）时继续查下一个。默认 GeoCN → GeoLite2-City → ip2region。</p>
        <div className="border border-slate-200 rounded-sm divide-y divide-slate-100" data-ip-source-order>
          {order.map((id, idx) => {
            const installed = SOURCE_KINDS[id].some((kind) => Boolean(dbOf(kind)));
            const on = !disabled.includes(id);
            return (
              <div key={id} className="flex items-center gap-2 px-2.5 py-1.5" data-ip-source={id}>
                <span className="w-5 text-center text-slate-400 font-mono">{idx + 1}</span>
                <label className="flex-1 min-w-0 inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={on}
                    aria-label={`启用 ${IP_SOURCE_NAMES[id]}`}
                    onChange={(e) => setDisabled((prev) => (e.target.checked ? prev.filter((x) => x !== id) : [...prev, id]))}
                    className="accent-brand-500"
                  />
                  <span className={`truncate ${on ? 'text-slate-800' : 'text-slate-400 line-through'}`}>{IP_SOURCE_NAMES[id]}</span>
                  {data && !installed && <span className="text-[11px] text-amber-600 shrink-0">未安装</span>}
                </label>
                <button type="button" aria-label={`${IP_SOURCE_NAMES[id]} 上移`} title="上移" disabled={idx === 0} onClick={() => setOrder((o) => moveIpSource(o, idx, -1))} className="p-1 text-slate-500 hover:text-brand-600 disabled:opacity-30"><ArrowUp className="w-4 h-4" /></button>
                <button type="button" aria-label={`${IP_SOURCE_NAMES[id]} 下移`} title="下移" disabled={idx === order.length - 1} onClick={() => setOrder((o) => moveIpSource(o, idx, 1))} className="p-1 text-slate-500 hover:text-brand-600 disabled:opacity-30"><ArrowDown className="w-4 h-4" /></button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!dirty || Boolean(busy)}
            onClick={() => void call('order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order, disabled }) }, IP_DB_API, '查询顺序已保存，立即生效')}
            className="px-3 py-1.5 rounded-sm bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-40"
          >
            保存顺序
          </button>
          <button type="button" disabled={Boolean(busy)} onClick={() => { setOrder(data?.defaultOrder || IP_DEFAULT_ORDER); setDisabled([]); }} className="px-3 py-1.5 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-40">
            恢复默认
          </button>
          {dirty && <span className="text-amber-600">有未保存的修改</span>}
        </div>
      </div>
      <p className="text-[11px] text-slate-400 leading-relaxed">如服务器前有 Nginx / OpenResty 反向代理，上传大文件需调大其 client_max_body_size（如 200m），否则会提示 HTTP 413；也可改用「从网址下载」。</p>
      {reauthPrompt && (
        <SuperAdminReauthDialog
          title={reauthPrompt.title}
          description={`此操作将立即影响整台服务器的 IP 归属地解析。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`}
          totpEnabled={totpEnabled}
          confirmLabel="验证并执行"
          danger={reauthPrompt.danger}
          onSubmit={handleReauthSubmit}
          onClose={handleReauthClose}
        />
      )}
    </section>
  );
}
