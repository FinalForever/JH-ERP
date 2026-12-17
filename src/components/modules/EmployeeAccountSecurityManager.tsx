'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { appConfirm } from '@/lib/app-dialog';

interface StaffUser {
  id: string;
  username: string;
  name: string;
  role: 'ADMIN' | 'STAFF';
  roleLabel?: string | null;
  isActive: boolean;
}

export function EmployeeAccountSecurityManager() {
  const [users, setUsers] = useState<StaffUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [target, setTarget] = useState<StaffUser | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // v2.1.96：停用/重设密码的同步闩。旧代码只靠 `savingId` state（`toggleActive` 还先 await appConfirm 才上锁）——
  // 双击「停用」能发两次 PATCH，重设密码同理。
  const actionBusyRef = useRef(false);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const loadUsers = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/users', { cache: 'no-store', signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!response.ok) throw new Error(data.error || '无法读取员工账号');
      const items = Array.isArray(data.items) ? data.items as StaffUser[] : [];
      setUsers(items.filter((item) => item.role === 'STAFF'));
    } catch (cause) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : '无法读取员工账号');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void loadUsers(); }, [loadUsers]);

  function closeResetDialog() {
    setTarget(null);
    setNewPassword('');
    setConfirmPassword('');
    setError('');
  }

  async function toggleActive(user: StaffUser) {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    try {
      if (user.isActive && !(await appConfirm(`确定停用员工「${user.name}（${user.username}）」吗？停用后将立即拒绝登录并撤销其现有设备会话。`))) return;
      setSavingId(user.id);
      setError('');
      const response = await fetch('/api/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: user.id, isActive: !user.isActive }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || '状态更新失败');
      setNotice(user.isActive ? `已停用员工 ${user.username}` : `已启用员工 ${user.username}`);
      await loadUsers();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '状态更新失败');
    } finally {
      actionBusyRef.current = false;
      setSavingId('');
    }
  }

  async function resetPassword(event: React.FormEvent) {
    event.preventDefault();
    if (!target || actionBusyRef.current) return;
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }
    actionBusyRef.current = true;
    setSavingId(target.id);
    setError('');
    try {
      const response = await fetch('/api/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: target.id, newPassword }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || '重设密码失败');
      setNotice(`已重设员工 ${target.username} 的密码`);
      setTarget(null);
      setNewPassword('');
      setConfirmPassword('');
      await loadUsers();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重设密码失败');
    } finally {
      actionBusyRef.current = false;
      setSavingId('');
    }
  }

  return (
    <section className="space-y-3 rounded-sm border border-slate-200 p-4">
      <div>
        <h3 className="text-sm font-bold text-slate-800">员工账号安全管理</h3>
        <p className="mt-1 text-[11px] text-slate-500">仅列出本账套员工账号。管理员可强制重设员工密码或停用账号；不会读取或显示任何人的当前密码。</p>
      </div>
      {error && <p role="alert" className="text-red-600">{error}</p>}
      {notice && <p role="status" className="text-emerald-700">{notice}</p>}
      {loading ? <p className="text-slate-500">正在读取员工账号…</p> : users.length === 0 ? (
        <p className="text-slate-500">当前账套没有员工账号。</p>
      ) : (
        <div className="overflow-x-auto border border-slate-200 rounded-sm">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b">
              <tr>
                <th className="px-3 py-2">姓名 / 登录账号</th>
                <th className="px-3 py-2">角色</th>
                <th className="px-3 py-2">状态</th>
                <th className="px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((user) => (
                <tr key={user.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <div className="font-medium text-slate-800">{user.name}</div>
                    <div className="font-mono text-[11px] text-slate-500">{user.username}</div>
                  </td>
                  <td className="px-3 py-2">{user.roleLabel || '员工'}</td>
                  <td className="px-3 py-2">{user.isActive ? <span className="text-emerald-600">启用中</span> : <span className="text-slate-400">已停用</span>}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <button type="button" onClick={() => { setTarget(user); setNewPassword(''); setConfirmPassword(''); setError(''); }} className="text-brand-600 hover:underline mr-3">重设密码</button>
                    <button type="button" disabled={savingId === user.id} onClick={() => void toggleActive(user)} className="text-brand-600 hover:underline disabled:opacity-50">
                      {savingId === user.id ? '处理中…' : user.isActive ? '停用' : '启用'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {target && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={resetPassword} className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">重设员工密码：{target.username}</span>
              <button type="button" onClick={closeResetDialog} aria-label="关闭">×</button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-slate-600">当前密码不可查看。新密码需为 8–64 位（不超过 72 字节，中文等字符按 3 字节计），并至少包含一个英文字母和一个数字。</p>
              {error && <p role="alert" className="text-red-600">{error}</p>}
              <label className="block space-y-1">新密码
                <input required type="password" minLength={8} maxLength={64} autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="w-full h-9 px-2 border rounded-sm" />
              </label>
              <label className="block space-y-1">确认新密码
                <input required type="password" minLength={8} maxLength={64} autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className="w-full h-9 px-2 border rounded-sm" />
              </label>
              <div className="flex justify-end gap-2 pt-2 border-t">
                <button type="button" onClick={closeResetDialog} className="px-4 py-1.5 border rounded-sm">取消</button>
                <button type="submit" disabled={savingId === target.id} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm disabled:opacity-50">{savingId === target.id ? '正在重设…' : '确认重设'}</button>
              </div>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
