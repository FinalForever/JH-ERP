import { useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { describeError } from '../lib/api.ts';
import { getServerUrl, isNativeApp, openServerSettings } from '../lib/bridge.ts';
import { Icon } from '../components/Icon.tsx';
import { getBiometricLoginCredential, hasBiometricLoginBridge, loadBiometricLoginStatus, type BiometricLoginCredential, type BiometricLoginStatus } from '../lib/biometric-login.ts';

const LAST_LOGIN_KEY = 'jh.mobile.lastLogin';
type RecoveryDeviceType = 'PC' | 'MOBILE';
type RecoverySession = { id: string; deviceName: string; ipAddress: string; lastSeenAt: string; createdAt: string; username: string; userName: string };
type DeviceRecoveryChallenge = { token: string; deviceType: RecoveryDeviceType; limit: number; current: number };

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
  const [biometricStatus, setBiometricStatus] = useState<BiometricLoginStatus | null>(null);
  const [pendingBiometricLogin, setPendingBiometricLogin] = useState<BiometricLoginCredential | null>(null);
  const [deviceRecovery, setDeviceRecovery] = useState<DeviceRecoveryChallenge | null>(null);
  const [recoverySessions, setRecoverySessions] = useState<RecoverySession[]>([]);
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryConfirmId, setRecoveryConfirmId] = useState('');
  const [recoveryActionId, setRecoveryActionId] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const biometricAvailable = isNativeApp() && hasBiometricLoginBridge();
  // v2.1.98：登录提交（submit / 生物识别共用）与设备恢复撤销的同步闩
  const loginBusyRef = useRef(false);
  const revokeBusyRef = useRef(false);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LAST_LOGIN_KEY) || 'null') as { account?: string; username?: string } | null;
      if (saved?.account) setAccount(saved.account);
      if (saved?.username) setUsername(saved.username);
    } catch { /* ignore */ }
    void getServerUrl().then((url) => setServer(url || ''));
    if (biometricAvailable) void loadBiometricLoginStatus().then(setBiometricStatus);
  }, [biometricAvailable]);

  async function finishLogin(loginAccount: string, loginUsername: string) {
    localStorage.setItem(LAST_LOGIN_KEY, JSON.stringify({ account: loginAccount, username: loginUsername }));
    setPassword('');
    setTotpCode('');
    setPendingBiometricLogin(null);
    setDeviceRecovery(null);
    setRecoverySessions([]);
    await refreshSession();
    navigate('/', undefined, { replace: true });
  }

  async function loadRecoverySessions(token: string) {
    setRecoveryLoading(true);
    setRecoveryError('');
    try {
      const data = await api.post<{ sessions: RecoverySession[] }>('/api/auth/device-recovery', { action: 'list', token });
      setRecoverySessions(Array.isArray(data?.sessions) ? data.sessions : []);
    } catch (err) {
      setRecoverySessions([]);
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 409) {
        setDeviceRecovery(null);
        setError(describeError(err, '恢复验证已失效，请重新登录'));
      } else {
        setRecoveryError(describeError(err, '读取设备列表失败'));
      }
    } finally {
      setRecoveryLoading(false);
    }
  }

  async function handleLoginError(err: unknown, biometricCredential?: BiometricLoginCredential | null) {
    const data = (err as { data?: { requireTotp?: boolean; requiresAdminKick?: boolean; deviceRecoveryToken?: string; deviceType?: RecoveryDeviceType; limit?: number; current?: number } })?.data;
    if (data?.requireTotp) setRequireTotp(true);
    if (
      data?.requiresAdminKick === true
      && typeof data.deviceRecoveryToken === 'string'
      && (data.deviceType === 'PC' || data.deviceType === 'MOBILE')
    ) {
      const challenge = {
        token: data.deviceRecoveryToken,
        deviceType: data.deviceType,
        limit: Number(data.limit) || 0,
        current: Number(data.current) || 0,
      };
      if (biometricCredential) {
        setAccount(biometricCredential.account);
        setUsername(biometricCredential.username);
        setPendingBiometricLogin(biometricCredential);
      }
      setDeviceRecovery(challenge);
      setError(describeError(err, '设备数量已达上限'));
      await loadRecoverySessions(challenge.token);
      return;
    }
    setError(describeError(err, '登录失败'));
  }

  async function useBiometricLogin() {
    if (loginBusyRef.current || !server || !biometricStatus?.enabled) return;
    loginBusyRef.current = true;
    setError('');
    setRecoveryMessage('');
    setLoading(true);
    let biometricCredential: BiometricLoginCredential | null = null;
    try {
      const opened = await getBiometricLoginCredential(server);
      if (!opened.ok || !opened.credential) {
        if (opened.code !== 'CANCELLED' && opened.error !== 'cancelled') setError(opened.error || '无法读取生物识别登录凭据');
        if (opened.code === 'CREDENTIAL_INVALID' || opened.code === 'NO_CREDENTIAL' || opened.code === 'SERVER_MISMATCH') {
          void loadBiometricLoginStatus().then(setBiometricStatus);
        }
        return;
      }
      const credential = opened.credential;
      biometricCredential = credential;
      const data = await api.post<{ requireTotp?: boolean; message?: string }>('/api/auth/login', {
        loginType: 'tenant', account: credential.account, username: credential.username, password: credential.password,
      });
      if (data?.requireTotp) {
        setAccount(credential.account);
        setUsername(credential.username);
        setPendingBiometricLogin(credential);
        setRequireTotp(true);
        setError(data.message || '该账号已开启双重验证，请输入动态口令');
        return;
      }
      await finishLogin(credential.account, credential.username);
    } catch (err) {
      await handleLoginError(err, biometricCredential);
    } finally {
      loginBusyRef.current = false;
      setLoading(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (loginBusyRef.current || deviceRecovery) return;
    setError('');
    setRecoveryMessage('');
    const loginAccount = pendingBiometricLogin?.account || account.trim();
    const loginUsername = pendingBiometricLogin?.username || username.trim();
    const loginPassword = pendingBiometricLogin?.password || password;
    if (!loginAccount) { setError('请输入主账号或邮箱'); return; }
    if (!loginUsername) { setError('请输入用户名'); return; }
    if (!loginPassword) { setError('请输入密码'); return; }
    if (requireTotp && !/^\d{6}$/.test(totpCode.trim())) { setError('请输入 6 位双重验证动态口令'); return; }
    loginBusyRef.current = true;
    setLoading(true);
    try {
      const data = await api.post<{ requireTotp?: boolean; message?: string; user?: { isSuperAdmin?: boolean } }>('/api/auth/login', {
        loginType: 'tenant',
        account: loginAccount,
        username: loginUsername,
        password: loginPassword,
        ...(requireTotp ? { totpCode: totpCode.trim() } : {}),
      });
      if (data?.requireTotp) {
        setRequireTotp(true);
        setError(data.message || '该账号已开启双重验证，请输入动态口令');
        return;
      }
      await finishLogin(loginAccount, loginUsername);
    } catch (err) {
      await handleLoginError(err, pendingBiometricLogin);
    } finally {
      loginBusyRef.current = false;
      setLoading(false);
    }
  }

  async function revokeRecoverySession(session: RecoverySession) {
    if (!deviceRecovery || revokeBusyRef.current) return;
    revokeBusyRef.current = true;
    setRecoveryActionId(session.id);
    setRecoveryConfirmId('');
    setRecoveryError('');
    setRecoveryMessage('');
    try {
      const data = await api.post<{ revoked: boolean; message?: string }>('/api/auth/device-recovery', {
        action: 'revoke', token: deviceRecovery.token, sessionId: session.id,
      });
      setDeviceRecovery(null);
      setRecoverySessions([]);
      setTotpCode('');
      setRecoveryMessage(data?.message || '设备已踢下线，请重新提交登录。');
      setError('');
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 409) {
        setDeviceRecovery(null);
        setRecoverySessions([]);
        setError(describeError(err, '恢复验证已失效，请重新登录'));
      } else {
        setRecoveryError(describeError(err, '撤销设备会话失败'));
      }
      if (status === 404) await loadRecoverySessions(deviceRecovery.token);
      if (status === 401 || status === 409) {
        setDeviceRecovery(null);
        setRecoverySessions([]);
      }
    } finally {
      revokeBusyRef.current = false;
      setRecoveryActionId('');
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
          <input value={account} onChange={(e) => {
            setAccount(e.target.value);
            // v2.1.91：用户开始改账号/用户名/密码就不再走生物识别凭据（旧值会覆盖手动输入）
            setPendingBiometricLogin(null);
            setRequireTotp(false);
            setTotpCode('');
          }} placeholder="主账号标识或绑定邮箱" autoCapitalize="off" autoCorrect="off" autoComplete="organization" />
        </div>
        <div className="login-input">
          <Icon name="user" size={20} className="muted" />
          <input value={username} onChange={(e) => {
            setUsername(e.target.value);
            setPendingBiometricLogin(null);
            setRequireTotp(false);
            setTotpCode('');
          }} placeholder="用户名（如 admin）" autoCapitalize="off" autoCorrect="off" autoComplete="username" />
        </div>
        <div className="login-input">
          <Icon name="gear" size={20} className="muted" />
          <input value={password} onChange={(e) => {
            setPassword(e.target.value);
            setPendingBiometricLogin(null);
          }} placeholder="密码" type={showPassword ? 'text' : 'password'} autoComplete="current-password" />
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
        {recoveryMessage ? <div style={{ marginTop: 10, padding: 10, border: '1px solid var(--info-border)', borderRadius: 8, background: 'var(--info-bg)', color: 'var(--info-text)', fontSize: 13 }}>{recoveryMessage}</div> : null}
        {deviceRecovery ? (
          <section aria-live="polite" style={{ marginTop: 12, padding: 12, border: '1px solid var(--recovery-border)', borderRadius: 10, background: 'var(--recovery-bg)', color: 'var(--recovery-text)' }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{deviceRecovery.deviceType === 'PC' ? '电脑' : '手机/平板'}设备已达上限</div>
            <div style={{ marginTop: 5, fontSize: 12, lineHeight: 1.5 }}>
              管理员密码{requireTotp ? '及双重验证' : ''}已验证。此处仅列出当前账套的在线{deviceRecovery.deviceType === 'PC' ? '电脑' : '手机/平板'}设备；选择一台踢下线后，请重新提交登录。（{deviceRecovery.current}/{deviceRecovery.limit}）
            </div>
            {recoveryError ? <div style={{ marginTop: 8, color: 'var(--danger-text)', fontSize: 12 }}>{recoveryError}</div> : null}
            {recoveryLoading ? (
              <div style={{ marginTop: 10, fontSize: 12 }}>正在安全读取设备列表…</div>
            ) : recoverySessions.length === 0 ? (
              <div style={{ marginTop: 10, fontSize: 12 }}>当前没有可撤销的在线设备，请刷新列表或重新登录。</div>
            ) : (
              <div style={{ marginTop: 10, display: 'grid', gap: 8, maxHeight: 260, overflowY: 'auto' }}>
                {recoverySessions.map((session) => (
                  <div key={session.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: 9, border: '1px solid var(--recovery-border)', borderRadius: 8, background: 'var(--surface)' }}>
                    <div style={{ minWidth: 0, fontSize: 11, lineHeight: 1.5, color: 'var(--text-strong)' }}>
                      <div style={{ fontWeight: 700 }}>{session.deviceName}</div>
                      <div>{session.username} · {session.userName || '未设置姓名'}</div>
                      <div style={{ overflowWrap: 'anywhere' }}>IP {session.ipAddress}</div>
                      <div>最近活动 {new Date(session.lastSeenAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</div>
                      {recoveryConfirmId === session.id ? (
                        <div style={{ marginTop: 8, padding: 8, borderRadius: 6, background: 'var(--danger-soft)', color: 'var(--danger-text)' }}>
                          <div>确认撤销这台设备？对方将需要重新登录。</div>
                          <div className="row" style={{ gap: 8, marginTop: 6 }}>
                            <button type="button" disabled={Boolean(recoveryActionId)} onClick={() => void revokeRecoverySession(session)} style={{ padding: '6px 9px', border: 0, borderRadius: 6, background: 'var(--danger-text)', color: '#fff', fontSize: 12 }}>确认踢下线</button>
                            <button type="button" onClick={() => setRecoveryConfirmId('')} className="btn ghost">取消</button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                    {recoveryConfirmId !== session.id ? (
                      <button
                        type="button"
                        disabled={Boolean(recoveryActionId)}
                        onClick={() => setRecoveryConfirmId(session.id)}
                        style={{ flexShrink: 0, padding: '7px 10px', border: 0, borderRadius: 6, background: 'var(--danger-text)', color: '#fff', fontSize: 12, fontWeight: 600, opacity: recoveryActionId ? 0.6 : 1 }}
                      >{recoveryActionId === session.id ? '处理中…' : '踢下线'}</button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              <button type="button" className="btn ghost" disabled={recoveryLoading || Boolean(recoveryActionId)} onClick={() => void loadRecoverySessions(deviceRecovery.token)}>刷新设备列表</button>
              <button type="button" className="btn ghost" disabled={Boolean(recoveryActionId)} onClick={() => { setDeviceRecovery(null); setRecoverySessions([]); setRecoveryError(''); setRecoveryConfirmId(''); setPendingBiometricLogin(null); }}>取消</button>
            </div>
          </section>
        ) : null}
        {biometricAvailable && biometricStatus?.enabled && !pendingBiometricLogin ? (
          <button type="button" className="btn secondary block" style={{ marginTop: 12 }} onClick={() => void useBiometricLogin()} disabled={loading || !server || Boolean(deviceRecovery)}>
            {loading ? '正在验证…' : `使用${biometricStatus.biometryType === 'faceId' ? '面容 ID' : biometricStatus.biometryType === 'touchId' ? '触控 ID' : biometricStatus.biometryType === 'fingerprint' ? '指纹' : '生物识别'}直接登录`}
          </button>
        ) : null}
        {pendingBiometricLogin && requireTotp ? (
          <p className="sub" style={{ margin: '8px 4px 0' }}>本机凭据已通过生物识别解封；该账套仍要求输入一次性动态口令。</p>
        ) : null}
        <button type="submit" className="btn primary block" style={{ marginTop: 20 }} disabled={loading || Boolean(deviceRecovery)}>
          {loading ? '正在验证身份…' : deviceRecovery ? '请先选择一台设备释放名额' : requireTotp ? '验证并登录' : '登 录'}
        </button>
        {pendingBiometricLogin ? <button type="button" className="btn ghost block" style={{ marginTop: 8 }} disabled={loading} onClick={() => { setPendingBiometricLogin(null); setRequireTotp(false); setTotpCode(''); setError(''); }}>改用密码登录</button> : null}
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
