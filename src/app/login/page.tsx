'use client';

import { useEffect, useRef, useState } from 'react';
import { navigateWithFullReload } from '@/lib/full-page-navigation';
import { ShieldCheck, Lock, User, Building2, KeyRound, Mail, Store, UserPlus, Shield } from 'lucide-react';
import Image from 'next/image';
import { loadSavedTenantLogin, saveTenantLogin } from '@/lib/login-credentials';
import { MobileServerSwitchButton } from '@/components/MobileServerSwitchButton';

type RecoveryDeviceType = 'PC' | 'MOBILE';
type RecoverySession = { id: string; deviceName: string; ipAddress: string; lastSeenAt: string; createdAt: string; username: string; userName: string };
type DeviceRecoveryChallenge = { token: string; deviceType: RecoveryDeviceType; limit: number; current: number };

const LAST_ACCOUNT_KEY = 'jh_erp_last_org_account';

export default function LoginPage() {
  const [mode, setMode] = useState<'login' | 'register' | 'superadmin'>('login');
  const [allowRegister, setAllowRegister] = useState(false);
  const [requireInviteCode, setRequireInviteCode] = useState(false);

  // 独立超级管理员是否已完成首次初始化（未初始化时展示一次性网页引导，.env 不存任何明文密码）
  const [saInitialized, setSaInitialized] = useState<boolean>(true);
  const [saTotpSetup, setSaTotpSetup] = useState<{ secret: string; qrCodeDataUrl: string } | null>(null);
  const [saSetupForm, setSaSetupForm] = useState({
    setupToken: '',
    username: '',
    name: '超级管理员',
    password: '',
    confirmPassword: '',
    totpCode: '',
  });
  const [saTotpGenerating, setSaTotpGenerating] = useState(false);

  // 业务账号三行登录表单
  const [account, setAccount] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [rememberTenantLogin, setRememberTenantLogin] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [requireTotp, setRequireTotp] = useState(false);

  // 独立超级管理员登录表单
  const [saUsername, setSaUsername] = useState('');
  const [saPassword, setSaPassword] = useState('');
  const [saTotpCode, setSaTotpCode] = useState('');
  const [saRequireTotp, setSaRequireTotp] = useState(false);

  // 注册新主账号表单（仅当超级管理员开放注册时可见）
  const [regForm, setRegForm] = useState({
    accountCode: '',
    email: '',
    shopName: '',
    adminUsername: 'admin',
    adminName: '管理员',
    adminPassword: '',
    inviteCode: '',
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [deviceRecovery, setDeviceRecovery] = useState<DeviceRecoveryChallenge | null>(null);
  const [recoverySessions, setRecoverySessions] = useState<RecoverySession[]>([]);
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryConfirmId, setRecoveryConfirmId] = useState('');
  const [recoveryActionId, setRecoveryActionId] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const [hasDesktopTitleBar, setHasDesktopTitleBar] = useState(false);
  const secretTapRef = useRef<{ count: number; lastAt: number }>({ count: 0, lastAt: 0 });
  /** v2.1.97：登录 / 注册 / 超管初始化的提交与设备恢复按钮的同步闩。`loading` / `recoveryActionId` 是异步 state，
   *  同一 tick 内回车连发、双击「登录」都能进两次：密码错时白试两次（直接推高登录失败计数，五连错就锁号）、
   *  正确时并发建两个会话（占两个设备名额）；注册连发会在邀请码校验与账套名唯一性上互相踩，多建一套库。 */
  const submitBusyRef = useRef(false);
  const recoveryBusyRef = useRef(false);

  function handleSecretTap() {
    const now = Date.now();
    if (now - secretTapRef.current.lastAt > 2500) {
      secretTapRef.current = { count: 1, lastAt: now };
    } else {
      secretTapRef.current = { count: secretTapRef.current.count + 1, lastAt: now };
    }
    if (secretTapRef.current.count >= 15) {
      secretTapRef.current = { count: 0, lastAt: 0 };
      setError('');
      setSuccessMsg('');
      setSaRequireTotp(false);
      setMode('superadmin');
    }
  }

  useEffect(() => {
    setHasDesktopTitleBar(Boolean(window.erpDesktop?.hasCustomTitleBar));
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('mode') === 'superadmin') {
        setMode('superadmin');
      }
      const saved = localStorage.getItem(LAST_ACCOUNT_KEY);
      if (saved) setAccount(saved);
      const savedLogin = loadSavedTenantLogin(localStorage);
      if (savedLogin) {
        setAccount(savedLogin.account);
        setUsername(savedLogin.username);
        // v2.1.94：不再回填密码（localStorage 不再保存密码），密码每次自己输
        setRememberTenantLogin(true);
      }
    } catch {
      // ignore
    }

    const controller = new AbortController();
    fetch('/api/tenants/register', { cache: 'no-store', signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (controller.signal.aborted || !d) return;
        setAllowRegister(Boolean(d.allowPublicRegistration));
        setRequireInviteCode(Boolean(d.requireInviteCode));
      })
      .catch(() => {});

    fetch('/api/superadmin/setup', { cache: 'no-store', signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (controller.signal.aborted || !d) return;
        const inited = d.initialized !== false;
        setSaInitialized(inited);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  async function loadRecoverySessions(token: string) {
    setRecoveryLoading(true);
    setRecoveryError('');
    try {
      const res = await fetch('/api/auth/device-recovery', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list', token }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; sessions?: RecoverySession[] };
      if (res.status === 401 || res.status === 409) {
        setDeviceRecovery(null);
        setRecoverySessions([]);
        setRecoveryConfirmId('');
        setError('');
        setRecoveryMessage(data.error || '恢复验证已失效，请重新登录');
        return;
      }
      if (!res.ok) throw new Error(data.error || '读取设备列表失败');
      setRecoverySessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : '读取设备列表失败');
      setRecoverySessions([]);
    } finally {
      setRecoveryLoading(false);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (deviceRecovery) return;
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    setError('');
    setSuccessMsg('');
    setRecoveryMessage('');
    setDeviceRecovery(null);
    setRecoverySessions([]);
    setRecoveryError('');
    setLoading(true);
    try {
      const cleanAccount = account.trim();
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loginType: 'tenant',
          account: cleanAccount,
          username: username.trim(),
          password,
          ...(requireTotp ? { totpCode: totpCode.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || '登录失败（HTTP ' + res.status + '）');
        if (data.requireTotp) setRequireTotp(true);
        if (
          res.status === 409
          && data.requiresAdminKick === true
          && typeof data.deviceRecoveryToken === 'string'
          && (data.deviceType === 'PC' || data.deviceType === 'MOBILE')
        ) {
          const challenge = {
            token: data.deviceRecoveryToken,
            deviceType: data.deviceType as RecoveryDeviceType,
            limit: Number(data.limit) || 0,
            current: Number(data.current) || 0,
          };
          setDeviceRecovery(challenge);
          await loadRecoverySessions(challenge.token);
        }
        return;
      }
      if (data.requireTotp) {
        setRequireTotp(true);
        return;
      }
      try {
        localStorage.setItem(LAST_ACCOUNT_KEY, cleanAccount);
        saveTenantLogin(localStorage, rememberTenantLogin
          ? { account: cleanAccount, username: username.trim() }
          : null);
      } catch {
        // ignore
      }
      navigateWithFullReload('/');
    } catch {
      setError('网络连接异常，请检查服务器状态');
    } finally {
      submitBusyRef.current = false;
      setLoading(false);
    }
  }

  async function handleDeviceRecovery(sessionId: string) {
    if (!deviceRecovery || recoveryActionId) return;
    // v2.1.97：`recoveryActionId` 是 state，双击同一台设备会在同一 tick 内发两次撤销请求
    if (recoveryBusyRef.current) return;
    recoveryBusyRef.current = true;
    const selected = recoverySessions.find((session) => session.id === sessionId);
    if (!selected) {
      recoveryBusyRef.current = false;
      return;
    }
    setRecoveryActionId(sessionId);
    setRecoveryConfirmId('');
    setRecoveryError('');
    setRecoveryMessage('');
    try {
      const res = await fetch('/api/auth/device-recovery', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke', token: deviceRecovery.token, sessionId }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; message?: string };
      if (!res.ok) {
        setRecoveryError(data.error || '撤销设备会话失败');
        if (res.status === 401 || res.status === 404 || res.status === 409) {
          // v2.2.78（M5）：设备恢复令牌的 list 只能读取一次，服务端不再允许重复拉取；
          // 404（所选设备已下线）或 409（已列出/已用）时清掉挑战并提示重新登录，不自动重新 list。
          setDeviceRecovery(null);
          setRecoverySessions([]);
          setRecoveryConfirmId('');
          setError(data.error || '恢复验证已失效，请重新登录');
        }
        return;
      }
      setDeviceRecovery(null);
      setRecoverySessions([]);
      setTotpCode('');
      setError('');
      setRecoveryMessage(data.message || '设备已踢下线，请重新提交登录。');
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : '撤销设备会话失败');
    } finally {
      recoveryBusyRef.current = false;
      setRecoveryActionId('');
    }
  }

  // v2.2.78（H1）：首次初始化必须先提交一次性初始化令牌，由服务端一次性生成 2FA 绑定密钥（GET 不再下发密钥）
  async function handleGenerateTotpSetup() {
    if (saTotpGenerating || submitBusyRef.current) return;
    if (!saSetupForm.setupToken.trim()) {
      setError('请输入首次初始化令牌（见服务端日志或 SUPERADMIN_SETUP_TOKEN 环境变量）');
      return;
    }
    setError('');
    setSaTotpGenerating(true);
    try {
      const res = await fetch('/api/superadmin/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'init-totp', setupToken: saSetupForm.setupToken.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.totpSetup) {
        setError(data.error || '生成 2FA 绑定密钥失败（HTTP ' + res.status + '）');
        return;
      }
      setSaTotpSetup({ secret: data.totpSetup.secret, qrCodeDataUrl: data.totpSetup.qrCodeDataUrl });
    } catch {
      setError('网络连接异常，请检查服务器状态');
    } finally {
      setSaTotpGenerating(false);
    }
  }

  async function handleSuperAdminSetup(e: React.FormEvent) {
    e.preventDefault();
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    setError('');
    setSuccessMsg('');
    if (saSetupForm.password !== saSetupForm.confirmPassword) {
      submitBusyRef.current = false;
      setError('两次输入的密码不一致');
      return;
    }
    if (!saTotpSetup) {
      submitBusyRef.current = false;
      setError('请先输入初始化令牌并生成 2FA 绑定二维码');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/superadmin/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setupToken: saSetupForm.setupToken.trim(),
          username: saSetupForm.username.trim(),
          name: saSetupForm.name.trim() || '超级管理员',
          password: saSetupForm.password,
          enableTotp: true,
          totpSecret: saTotpSetup.secret,
          totpCode: saSetupForm.totpCode.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || '初始化超级管理员失败（HTTP ' + res.status + '）');
        return;
      }
      navigateWithFullReload('/');
    } catch {
      setError('网络连接异常，请检查服务器状态');
    } finally {
      submitBusyRef.current = false;
      setLoading(false);
    }
  }

  async function handleSuperAdminLogin(e: React.FormEvent) {
    e.preventDefault();
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loginType: 'superadmin',
          username: saUsername.trim(),
          password: saPassword,
          ...(saRequireTotp ? { totpCode: saTotpCode.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || '超级管理员登录失败（HTTP ' + res.status + '）');
        if (data.requireTotp) setSaRequireTotp(true);
        return;
      }
      if (data.requireTotp) {
        setSaRequireTotp(true);
        return;
      }
      navigateWithFullReload('/');
    } catch {
      setError('网络连接异常，请检查服务器状态');
    } finally {
      submitBusyRef.current = false;
      setLoading(false);
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const res = await fetch('/api/tenants/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountCode: regForm.accountCode.trim(),
          email: regForm.email.trim() || null,
          shopName: regForm.shopName.trim(),
          adminUsername: regForm.adminUsername.trim() || 'admin',
          adminName: regForm.adminName.trim() || '管理员',
          adminPassword: regForm.adminPassword,
          inviteCode: regForm.inviteCode.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || '注册失败（HTTP ' + res.status + '）');
        return;
      }
      setAccount(data.accountCode || regForm.accountCode.trim());
      setUsername(data.adminUsername || regForm.adminUsername.trim());
      setPassword('');
      setMode('login');
      setSuccessMsg('新主账号注册成功并已分配独立隔离数据库！请使用刚才设置的密码登录。');
    } catch {
      setError('网络连接异常，请稍后重试');
    } finally {
      submitBusyRef.current = false;
      setLoading(false);
    }
  }

  return (
    <div className={`min-h-screen flex items-center justify-center bg-gradient-to-br from-[#0d2247] via-[#133262] to-[#0b3c5d] p-4 ${hasDesktopTitleBar ? 'pt-14' : ''}`}>
      {hasDesktopTitleBar && (
        <div className="desktop-drag-region desktop-titlebar-header fixed top-0 left-0 right-0 z-30 flex items-center justify-between bg-[#0d2247]/85 pl-4 text-xs text-slate-200">
          <span className="font-semibold tracking-wide">嘉恒进销存</span>
          <button
            type="button"
            onClick={() => { void window.erpDesktop?.openServerSetup?.().catch(() => {}); }}
            className="desktop-no-drag rounded-sm px-2 py-1 text-[11px] text-slate-300 hover:bg-white/10 hover:text-white"
          >
            切换服务器
          </button>
        </div>
      )}
      <div className="w-full max-w-md bg-white rounded-xl shadow-2xl overflow-hidden">
        <div className="bg-[#0d2247] px-6 py-5 text-white flex items-center gap-3">
          <div
            className={`w-10 h-10 rounded-lg flex items-center justify-center font-bold text-lg ${
              mode === 'superadmin' ? 'bg-amber-500 text-slate-950' : 'bg-brand-500 text-white'
            }`}
          >
            {mode === 'superadmin' ? <Shield className="w-5 h-5" /> : '嘉'}
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-wide">
              {mode === 'superadmin' ? '嘉恒进销存 · 超级管理台' : '嘉恒进销存'}
            </h1>
            <p className="text-xs text-slate-300">
              {mode === 'superadmin'
                ? '独立平台管理入口 · 主账号管控与强制改密'
                : '多主账号独立隔离 · 批发货品与赊销挂账系统'}
            </p>
          </div>
          <MobileServerSwitchButton className="ml-auto shrink-0 inline-flex items-center gap-1 rounded-md border border-white/25 px-2 py-1.5 text-xs text-white hover:bg-white/10" />
        </div>

        {mode === 'login' && (
          <form onSubmit={handleLogin} className="p-6 space-y-4">
            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-md px-3 py-2">
                {error}
              </div>
            )}
            {successMsg && (
              <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs rounded-md px-3 py-2">
                {successMsg}
              </div>
            )}
            {recoveryMessage && (
              <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs rounded-md px-3 py-2">
                {recoveryMessage}
              </div>
            )}
            {deviceRecovery && (
              <section className="rounded-md border border-amber-300 bg-amber-50 p-3 space-y-2.5" aria-live="polite">
                <div>
                  <h2 className="text-sm font-semibold text-amber-950">{deviceRecovery.deviceType === 'PC' ? '电脑' : '手机/平板'}设备已达上限</h2>
                  <p className="mt-1 text-[11px] leading-5 text-amber-900">
                    管理员密码{requireTotp ? '及双重验证' : ''}已验证。此处仅列出当前账套的在线{deviceRecovery.deviceType === 'PC' ? '电脑' : '手机/平板'}设备；选择一台踢下线后，请重新提交登录。
                    （{deviceRecovery.current}/{deviceRecovery.limit}）
                  </p>
                </div>
                {recoveryError && <p className="text-xs text-red-700">{recoveryError}</p>}
                {recoveryLoading ? (
                  <p className="text-xs text-slate-600">正在安全读取设备列表…</p>
                ) : recoverySessions.length === 0 ? (
                  <p className="text-xs text-slate-600">当前没有可撤销的在线设备，请刷新列表或重新登录。</p>
                ) : (
                  <div className="max-h-56 space-y-2 overflow-y-auto">
                    {recoverySessions.map((session) => (
                      <div key={session.id} className="flex items-center justify-between gap-3 rounded border border-amber-200 bg-white p-2">
                        <div className="min-w-0 text-[11px] leading-4 text-slate-700">
                          <div className="truncate font-semibold">{session.deviceName}</div>
                          <div className="truncate">{session.username} · {session.userName || '未设置姓名'}</div>
                          <div className="truncate text-slate-500">IP {session.ipAddress} · 最近活动 {new Date(session.lastSeenAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</div>
                          {recoveryConfirmId === session.id && (
                            <div className="mt-2 rounded bg-red-50 p-2 text-red-800">
                              <div>确认撤销这台设备？对方将需要重新登录。</div>
                              <div className="mt-1 flex gap-2">
                                <button type="button" disabled={Boolean(recoveryActionId)} onClick={() => void handleDeviceRecovery(session.id)} className="rounded bg-red-600 px-2 py-1 font-medium text-white disabled:opacity-50">确认踢下线</button>
                                <button type="button" onClick={() => setRecoveryConfirmId('')} className="rounded border border-slate-300 px-2 py-1">取消</button>
                              </div>
                            </div>
                          )}
                        </div>
                        {recoveryConfirmId !== session.id && (
                          <button
                            type="button"
                            disabled={Boolean(recoveryActionId)}
                            onClick={() => setRecoveryConfirmId(session.id)}
                            className="shrink-0 rounded bg-red-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
                          >
                            踢下线
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-[11px] text-amber-900">
                  设备列表仅可读取一次。如所选设备已下线或需要重新选择，请重新提交登录以获取新的恢复验证。
                </p>
                <button
                  type="button"
                  disabled={Boolean(recoveryActionId)}
                  onClick={() => { setDeviceRecovery(null); setRecoverySessions([]); setRecoveryConfirmId(''); setRecoveryError(''); }}
                  className="text-xs font-medium text-slate-700 underline disabled:opacity-50"
                >
                  取消恢复
                </button>
              </section>
            )}

            <div>
              <div className="block text-xs font-medium text-slate-600 mb-1 select-none"><span onClick={handleSecretTap} className="cursor-default">主账号</span> / 邮箱</div>
              <div className="relative">
                <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  value={account}
                  onChange={(e) => setAccount(e.target.value)}
                  placeholder="请输入主账号标识或绑定邮箱"
                  className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-md text-sm focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">员工用户名</label>
              <div className="relative">
                <User className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  autoFocus
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="请输入用户名（如 admin、staff1）"
                  className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-md text-sm focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">登录密码</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-md text-sm focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </div>

            {requireTotp && (
              <div className="bg-brand-50 border border-brand-200 rounded-md p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-brand-700 text-xs font-medium">
                  <KeyRound className="w-4 h-4" />
                  <span>已开启双重验证（2FA），请输入验证器 6 位动态口令</span>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  autoFocus
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="6 位数字验证码"
                  className="w-full px-3 py-2 border border-brand-300 rounded-sm bg-white text-center tracking-[0.4em] font-mono text-base focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            )}

            <label className="flex items-start gap-2 text-xs text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={rememberTenantLogin}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setRememberTenantLogin(checked);
                  if (!checked) {
                    try {
                      saveTenantLogin(localStorage, null);
                    } catch {
                      // ignore
                    }
                  }
                }}
                className="mt-0.5 accent-brand-600"
              />
              <span>
                <span className="block font-medium text-slate-700">记住主账号与员工账号</span>
                <span className="block text-[11px] text-slate-400">密码不会保存，每次登录需要自己输入；公用设备请勿勾选。</span>
              </span>
            </label>

            <button
              type="submit"
              disabled={loading || Boolean(deviceRecovery)}
              className="w-full py-2.5 rounded-md bg-brand-500 hover:bg-brand-600 text-white font-medium text-sm transition disabled:opacity-60"
            >
              {loading ? '正在验证身份...' : deviceRecovery ? '请先选择一台设备释放名额' : requireTotp ? '验证并登录' : '安全登录'}
            </button>

            <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
              <span className="flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-brand-500" />
                独立账套隔离 · 防爆破锁定
              </span>
              {allowRegister ? (
                <button
                  type="button"
                  onClick={() => {
                    setError('');
                    setSuccessMsg('');
                    setMode('register');
                  }}
                  className="text-brand-600 hover:underline font-medium flex items-center gap-1"
                >
                  <UserPlus className="w-3.5 h-3.5" /> 注册新主账号
                </button>
              ) : (
                <span>忘记密码请联系超级管理员强制重置</span>
              )}
            </div>
          </form>
        )}

        {mode === 'superadmin' && !saInitialized && (
          <form onSubmit={handleSuperAdminSetup} className="p-6 space-y-3.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-bold text-sm text-amber-900">首次初始化独立超级管理员</span>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('login');
                }}
                className="text-brand-600 hover:underline"
              >
                返回业务登录
              </button>
            </div>

            <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-900 rounded-sm leading-5">
              本页面<strong>仅一次性有效</strong>。超管账号与密码绝不保存在 <code>.env</code> 文件中，创建后将采用 bcrypt 单向不可逆加密入库，并永久关闭此初始化入口。<br />
              为防止抢注，首次初始化必须输入<strong>一次性初始化令牌</strong>（查看 app 容器日志中的 <code>[ERP][SUPERADMIN-SETUP]</code> 行，或在 <code>.env</code> 设置 <code>SUPERADMIN_SETUP_TOKEN</code> 环境变量），并<strong>强制绑定 2FA 双重验证</strong>。
            </div>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 rounded-md px-3 py-2">
                {error}
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-slate-600 font-medium">首次初始化令牌 *</span>
              <input
                required
                autoFocus
                value={saSetupForm.setupToken}
                onChange={(e) => setSaSetupForm({ ...saSetupForm, setupToken: e.target.value })}
                placeholder="容器日志打印的 64 位令牌或 SUPERADMIN_SETUP_TOKEN"
                className="w-full h-9 px-3 border border-amber-300 rounded-sm font-mono focus:border-amber-500 focus:outline-hidden"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-slate-600 font-medium">自定义超级管理员账号（3~32 位字母/数字）*</span>
              <input
                required
                autoFocus
                value={saSetupForm.username}
                onChange={(e) => setSaSetupForm({ ...saSetupForm, username: e.target.value })}
                placeholder="建议自定义不易被猜解的账号名"
                className="w-full h-9 px-3 border border-slate-300 rounded-sm font-mono focus:border-amber-500 focus:outline-hidden"
              />
            </label>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="block space-y-1">
                <span className="text-slate-600 font-medium">强密码（≥10 位含字母数字）*</span>
                <input
                  type="password"
                  required
                  minLength={10}
                  value={saSetupForm.password}
                  onChange={(e) => setSaSetupForm({ ...saSetupForm, password: e.target.value })}
                  placeholder="至少 10 位强密码"
                  className="w-full h-9 px-2.5 border border-slate-300 rounded-sm focus:border-amber-500 focus:outline-hidden"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-slate-600 font-medium">确认强密码 *</span>
                <input
                  type="password"
                  required
                  minLength={10}
                  value={saSetupForm.confirmPassword}
                  onChange={(e) => setSaSetupForm({ ...saSetupForm, confirmPassword: e.target.value })}
                  placeholder="再次输入密码"
                  className="w-full h-9 px-2.5 border border-slate-300 rounded-sm focus:border-amber-500 focus:outline-hidden"
                />
              </label>
            </div>

            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
              <div className="text-slate-800 font-medium"> 2FA 双重验证（首次初始化必须绑定）</div>
              {!saTotpSetup ? (
                <button
                  type="button"
                  disabled={saTotpGenerating || !saSetupForm.setupToken.trim()}
                  onClick={() => void handleGenerateTotpSetup()}
                  className="w-full h-9 rounded-sm border border-amber-500 bg-amber-50 hover:bg-amber-100 text-amber-900 font-medium disabled:opacity-50"
                >
                  {saTotpGenerating ? '正在生成 2FA 绑定密钥...' : '生成 2FA 绑定二维码'}
                </button>
              ) : (
                <div className="flex items-start gap-3 pt-1">
                  <Image
                    src={saTotpSetup.qrCodeDataUrl}
                    alt="超管2FA二维码"
                    width={96}
                    height={96}
                    unoptimized
                    className="w-24 h-24 border bg-white p-1 rounded-sm shrink-0"
                  />
                  <div className="space-y-1.5 flex-1 min-w-0">
                    <div className="text-[11px] text-slate-600">用 Google / 微软验证器扫码后输入 6 位动态口令：</div>
                    <div className="text-[10px] font-mono text-slate-400 break-all">密钥：{saTotpSetup.secret}</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={saSetupForm.totpCode}
                      onChange={(e) => setSaSetupForm({ ...saSetupForm, totpCode: e.target.value })}
                      placeholder="输入 6 位动态口令"
                      className="w-full h-8 px-2 border border-amber-300 rounded-sm bg-white font-mono text-center tracking-[0.3em]"
                    />
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={loading || !saTotpSetup}
              className="w-full py-2.5 rounded-md bg-[#0d2247] hover:bg-[#153160] text-white font-medium text-sm transition disabled:opacity-60"
            >
              {loading ? '正在安全初始化...' : saTotpSetup ? '完成初始化并进入超级管理台' : '请先生成 2FA 绑定二维码'}
            </button>
          </form>
        )}

        {mode === 'superadmin' && saInitialized && (
          <form onSubmit={handleSuperAdminLogin} className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-sm">
                仅限平台超级管理员登录（不含业务开单）
              </span>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('login');
                }}
                className="text-xs text-brand-600 hover:underline"
              >
                返回业务登录
              </button>
            </div>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-md px-3 py-2">
                {error}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">超级管理员账号</label>
              <div className="relative">
                <Shield className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  autoFocus
                  value={saUsername}
                  onChange={(e) => setSaUsername(e.target.value)}
                  placeholder="请输入超级管理员账号"
                  className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-md text-sm font-mono focus:border-amber-500 focus:outline-hidden"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">超级管理员密码</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="password"
                  required
                  value={saPassword}
                  onChange={(e) => setSaPassword(e.target.value)}
                  placeholder="请输入超级管理员密码"
                  className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-md text-sm focus:border-amber-500 focus:outline-hidden"
                />
              </div>
            </div>

            {saRequireTotp && (
              <div className="bg-amber-50 border border-amber-200 rounded-md p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-amber-800 text-xs font-medium">
                  <KeyRound className="w-4 h-4" />
                  <span>请输入超级管理员 6 位 2FA 动态口令</span>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  autoFocus
                  value={saTotpCode}
                  onChange={(e) => setSaTotpCode(e.target.value)}
                  placeholder="6 位数字验证码"
                  className="w-full px-3 py-2 border border-amber-300 rounded-sm bg-white text-center tracking-[0.4em] font-mono text-base focus:border-amber-500 focus:outline-hidden"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 rounded-md bg-[#0d2247] hover:bg-[#153160] text-white font-medium text-sm transition disabled:opacity-60"
            >
              {loading ? '正在验证超管身份...' : saRequireTotp ? '验证并进入控制台' : '登录超级管理台'}
            </button>
          </form>
        )}

        {mode === 'register' && (
          <form onSubmit={handleRegister} className="p-6 space-y-3 text-xs">
            <div className="flex items-center justify-between pb-1">
              <span className="font-semibold text-sm text-slate-800">注册新主账号（分配独立数据库）</span>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('login');
                }}
                className="text-brand-600 hover:underline"
              >
                返回登录
              </button>
            </div>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 rounded-md px-3 py-2">
                {error}
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-slate-600">主账号标识（登录第 1 行，3~32 位字母/数字）*</span>
              <div className="relative">
                <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-2" />
                <input
                  required
                  value={regForm.accountCode}
                  onChange={(e) => setRegForm({ ...regForm, accountCode: e.target.value })}
                  placeholder="例如：myshop01"
                  className="w-full pl-9 pr-3 py-1.5 border border-slate-300 rounded-md font-mono focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-slate-600">绑定邮箱（选填，也可用于登录第 1 行）</span>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2" />
                <input
                  type="email"
                  value={regForm.email}
                  onChange={(e) => setRegForm({ ...regForm, email: e.target.value })}
                  placeholder="boss@example.com"
                  className="w-full pl-9 pr-3 py-1.5 border border-slate-300 rounded-md focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-slate-600">企业 / 店铺名称 *</span>
              <div className="relative">
                <Store className="w-4 h-4 text-slate-400 absolute left-3 top-2" />
                <input
                  required
                  value={regForm.shopName}
                  onChange={(e) => setRegForm({ ...regForm, shopName: e.target.value })}
                  placeholder="例如：盛达五金批发部"
                  className="w-full pl-9 pr-3 py-1.5 border border-slate-300 rounded-md focus:border-brand-500 focus:outline-hidden"
                />
              </div>
            </label>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="block space-y-1">
                <span className="text-slate-600">管理员用户名（第 2 行）*</span>
                <input
                  required
                  value={regForm.adminUsername}
                  onChange={(e) => setRegForm({ ...regForm, adminUsername: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono focus:border-brand-500 focus:outline-hidden"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-slate-600">管理员姓名 *</span>
                <input
                  required
                  value={regForm.adminName}
                  onChange={(e) => setRegForm({ ...regForm, adminName: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md focus:border-brand-500 focus:outline-hidden"
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-slate-600">登录密码（至少 8 位）*</span>
              <input
                type="password"
                required
                minLength={8}
                value={regForm.adminPassword}
                onChange={(e) => setRegForm({ ...regForm, adminPassword: e.target.value })}
                placeholder="请设置登录密码"
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md focus:border-brand-500 focus:outline-hidden"
              />
            </label>

            {requireInviteCode && (
              <label className="block space-y-1">
                <span className="text-brand-700 font-medium">注册邀请码 *</span>
                <input
                  required
                  value={regForm.inviteCode}
                  onChange={(e) => setRegForm({ ...regForm, inviteCode: e.target.value })}
                  placeholder="请输入管理员提供的注册邀请码"
                  className="w-full px-3 py-1.5 border border-brand-400 rounded-md font-mono focus:border-brand-500 focus:outline-hidden"
                />
              </label>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 rounded-md bg-brand-500 hover:bg-brand-600 text-white font-medium text-sm transition disabled:opacity-60"
            >
              {loading ? '正在创建独立数据库并注册...' : '确认注册新主账号'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
