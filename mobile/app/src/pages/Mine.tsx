import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, KV, Loading, ErrorBox, Amount, ConfirmSheet, Switch } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { getAppInfo, getServerUrl, isNativeApp, openServerSettings } from '../lib/bridge.ts';
import { describeError } from '../lib/api.ts';
import { readBoolPref, writeBoolPref, useOrderEntryStyleStatus, writeOrderEntryStyle, ORDER_ENTRY_STYLE_OPTIONS, ORDER_ENTRY_STYLE_PERSISTENCE_LABELS, type OrderEntryStyle, useThemeModeStatus, writeThemeMode, THEME_MODE_OPTIONS, THEME_MODE_PERSISTENCE_LABELS, type ThemeMode } from '../lib/app-prefs.ts';
import { UI_BUILD, describeUiBuild, uiBuildMatchesApp } from '../lib/ui-build.ts';
import {
  BIOMETRIC_GRACE_OPTIONS,
  authenticateBiometric,
  biometricBridge,
  biometricLabel,
  graceLabel,
  loadBiometricStatus,
  saveBiometricLock,
  type BiometricStatus,
} from '../lib/biometric-lock.ts';
import { clearBiometricLoginCredential, hasBiometricLoginBridge, loadBiometricLoginStatus, saveBiometricLoginCredential, type BiometricLoginStatus } from '../lib/biometric-login.ts';
import { shanghaiDate, shanghaiTime, qty } from '../lib/format.ts';

function MenuItem({ icon, color, label, value, onClick }: { icon: string; color: string; label: string; value?: string; onClick: () => void }) {
  return (
    <button type="button" className="menu-item" onClick={onClick}>
      <span className="mi" style={{ background: color }}><Icon name={icon} size={18} /></span>
      <span className="grow">{label}</span>
      {value ? <span className="sub">{value}</span> : null}
      <Icon name="chevron" size={16} className="muted" />
    </button>
  );
}

