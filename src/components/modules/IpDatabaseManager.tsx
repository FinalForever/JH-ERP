'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Download, RefreshCw, Trash2, Upload } from 'lucide-react';
import { appConfirm } from '@/lib/app-dialog';

type Kind = 'geocn' | 'geolite2-city';
type SourceId = 'geocn' | 'geolite2' | 'ip2region';
type DbInfo = { kind: Kind; label: string; databaseType: string; sizeBytes: number; buildDate: string | null; ipVersion: number | null; source: 'upload' | 'legacy'; fileName: string };
type Snapshot = {
  databases: DbInfo[];
  order: SourceId[];
  disabled: SourceId[];
  defaultOrder: SourceId[];
  sourceLabels: Record<SourceId, string>;
  kindLabels: Record<Kind, string>;
  presetUrls: Record<Kind, string>;
  maxBytes: number;
};

const SOURCE_KIND: Record<SourceId, Kind | null> = { geocn: 'geocn', geolite2: 'geolite2-city', ip2region: null };
const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
const fmtDate = (iso: string | null) => (iso ? iso.slice(0, 10) : '—');

/** 纯逻辑：↑↓ 调整查询顺序 */
export function moveIpSource(order: SourceId[], index: number, dir: -1 | 1): SourceId[] {
  const target = index + dir;
  if (target < 0 || target >= order.length) return order;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/**
 * v2.1.17 设置 → IP 归属地库：上传 / 从网址下载 / 删除 .mmdb（GeoCN、GeoLite2-City），并调整查询顺序。
 * 服务器全局生效、热更新，不需要重启，也不需要在服务器上改文件权限。
 */
export function IpDatabaseManager() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [order, setOrder] = useState<SourceId[]>([]);
  const [disabled, setDisabled] = useState<SourceId[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const apply = useCallback((snap: Snapshot) => {
    setData(snap);
    setOrder(snap.order);
    setDisabled(snap.disabled);
  }, []);

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await fetch('/api/settings/ip-databases', { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `加载失败（${res.status}）`);
      apply(body as Snapshot);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
    }
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  async function call(label: string, init: RequestInit, url = '/api/settings/ip-databases', success = '') {
    setBusy(label);
    setError('');
    setNotice('');
    try {
      const res = await fetch(url, init);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `操作失败（${res.status}）`);
      apply(body as Snapshot);
      if (success) setNotice(success);
      else if (body.saved) setNotice(`已更新：${body.saved.databaseType}（${fmtSize(body.saved.sizeBytes)}，构建 ${fmtDate(body.saved.buildDate)}），立即生效`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(null);
    }
  }

  async function upload(file: File) {
    if (!/\.mmdb$/i.test(file.name)) { setError('请选择 .mmdb 文件'); return; }
    if (data && file.size > data.maxBytes) { setError(`文件超过 ${fmtSize(data.maxBytes)} 上限`); return; }
    await call('upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file });
  }

  const dirty = data ? (order.join() !== data.order.join() || [...disabled].sort().join() !== [...data.disabled].sort().join()) : false;
  const dbOf = (kind: Kind | null) => (kind ? data?.databases.find((d) => d.kind === kind) : undefined);

  return (
    <section className="space-y-4 max-w-3xl" data-ip-database-manager>
      <div>
        <h2 className="text-base font-bold text-slate-800">IP 归属地库</h2>
        <p className="text-slate-500 mt-1 leading-relaxed">用于登录通知、设备会话、操作日志的 IP 归属地显示。整台服务器共用，上传后立即生效，无需重启、无需在服务器上放文件或改权限。支持 GeoCN（中国大陆，精确到区 + 运营商）与 GeoLite2-City（全球）。</p>
      </div>

      {error && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm" role="alert">{error}</div>}
      {notice && <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-sm">{notice}</div>}

      <div className="border border-slate-200 rounded-sm divide-y divide-slate-100">
        {(['geocn', 'geolite2-city'] as Kind[]).map((kind) => {
          const info = dbOf(kind);
          return (
            <div key={kind} className="p-3 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3" data-ip-db={kind}>
              <div className="flex-1 min-w-0">
                <div className="font-semibold text-slate-800">{data?.kindLabels[kind] || kind}</div>
                {info ? (
                  <div className="text-slate-500 mt-0.5 break-all">
                    类型 {info.databaseType} · {fmtSize(info.sizeBytes)} · 构建 {fmtDate(info.buildDate)}
                    {info.source === 'legacy' ? ' · 来自服务器 ./geoip 目录（旧方式）' : ''}
                  </div>
                ) : <div className="text-slate-400 mt-0.5">未安装</div>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {data?.presetUrls[kind] && (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => void call(`dl:${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: data.presetUrls[kind] }) })}
                    title={data.presetUrls[kind]}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />{busy === `dl:${kind}` ? '下载中…' : (info ? '从网址更新' : '从网址下载')}
                  </button>
                )}
                {info?.source === 'upload' && (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={async () => {
                      if (!(await appConfirm(`删除「${info.label}」？删除后立即按其余来源查询。`))) return;
                      await call(`del:${kind}`, { method: 'DELETE' }, `/api/settings/ip-databases?kind=${kind}`, '已删除，立即生效');
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-red-200 text-red-600 rounded-sm hover:bg-red-50 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />删除
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileRef}
          type="file"
          accept=".mmdb"
          className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f); }}
        />
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => fileRef.current?.click()}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-50"
        >
          <Upload className="w-4 h-4" />{busy === 'upload' ? '上传校验中…' : '上传 .mmdb 文件'}
        </button>
        <button type="button" onClick={() => void load()} disabled={Boolean(busy)} className="inline-flex items-center gap-1 px-3 py-2 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-50">
          <RefreshCw className="w-3.5 h-3.5" />刷新
        </button>
        <span className="text-slate-400">自动识别库类型（按文件内 databaseType），覆盖同类型旧库；最大 {data ? fmtSize(data.maxBytes) : '200 MB'}。</span>
      </div>

      <div className="space-y-2 pt-2 border-t border-slate-100">
        <div className="font-semibold text-slate-700">查询顺序</div>
        <p className="text-slate-500 leading-relaxed">按顺序查询，跳过未安装或停用的库；某个库查不到（或只有国家）时继续查下一个。默认 GeoCN → GeoLite2-City → ip2region。</p>
        <div className="border border-slate-200 rounded-sm divide-y divide-slate-100" data-ip-source-order>
          {order.map((id, idx) => {
            const kind = SOURCE_KIND[id];
            const installed = kind ? Boolean(dbOf(kind)) : null;
            const on = !disabled.includes(id);
            return (
              <div key={id} className="flex items-center gap-2 px-2.5 py-1.5">
                <span className="w-5 text-center text-slate-400 font-mono">{idx + 1}</span>
                <label className="flex-1 min-w-0 inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={on}
                    aria-label={`启用 ${data?.sourceLabels[id] || id}`}
                    onChange={(e) => setDisabled((prev) => (e.target.checked ? prev.filter((x) => x !== id) : [...prev, id]))}
                    className="accent-brand-500"
                  />
                  <span className={`truncate ${on ? 'text-slate-800' : 'text-slate-400 line-through'}`}>{data?.sourceLabels[id] || id}</span>
                  {installed === false && <span className="text-[11px] text-amber-600 shrink-0">未安装</span>}
                  {installed === null && <span className="text-[11px] text-slate-400 shrink-0">./geoip 目录</span>}
                </label>
                <button type="button" aria-label={`${data?.sourceLabels[id] || id} 上移`} title="上移" disabled={idx === 0} onClick={() => setOrder((o) => moveIpSource(o, idx, -1))} className="p-1 text-slate-500 hover:text-brand-600 disabled:opacity-30"><ArrowUp className="w-4 h-4" /></button>
                <button type="button" aria-label={`${data?.sourceLabels[id] || id} 下移`} title="下移" disabled={idx === order.length - 1} onClick={() => setOrder((o) => moveIpSource(o, idx, 1))} className="p-1 text-slate-500 hover:text-brand-600 disabled:opacity-30"><ArrowDown className="w-4 h-4" /></button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!dirty || Boolean(busy)}
            onClick={() => void call('order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order, disabled }) }, undefined, '查询顺序已保存，立即生效')}
            className="px-3 py-1.5 rounded-sm bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-40"
          >
            保存顺序
          </button>
          {data && (
            <button type="button" disabled={Boolean(busy)} onClick={() => { setOrder(data.defaultOrder); setDisabled([]); }} className="px-3 py-1.5 border border-slate-300 rounded-sm hover:bg-slate-50 disabled:opacity-40">
              恢复默认
            </button>
          )}
        </div>
      </div>
      <p className="text-[11px] text-slate-400 leading-relaxed">如服务器前有 Nginx / OpenResty 反向代理，上传大文件需调大其 client_max_body_size（如 200m），或改用「从网址下载」（服务器直接从 GitHub 下载）。</p>
    </section>
  );
}
