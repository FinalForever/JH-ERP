'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Laptop, Loader2, RefreshCw, Smartphone, UserX } from 'lucide-react';

type Session = {
  id: string;
  deviceType: 'PC' | 'MOBILE';
  deviceName: string;
  userAgent: string;
  ipAddress: string;
  lastSeenAt: string;
  createdAt: string;
  username: string;
  userName: string;
};
type Data = {
  sessions: Session[];
  limits: { pc: number; mobile: number };
  counts: { pc: number; mobile: number };
};

const input = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';
const card = 'rounded-xl border border-slate-200 bg-white p-4 sm:p-5';
function formatDate(value: string) {
  const date = new Date(value);
  // 固定东八区展示，不随浏览器本地时区漂移
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' });
}

export function DeviceSessionsManager() {
  const [data, setData] = useState<Data | null>(null);
  const [pc, setPc] = useState('');
  const [mobile, setMobile] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState('');
  const [confirmSession, setConfirmSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  // v2.1.96：保存限额 / 踢下线的同步闩（state 判定挡不住同一 tick 的连点）
  const busyRef = useRef(false);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/device-sessions', { cache: 'no-store', signal: controller.signal });
      const result = await response.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!response.ok) throw new Error(result.error || '无法读取设备会话；请确认当前账号有权限。');
      if (!Array.isArray(result.sessions) || !result.limits || !result.counts) throw new Error('设备会话接口返回数据格式不正确。');
      setData(result as Data);
      setPc(String(result.limits.pc));
      setMobile(String(result.limits.mobile));
    } catch (loadError) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setError(loadError instanceof Error ? loadError.message : '加载设备会话失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function saveLimits(event: React.FormEvent) {
    event.preventDefault();
    // v2.1.96：同步闩。旧代码只看 `saving` state，同一 tick 能发两次 PATCH
    if (busyRef.current) return;
    const values = { pc: Number(pc), mobile: Number(mobile) };
    if (!Number.isInteger(values.pc) || values.pc < 1 || values.pc > 100 || !Number.isInteger(values.mobile) || values.mobile < 1 || values.mobile > 100) {
      setError('设备限额必须为 1 至 100 的整数。');
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/device-sessions', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || '保存限额失败；可能是当前账号配置受限。');
      setNotice('设备限额已保存。');
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存限额失败');
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  }

  async function revoke(session: Session) {
    // v2.1.96：踢下线也是写操作。确认框里的「确认踢下线」按钮现在同时绑 disabled（见下方 JSX），
    // 入口再加同步闩——旧代码完全没有任何判定，双击就发两次 DELETE。
    if (busyRef.current) return;
    busyRef.current = true;
    setConfirmSession(null);
    setRemoving(session.id);
    setError('');
    setNotice('');
    try {
      const response = await fetch(`/api/device-sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || '踢下线失败；请确认会话仍有效且当前账号有权限。');
      setNotice('设备会话已撤销。');
      await load();
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : '撤销会话失败');
    } finally {
      busyRef.current = false;
      setRemoving('');
    }
  }

  return (
    <section className="space-y-4 text-slate-800">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">设备会话管理</h2>
          <p className="text-sm text-slate-500">限额按整个账套统计；达到上限后，新设备需由管理员先踢下一台设备。</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm disabled:opacity-50">
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />刷新
        </button>
      </header>
      {(error || notice) && <div role="status" className={`rounded-lg border px-3 py-2 text-sm ${error ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>{error || notice}</div>}
      {loading && !data ? <div className={card}>正在加载设备会话…</div> : !data ? (
        <div className={card}>暂时无法读取设备信息，请检查权限或重试。<button className="ml-3 underline" onClick={() => void load()}>重试</button></div>
      ) : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className={`${card} flex items-center gap-3`}><Laptop className="text-blue-700" /><div><div className="text-sm text-slate-500">电脑设备 PC</div><div className="font-semibold">{data.counts.pc} / {data.limits.pc} 台</div></div></div>
          <div className={`${card} flex items-center gap-3`}><Smartphone className="text-blue-700" /><div><div className="text-sm text-slate-500">移动设备 Mobile</div><div className="font-semibold">{data.counts.mobile} / {data.limits.mobile} 台</div></div></div>
        </div>
        <form onSubmit={saveLimits} className={`${card} grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end`}>
          <label className="text-sm">PC 设备限额<input className={`${input} mt-1`} type="number" min="1" max="100" step="1" value={pc} onChange={(event) => setPc(event.target.value)} /></label>
          <label className="text-sm">移动设备限额<input className={`${input} mt-1`} type="number" min="1" max="100" step="1" value={mobile} onChange={(event) => setMobile(event.target.value)} /></label>
          <button type="submit" disabled={saving} className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{saving ? <Loader2 size={16} className="animate-spin" /> : null}保存限额</button>
        </form>
        <div className={`${card} space-y-3`}>
          <h3 className="font-semibold">已登录设备 <span className="text-sm font-normal text-slate-500">({data.sessions.length})</span></h3>
          {data.sessions.length === 0 ? <p className="text-sm text-slate-500">暂无活跃设备会话。</p> : (
            <div className="space-y-3">
              {data.sessions.map((session) => <article key={session.id} className="flex flex-col gap-3 rounded-lg border border-slate-200 p-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 gap-3">
                  <div className="rounded-lg bg-slate-100 p-2 text-slate-700">{session.deviceType === 'PC' ? <Laptop size={19} /> : <Smartphone size={19} />}</div>
                  <div className="min-w-0">
                    <div className="font-medium">{session.deviceName || (session.deviceType === 'PC' ? '电脑设备' : '移动设备')} <span className="ml-1 text-xs text-slate-500">{session.deviceType}</span></div>
                    <div className="mt-1 space-y-1 break-all text-xs text-slate-500">
                      <div>登录账号：{session.userName || '未知用户'}（{session.username || '未知账号'}）</div>
                      <div>IP：{session.ipAddress || '未知'}</div>
                      <div>最近活动：{formatDate(session.lastSeenAt)}</div>
                      <div>登录时间：{formatDate(session.createdAt)}</div>
                      {session.userAgent && <div className="line-clamp-2">{session.userAgent}</div>}
                    </div>
                  </div>
                </div>
                <button type="button" disabled={removing === session.id} onClick={() => setConfirmSession(session)} className="inline-flex shrink-0 items-center justify-center gap-2 self-start rounded-lg border border-rose-200 px-3 py-2 text-sm text-rose-700 hover:bg-rose-50 disabled:opacity-50">
                  <UserX size={15} />{removing === session.id ? '处理中…' : '踢下线'}
                </button>
              </article>)}
            </div>
          )}
        </div>
      </>}
      {confirmSession && <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/40 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirmSession(null); }}>
        <section role="alertdialog" aria-modal="true" aria-labelledby="device-revoke-title" aria-describedby="device-revoke-description" className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
          <h3 id="device-revoke-title" className="text-lg font-semibold">确认踢下线设备</h3>
          <p id="device-revoke-description" className="mt-2 text-sm text-slate-600">确定让 {confirmSession.userName || confirmSession.username} 的设备“{confirmSession.deviceName || confirmSession.deviceType}”立即下线吗？该设备需要重新登录。</p>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmSession(null)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">取消</button>
            <button type="button" disabled={removing !== ''} onClick={() => void revoke(confirmSession)} className="rounded-lg bg-rose-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">确认踢下线</button>
          </div>
        </section>
      </div>}
    </section>
  );
}
