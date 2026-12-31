'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, DatabaseBackup, RefreshCw, RotateCcw, Save, Trash2 } from 'lucide-react';
import { appAlert, appConfirm } from '@/lib/app-dialog';
import { SuperAdminReauthDialog } from './SuperAdminReauthDialog';

interface PolicyRow {
  id: string;
  accountCode: string;
  shopName: string;
  remark?: string;
  schemaName: string;
  isActive: boolean;
  policy: { enabled: boolean; intervalHours: number; keepCount: number; lastRunAt: string | null; lastError: string | null };
  backupCount: number;
  lastAutoBackupAt: string | null;
  totalBytes: number;
}

interface BackupRow {
  id: string;
  tenantId: string | null;
  schemaName: string;
  accountCode: string;
  shopName: string;
  kind: string;
  kindLabel: string;
  rotates: boolean;
  sizeBytes: number;
  rowCount: number;
  attachmentCount: number;
  summary: { products?: number; customers?: number; salesOrders?: number; purchaseOrders?: number; users?: number } | null;
  note: string;
  createdBy: string;
  createdAt: string;
  tenantDeleted: boolean;
}

const INTERVAL_PRESETS = [
  { hours: 6, label: '每 6 小时' },
  { hours: 12, label: '每 12 小时' },
  { hours: 24, label: '每天' },
  { hours: 48, label: '每 2 天' },
  { hours: 168, label: '每周' },
];