export function MinePage() {
  const { user, settings, navigate, logout, can } = useApp();
  const canLoadDashboard = can('analytics.view') || can('sales.view') || can('inventory.view') || can('customers.view') || can('finance.view');
  const [app, setApp] = useState<{ version: string; build: string }>({ version: '', build: '' });
  const [server, setServer] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);
  useEffect(() => {
    void getAppInfo().then(setApp);
    void getServerUrl().then((url) => setServer(url || ''));
  }, []);
  const roleText = user?.roleLabel || (user?.role === 'ADMIN' ? '管理员' : '员工');

  return (
    <Page tabbar back={false} header={(
      <div className="profile">
        <div className="avatar">{(user?.name || user?.username || '?').slice(0, 1)}</div>
        <div className="grow">
          <div style={{ fontSize: 19, fontWeight: 700 }}>{user?.name || user?.username}</div>
          <div className="sub">{roleText} · {user?.username}</div>
          <div className="sub ellipsis">{settings?.shopName}</div>
        </div>
      </div>
    )}>
      <div className="menu">
        <MenuItem icon="shop" color="#3f8cff" label="店铺管理" onClick={() => navigate('/shop')} />
        <MenuItem icon="users" color="#f59e0b" label="员工" onClick={() => navigate('/staff')} />
        {user?.role === 'ADMIN' ? <MenuItem icon="device" color="#6366f1" label="在线设备" onClick={() => navigate('/devices')} /> : null}
      </div>
      <div className="menu">
        {canLoadDashboard ? <MenuItem icon="bell" color="#ef6c57" label="消息中心" onClick={() => navigate('/messages')} /> : null}
        <MenuItem icon="gear" color="#64748b" label="设置" onClick={() => navigate('/settings')} />
        {isNativeApp() ? <MenuItem icon="server" color="#00b4c8" label="切换服务器" value={server.replace(/^https?:\/\//, '').replace(/\/$/, '')} onClick={() => void openServerSettings()} /> : null}
      </div>
      <button type="button" className="btn danger block" style={{ marginTop: 18 }} onClick={() => setConfirmLogout(true)}>
        <Icon name="logout" size={18} />退出登录
      </button>
      <p className="center sub" style={{ marginTop: 16 }}>嘉恒进销存 App {app.version ? `v${app.version}` : ''}{app.build ? `（Build ${app.build}）` : ''}</p>
      {confirmLogout ? <ConfirmSheet title="退出登录" message="退出后本设备将从「手机/平板」在线设备中移除，需要重新输入账号密码登录。" confirmText="退出登录" danger onClose={() => setConfirmLogout(false)} onConfirm={logout} /> : null}
    </Page>
  );
}

export function ShopPage() {
  const { settings, navigate, can } = useApp();
  const canEditShop = can('settings.edit');
  return (
    <Page title="店铺管理" backFallback="/mine">
      <section className="card">
        <KV k="店铺名称" v={settings?.shopName || '—'} />
        <KV k="主账号" v={String(settings?.orgAccount || '—')} />
        <KV k="地址" v={settings?.shopAddress || '—'} />
        <KV k="电话" v={settings?.shopPhone || '—'} />
        <KV k="默认单位" v={settings?.defaultUnit || '—'} />
        <KV k="默认零售客户" v={settings?.defaultCustomerName || '—'} />
        <KV k="允许负库存" v={settings?.allowNegativeStock ? '是' : '否'} />
        <KV k="扫码合并相同商品" v={settings?.mergeSameProductOnScan ? '是' : '否'} />
        <KV k="开单默认全额收款" v={settings?.defaultFullPayment ? '是' : '否'} />
      </section>
      {canEditShop ? <button type="button" className="btn primary block" style={{ marginTop: 14 }} onClick={() => navigate('/settings/shop')}><Icon name="edit" size={18} />编辑店铺信息</button> : null}
      <p className="sub center" style={{ marginTop: 12 }}>{canEditShop ? '打印模板与业务参数请在电脑版「设置」中修改' : '店铺信息仅有修改设置权限的人员可修改'}</p>
      <button type="button" className="btn ghost block" style={{ marginTop: 12 }} onClick={() => navigate('/staff')}>查看员工</button>
    </Page>
  );
}

export function StaffPage() {
  const { api } = useApp();
  const [items, setItems] = useState<Array<{ id: string; name: string; role: string }> | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { api.get<{ items: Array<{ id: string; name: string; role: string }> }>('/api/users', { options: 1 }).then((d) => setItems(d.items || [])).catch(setError); }, [api]);
  return (
    <Page title="员工" backFallback="/mine">
      <ErrorBox error={error} />
      {!items && !error ? <Loading /> : null}
      {items?.map((item) => (
        <div key={item.id} className="list-card row">
          <div className="avatar" style={{ width: 40, height: 40, fontSize: 16 }}>{item.name.slice(0, 1)}</div>
          <span className="grow title">{item.name}</span>
          <span className={`tag ${item.role === 'ADMIN' ? '' : 'gray'}`}>{item.role === 'ADMIN' ? '管理员' : '员工'}</span>
        </div>
      ))}
      <p className="sub center" style={{ marginTop: 12 }}>新增员工、角色权限请在电脑版「设置 → 员工与角色权限」中管理</p>
    </Page>
  );
}

interface DeviceSession { id: string; deviceType: 'PC' | 'MOBILE'; deviceName: string; ipAddress: string; lastSeenAt: string; userName: string; username: string }

/** 在线设备（管理员）：App 登录计入「手机/平板」，可强制下线。 */
export function DevicesPage() {
  const { api, toast, user } = useApp();
  const isAdmin = user?.role === 'ADMIN';
  const [data, setData] = useState<{ sessions: DeviceSession[]; limits: { pc: number; mobile: number }; counts: { pc: number; mobile: number } } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [kick, setKick] = useState<DeviceSession | null>(null);
  // v2.1.94：强制下线的同步防重入锁（DELETE /api/device-sessions/:id 双击会发两次，
  // 第二次拿到的会话已不存在，弹一个无关的错误）
  const kickBusyRef = useRef(false);
  const load = useCallback(async () => {
    if (!isAdmin) return;
    setError(null);
    try { setData(await api.get('/api/device-sessions')); } catch (err) { setError(err); }
  }, [api, isAdmin]);
  useEffect(() => { void load(); }, [load]);
  if (!isAdmin) {
    return <Page title="在线设备" backFallback="/mine"><div className="empty">权限不足</div></Page>;
  }
  return (
    <Page title="在线设备" backFallback="/mine">
      <ErrorBox error={error} onRetry={load} />
      {!data && !error ? <Loading /> : null}
      {data ? (
        <>
          <div className="kpi card">
            <div><div className="label">电脑</div><div className="value">{data.counts.pc}<span className="sub"> / {data.limits.pc}</span></div></div>
            <div><div className="label">手机/平板</div><div className="value">{data.counts.mobile}<span className="sub"> / {data.limits.mobile}</span></div></div>
          </div>
          {data.sessions.map((session) => (
            <div key={session.id} className="list-card">
              <div className="row between">
                <span className="title">{session.deviceName}</span>
                <span className={`tag ${session.deviceType === 'MOBILE' ? '' : 'gray'}`}>{session.deviceType === 'MOBILE' ? '手机/平板' : '电脑'}</span>
              </div>
              <div className="row between meta">
                <span>{session.userName}（{session.username}）· {session.ipAddress}</span>
                <button type="button" className="danger" onClick={() => setKick(session)}>下线</button>
              </div>
              <div className="meta">最近活动 {shanghaiDate(session.lastSeenAt)} {shanghaiTime(session.lastSeenAt)}</div>
            </div>
          ))}
        </>
      ) : null}
      {kick ? (
        <ConfirmSheet title="强制下线" danger confirmText="下线" onClose={() => setKick(null)}
          message={`确定让「${kick.userName}」的设备「${kick.deviceName}」下线吗？该设备需重新登录。`}
          onConfirm={async () => {
            if (kickBusyRef.current) return;
            kickBusyRef.current = true;
            try { await api.del(`/api/device-sessions/${kick.id}`); toast('已下线'); setKick(null); void load(); }
            catch (err) { toast(describeError(err)); }
            finally { kickBusyRef.current = false; }
          }} />
      ) : null}
    </Page>
  );
}

interface Reminder { key: string; title: string; text: string; path: string; tone: 'red' | 'orange' | ''; permission: string }

/** 消息中心：库存预警、客户欠款提醒等业务提醒（数据来自首页看板接口）。 */
export function MessagesPage() {
  const { api, navigate, hideAmounts, can } = useApp();
  const canLoadDashboard = can('analytics.view') || can('sales.view') || can('inventory.view') || can('customers.view') || can('finance.view');
  const [data, setData] = useState<{
    lowStockProducts?: Array<{ id: string; name: string; stock_qty: number; min_stock: number; primary_unit: string }>;
    topDebtors?: Array<{ id: string; name: string; debtBalance: number; creditLimit: number }>;
    // v2.1.93：无 `sensitive.unpaidAmount` 时服务端把 `unpaidAmount` 整字段剔除（`serializeForRole`），
    // 所以这里是可选的：不能当 0 渲染成假的 ¥0.00。
    today?: { orderCount: number; salesAmount: number; unpaidAmount?: number };
  } | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!canLoadDashboard) return;
    api.get('/api/dashboard').then((d) => setData(d as typeof data)).catch(setError);
  }, [api, canLoadDashboard]);
  if (!canLoadDashboard) {
    return <Page title="消息中心" backFallback="/"><div className="empty">权限不足</div></Page>;
  }
  const reminders: Reminder[] = [];
  for (const product of data?.lowStockProducts || []) {
    // v2.1.93：提醒本身来自看板（inventory.view），但点进去是商品详情（products.view）；无权限时只展示不可点
    reminders.push({ key: `p${product.id}`, title: '库存预警', text: `「${product.name}」库存 ${qty(product.stock_qty)}${product.primary_unit}，低于预警值 ${qty(product.min_stock)}`, path: `/products/${product.id}`, tone: 'red', permission: 'products.view' });
  }
  for (const debtor of data?.topDebtors || []) {
    const over = Number(debtor.creditLimit) > 0 && Number(debtor.debtBalance) > Number(debtor.creditLimit);
    reminders.push({ key: `c${debtor.id}`, title: over ? '超出信用额度' : '客户欠款', text: `「${debtor.name}」欠款 ${hideAmounts ? '****' : `¥${Number(debtor.debtBalance).toFixed(2)}`}${over ? `，已超额度 ${hideAmounts ? '****' : `¥${Number(debtor.creditLimit).toFixed(2)}`}` : ''}`, path: `/customers/${debtor.id}`, tone: over ? 'red' : 'orange', permission: 'customers.view' });
  }
  return (
    <Page title="消息中心" backFallback="/">
      <ErrorBox error={error} />
      {!data && !error ? <Loading /> : null}
      {/* v2.1.93：今日经营是销售/经营看板数据，没有 sales.view / analytics.view 时不展示（旧代码只要有 dashboard 就显示） */}
      {(can('sales.view') || can('analytics.view')) && data?.today ? (
        <section className="card">
          <div className="card-title">今日经营</div>
          <div className="sub">今日 {data.today.orderCount} 笔销售，销售额 <Amount value={data.today.salesAmount} hide={hideAmounts} />，未收 {data.today.unpaidAmount === undefined ? <span className="num">***</span> : <Amount value={data.today.unpaidAmount} hide={hideAmounts} />}</div>
        </section>
      ) : null}
      {data && reminders.length === 0 ? <div className="empty">暂无提醒</div> : null}
      {reminders.map((item) => (
        // v2.1.93：目标页面无查看权限时渲染成不可点的卡片，不再把人送进 403
        can(item.permission) ? (
          <button key={item.key} type="button" className="list-card" onClick={() => navigate(item.path)}>
            <div className="row"><span className={`tag ${item.tone}`}>{item.title}</span></div>
            <div style={{ marginTop: 6 }}>{item.text}</div>
          </button>
        ) : (
          <div key={item.key} className="list-card">
            <div className="row"><span className={`tag ${item.tone}`}>{item.title}</span></div>
            <div style={{ marginTop: 6 }}>{item.text}</div>
          </div>
        )
      ))}
    </Page>
  );
}

