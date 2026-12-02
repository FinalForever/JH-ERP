'use client';

import { useEffect, useState } from 'react';
import { ErpWorkspace } from '@/components/ErpWorkspace';
import { SuperAdminWorkspace } from '@/components/SuperAdminWorkspace';
import { MobileServerSwitchButton } from '@/components/MobileServerSwitchButton';
import type { CurrentUser, SystemSettings } from '@/lib/types';

interface AuthPayload {
  user?: (CurrentUser & { id?: string; userId?: string; isSuperAdmin?: boolean }) | null;
}

export function MobileBootstrap() {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [superAdmin, setSuperAdmin] = useState<{ id: string; username: string; name: string } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setError('');
      try {
        const meResponse = await fetch('/api/auth/me', { cache: 'no-store' });
        if (meResponse.status === 401) {
          window.location.replace('/erp/login/');
          return;
        }
        if (!meResponse.ok) throw new Error(`获取登录状态失败（HTTP ${meResponse.status}）`);
        const me = await meResponse.json() as AuthPayload;
        if (!me.user) throw new Error('服务器未返回有效登录用户');
        if (me.user.isSuperAdmin) {
          if (!cancelled) setSuperAdmin({ id: me.user.id || me.user.userId || '', username: me.user.username, name: me.user.name });
          return;
        }
        const settingsResponse = await fetch('/api/settings', { cache: 'no-store' });
        if (!settingsResponse.ok) throw new Error(`获取账套设置失败（HTTP ${settingsResponse.status}）`);
        const settingsData = await settingsResponse.json() as { settings?: SystemSettings };
        if (!settingsData.settings) throw new Error('服务器未返回账套设置');
        if (!cancelled) {
          setUser(me.user);
          setSettings(settingsData.settings);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '无法连接服务器');
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [attempt]);

  if (superAdmin) return <SuperAdminWorkspace initialAdmin={superAdmin} />;
  if (user && settings) return <ErpWorkspace initialUser={user} initialSettings={settings} />;
  if (error) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <section className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 shadow-sm text-center">
          <div className="text-lg font-semibold text-slate-800">暂时无法连接服务器</div>
          <p className="mt-2 text-sm leading-6 text-slate-600">{error}。请检查网络或切换服务器地址。</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)} className="mt-5 h-10 w-full rounded-md bg-brand-500 text-sm font-medium text-white">重试</button>
          <MobileServerSwitchButton className="mt-3 h-10 w-full rounded-md border border-slate-300 bg-white text-sm text-slate-700" label="切换服务器" />
        </section>
      </main>
    );
  }
  return <main className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-500">正在连接服务器…</main>;
}
