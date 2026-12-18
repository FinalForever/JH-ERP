'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, ShieldCheck, Users, X, CheckCircle2, ArrowLeft } from 'lucide-react';
import { CurrentUser } from '@/lib/types';
import {
  ADMIN_ONLY_PERMISSION_KEYS,
  PERMISSION_MODULES,
  SENSITIVE_PERMISSIONS,
  buildPermissionMap,
  sanitizeRolePermissions,
} from '@/lib/permissions';

interface ManagedUser {
  id: string;
  username: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  role: 'ADMIN' | 'STAFF';
  roleLabel?: string | null;
  customRoleId?: string | null;
  isActive: boolean;
  totpEnabled: boolean;
}

interface RoleItem {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  baseRole: 'ADMIN' | 'STAFF';
  permissions: Record<string, boolean>;
  userCount: number;
}

interface RolePermissionsManagerProps {
  currentUser: CurrentUser;
  onCurrentUserUpdated?: (patch: Partial<CurrentUser>) => void;
}

export function RolePermissionsManager({
  currentUser,
  onCurrentUserUpdated,
}: RolePermissionsManagerProps) {
  const [tab, setTab] = useState<'users' | 'roles'>('users');
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [notice, setNotice] = useState('');
  // v2.1.93：用户/角色列表加载失败时把错误亮出来并给重试入口。旧代码直接 `await uRes.json()`：
  // 503/403 的 HTML 或空响应会当场抛错（未捕获）、或返回非数组被静默吞掉，页面就停在 0 个用户/角色，
  // 看起来像「系统里没有任何账号」，管理员以为数据丢了。
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);

  // 新增/编辑用户弹窗
  const [userModal, setUserModal] = useState<{
    mode: 'create' | 'edit';
    id?: string;
    username: string;
    name: string;
    phone: string;
    email: string;
    password: string;
    customRoleId: string;
    role: 'ADMIN' | 'STAFF';
  } | null>(null);
  const [passwordResetTarget, setPasswordResetTarget] = useState<ManagedUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [confirmResetPassword, setConfirmResetPassword] = useState('');

  // 编辑/新增角色权限矩阵状态（对标图 35 & 36）
  const [editingRole, setEditingRole] = useState<{
    id?: string;
    name: string;
    description: string;
    isSystem: boolean;
    baseRole: 'ADMIN' | 'STAFF';
    permissions: Record<string, boolean>;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  /** v2.1.95：员工/角色写操作的同步防重入闩（`saving` 是异步 state，同一 tick 内的第二次提交拦不住）。 */
  const savingRef = useRef(false);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const [uRes, rRes] = await Promise.all([
        fetch('/api/users', { signal: controller.signal }),
        fetch('/api/roles', { signal: controller.signal }),
      ]);
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!uRes.ok || !rRes.ok) {
        const failed = !uRes.ok ? uRes : rRes;
        const body = await failed.json().catch(() => ({}));
        if (controller.signal.aborted || seq !== loadSeqRef.current) return;
        throw new Error(typeof body?.error === 'string' ? body.error : `加载失败（HTTP ${failed.status}）`);
      }
      const uData = await uRes.json().catch(() => ({}));
      const rData = await rRes.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!Array.isArray(uData.items) || !Array.isArray(rData.items)) {
        throw new Error('返回数据格式异常，请稍后重试');
      }
      setUsers(uData.items);
      setRoles(rData.items);
      setLoadError('');
    } catch (error) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setLoadError(error instanceof Error && error.message ? error.message : '加载用户与角色失败，请稍后重试');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current); }, []);
  function flash(msg: string) {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => { setNotice(''); noticeTimerRef.current = null; }, 2500);
  }

  function openCreateUser() {
    const defaultStaffRole = roles.find((r) => r.name === '销售') || roles.find((r) => r.baseRole === 'STAFF');
    setUserModal({
      mode: 'create',
      username: '',
      name: '',
      phone: '',
      email: '',
      password: '',
      customRoleId: defaultStaffRole?.id || '',
      role: 'STAFF',
    });
  }

  function openEditUser(u: ManagedUser) {
    setUserModal({
      mode: 'edit',
      id: u.id,
      username: u.username,
      name: u.name,
      phone: u.phone || '',
      email: u.email || '',
      password: '',
      customRoleId: u.customRoleId || '',
      role: u.role,
    });
  }

  async function handleSaveUser(e: React.FormEvent) {
    e.preventDefault();
    if (!userModal) return;
    // v2.1.93/v2.1.95：防重入——旧代码只有按钮 disabled，回车连按/慢网重复提交仍会发出两个 POST/PATCH
    // （创建用户会撞 username 唯一键，改档会两次写审计）。
    if (savingRef.current) return;
    // v2.2.38：未选角色时下拉框看起来默认选了第一项、实际提交的是空值；改为先校验并拒绝提交。
    if (!userModal.customRoleId) {
      appAlert('请先选择分配角色');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const selectedRole = roles.find((r) => r.id === userModal.customRoleId);
      if (userModal.mode === 'create') {
        const res = await fetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: userModal.username.trim(),
            name: userModal.name.trim(),
            phone: userModal.phone.trim() || null,
            email: userModal.email.trim() || null,
            password: userModal.password,
            customRoleId: userModal.customRoleId || null,
            role: selectedRole?.baseRole || userModal.role,
          }),
        });
        // v2.1.93：网关/反代返回 HTML 错误页时 `res.json()` 直接抛，旧代码连提示都没有
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '创建用户失败');
          return;
        }
        flash(`已新增用户 ${userModal.username.trim()}`);
      } else {
        const payload: Record<string, unknown> = {
          id: userModal.id,
          name: userModal.name.trim(),
          phone: userModal.phone.trim() || null,
          email: userModal.email.trim() || null,
          customRoleId: userModal.customRoleId || null,
          role: selectedRole?.baseRole || userModal.role,
          roleLabel: selectedRole?.name || null,
        };
        const res = await fetch('/api/users', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '保存用户失败');
          return;
        }
        if (userModal.id === currentUser.id && onCurrentUserUpdated) {
          onCurrentUserUpdated({ name: d.user.name, roleLabel: d.user.roleLabel });
        }
        flash(`已更新用户 ${userModal.username}`);
      }
      setUserModal(null);
      await loadAll();
    } catch (err) {
      // v2.1.93：旧代码没有 catch，网络错误/非 JSON 响应时弹窗既不关也不提示，用户以为卡死
      appAlert(`保存用户失败：${err instanceof Error && err.message ? err.message : '请检查服务器连接'}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function toggleUserActive(u: ManagedUser) {
    // v2.1.95：停用/启用是写操作（会撤销对方设备会话），锁必须在 appConfirm 之前拿
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      if (u.isActive && !(await appConfirm(`确定停用员工「${u.name}（${u.username}）」吗？停用后将立即拒绝登录并撤销其现有设备会话。`))) return;
      try {
        const res = await fetch('/api/users', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: u.id, isActive: !u.isActive }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '操作失败');
          return;
        }
        await loadAll();
      } catch {
        appAlert('操作失败，请检查服务器连接');
      }
    } finally {
      savingRef.current = false;
    }
  }

  function openPasswordReset(u: ManagedUser) {
    setPasswordResetTarget(u);
    setResetPassword('');
    setConfirmResetPassword('');
  }

  async function handlePasswordReset(e: React.FormEvent) {
    e.preventDefault();
    if (!passwordResetTarget) return;
    if (resetPassword !== confirmResetPassword) {
      appAlert('两次输入的新密码不一致');
      return;
    }
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await fetch('/api/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: passwordResetTarget.id, newPassword: resetPassword }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '重设密码失败');
        return;
      }
      flash(`已重设员工 ${passwordResetTarget.username} 的密码`);
      setPasswordResetTarget(null);
      setResetPassword('');
      setConfirmResetPassword('');
      await loadAll();
    } catch {
      // v2.1.93：网络中断时旧代码没有 catch，重设密码失败没有任何提示
      appAlert('重设密码失败，请检查服务器连接');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function deleteUser(u: ManagedUser) {
    // v2.1.95：删除用户不可逆，锁在 appConfirm 之前拿（否则确认框开着时能弹出第二个）
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      if (!(await appConfirm(`确定要删除用户「${u.name} (${u.username})」吗？删除后该账号将无法登录。`))) return;
      try {
        const res = await fetch(`/api/users?id=${encodeURIComponent(u.id)}`, { method: 'DELETE' });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '删除失败');
          return;
        }
        flash(`已删除用户 ${u.username}`);
        await loadAll();
      } catch {
        appAlert('删除用户失败，请检查服务器连接');
      }
    } finally {
      savingRef.current = false;
    }
  }

  function setPermsBatch(keys: string[], checked: boolean) {
    setEditingRole((prev) => {
      if (!prev) return prev;
      const allowAdminOnly = prev.baseRole === 'ADMIN';
      const next = { ...prev.permissions };
      for (const k of keys) {
        if (!allowAdminOnly && ADMIN_ONLY_PERMISSION_KEYS.has(k)) continue;
        next[k] = checked;
      }
      return { ...prev, permissions: next };
    });
  }

  async function handleSaveRole() {
    if (!editingRole) return;
    if (savingRef.current) return;
    if (!editingRole.name.trim()) {
      appAlert('请输入角色名称');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const isNew = !editingRole.id;
      const res = await fetch('/api/roles', {
        method: isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(editingRole.id ? { id: editingRole.id } : {}),
          name: editingRole.name.trim(),
          description: editingRole.description.trim(),
          baseRole: editingRole.baseRole,
          permissions: editingRole.permissions,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '保存角色失败');
        return;
      }
      flash(`角色「${editingRole.name.trim()}」权限已保存`);
      setEditingRole(null);
      await loadAll();
    } catch (err) {
      appAlert(`保存角色失败：${err instanceof Error && err.message ? err.message : '请检查服务器连接'}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handleDeleteRole(r: RoleItem) {
    // v2.1.95：删除自定义角色不可逆，锁在 appConfirm 之前拿
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      if (!(await appConfirm(`确定要删除自定义角色「${r.name}」吗？`))) return;
      try {
        const res = await fetch(`/api/roles?id=${encodeURIComponent(r.id)}`, { method: 'DELETE' });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          appAlert(d.error || '删除失败');
          return;
        }
        flash(`已删除角色「${r.name}」`);
        await loadAll();
      } catch {
        appAlert('删除角色失败，请检查服务器连接');
      }
    } finally {
      savingRef.current = false;
    }
  }

  // 若正在编辑/新增角色，展示完整三段式权限矩阵（对标图 35 & 36）
  if (editingRole) {
    const isBuiltInAdmin = editingRole.isSystem && editingRole.baseRole === 'ADMIN';
    const isAdminBase = editingRole.baseRole === 'ADMIN';
    return (
      <div className="space-y-5">
        <div className="flex items-center justify-between border-b pb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setEditingRole(null)}
              className="px-2.5 py-1 border rounded-sm text-slate-600 hover:bg-slate-50 flex items-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> 返回角色列表
            </button>
            <h3 className="text-sm font-bold text-slate-800">
              {editingRole.id ? `编辑角色权限：${editingRole.name}` : '新增自定义角色'}
            </h3>
          </div>
          {!isBuiltInAdmin && (
            <div className="space-x-3 text-brand-600">
              <button
                type="button"
                onClick={() =>
                  setEditingRole({
                    ...editingRole,
                    permissions: sanitizeRolePermissions(buildPermissionMap(true), editingRole.baseRole),
                  })
                }
                className="hover:underline"
              >
                全部勾选
              </button>
              <button
                type="button"
                onClick={() => setEditingRole({ ...editingRole, permissions: buildPermissionMap(false) })}
                className="hover:underline"
              >
                全部取消
              </button>
            </div>
          )}
        </div>

        {/* 1. 基本信息 */}
        <section className="space-y-3 max-w-xl">
          <div className="font-semibold text-slate-800">基本信息</div>
          <label className="flex items-center gap-3">
            <span className="w-20 text-right text-slate-600 shrink-0">角色名称 *</span>
            <input
              disabled={isBuiltInAdmin}
              value={editingRole.name}
              onChange={(e) => setEditingRole({ ...editingRole, name: e.target.value })}
              placeholder="如：销售、仓管、财务、店长"
              className="flex-1 h-8 px-2.5 border border-slate-300 rounded-sm disabled:bg-slate-100"
            />
          </label>
          <label className="flex items-start gap-3">
            <span className="w-20 text-right text-slate-600 shrink-0 pt-1">角色描述</span>
            <textarea
              rows={2}
              value={editingRole.description}
              onChange={(e) => setEditingRole({ ...editingRole, description: e.target.value })}
              placeholder="说明该角色的职责与权限范围"
              className="flex-1 p-2 border border-slate-300 rounded-sm"
            />
          </label>
          {isBuiltInAdmin && (
            <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-sm px-3 py-1.5">
              内置「管理员」默认拥有全系统最高权限，防止误操作导致管理员失去后台管理能力。
            </div>
          )}
        </section>

        {/* 2. 功能权限矩阵（一级 / 二级 / 功能 三级联动） */}
        <section className="space-y-2">
          <div className="font-semibold text-slate-800">功能权限</div>
          <div className="border border-slate-200 rounded-sm overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b">
                <tr>
                  <th className="py-2 px-3 text-left w-28 border-r">一级模块</th>
                  <th className="py-2 px-3 text-left w-36 border-r">二级菜单</th>
                  <th className="py-2 px-3 text-left">功能操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {PERMISSION_MODULES.map((mod) => {
                  const modKeys = mod.subModules.flatMap((s) =>
                    s.actions.filter((a) => isAdminBase || !a.adminOnly).map((a) => a.key)
                  );
                  const modAllChecked = modKeys.length > 0 && modKeys.every((k) => Boolean(editingRole.permissions[k]));
                  const modDisabled = isBuiltInAdmin || modKeys.length === 0;
                  return mod.subModules.map((sub, subIdx) => {
                    const subKeys = sub.actions
                      .filter((a) => isAdminBase || !a.adminOnly)
                      .map((a) => a.key);
                    const subAllChecked = subKeys.length > 0 && subKeys.every((k) => Boolean(editingRole.permissions[k]));
                    const subDisabled = isBuiltInAdmin || subKeys.length === 0;
                    return (
                      <tr key={sub.key} className="hover:bg-slate-50/50">
                        {subIdx === 0 && (
                          <td
                            rowSpan={mod.subModules.length}
                            className="py-2.5 px-3 border-r align-middle bg-slate-50/40 font-medium text-slate-700"
                          >
                            <label className={`inline-flex items-center gap-2 ${modDisabled ? 'cursor-not-allowed text-slate-400' : 'cursor-pointer'}`}>
                              <input
                                type="checkbox"
                                disabled={modDisabled}
                                checked={modAllChecked}
                                onChange={(e) => setPermsBatch(modKeys, e.target.checked)}
                                className="accent-brand-500"
                              />
                              <span>{mod.label}</span>
                            </label>
                          </td>
                        )}
                        <td className="py-2.5 px-3 border-r text-slate-700">
                          <label className={`inline-flex items-center gap-2 ${subDisabled ? 'cursor-not-allowed text-slate-400' : 'cursor-pointer'}`}>
                            <input
                              type="checkbox"
                              disabled={subDisabled}
                              checked={subAllChecked}
                              onChange={(e) => setPermsBatch(subKeys, e.target.checked)}
                              className="accent-brand-500"
                            />
                            <span>{sub.label}</span>
                          </label>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                            {sub.actions.map((act) => {
                              const lockedAdminOnly = Boolean(act.adminOnly) && !isAdminBase;
                              return (
                                <label
                                  key={act.key}
                                  className={`inline-flex items-center gap-1.5 ${lockedAdminOnly ? 'cursor-not-allowed text-slate-400' : 'cursor-pointer text-slate-700'}`}
                                  title={lockedAdminOnly ? '该操作仅限账套管理员使用，不可授予普通角色' : undefined}
                                >
                                  <input
                                    type="checkbox"
                                    disabled={isBuiltInAdmin || lockedAdminOnly}
                                    checked={lockedAdminOnly ? false : Boolean(editingRole.permissions[act.key])}
                                    onChange={(e) => setPermsBatch([act.key], e.target.checked)}
                                    className="accent-brand-500"
                                  />
                                  <span>{act.label}{lockedAdminOnly ? '（仅管理员）' : ''}</span>
                                </label>
                              );
                            })}
                          </div>
                        </td>
                      </tr>
                    );
                  });
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* 3. 敏感数据权限（对标图 35 & 36 底部） */}
        <section className="space-y-2">
          <div className="font-semibold text-slate-800">敏感数据权限</div>
          <div className="border border-slate-200 rounded-sm overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <tbody className="divide-y divide-slate-200">
                {SENSITIVE_PERMISSIONS.map((grp) => {
                  const grpKeys = grp.actions.map((a) => a.key);
                  const grpAllChecked = grpKeys.every((k) => Boolean(editingRole.permissions[k]));
                  return (
                    <tr key={grp.key} className="hover:bg-slate-50/50">
                      <td className="py-2.5 px-3 w-36 border-r bg-slate-50/40 font-medium text-slate-700">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={isBuiltInAdmin}
                            checked={grpAllChecked}
                            onChange={(e) => setPermsBatch(grpKeys, e.target.checked)}
                            className="accent-brand-500"
                          />
                          <span>{grp.label}</span>
                        </label>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="flex flex-wrap gap-x-6 gap-y-1.5">
                          {grp.actions.map((act) => (
                            <label key={act.key} className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
                              <input
                                type="checkbox"
                                disabled={isBuiltInAdmin}
                                checked={Boolean(editingRole.permissions[act.key])}
                                onChange={(e) => setPermsBatch([act.key], e.target.checked)}
                                className="accent-brand-500"
                              />
                              <span>{act.label}</span>
                            </label>
                          ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <div className="flex justify-center gap-3 pt-3 border-t">
          <button
            type="button"
            onClick={() => setEditingRole(null)}
            className="px-6 py-1.5 border border-slate-300 rounded-sm text-slate-600 hover:bg-slate-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSaveRole}
            className="px-7 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
          >
            {saving ? '保存中...' : '保存角色权限'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* 顶部子标签：用户 / 角色权限（对标图 34） */}
      <div className="flex items-center justify-between border-b border-slate-200">
        <div className="flex items-center gap-6">
          <button
            type="button"
            onClick={() => setTab('users')}
            className={`pb-2.5 text-sm font-medium flex items-center gap-1.5 border-b-2 transition ${
              tab === 'users'
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Users className="w-4 h-4" /> 用户管理 ({users.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('roles')}
            className={`pb-2.5 text-sm font-medium flex items-center gap-1.5 border-b-2 transition ${
              tab === 'roles'
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <ShieldCheck className="w-4 h-4" /> 角色权限 ({roles.length})
          </button>
        </div>

        {notice && (
          <span className="text-emerald-600 flex items-center gap-1 text-xs pb-2">
            <CheckCircle2 className="w-3.5 h-3.5" /> {notice}
          </span>
        )}
      </div>

      {/* Tab 1：用户管理（对标图 34） */}
      {loadError && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-sm flex flex-wrap items-center gap-3">
          <span>加载用户与角色失败：{loadError}</span>
          <button
            type="button"
            disabled={loading}
            onClick={() => loadAll()}
            className="px-3 py-1 rounded-sm border border-red-300 bg-white text-red-700 disabled:opacity-50"
          >
            {loading ? '重试中…' : '重试'}
          </button>
        </div>
      )}
      {tab === 'users' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={openCreateUser}
              className="px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> 新增用户
            </button>
            <span className="text-[11px] text-slate-400">
              子用户使用「主账号/邮箱 + 登录账号（如 staff1）+ 密码」三行登录
            </span>
          </div>

          <div className="border border-slate-200 rounded-sm overflow-x-auto">
            <table className="erp-list-table w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                <tr>
                  <th className="py-2.5 px-3">姓名</th>
                  <th className="py-2.5 px-3">登录用户名</th>
                  <th className="py-2.5 px-3">手机号</th>
                  <th className="py-2.5 px-3">角色</th>
                  <th className="py-2.5 px-3">状态</th>
                  <th className="py-2.5 px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map((u) => {
                  const isSelf = u.id === currentUser.id;
                  const boundRole = roles.find((r) => r.id === u.customRoleId);
                  return (
                    <tr key={u.id} className={!u.isActive ? 'text-slate-400 bg-slate-50/40' : 'hover:bg-slate-50'}>
                      <td className="py-2.5 px-3 font-medium">
                        <span>{u.name}</span>
                        {isSelf && (
                          <span className="ml-1.5 px-1.5 py-0.5 text-[10px] border border-red-400 text-red-500 rounded-sm bg-red-50">
                            当前
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono">{u.username}</td>
                      <td className="py-2.5 px-3 font-mono">{u.phone || '-'}</td>
                      <td className="py-2.5 px-3">
                        {boundRole?.name || u.roleLabel || (u.role === 'ADMIN' ? '管理员' : '销售')}
                      </td>
                      <td className="py-2.5 px-3">
                        {u.isActive ? (
                          <span className="text-emerald-600">启用中</span>
                        ) : (
                          <span className="text-slate-400">已停用</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                        {isSelf ? (
                          <button type="button" onClick={() => openEditUser(u)} className="text-brand-600 hover:underline">
                            修改资料
                          </button>
                        ) : u.role === 'STAFF' ? (
                          <>
                            <button type="button" onClick={() => openEditUser(u)} className="text-brand-600 hover:underline">
                              修改资料
                            </button>
                            <button type="button" onClick={() => openPasswordReset(u)} className="text-brand-600 hover:underline">
                              重设密码
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleUserActive(u)}
                              className="text-brand-600 hover:underline"
                            >
                              {u.isActive ? '停用' : '启用'}
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteUser(u)}
                              className="text-red-500 hover:underline"
                            >
                              删除
                            </button>
                          </>
                        ) : (
                          <span className="text-slate-400">其他管理员仅可查看</span>
                        )}
                      </span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 2：角色权限列表 */}
      {tab === 'roles' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() =>
                setEditingRole({
                  name: '',
                  description: '',
                  isSystem: false,
                  baseRole: 'STAFF',
                  permissions: buildPermissionMap(false),
                })
              }
              className="px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> 新增角色
            </button>
            <span className="text-[11px] text-slate-400">
              管理员可编辑任意角色的模块可见范围、功能操作与敏感数据权限
            </span>
          </div>

          <div className="border border-slate-200 rounded-sm overflow-x-auto">
            <table className="erp-list-table w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                <tr>
                  <th className="py-2.5 px-3 w-32">角色名称</th>
                  <th className="py-2.5 px-3">角色描述</th>
                  <th className="py-2.5 px-3 w-24 text-center">已分配人数</th>
                  <th className="py-2.5 px-3 w-36 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {roles.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 font-semibold text-slate-800">
                      {r.name}
                      {r.isSystem && (
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] bg-slate-100 text-slate-500 rounded-sm font-normal">
                          内置
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">{r.description || '-'}</td>
                    <td className="py-2.5 px-3 text-center font-mono">{r.userCount}</td>
                    <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                      <button
                        type="button"
                        onClick={() =>
                          setEditingRole({
                            id: r.id,
                            name: r.name,
                            description: r.description,
                            isSystem: r.isSystem,
                            baseRole: r.baseRole,
                            permissions:
                              r.isSystem && r.baseRole === 'ADMIN'
                                ? buildPermissionMap(true)
                                : sanitizeRolePermissions(r.permissions, r.baseRole),
                          })
                        }
                        className="text-brand-600 hover:underline font-medium"
                      >
                        编辑权限
                      </button>
                      {!r.isSystem && (
                        <button
                          type="button"
                          onClick={() => handleDeleteRole(r)}
                          className="text-red-500 hover:underline"
                        >
                          删除
                        </button>
                      )}
                    </span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 新增 / 修改用户弹窗 */}
      {userModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveUser}
            className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs"
          >
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">
                {userModal.mode === 'create' ? '新增子用户' : `修改用户 (${userModal.username})`}
              </span>
              <button type="button" onClick={() => setUserModal(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <label className="block space-y-1">
                <span className="text-slate-600">登录用户名（登录第 2 行，如 staff1、staff2）*</span>
                <input
                  required
                  disabled={userModal.mode === 'edit'}
                  value={userModal.username}
                  onChange={(e) => setUserModal({ ...userModal, username: e.target.value })}
                  placeholder="例如：staff1"
                  className="w-full h-8 px-2.5 border rounded-sm font-mono disabled:bg-slate-100"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-600">员工姓名 *</span>
                <input
                  required
                  value={userModal.name}
                  onChange={(e) => setUserModal({ ...userModal, name: e.target.value })}
                  placeholder="例如：小王 / 销售1号"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-slate-600">手机号</span>
                  <input
                    value={userModal.phone}
                    onChange={(e) => setUserModal({ ...userModal, phone: e.target.value })}
                    placeholder="选填"
                    className="w-full h-8 px-2.5 border rounded-sm font-mono"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-600">绑定邮箱（可用于登录第 1 行）</span>
                  <input
                    type="email"
                    value={userModal.email}
                    onChange={(e) => setUserModal({ ...userModal, email: e.target.value })}
                    placeholder="选填"
                    className="w-full h-8 px-2.5 border rounded-sm"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-600">分配角色 *</span>
                <select
                  value={userModal.customRoleId}
                  onChange={(e) => {
                    const r = roles.find((x) => x.id === e.target.value);
                    setUserModal({
                      ...userModal,
                      customRoleId: e.target.value,
                      role: r?.baseRole || 'STAFF',
                    });
                  }}
                  className="w-full h-8 px-2.5 border rounded-sm bg-white"
                >
                  <option value="">请选择角色</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}（{r.baseRole === 'ADMIN' ? '管理员级' : '员工级'}）
                    </option>
                  ))}
                </select>
              </label>

              {userModal.mode === 'create' && (
                <label className="block space-y-1">
                  <span className="text-slate-600">登录密码（至少 8 位）*</span>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={userModal.password}
                    onChange={(e) => setUserModal({ ...userModal, password: e.target.value })}
                    placeholder="请输入初始密码"
                    className="w-full h-8 px-2.5 border rounded-sm"
                  />
                </label>
              )}

              <div className="flex justify-end gap-2 pt-3 border-t">
                <button type="button" onClick={() => setUserModal(null)} className="px-4 py-1.5 border rounded-sm">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {saving ? '保存中...' : '确认保存'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
      {passwordResetTarget && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handlePasswordReset} className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">重设员工密码：{passwordResetTarget.username}</span>
              <button type="button" onClick={() => setPasswordResetTarget(null)} aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-slate-600">为员工设置新密码；系统不会读取或显示当前密码。新密码至少 8 位，并须包含英文字母和数字。</p>
              <label className="block space-y-1">
                <span className="text-slate-600">新密码</span>
                <input type="password" required minLength={8} maxLength={64} autoComplete="new-password" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <label className="block space-y-1">
                <span className="text-slate-600">再次输入新密码</span>
                <input type="password" required minLength={8} maxLength={64} autoComplete="new-password" value={confirmResetPassword} onChange={(e) => setConfirmResetPassword(e.target.value)} className="w-full h-8 px-2.5 border rounded-sm" />
              </label>
              <div className="flex justify-end gap-2 pt-3 border-t">
                <button type="button" onClick={() => setPasswordResetTarget(null)} className="px-4 py-1.5 border rounded-sm">取消</button>
                <button type="submit" disabled={saving} className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50">
                  {saving ? '正在重设...' : '确认重设'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
