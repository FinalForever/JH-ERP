'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Plus, RefreshCw } from 'lucide-react';
import { appAlert, appConfirm } from '@/lib/app-dialog';
import { formatBusinessDateTime, parseBusinessDateTimeLocal } from '@/lib/business-date';
import { SuperAdminReauthDialog } from '@/components/superadmin/SuperAdminReauthDialog';

interface InviteRow {
  id: string;
  code: string;
  note: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  isActive: boolean;
  createdAt: string;
  status: 'ACTIVE' | 'EXPIRED' | 'USED_UP' | 'DISABLED';
}

type PendingInviteReauth =
  | { kind: 'create'; body: { code: string; note: string; maxUses: number | null; expiresAt: string | null } }
  | { kind: 'patch'; row: InviteRow; data: Record<string, unknown> }
  | { kind: 'delete'; row: InviteRow };

const STATUS_STYLE: Record<InviteRow['status'], [string, string]> = {
  ACTIVE: ['有效', 'bg-emerald-100 text-emerald-700'],
  EXPIRED: ['已过期', 'bg-slate-200 text-slate-600'],
  USED_UP: ['次数用完', 'bg-amber-100 text-amber-700'],
  DISABLED: ['已停用', 'bg-red-100 text-red-600'],
};

const VALIDITY_OPTIONS = [
  { value: 'forever', label: '永久有效' },
  { value: '1', label: '1 天' },
  { value: '3', label: '3 天' },
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: 'custom', label: '指定截止时间' },
];

function formatTime(iso: string | null): string {
  if (!iso) return '永久';
  // v2.1.94：有效期统一按 Asia/Shanghai（UTC+8）展示。旧代码用 `getFullYear()/getMonth()/getHours()`，
  // 取的是浏览器本地时区：海外电脑或改了时区的机器上，同一张邀请码过期时间能差一小时到一天。
  return formatBusinessDateTime(iso);
}

