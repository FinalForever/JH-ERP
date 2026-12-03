import { useEffect, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { describeError } from '../lib/api.ts';
import { getServerUrl, isNativeApp, openServerSettings } from '../lib/bridge.ts';
import { Icon } from '../components/Icon.tsx';

const LAST_LOGIN_KEY = 'jh.mobile.lastLogin';

/** 主账号 / 用户名 / 密码 三行登录（与电脑版 /login 相同的 /api/auth/login 租户登录），支持双重验证口令。 */
export function LoginPage() {
  const { api, refreshSession, navigate } = useApp();
  const [account, setAccount] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [requireTotp, setRequireTotp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [server, setServer] = useState('');

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LAST_LOGIN_KEY) || 'null') as { account?: string; username?: string } | null;
      if (saved?.account) setAccount(saved.account);
      if (saved?.username) setUsername(saved.username);
    } catch { /* ignore */ }
    void getServerUrl().then((url) => setServer(url || ''));
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (loading) return;
    setError('');
    if (!account.trim()) { setError('请输入主账号或邮箱'); return; }
    if (!username.trim()) { setError('请输入用户名'); return; }
    if (!password) { setError('请输入密码'); return; }
    if (requireTotp && !/^\d{6}$/.test(totpCode.trim())) { setError('请输入 6 位双重验证动态口令'); return; }
    setLoading(true);
    try {
      const data = await api.post<{ requireTotp?: boolean; user?: { isSuperAdmin?: boolean } }>('/api/auth/login', {
        loginType: 'tenant',
        account: account.trim(),
        username: username.trim(),
        password,
        ...(requireTotp ? { totpCode: totpCode.trim() } : {}),
      });
      if (data?.requireTotp) {
        setRequireTotp(true);
        setError('该账号已开启双重验证，请输入动态口令');
        return;
      }
      localStorage.setItem(LAST_LOGIN_KEY, JSON.stringify({ account: account.trim(), username: username.trim() }));
      setPassword('');
      await refreshSession();
      navigate('/', undefined, { replace: true });
    } catch (err) {
      const data = (err as { data?: { requireTotp?: boolean } })?.data;
      if (data?.requireTotp) setRequireTotp(true);
      setError(describeError(err, '登录失败'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="home-brand" style={{ justifyContent: 'center', flexDirection: 'column', gap: 12 }}>
        <div className="logo" style={{ width: 64, height: 64, borderRadius: 18, fontSize: 26 }}>嘉</div>
        <div className="name" style={{ fontSize: 22 }}>嘉恒进销存</div>
        <div className="sub">手机 / 平板随时开单、查价、对账</div>
      </div>
      <form className="login-card" onSubmit={submit}>
        <div className="login-input">
          <Icon name="shop" size={20} className="muted" />
          <input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="主账号标识或绑定邮箱" autoCapitalize="off" autoCorrect="off" autoComplete="organization" />
        </div>
        <div className="login-input">
          <Icon name="user" size={20} className="muted" />
          <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="用户名（如 admin）" autoCapitalize="off" autoCorrect="off" autoComplete="username" />
        </div>
        <div className="login-input">
          <Icon name="gear" size={20} className="muted" />
          <input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="密码" type={showPassword ? 'text' : 'password'} autoComplete="current-password" />
          <button type="button" className="icon-btn" aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword((v) => !v)}>
            <Icon name={showPassword ? 'eye' : 'eyeOff'} size={20} />
          </button>
        </div>
        {requireTotp ? (
          <div className="login-input">
            <Icon name="check" size={20} className="muted" />
            <input value={totpCode} onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6 位双重验证动态口令" inputMode="numeric" autoComplete="one-time-code" />
          </div>
        ) : null}
        {error ? <div className="error-box">{error}</div> : null}
        <button type="submit" className="btn primary block" style={{ marginTop: 20 }} disabled={loading}>
          {loading ? '正在验证身份…' : requireTotp ? '验证并登录' : '登 录'}
        </button>
        <div className="row between" style={{ marginTop: 16 }}>
          <span className="sub ellipsis grow">服务器：{server || '未设置'}</span>
          {isNativeApp() ? (
            <button type="button" className="chip" onClick={() => void openServerSettings()}>
              <Icon name="server" size={16} />&nbsp;切换服务器
            </button>
          ) : null}
        </div>
      </form>
      <p className="center sub" style={{ marginTop: 18 }}>平台超级管理员请使用电脑版管理控制台</p>
    </div>
  );
}
