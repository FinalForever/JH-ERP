'use client';

import { appAlert, appPrompt } from '@/lib/app-dialog';
import { useCallback, useEffect, useState } from 'react';
import { Building2, Plus, ShieldAlert, CheckCircle2, X, KeyRound } from 'lucide-react';

interface TenantRow {
  id: string;
  accountCode: string;
  email: string | null;
  shopName: string;
  schemaName: string;
  isOwner: boolean;
  isActive: boolean;
  createdAt: string;
}

export function TenantManager() {
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [allowReg, setAllowReg] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [loading, setLoading] = useState(true);
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [notice, setNotice] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    accountCode: '',
    email: '',
    shopName: '',
    adminUsername: 'admin',
    adminName: '管理员',
    adminPassword: '',
  });

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/tenants');
      const d = await res.json();
      if (res.ok) {
        setTenants(d.tenants || []);
        setAllowReg(Boolean(d.platformSetting?.allowPublicRegistration));
        setInviteCode(d.platformSetting?.registrationInviteCode || '');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(''), 3000);
  }

  async function savePlatformSwitch() {
    setSavingSwitch(true);
    try {
      const res = await fetch('/api/tenants', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'platform_settings',
          allowPublicRegistration: allowReg,
          registrationInviteCode: inviteCode,
        }),
      });
      const d = await res.json();
      if (!res.ok) {
        appAlert(d.error || '保存失败');
        return;
      }
      flash(allowReg ? '已开启自主注册（登录页现已显示注册入口）' : '已关闭自主注册（登录页已隐藏注册入口）');
    } finally {
      setSavingSwitch(false);
    }
  }

  async function handleCreateTenant(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    try {
      const res = await fetch('/api/tenants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountCode: form.accountCode.trim(),
          email: form.email.trim() || null,
          shopName: form.shopName.trim(),
          adminUsername: form.adminUsername.trim() || 'admin',
          adminName: form.adminName.trim() || '管理员',
          adminPassword: form.adminPassword,
        }),
      });
      const d = await res.json();
      if (!res.ok) {
        appAlert(d.error || '创建主账号失败');
        return;
      }
      setShowCreate(false);
      setForm({
        accountCode: '',
        email: '',
        shopName: '',
        adminUsername: 'admin',
        adminName: '管理员',
        adminPassword: '',
      });
      flash(`主账号 ${d.tenant.accountCode} 创建成功，已分配独立数据库空间 ${d.tenant.schemaName}`);
      await loadData();
    } finally {
      setCreating(false);
    }
  }

  async function toggleTenant(t: TenantRow) {
    const res = await fetch('/api/tenants', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: t.id, isActive: !t.isActive }),
    });
    const d = await res.json();
    if (!res.ok) {
      appAlert(d.error || '操作失败');
      return;
    }
    flash(`${t.isActive ? '已停用' : '已启用'}主账号 ${t.accountCode}`);
    await loadData();
  }

  async function deleteTenant(t: TenantRow) {
    const confirmText = (await appPrompt(
      `危险操作！删除主账号「${t.accountCode}（${t.shopName}）」后，该账套立即无法登录和使用；其独立数据库（${t.schemaName}）会被归档封存，只有维护人员能在服务器上恢复或永久删除。\n如确认删除，请输入该主账号名称：${t.accountCode}`
    ));
    if (confirmText !== t.accountCode) return;
    const res = await fetch(`/api/tenants?id=${encodeURIComponent(t.id)}`, { method: 'DELETE' });
    const d = await res.json();
    if (!res.ok) {
      appAlert(d.error || '删除失败');
      return;
    }
    flash(`已彻底删除主账号 ${t.accountCode} 及其独立数据库`);
    await loadData();
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-bold text-slate-800 flex items-center gap-1.5">
            <Building2 className="w-4 h-4 text-brand-500" /> 主账号与注册管理（超级管理员专属）
          </h2>
          <p className="text-[11px] text-slate-500 mt-0.5">
            每个主账号均分配独立的 PostgreSQL 数据库 Schema，数据完全物理隔离、互不影响且无法互访。
          </p>
        </div>
        {notice && (
          <span className="text-emerald-600 text-xs flex items-center gap-1 font-medium">
            <CheckCircle2 className="w-4 h-4" /> {notice}
          </span>
        )}
      </div>

      {/* 1. 开放注册总开关与邀请码 */}
      <section className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
        <div className="flex items-center justify-between">
          <div className="font-semibold text-slate-800 flex items-center gap-1.5">
            <KeyRound className="w-4 h-4 text-brand-500" /> 自主注册控制开关
          </div>
          <span
            className={`px-2 py-0.5 rounded-sm text-[11px] font-medium ${
              allowReg ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
            }`}
          >
            {allowReg ? '当前已开放注册' : '当前已关闭注册'}
          </span>
        </div>

        <label className="flex items-center gap-2 cursor-pointer text-slate-700">
          <input
            type="checkbox"
            checked={allowReg}
            onChange={(e) => setAllowReg(e.target.checked)}
            className="w-4 h-4 accent-brand-500"
          />
          <span className="font-medium">允许在登录页自主注册新主账号（默认关闭，仅在你需要开放注册时勾选）</span>
        </label>

        {allowReg && (
          <label className="block max-w-md space-y-1 pl-6">
            <span className="text-slate-600">可选：设置注册邀请码（留空则开放期间无需邀请码）</span>
            <input
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="例如：JH2026（留空表示不限制邀请码）"
              className="w-full h-8 px-2.5 border border-slate-300 rounded-sm bg-white font-mono"
            />
          </label>
        )}

        <div className="pt-1">
          <button
            type="button"
            disabled={savingSwitch}
            onClick={savePlatformSwitch}
            className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
          >
            {savingSwitch ? '保存中...' : '保存注册开关设置'}
          </button>
        </div>
      </section>

      {/* 2. 主账号列表与手动开通 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="font-semibold text-slate-800">全部主账号（共 {tenants.length} 个独立账套）</div>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="px-3.5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> 手动添加主账号
          </button>
        </div>

        <div className="border border-slate-200 rounded-sm overflow-x-auto">
          <table className="erp-list-table w-full text-left border-collapse text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b">
              <tr>
                <th className="py-2.5 px-3">主账号标识</th>
                <th className="py-2.5 px-3">绑定邮箱</th>
                <th className="py-2.5 px-3">企业 / 店铺名称</th>
                <th className="py-2.5 px-3">独立数据库 Schema</th>
                <th className="py-2.5 px-3">状态</th>
                <th className="py-2.5 px-3">创建时间</th>
                <th className="py-2.5 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">正在加载主账号列表...</td>
                </tr>
              ) : (
                tenants.map((t) => (
                  <tr key={t.id} className={!t.isActive ? 'text-slate-400 bg-slate-50/40' : 'hover:bg-slate-50'}>
                    <td className="py-2.5 px-3 font-mono font-semibold text-slate-800">
                      {t.accountCode}
                      {t.isOwner && (
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] bg-brand-50 text-brand-700 border border-brand-200 rounded-sm font-sans">
                          平台主账套
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono">{t.email || '-'}</td>
                    <td className="py-2.5 px-3">{t.shopName}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-500">{t.schemaName}</td>
                    <td className="py-2.5 px-3">
                      {t.isActive ? (
                        <span className="text-emerald-600">启用中</span>
                      ) : (
                        <span className="text-red-500">已停用</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                      {t.createdAt.slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                      {t.isOwner ? (
                        <span className="text-slate-400">超级管理员</span>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => toggleTenant(t)}
                            className="text-brand-600 hover:underline"
                          >
                            {t.isActive ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteTenant(t)}
                            className="text-red-500 hover:underline"
                          >
                            删除账套
                          </button>
                        </>
                      )}
                    </span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 手动添加新主账号弹窗 */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateTenant}
            className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs"
          >
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">手动添加独立主账号</span>
              <button type="button" disabled={creating} onClick={() => setShowCreate(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div className="p-2.5 bg-brand-50 border border-brand-200 text-brand-800 rounded-sm flex items-start gap-1.5">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <span>系统将自动为该主账号创建全新的独立 PostgreSQL Schema 并初始化默认角色、散客和打印模板，耗时约 2~4 秒。</span>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-600">主账号标识（登录第 1 行，3~32位字母数字）*</span>
                <input
                  required
                  value={form.accountCode}
                  onChange={(e) => setForm({ ...form, accountCode: e.target.value })}
                  placeholder="例如：company2 或 zhangsan"
                  className="w-full h-8 px-2.5 border rounded-sm font-mono"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-600">绑定邮箱（选填，也可用于登录第 1 行）</span>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  placeholder="例如：boss@company2.com"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-600">企业 / 店铺名称 *</span>
                <input
                  required
                  value={form.shopName}
                  onChange={(e) => setForm({ ...form, shopName: e.target.value })}
                  placeholder="例如：恒通建材商行"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-slate-600">初始管理员用户名（第 2 行）*</span>
                  <input
                    required
                    value={form.adminUsername}
                    onChange={(e) => setForm({ ...form, adminUsername: e.target.value })}
                    className="w-full h-8 px-2.5 border rounded-sm font-mono"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-600">管理员姓名 *</span>
                  <input
                    required
                    value={form.adminName}
                    onChange={(e) => setForm({ ...form, adminName: e.target.value })}
                    className="w-full h-8 px-2.5 border rounded-sm"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-600">初始管理员密码（至少 8 位）*</span>
                <input
                  required
                  type="password"
                  minLength={8}
                  value={form.adminPassword}
                  onChange={(e) => setForm({ ...form, adminPassword: e.target.value })}
                  placeholder="请设置强密码"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t">
                <button type="button" disabled={creating} onClick={() => setShowCreate(false)} className="px-4 py-1.5 border rounded-sm">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {creating ? '正在初始化独立数据库...' : '确认开通主账号'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