function fmtTime(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  // v2.1.93：备份时间按 Asia/Shanghai 展示（旧代码用浏览器本地时区）
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

type Draft = { enabled: boolean; intervalHours: string; keepCount: string };

/** v1.52：账套定时全量备份（仅超级管理员可见） */
export function TenantBackupPanel({ totpEnabled, onChanged }: { totpEnabled: boolean; onChanged?: () => void }) {
  const [rows, setRows] = useState<PolicyRow[]>([]);
  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [busyTenant, setBusyTenant] = useState('');
  // v2.1.96：保存策略/立即备份的同步闩（state 要等下一次渲染才生效，同一 tick 的第二次点击拦不住）
  const busyTenantRef = useRef(false);
  const [filter, setFilter] = useState('all');
  const [restoreTarget, setRestoreTarget] = useState<BackupRow | null>(null);
  const [restoreTo, setRestoreTo] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<BackupRow | null>(null);
  // v2.2.78（N4）：保存（含关闭）备份策略与立即备份均需超管二次验证
  const [policyTarget, setPolicyTarget] = useState<PolicyRow | null>(null);
  const [runTarget, setRunTarget] = useState<PolicyRow | null>(null);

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
      const res = await fetch('/api/superadmin/backups', { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!res.ok) {
        appAlert(d.error || '读取备份列表失败');
        return;
      }
      setRows(d.tenants || []);
      setBackups(d.backups || []);
      const next: Record<string, Draft> = {};
      for (const t of (d.tenants || []) as PolicyRow[]) {
        next[t.id] = { enabled: t.policy.enabled, intervalHours: String(t.policy.intervalHours), keepCount: String(t.policy.keepCount) };
      }
      setDrafts(next);
    } catch {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      // v2.1.93：旧代码只 finally，网络中断时列表静默停在空白/旧数据
      appAlert('读取备份列表失败，请检查服务器连接');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visibleBackups = useMemo(() => {
    if (filter === 'all') return backups;
    if (filter === 'deleted') return backups.filter((b) => b.tenantDeleted);
    return backups.filter((b) => b.schemaName === filter);
  }, [backups, filter]);

  const hasDeleted = backups.some((b) => b.tenantDeleted);

  async function savePolicy(t: PolicyRow) {
    // v2.1.96：`busyTenant` 是 state，setState 还没生效时同一个 tick 里能连进两次——而且旧代码的锁在
    // `await appConfirm` 之后，确认框开着时能再弹一个，两个都确认就是两次 PATCH（保留份数改两次、立即删备份）。
    if (busyTenantRef.current) return;
    busyTenantRef.current = true;
    try {
      const d = drafts[t.id];
      const intervalHours = Number(d.intervalHours);
      const keepCount = Number(d.keepCount);
      if (!Number.isFinite(intervalHours) || !Number.isFinite(keepCount)) {
        appAlert('请输入有效的备份间隔与保留份数');
        return;
      }
      if (keepCount < t.policy.keepCount) {
        const autoCount = backups.filter((b) => b.schemaName === t.schemaName && b.kind === 'AUTO').length;
        if (autoCount > keepCount && !(await appConfirm(`保留份数从 ${t.policy.keepCount} 改为 ${keepCount}，将在下次定时备份轮换时生效（现有备份不会被立即删除），确定保存吗？`))) return;
      }
      // v2.2.78（N4）：保存（含关闭定时备份）前先弹超管二次验证，验证通过后由 submitPolicy 提交 PATCH
      setPolicyTarget(t);
    } finally {
      busyTenantRef.current = false;
    }
  }

  async function submitPolicy(t: PolicyRow, password: string, totpCode: string): Promise<string | null> {
    const d = drafts[t.id];
    const intervalHours = Number(d.intervalHours);
    const keepCount = Number(d.keepCount);
    if (busyTenantRef.current) return '操作进行中，请稍候';
    busyTenantRef.current = true;
    setBusyTenant(t.id);
    try {
      const res = await fetch('/api/superadmin/backups', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: t.id, enabled: d.enabled, intervalHours, keepCount, password, totpCode }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return r.error || '保存失败';
      setPolicyTarget(null);
      await load();
      onChanged?.();
      return null;
    } catch {
      // v2.1.93：网络中断/非 JSON 响应要有明确提示，旧代码只有 finally
      appAlert('保存备份策略失败，请检查服务器连接');
      return '保存备份策略失败，请检查服务器连接';
    } finally {
      busyTenantRef.current = false;
      setBusyTenant('');
    }
  }

  async function runNow(t: PolicyRow) {
    // v2.1.96：手动备份是重操作（整库导出+打包），同一账套双击两次会跑两遍、生成两份自动备份之外的副本
    if (busyTenantRef.current) return;
    busyTenantRef.current = true;
    try {
      // v2.2.78（N4）：立即备份前先弹超管二次验证，验证通过后由 submitRun 提交 POST action=run
      setRunTarget(t);
    } finally {
      busyTenantRef.current = false;
    }
  }

  async function submitRun(t: PolicyRow, password: string, totpCode: string): Promise<string | null> {
    if (busyTenantRef.current) return '操作进行中，请稍候';
    busyTenantRef.current = true;
    setBusyTenant(t.id);
    try {
      const res = await fetch('/api/superadmin/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run', tenantId: t.id, password, totpCode }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return r.error || '备份失败';
      setRunTarget(null);
      appAlert(`账套 ${t.accountCode} 已完成手动备份（${r.backup.rowCount} 行数据、${r.backup.attachmentCount} 个附件，${fmtSize(r.backup.sizeBytes)}）。手动备份不参与自动轮换。`);
      await load();
      onChanged?.();
      return null;
    } catch {
      appAlert('手动备份请求未能完成，请刷新列表确认是否已经生成备份');
      return '手动备份请求未能完成，请刷新列表确认是否已经生成备份';
    } finally {
      busyTenantRef.current = false;
      setBusyTenant('');
    }
  }

  async function submitRestore(password: string, totpCode: string): Promise<string | null> {
    if (!restoreTarget) return null;
    if (!restoreTo) return '请选择要恢复到的目标账套';
    try {
      const res = await fetch('/api/superadmin/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restore', backupId: restoreTarget.id, targetTenantId: restoreTo, password, totpCode }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return r.error || '恢复失败';
      const target = rows.find((t) => t.id === restoreTo);
      setRestoreTarget(null);
      appAlert(`已恢复到账套 ${target?.accountCode || ''}：写回 ${r.rowCount} 行数据，补回 ${r.attachmentsRestored} 个附件。恢复前的数据已另存为一份「超管恢复前自动备份」；该账套所有员工需要重新登录。`);
      await load();
      onChanged?.();
      return null;
    } catch {
      return '恢复失败：网络错误，请检查连接后重试（恢复可能未执行，请刷新列表确认）';
    }
  }

  async function submitDelete(password: string, totpCode: string): Promise<string | null> {
    if (!deleteTarget) return null;
    try {
      const res = await fetch('/api/superadmin/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', backupId: deleteTarget.id, password, totpCode }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return r.error || '删除失败';
      setDeleteTarget(null);
      await load();
      onChanged?.();
      return null;
    } catch {
      return '删除失败：网络错误，请检查连接后重试（删除可能未执行，请刷新列表确认）';
    }
  }

  function openRestore(b: BackupRow) {
    const sameTenant = rows.find((t) => t.schemaName === b.schemaName);
    setRestoreTo(sameTenant?.id || '');
    setRestoreTarget(b);
  }

  const restoreCandidates = restoreTarget
    ? rows.filter((t) => (t.schemaName === 'public') === (restoreTarget.schemaName === 'public'))
    : [];

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-bold text-sm text-slate-800 flex items-center gap-1.5">
              <DatabaseBackup className="w-4 h-4 text-brand-500" /> 账套定时全量备份
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
              每个账套单独设置备份间隔与保留份数，超过份数自动删除最早的定时备份。备份只有超级管理员能看到，账套管理员看不到；
              账套执行「系统初始化」或导入备份前，系统会自动另存一份不参与轮换的备份，后悔时可在这里恢复。
            </p>
          </div>
          <button type="button" onClick={load} className="px-3 py-1.5 border border-slate-300 hover:bg-slate-50 rounded-sm text-slate-600 flex items-center gap-1">
            <RefreshCw className="w-3.5 h-3.5" /> 刷新
          </button>
        </div>

        <div className="border border-slate-200 rounded-lg overflow-x-auto">
          <table className="erp-list-table w-full text-left text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b">
              <tr>
                <th className="py-2.5 px-3">账套</th>
                <th className="py-2.5 px-3">定时备份</th>
                <th className="py-2.5 px-3">间隔</th>
                <th className="py-2.5 px-3">保留份数</th>
                <th className="py-2.5 px-3">最近定时备份</th>
                <th className="py-2.5 px-3">全部备份</th>
                <th className="py-2.5 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">正在加载...</td>
                </tr>
              ) : (
                rows.map((t) => {
                  const d = drafts[t.id] || { enabled: false, intervalHours: '24', keepCount: '7' };
                  const preset = INTERVAL_PRESETS.some((p) => String(p.hours) === d.intervalHours);
                  return (
                    <tr key={t.id} className={t.isActive ? '' : 'bg-slate-50/60 text-slate-400'}>
                      <td className="py-2.5 px-3">
                        <div className="font-mono font-semibold text-slate-800">{t.accountCode}</div>
                        <div className="text-[11px] text-slate-500">{t.shopName}{t.isActive ? '' : '（已停用，暂停定时备份）'}</div>
                        {t.remark && <div className="text-[11px] text-amber-700 max-w-[200px] truncate" title={t.remark}>备注：{t.remark}</div>}
                      </td>
                      <td className="py-2.5 px-3">
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={d.enabled}
                            onChange={(e) => setDrafts({ ...drafts, [t.id]: { ...d, enabled: e.target.checked } })}
                            className="w-4 h-4 accent-brand-500"
                          />
                          {d.enabled ? '开启' : '关闭'}
                        </label>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <select
                          value={preset ? d.intervalHours : 'custom'}
                          onChange={(e) =>
                            setDrafts({ ...drafts, [t.id]: { ...d, intervalHours: e.target.value === 'custom' ? (preset ? '3' : d.intervalHours) : e.target.value } })
                          }
                          className="h-7 px-1.5 border border-slate-300 rounded-sm bg-white"
                        >
                          {INTERVAL_PRESETS.map((p) => (
                            <option key={p.hours} value={String(p.hours)}>
                              {p.label}
                            </option>
                          ))}
                          <option value="custom">自定义小时</option>
                        </select>
                        {!preset && (
                          <span className="ml-1.5">
                            每
                            <input
                              type="number"
                              min={1}
                              max={720}
                              value={d.intervalHours}
                              onChange={(e) => setDrafts({ ...drafts, [t.id]: { ...d, intervalHours: e.target.value } })}
                              className="w-14 h-7 mx-1 px-1.5 border border-slate-300 rounded-sm"
                            />
                            小时
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={d.keepCount}
                          onChange={(e) => setDrafts({ ...drafts, [t.id]: { ...d, keepCount: e.target.value } })}
                          className="w-16 h-7 px-1.5 border border-slate-300 rounded-sm"
                        />{' '}
                        份
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-mono">{fmtTime(t.lastAutoBackupAt)}</div>
                        {t.policy.lastError && <div className="text-[11px] text-red-500 max-w-[220px] truncate" title={t.policy.lastError}>上次失败：{t.policy.lastError}</div>}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {t.backupCount} 份 · {fmtSize(t.totalBytes)}
                      </td>
                      <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                        <button
                          type="button"
                          disabled={busyTenant === t.id}
                          onClick={() => savePolicy(t)}
                          className="text-brand-600 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          <Save className="w-3.5 h-3.5" /> 保存
                        </button>
                        <button
                          type="button"
                          disabled={busyTenant === t.id}
                          onClick={() => runNow(t)}
                          className="text-emerald-600 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          <Archive className="w-3.5 h-3.5" /> {busyTenant === t.id ? '处理中...' : '立即备份'}
                        </button>
                        <button type="button" onClick={() => setFilter(t.schemaName)} className="text-slate-600 hover:underline">
                          查看备份
                        </button>
                      </span></td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold text-sm text-slate-800">备份记录（{visibleBackups.length} 份）</h2>
          <select value={filter} onChange={(e) => setFilter(e.target.value)} className="h-8 px-2 border border-slate-300 rounded-sm bg-white">
            <option value="all">全部账套</option>
            {rows.map((t) => (
              <option key={t.id} value={t.schemaName}>
                {t.accountCode}（{t.shopName}）{t.remark ? ` · ${t.remark}` : ''}
              </option>
            ))}
            {hasDeleted && <option value="deleted">已删除账套的备份</option>}
          </select>
        </div>
        <div className="border border-slate-200 rounded-lg overflow-x-auto">
          <table className="erp-list-table w-full text-left text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b">
              <tr>
                <th className="py-2.5 px-3">备份时间</th>
                <th className="py-2.5 px-3">账套</th>
                <th className="py-2.5 px-3">类型</th>
                <th className="py-2.5 px-3">内容</th>
                <th className="py-2.5 px-3">大小</th>
                <th className="py-2.5 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleBackups.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">暂无备份</td>
                </tr>
              ) : (
                visibleBackups.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">{fmtTime(b.createdAt)}</td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span className="font-mono font-semibold">{b.accountCode}</span>
                      {b.tenantDeleted && <span className="ml-1.5 px-1.5 py-0.5 text-[10px] rounded-sm bg-red-50 text-red-600 border border-red-200">账套已删除</span>}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span className={`px-2 py-0.5 rounded-full text-[11px] ${b.rotates ? 'bg-slate-100 text-slate-600' : 'bg-amber-50 text-amber-700 border border-amber-200'}`}>
                        {b.kindLabel}
                      </span>
                      {!b.rotates && <div className="text-[10px] text-slate-400 mt-0.5">不自动删除</div>}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">
                      商品 {b.summary?.products ?? 0} · 客户 {b.summary?.customers ?? 0} · 销售单 {b.summary?.salesOrders ?? 0} · 进货单 {b.summary?.purchaseOrders ?? 0} · 员工 {b.summary?.users ?? 0} · 附件 {b.attachmentCount}
                      {b.note && <div className="text-[11px] text-slate-400">{b.note}</div>}
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">{fmtSize(b.sizeBytes)}</td>
                    <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                      <button type="button" onClick={() => openRestore(b)} className="text-brand-600 hover:underline inline-flex items-center gap-1">
                        <RotateCcw className="w-3.5 h-3.5" /> 恢复
                      </button>
                      <button type="button" onClick={() => setDeleteTarget(b)} className="text-red-600 hover:underline inline-flex items-center gap-1">
                        <Trash2 className="w-3.5 h-3.5" /> 删除
                      </button>
                    </span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {restoreTarget && (
        <SuperAdminReauthDialog
          title="恢复账套备份"
          totpEnabled={totpEnabled}
          confirmLabel="确认恢复"
          canSubmit={Boolean(restoreTo)}
          description={`把账套「${restoreTarget.accountCode}」在 ${fmtTime(restoreTarget.createdAt)} 的备份（${restoreTarget.kindLabel}）恢复到下面选择的账套。\n目标账套现有的业务数据、员工账号与设置会被备份内容整体替换（审计日志保留）；恢复前会自动另存一份当前数据，恢复后该账套所有人需要重新登录。`}
          onSubmit={submitRestore}
          onClose={() => setRestoreTarget(null)}
        >
          <label className="block space-y-1">
            <span className="text-slate-600">恢复到账套</span>
            <select value={restoreTo} onChange={(e) => setRestoreTo(e.target.value)} className="w-full h-8 px-2 border border-slate-300 rounded-sm bg-white">
              <option value="">请选择</option>
              {restoreCandidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.accountCode}（{t.shopName}）{t.schemaName === restoreTarget.schemaName ? ' · 原账套' : ''}
                </option>
              ))}
            </select>
            {restoreTarget.tenantDeleted && (
              <span className="block text-[11px] text-amber-600">原账套已删除：可先在「主账号与注册管理」新建一个账套，再恢复到它。</span>
            )}
          </label>
        </SuperAdminReauthDialog>
      )}

      {deleteTarget && (
        <SuperAdminReauthDialog
          title="删除账套备份"
          totpEnabled={totpEnabled}
          confirmLabel="确认删除"
          description={`永久删除账套「${deleteTarget.accountCode}」在 ${fmtTime(deleteTarget.createdAt)} 的备份（${deleteTarget.kindLabel}），删除后无法找回。`}
          onSubmit={submitDelete}
          onClose={() => setDeleteTarget(null)}
        />
      )}

      {policyTarget && (
        <SuperAdminReauthDialog
          title="保存账套定时备份策略"
          totpEnabled={totpEnabled}
          confirmLabel="确认保存"
          danger={false}
          description={`保存账套「${policyTarget.accountCode}」的定时备份策略：${drafts[policyTarget.id]?.enabled ? '开启' : '关闭'}，每 ${drafts[policyTarget.id]?.intervalHours || '-'} 小时，保留 ${drafts[policyTarget.id]?.keepCount || '-'} 份。关闭后该账套不再自动定时备份。`}
          onSubmit={(password, totpCode) => submitPolicy(policyTarget, password, totpCode)}
          onClose={() => setPolicyTarget(null)}
        />
      )}

      {runTarget && (
        <SuperAdminReauthDialog
          title="立即备份账套"
          totpEnabled={totpEnabled}
          confirmLabel="确认备份"
          danger={false}
          description={`立即为账套「${runTarget.accountCode}」创建一份手动全量备份（整库导出并打包附件，不参与自动轮换）。`}
          onSubmit={(password, totpCode) => submitRun(runTarget, password, totpCode)}
          onClose={() => setRunTarget(null)}
        />
      )}
    </div>
  );
}