/** v1.52：注册邀请码列表（有效期 + 次数限制） */
export function InviteCodePanel({ onChanged, totpEnabled = false }: { onChanged?: () => void; totpEnabled?: boolean }) {
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState('');
  // v2.1.96：新建与行操作的同步闩（state 判定挡不住同一 tick 的连点）
  const createBusyRef = useRef(false);
  const rowBusyRef = useRef(false);
  // v2.2.78（M2）：邀请码增删改统一要求超管二次验证（密码 + 已开启时的 2FA 动态口令）
  const [pendingReauth, setPendingReauth] = useState<PendingInviteReauth | null>(null);
  const [form, setForm] = useState({ code: '', note: '', validity: '7', customEnd: '', unlimited: false, maxUses: '1' });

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
    try {
      const res = await fetch('/api/superadmin/invites', { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      // v2.1.94：「刷新」按钮就在旁边，接口 401/403/500 时旧代码只在 res.ok 时写列表，失败一片空白
      // 也不提示——看着像「邀请码全没了」。现在失败也把原因说清楚。
      if (!res.ok) {
        setInvites([]);
        appAlert(d.error || `读取邀请码列表失败（HTTP ${res.status}）`);
        return;
      }
      setInvites(d.invites || []);
    } catch {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      // v2.1.93：读取失败要有提示，旧代码只有 finally
      appAlert('读取邀请码列表失败，请检查服务器连接');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.93：邀请码创建是写操作，防重入（连点两次会生成两个码）。
    // v2.1.96：`creating` 是 state，同一 tick 连点两次都能过——改判同步 ref。
    if (createBusyRef.current) return;
    let expiresAt: string | null = null;
    if (form.validity === 'custom') {
      if (!form.customEnd) {
        appAlert('请选择截止时间');
        return;
      }
      // v2.1.95：datetime-local 给的是无时区的墙上时间，`new Date(值)` 会按**浏览器本地时区**解释，
      // 海外电脑／UTC 机器上截止时间能差出整整八小时。统一按东八区拼偏移量解析并校验非法值。
      const parsedEnd = parseBusinessDateTimeLocal(form.customEnd);
      if (!parsedEnd) {
        appAlert('截止时间格式不正确，请重新选择');
        return;
      }
      expiresAt = parsedEnd.toISOString();
    } else if (form.validity !== 'forever') {
      expiresAt = new Date(Date.now() + Number(form.validity) * 86400_000).toISOString();
    }
    const maxUses = form.unlimited ? null : Math.round(Number(form.maxUses));
    if (maxUses !== null && (!Number.isFinite(maxUses) || maxUses < 1)) {
      appAlert('可用次数至少 1 次');
      return;
    }
    createBusyRef.current = true;
    setCreating(true);
    try {
      setPendingReauth({
        kind: 'create',
        body: { code: form.code.trim(), note: form.note.trim(), maxUses, expiresAt },
      });
    } finally {
      createBusyRef.current = false;
      setCreating(false);
    }
  }

  async function patch(row: InviteRow, data: Record<string, unknown>) {
    if (rowBusyRef.current) return;
    rowBusyRef.current = true;
    setBusyId(row.id);
    try {
      setPendingReauth({ kind: 'patch', row, data });
    } finally {
      rowBusyRef.current = false;
      setBusyId('');
    }
  }

  async function remove(row: InviteRow) {
    // v2.1.96：锁在 `appConfirm` 之前拿。旧代码先 await 确认、回来才 setBusyId，
    // 确认框开着时能再弹一个，两个都确认就是两次 DELETE。
    if (rowBusyRef.current) return;
    rowBusyRef.current = true;
    try {
      if (!(await appConfirm(`确认删除邀请码「${row.code}」吗？已用它注册的账套不受影响。`))) return;
      setPendingReauth({ kind: 'delete', row });
    } finally {
      rowBusyRef.current = false;
    }
  }

  async function submitInviteReauth(password: string, totpCode: string): Promise<string | null> {
    const act = pendingReauth;
    if (!act) return null;
    try {
      const res = act.kind === 'create'
        ? await fetch('/api/superadmin/invites', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...act.body, password, totpCode }),
          })
        : act.kind === 'patch'
          ? await fetch('/api/superadmin/invites', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: act.row.id, ...act.data, password, totpCode }),
            })
          : await fetch(`/api/superadmin/invites?id=${encodeURIComponent(act.row.id)}`, {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password, totpCode }),
            });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return d.error || '操作失败';
      setPendingReauth(null);
      if (act.kind === 'create') setForm((f) => ({ ...f, code: '', note: '' }));
      await load();
      onChanged?.();
      return null;
    } catch {
      appAlert('新建邀请码失败，请检查服务器连接');
      return '操作失败，请检查服务器连接';
    }
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      appAlert(`邀请码：${code}`);
    }
  }

  return (
    <div className="space-y-3">
      <form onSubmit={create} className="flex flex-wrap items-end gap-2 p-3 bg-white border border-slate-200 rounded-lg">
        <label className="space-y-1">
          <span className="block text-slate-600">邀请码（留空自动生成）</span>
          <input
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value })}
            placeholder="自动生成 8 位"
            maxLength={40}
            className="w-36 h-8 px-2 border border-slate-300 rounded-sm font-mono"
          />
        </label>
        <label className="space-y-1">
          <span className="block text-slate-600">有效期</span>
          <select
            value={form.validity}
            onChange={(e) => setForm({ ...form, validity: e.target.value })}
            className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
          >
            {VALIDITY_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {form.validity === 'custom' && (
          <label className="space-y-1">
            <span className="block text-slate-600">截止时间</span>
            <input
              type="datetime-local"
              value={form.customEnd}
              onChange={(e) => setForm({ ...form, customEnd: e.target.value })}
              className="h-8 px-2 border border-slate-300 rounded-sm"
            />
          </label>
        )}
        <label className="space-y-1">
          <span className="block text-slate-600">可用次数</span>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={1}
              disabled={form.unlimited}
              value={form.maxUses}
              onChange={(e) => setForm({ ...form, maxUses: e.target.value })}
              className="w-20 h-8 px-2 border border-slate-300 rounded-sm disabled:bg-slate-100"
            />
            <label className="flex items-center gap-1 text-slate-600">
              <input type="checkbox" checked={form.unlimited} onChange={(e) => setForm({ ...form, unlimited: e.target.checked })} />
              不限次数
            </label>
          </div>
        </label>
        <label className="space-y-1">
          <span className="block text-slate-600">备注（选填）</span>
          <input
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
            maxLength={60}
            className="w-40 h-8 px-2 border border-slate-300 rounded-sm"
          />
        </label>
        <button
          type="submit"
          disabled={creating}
          className="h-8 px-3.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center gap-1 disabled:opacity-50"
        >
          <Plus className="w-3.5 h-3.5" /> {creating ? '生成中...' : '新建邀请码'}
        </button>
        <button type="button" onClick={load} className="h-8 px-3 border border-slate-300 rounded-sm text-slate-600 hover:bg-slate-50 flex items-center gap-1">
          <RefreshCw className="w-3.5 h-3.5" /> 刷新
        </button>
      </form>

      <div className="border border-slate-200 rounded-lg overflow-x-auto bg-white">
        <table className="erp-list-table w-full text-left text-xs">
          <thead className="bg-[#f2f5f9] text-slate-600 border-b">
            <tr>
              <th className="py-2 px-3">邀请码</th>
              <th className="py-2 px-3">状态</th>
              <th className="py-2 px-3">已用 / 可用次数</th>
              <th className="py-2 px-3">有效期至</th>
              <th className="py-2 px-3">备注</th>
              <th className="py-2 px-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-slate-400">正在加载...</td>
              </tr>
            ) : invites.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-slate-400">还没有邀请码</td>
              </tr>
            ) : (
              invites.map((row) => {
                const [label, cls] = STATUS_STYLE[row.status];
                return (
                  <tr key={row.id} className={row.status === 'ACTIVE' ? '' : 'text-slate-400'}>
                    <td className="py-2 px-3 font-mono font-semibold text-slate-800 whitespace-nowrap">
                      {row.code}
                      <button type="button" onClick={() => copy(row.code)} className="ml-1.5 text-slate-400 hover:text-brand-600 align-middle" aria-label="复制邀请码">
                        <Copy className="w-3.5 h-3.5 inline" />
                      </button>
                    </td>
                    <td className="py-2 px-3">
                      <span className={`px-2 py-0.5 rounded-full text-[11px] ${cls}`}>{label}</span>
                    </td>
                    <td className="py-2 px-3 font-mono">
                      {row.usedCount} / {row.maxUses ?? '不限'}
                    </td>
                    <td className="py-2 px-3 font-mono whitespace-nowrap">{formatTime(row.expiresAt)}</td>
                    <td className="py-2 px-3">{row.note || '-'}</td>
                    <td className="py-2 px-2 text-right"><span className="erp-op-actions">
                      <button type="button" disabled={busyId === row.id} onClick={() => patch(row, { isActive: !row.isActive })} className="text-amber-600 hover:underline disabled:opacity-50">
                        {busyId === row.id ? '处理中...' : row.isActive ? '停用' : '启用'}
                      </button>
                      <button type="button" disabled={busyId === row.id} onClick={() => remove(row)} className="text-red-600 hover:underline disabled:opacity-50">
                        删除
                      </button>
                    </span></td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {pendingReauth && (
        <SuperAdminReauthDialog
          title={pendingReauth.kind === 'create' ? '新建注册邀请码' : pendingReauth.kind === 'patch' ? '修改注册邀请码' : '删除注册邀请码'}
          totpEnabled={totpEnabled}
          confirmLabel="确认执行"
          description={
            pendingReauth.kind === 'create'
              ? `即将新建一个注册邀请码，允许他人用它在登录页注册新主账号（账套）。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
              : pendingReauth.kind === 'patch'
                ? `即将修改邀请码「${pendingReauth.row.code}」的状态/次数/备注。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                : `即将删除邀请码「${pendingReauth.row.code}」，已用它注册的账套不受影响。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
          }
          onSubmit={submitInviteReauth}
          onClose={() => setPendingReauth(null)}
        />
      )}
    </div>
  );
}