/** v2.1.16「安全 → 生物识别解锁」：开启 / 关闭都需先验证一次；设备不支持时开关置灰并说明原因 */
function BiometricSettings() {
  const [status, setStatus] = useState<BiometricStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  /** v2.1.99：同步闩。`busy` 是异步 state，同一 tick 内连点开关 / 宽限时间按钮能进去两次，
   *  会弹两次系统验证、写两次设置。 */
  const busyRef = useRef(false);
  const native = biometricBridge() !== null;
  const refresh = useCallback(() => { void loadBiometricStatus().then(setStatus); }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const label = biometricLabel(status?.biometryType);
  const toggle = async (value: boolean) => {
    if (!status || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMessage('');
    try {
      const auth = await authenticateBiometric(value ? `验证以开启${label}解锁` : `验证以关闭${label}解锁`);
      if (auth.ok) {
        const saved = await saveBiometricLock({ enabled: value });
        if (saved.ok === false) setMessage(saved.error || '保存失败');
      } else if (auth.error && auth.error !== 'cancelled') {
        setMessage(auth.error);
      }
      refresh();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const setGrace = async (seconds: number) => {
    if (!status || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMessage('');
    try {
      const saved = await saveBiometricLock({ graceSeconds: seconds });
      if (saved.ok === false) setMessage(saved.error || '保存失败');
      refresh();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const available = Boolean(status?.available);
  const enabled = Boolean(status?.enabled);
  return (
    <>
      <div className="day-head">安全</div>
      <div className="form" data-biometric-settings>
        <div className="field">
          <span className="label" style={{ width: 'auto' }}>{native ? `${label}解锁` : '生物识别解锁'}</span><span className="grow" />
          <Switch on={enabled} disabled={!native || !status || busy || (!available && !enabled)} onChange={(v) => void toggle(v)} label="生物识别解锁" />
        </div>
        {enabled ? (
          <div className="field" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="label" style={{ width: 'auto' }}>离开后重新验证</span>
            <div className="grace-options">
              {BIOMETRIC_GRACE_OPTIONS.map((sec) => (
                <button type="button" key={sec} disabled={busy} className={status?.graceSeconds === sec ? 'on' : ''} onClick={() => void setGrace(sec)}>{graceLabel(sec)}</button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <p className="sub" style={{ margin: '4px 6px 0' }}>
        {!native
          ? '仅 iOS / Android App 内可用。'
          : !status
            ? '正在检测设备…'
            : !available && !enabled
              ? `不可用：${status.reason || '当前设备无法使用生物识别'}`
              : `开启后，打开 App 或从后台返回（超过所选时间）时需验证${label}，失败可改用设备密码。仅对本机生效。`}
      </p>
      {message ? <p className="sub" style={{ margin: '4px 6px 0', color: 'var(--danger)' }}>{message}</p> : null}
    </>
  );
}

/** v2.1.27：用户明确开启后才把当前账套凭据交给原生 Keychain / Keystore 生物识别保护。 */
function BiometricLoginSettings() {
  const { api, user, settings } = useApp();
  const native = hasBiometricLoginBridge();
  const [status, setStatus] = useState<BiometricLoginStatus | null>(null);
  const [server, setServer] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [requireTotp, setRequireTotp] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  /** v2.1.99：同步闩（与 BiometricSettings 同口径）——`busy` 是异步 state，双击开关 / 连点保存会在同一 tick 内进去两次 */
  const busyRef = useRef(false);
  const [message, setMessage] = useState('');
  const refresh = useCallback(async () => {
    const next = await loadBiometricLoginStatus();
    setStatus(next);
    setShowForm(!next.enabled);
  }, []);
  useEffect(() => {
    void refresh();
    void getServerUrl().then((url) => setServer(url || ''));
  }, [refresh]);

  if (user?.isSuperAdmin) return null;
  const label = biometricLabel(status?.biometryType);
  const enabled = Boolean(status?.enabled);
  const available = Boolean(status?.available);

  const enable = async () => {
    if (busyRef.current) return;
    setMessage('');
    if (!native || !server) { setMessage('请在已配置服务器的 iOS / Android App 中使用'); return; }
    if (!password) { setMessage('请输入当前账套密码'); return; }
    if (user?.totpEnabled && !/^\d{6}$/.test(totpCode.trim())) { setRequireTotp(true); setMessage('请输入 6 位双重验证动态口令'); return; }
    const accountFromSettings = String(settings?.orgAccount || '').trim();
    let account = accountFromSettings;
    if (!account) {
      try {
        const previous = JSON.parse(localStorage.getItem('jh.mobile.lastLogin') || 'null') as { account?: string } | null;
        account = previous?.account?.trim() || '';
      } catch { /* ignore */ }
    }
    if (!account || !user?.username) { setMessage('无法确定当前账套登录标识，请退出后重新登录再试'); return; }

    busyRef.current = true;
    setBusy(true);
    try {
      const verified = await api.post<{ ok?: boolean; requireTotp?: boolean; error?: string }>('/api/auth/verify-biometric-login', {
        password,
        ...(totpCode.trim() ? { totpCode: totpCode.trim() } : {}),
      });
      if (verified?.requireTotp) {
        setRequireTotp(true);
        setMessage(verified.error || '该账号已开启双重验证，请输入动态口令');
        return;
      }
      if (!verified?.ok) { setMessage(verified?.error || '当前密码验证失败'); return; }
      const saved = await saveBiometricLoginCredential({ serverUrl: server, account, username: user.username, password });
      if (!saved.ok) { if (saved.code !== 'CANCELLED' && saved.error !== 'cancelled') setMessage(saved.error || '未能保存生物识别凭据'); return; }
      setPassword('');
      setTotpCode('');
      setRequireTotp(false);
      setShowForm(false);
      setMessage(`已开启${label}直接登录。密码仅保存在本机硬件保护的原生安全存储中，不保存动态码。`);
      await refresh();
    } catch (error) {
      const data = (error as { data?: { requireTotp?: boolean; error?: string } })?.data;
      if (data?.requireTotp) setRequireTotp(true);
      setMessage(describeError(error, '验证失败'));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const disable = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMessage('');
    try {
      const auth = await authenticateBiometric(`验证以关闭${label}直接登录`);
      if (!auth.ok) {
        if (auth.error && auth.error !== 'cancelled') setMessage(auth.error);
        return;
      }
      const cleared = await clearBiometricLoginCredential();
      if (!cleared.ok) { setMessage(cleared.error || '无法清除本机登录凭据'); return; }
      setPassword('');
      setTotpCode('');
      setShowForm(true);
      setMessage('已关闭本机生物识别直接登录凭据。');
      await refresh();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <div className="day-head">登录安全</div>
      <div className="form" data-biometric-login-settings>
        <div className="field">
          <span className="label" style={{ width: 'auto' }}>{label}直接登录</span><span className="grow" />
          <Switch on={enabled} disabled={!native || !status || busy || (!available && !enabled)} onChange={(value) => { if (value) { setShowForm(true); setMessage(''); } else void disable(); }} label="生物识别直接登录" />
        </div>
        {enabled && !showForm ? (
          <div className="field">
            <span className="sub grow">已为此服务器的当前账套启用</span>
            <button type="button" className="chip" disabled={busy || !available} onClick={() => { setShowForm(true); setMessage(''); }}>更新凭据</button>
          </div>
        ) : null}
        {showForm ? (
          <>
            <div className="field">
              <span className="label">当前密码</span>
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="验证当前账套密码" disabled={busy} />
            </div>
            {user?.totpEnabled || requireTotp ? (
              <div className="field">
                <span className="label">动态口令</span>
                <input inputMode="numeric" autoComplete="one-time-code" value={totpCode} onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6 位 TOTP" disabled={busy} />
              </div>
            ) : null}
            <button type="button" className="btn primary block" disabled={busy || !native || !available} onClick={() => void enable()}>{busy ? '正在验证…' : enabled ? '验证并更新直登凭据' : '验证并开启直登'}</button>
            {enabled ? <button type="button" className="btn ghost block" style={{ marginTop: 8 }} disabled={busy} onClick={() => { setShowForm(false); setPassword(''); setTotpCode(''); setRequireTotp(false); }}>取消更新</button> : null}
          </>
        ) : null}
      </div>
      <p className="sub" style={{ margin: '4px 6px 0' }}>
        {!native ? '仅支持已构建此功能的 iOS / Android App。' : !status ? '正在检测设备…' : !available && !enabled ? `不可用：${status.reason || '当前设备无法使用强生物识别'}` : '默认关闭。开启前验证当前账套密码与已启用的 TOTP；密码仅由 iOS Keychain / Android Keystore 以当前生物识别集合保护，切换服务器会清除，不保存动态验证码。'}
      </p>
      {message ? <p className="sub" role="status" style={{ margin: '4px 6px 0', color: message.startsWith('已开启') || message.startsWith('已关闭') ? undefined : 'var(--danger)' }}>{message}</p> : null}
    </>
  );
}

export function SettingsPage() {
  const { api, hideAmounts, setHideAmounts, user, settings, navigate, can } = useApp();
  const canEditShop = can('settings.edit');
  const canViewAuditLogs = can('settings.auditLogs.view');
  const [showStockLog, setShowStockLog] = useState(() => readBoolPref('showProductStockLog'));
  const toggleStockLog = (value: boolean) => { setShowStockLog(value); writeBoolPref('showProductStockLog', value); };
  const { style: entryStyle, persistence: entryStylePersistence } = useOrderEntryStyleStatus();
  const { mode: themeMode, persistence: themePersistence } = useThemeModeStatus();
  const [entryStyleNote, setEntryStyleNote] = useState('');
  const chooseEntryStyle = (value: OrderEntryStyle) => {
    const persisted = writeOrderEntryStyle(value);
    setEntryStyleNote(persisted ? '' : '本机存储不可用：本次运行有效，重启 App 后恢复默认');
  };
  const chooseThemeMode = (value: ThemeMode) => { writeThemeMode(value); };
  const [app, setApp] = useState<{ version: string; build: string; platform: string }>({ version: '', build: '', platform: '' });
  const [server, setServer] = useState('');
  const [serverVersion, setServerVersion] = useState('');
  const [serverVersionLoading, setServerVersionLoading] = useState(true);
  useEffect(() => { void getAppInfo().then(setApp); void getServerUrl().then((url) => setServer(url || '')); }, []);
  useEffect(() => {
    let active = true;
    void api.get<{ version: string }>('/api/version')
      .then(({ version }) => { if (active) setServerVersion(version); })
      .catch(() => { if (active) setServerVersion(''); })
      .finally(() => { if (active) setServerVersionLoading(false); });
    return () => { active = false; };
  }, [api]);
  return (
    <Page title="设置" backFallback="/mine">
      {canEditShop || canViewAuditLogs ? (
        <div className="form">
          {canEditShop ? (
            <div className="field clickable" role="button" onClick={() => navigate('/settings/shop')}>
              <span className="label">店铺信息</span><span className="value sub ellipsis">{settings?.shopName || ''}</span><Icon name="chevron" size={16} className="muted" />
            </div>
          ) : null}
          {canViewAuditLogs ? (
            <div className="field clickable" role="button" onClick={() => navigate('/settings/audit-logs')}>
              <span className="label">操作日志</span><span className="value sub ellipsis">谁在何时做了什么</span><Icon name="chevron" size={16} className="muted" />
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="day-head">显示设置</div>
      <div className="form">
        <div className="field">
          <span className="label" style={{ width: 'auto' }}>商品详情显示库存流水</span><span className="grow" />
          <Switch on={showStockLog} onChange={toggleStockLog} label="商品详情显示库存流水" />
        </div>
      </div>
      <p className="sub" style={{ margin: '4px 6px 0' }}>仅对本机生效，默认关闭；开启后商品详情底部显示最近 20 条库存流水。</p>
      <div className="form" data-theme-mode>
        <div className="field">
          <span className="label" style={{ width: 'auto' }}>外观模式</span><span className="grow" />
          <div className="grace-options" role="radiogroup" aria-label="外观模式">
            {THEME_MODE_OPTIONS.map((option) => (
              <button type="button" key={option.value} role="radio" aria-checked={themeMode === option.value} className={themeMode === option.value ? 'on' : ''} onClick={() => chooseThemeMode(option.value)}>{option.label}</button>
            ))}
          </div>
        </div>
      </div>
      <p className="sub" style={{ margin: '4px 6px 0' }} data-theme-mode-effective={themeMode}>
        当前生效：<b>{THEME_MODE_OPTIONS.find((o) => o.value === themeMode)?.label}</b> · {THEME_MODE_PERSISTENCE_LABELS[themePersistence]}
      </p>
      <p className="sub" style={{ margin: '4px 6px 0' }}>跟随系统：按手机的浅色 / 深色自动切换；仅对本机生效，不影响电脑版。</p>
      <div className="form" data-order-entry-style>
        <div className="field">
          <span className="label" style={{ width: 'auto' }}>开单界面样式</span><span className="grow" />
          <div className="grace-options" role="radiogroup" aria-label="开单界面样式">
            {ORDER_ENTRY_STYLE_OPTIONS.map((option) => (
              <button type="button" key={option.value} role="radio" aria-checked={entryStyle === option.value} className={entryStyle === option.value ? 'on' : ''} onClick={() => chooseEntryStyle(option.value)}>{option.label}</button>
            ))}
          </div>
        </div>
      </div>
      <p className="sub" style={{ margin: '4px 6px 0' }} data-order-entry-style-effective={entryStyle}>
        当前生效：<b>{ORDER_ENTRY_STYLE_OPTIONS.find((o) => o.value === entryStyle)?.label}</b> · {ORDER_ENTRY_STYLE_PERSISTENCE_LABELS[entryStylePersistence]}
      </p>
      {entryStyleNote ? <p className="sub" style={{ margin: '4px 6px 0', color: 'var(--danger)' }}>{entryStyleNote}</p> : null}
      <p className="sub" style={{ margin: '4px 6px 0' }}>开单、改单、进货的商品明细显示方式，仅对本机生效。经典：原有卡片（默认）；紧凑：与手机网页开单相同，逐行显示规格、单位、数量、单价、金额。</p>
      <BiometricLoginSettings />
      <BiometricSettings />
      <div className="form">
        <div className="field"><span className="label" style={{ width: 'auto' }}>隐藏金额</span><span className="grow" /><Switch on={hideAmounts} onChange={setHideAmounts} label="隐藏金额" /></div>
        <div className="field"><span className="label">服务器</span><span className="value sub ellipsis">{server || '—'}</span></div>
        {isNativeApp() ? <div className="field clickable" role="button" onClick={() => void openServerSettings()}><span className="label">切换服务器</span><span className="grow" /><Icon name="chevron" size={16} className="muted" /></div> : null}
      </div>
      <div className="form">
        <div className="field"><span className="label">登录账号</span><span className="value">{user?.username}</span></div>
        <div className="field"><span className="label">双重验证</span><span className="value">{user?.totpEnabled ? '已开启' : '未开启'}</span></div>
        <div className="field"><span className="label">App 版本</span><span className="value">{app.version ? `v${app.version}` : '—'}{app.build ? ` (${app.build})` : ''}</span></div>
        <div className="field" data-server-version={serverVersion || undefined}><span className="label">服务端版本</span><span className="value">{serverVersionLoading ? '读取中…' : serverVersion ? `v${serverVersion}` : '暂不可用'}</span></div>
        <div className="field" data-ui-build={UI_BUILD.version}><span className="label">内置界面构建</span><span className={`value sub${uiBuildMatchesApp(app.version) ? '' : ' ui-build-warn'}`}>{describeUiBuild()}</span></div>
        <div className="field"><span className="label">平台</span><span className="value">{app.platform === 'ios' ? 'iOS / iPadOS' : app.platform === 'android' ? 'Android' : '浏览器'}</span></div>
      </div>
      {uiBuildMatchesApp(app.version) ? null : (
        <p className="sub ui-build-warn" style={{ margin: '4px 6px 0' }} data-ui-build-mismatch>
          内置界面目标 App 版本（{UI_BUILD.appVersion || UI_BUILD.version}）与当前 App 版本（{app.version}）不一致：App 内置界面可能不是为此 App 构建。本地构建请先在仓库根目录执行 npm run build:mobile-ui，再 cd mobile &amp;&amp; npx cap sync，然后重新编译安装。
        </p>
      )}
      <p className="sub center" style={{ marginTop: 12 }}>修改密码、管理双重验证请在电脑版「设置 → 账号与安全」中操作</p>
    </Page>
  );
}
