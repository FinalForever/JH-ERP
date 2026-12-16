'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Fingerprint, KeyRound, Lock } from 'lucide-react';
import type { DesktopBridge, DesktopIdleLockStatus } from '@/lib/desktop-bridge';

function bridgeOrNull(): DesktopBridge | null {
  if (typeof window === 'undefined' || !window.erpDesktop?.isDesktop) return null;
  return window.erpDesktop;
}

function fromBase64Url(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = window.atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return buffer;
}

function toBase64Url(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function readCborHeader(bytes: Uint8Array, offset: number) {
  if (offset >= bytes.length) throw new Error('Windows Hello 注册数据不完整');
  const first = bytes[offset];
  const additional = first & 31;
  let length: number;
  let next = offset + 1;
  if (additional < 24) length = additional;
  else if (additional === 24) { length = bytes[next]; next += 1; }
  else if (additional === 25) { length = (bytes[next] << 8) | bytes[next + 1]; next += 2; }
  else if (additional === 26) { length = bytes[next] * 0x1000000 + (bytes[next + 1] << 16) + (bytes[next + 2] << 8) + bytes[next + 3]; next += 4; }
  else throw new Error('Windows Hello 注册使用了不支持的 CBOR 长度格式');
  if (!Number.isSafeInteger(length) || length < 0 || next > bytes.length) throw new Error('Windows Hello 注册数据长度无效');
  return { major: first >> 5, length, next };
}

function skipCborValue(bytes: Uint8Array, offset: number): number {
  const header = readCborHeader(bytes, offset);
  if (header.major === 0 || header.major === 1 || header.major === 7) return header.next;
  if (header.major === 2 || header.major === 3) {
    const end = header.next + header.length;
    if (end > bytes.length) throw new Error('Windows Hello 注册数据超出范围');
    return end;
  }
  if (header.major === 4 || header.major === 5) {
    let next = header.next;
    const children = header.length * (header.major === 5 ? 2 : 1);
    if (children > 512) throw new Error('Windows Hello 注册数据过大');
    for (let i = 0; i < children; i += 1) next = skipCborValue(bytes, next);
    return next;
  }
  if (header.major === 6) return skipCborValue(bytes, header.next);
  throw new Error('Windows Hello 注册数据格式无效');
}

function getAuthenticatorDataFromAttestation(attestationObject: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(attestationObject);
  const map = readCborHeader(bytes, 0);
  if (map.major !== 5 || map.length > 16) throw new Error('Windows Hello attestationObject 格式无效');
  let offset = map.next;
  for (let index = 0; index < map.length; index += 1) {
    const key = readCborHeader(bytes, offset);
    if (key.major !== 3 || key.next + key.length > bytes.length) throw new Error('Windows Hello attestationObject 键无效');
    const name = new TextDecoder().decode(bytes.subarray(key.next, key.next + key.length));
    const valueOffset = key.next + key.length;
    const value = readCborHeader(bytes, valueOffset);
    if (name === 'authData' && value.major === 2) {
      const end = value.next + value.length;
      if (end > bytes.length) throw new Error('Windows Hello authenticatorData 无效');
      return bytes.slice(value.next, end).buffer;
    }
    offset = skipCborValue(bytes, valueOffset);
  }
  throw new Error('Windows Hello 响应缺少 authenticatorData');
}

export function DesktopIdleLockSettings() {
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<DesktopIdleLockStatus | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [idleMinutes, setIdleMinutes] = useState(5);
  const [pin, setPin] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinPassword, setPinPassword] = useState('');
  const [helloPassword, setHelloPassword] = useState('');
  const [clearHelloPassword, setClearHelloPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  /** v2.1.98：保存设置 / PIN / Windows Hello 注册与移除共用同步闩（旧代码只判 busy state） */
  const busyRef = useRef(false);

  useEffect(() => {
    const bridge = bridgeOrNull();
    if (!bridge) { setLoaded(true); return; }
    let active = true;
    bridge.getIdleLockStatus().then((nextStatus) => {
      if (!active) return;
      if (!nextStatus.supported) return;
      setVisible(true);
      setStatus(nextStatus);
      setEnabled(nextStatus.enabled);
      setIdleMinutes(nextStatus.idleMinutes);
    }).catch(() => {
      if (active) setError('无法读取 Windows 客户端安全设置');
    }).finally(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, []);

  async function refreshStatus() {
    const bridge = bridgeOrNull();
    if (!bridge) return;
    const nextStatus = await bridge.getIdleLockStatus();
    setStatus(nextStatus);
    setEnabled(nextStatus.enabled);
    setIdleMinutes(nextStatus.idleMinutes);
  }

  async function saveSettings() {
    if (busyRef.current) return;
    const bridge = bridgeOrNull();
    if (!bridge) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const nextStatus = await bridge.saveIdleLockSettings({ enabled, idleMinutes });
      setStatus(nextStatus);
      setMessage(enabled ? `闲置 ${idleMinutes} 分钟后自动锁定已开启` : '闲置自动锁定已关闭');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存 Windows 闲置锁设置失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handleSetPin(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    const bridge = bridgeOrNull();
    if (!bridge) return;
    setError('');
    setMessage('');
    if (!/^\d{4,12}$/.test(pin)) { setError('本机 PIN 必须为 4–12 位数字'); return; }
    if (pin !== pinConfirm) { setError('两次输入的 PIN 不一致'); return; }
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await bridge.setIdleLockPin({ password: pinPassword, pin });
      if (!result.ok) throw new Error(result.error || 'PIN 设置失败');
      setStatus(result.status || null);
      setPin('');
      setPinConfirm('');
      setPinPassword('');
      setMessage('本机 PIN 已保存；仅保存加盐哈希，并由 Windows 系统密钥保护');
      await refreshStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'PIN 设置失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handleRegisterHello() {
    if (busyRef.current) return;
    const bridge = bridgeOrNull();
    if (!bridge) return;
    setError('');
    setMessage('');
    if (!helloPassword) { setError('请先输入当前账套登录密码以确认身份'); return; }
    busyRef.current = true;
    setBusy(true);
    try {
      const checked = await bridge.verifyIdleLockAccountPassword(helloPassword);
      if (!checked.ok) throw new Error(checked.error || '账套密码验证失败');
      if (!window.isSecureContext || !navigator.credentials?.create) throw new Error('Windows Hello 需要 HTTPS 服务器地址（localhost 除外）');
      const options = await bridge.getWindowsHelloRegistrationOptions();
      if (!options.userId || !options.username) throw new Error('当前账套用户信息不完整，请重新登录后再试');
      const credential = await navigator.credentials.create({
        publicKey: {
          challenge: fromBase64Url(options.challenge),
          rp: { id: options.rpId, name: '嘉恒进销存' },
          user: {
            id: fromBase64Url(options.userId),
            name: options.username,
            displayName: options.username,
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          timeout: 60_000,
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            residentKey: 'discouraged',
            userVerification: 'required',
          },
          attestation: 'none',
        },
      }) as PublicKeyCredential | null;
      if (!credential) throw new Error('Windows Hello 注册未完成');
      const response = credential.response as AuthenticatorAttestationResponse;
      const publicKey = response.getPublicKey();
      if (!publicKey) throw new Error('Windows Hello 未返回受支持的公钥');
      const nextStatus = await bridge.registerWindowsHello({
        password: helloPassword,
        response: {
          rawId: toBase64Url(credential.rawId),
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(getAuthenticatorDataFromAttestation(response.attestationObject)),
          publicKey: toBase64Url(publicKey),
        },
      });
      setStatus(nextStatus);
      setHelloPassword('');
      setMessage('Windows Hello 已绑定到当前账套用户和服务器');
      await refreshStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Windows Hello 注册失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handleClearHello(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    const bridge = bridgeOrNull();
    if (!bridge) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await bridge.clearWindowsHello(clearHelloPassword);
      if (!result.ok) throw new Error(result.error || '移除 Windows Hello 失败');
      setStatus(result.status || null);
      setClearHelloPassword('');
      setMessage('当前服务器的 Windows Hello 绑定已移除');
      await refreshStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '移除 Windows Hello 失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (!loaded || !visible || !status?.supported) return null;

  return (
    <section className="space-y-4 rounded-sm border border-slate-200 p-4" aria-labelledby="windows-idle-lock-heading">
      <div>
        <h3 id="windows-idle-lock-heading" className="flex items-center gap-1.5 text-sm font-bold text-slate-800"><Lock className="h-4 w-4 text-brand-500" />Windows 闲置自动锁定</h3>
        <p className="mt-1 text-[11px] leading-5 text-slate-500">这是本机隐私锁，不会替代账套登录。解锁时可验证当前账套密码，或使用已设置的本机 PIN / Windows Hello。</p>
      </div>
      {status.storageNeedsRepair && <p role="alert" className="rounded-sm border border-amber-200 bg-amber-50 p-3 text-amber-800">Windows 加密存储中的安全配置无法读取。为避免覆盖损坏数据，本页面暂不允许修改；请先备份客户端数据并检查 Windows 系统密钥服务。</p>}
      {error && <p role="alert" className="rounded-sm border border-red-200 bg-red-50 p-2.5 text-red-700">{error}</p>}
      {message && <p role="status" className="flex items-start gap-1.5 rounded-sm border border-emerald-200 bg-emerald-50 p-2.5 text-emerald-700"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />{message}</p>}

      <div className="grid grid-cols-1 gap-3 rounded-sm bg-slate-50 p-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
        <label className="flex items-center gap-2 font-medium text-slate-700">
          <input type="checkbox" checked={enabled} disabled={busy || status.storageNeedsRepair} onChange={(event) => setEnabled(event.target.checked)} className="h-4 w-4 accent-brand-600" />
          启用闲置自动锁定
        </label>
        <label className="space-y-1 text-slate-600">闲置时间（分钟）
          <input type="number" min={1} max={120} step={1} value={idleMinutes} disabled={busy || status.storageNeedsRepair} onChange={(event) => setIdleMinutes(Math.max(1, Math.min(120, Number(event.target.value) || 1)))} className="h-9 w-full rounded-sm border border-slate-300 bg-white px-2" />
        </label>
        <button type="button" disabled={busy || status.storageNeedsRepair} onClick={() => void saveSettings()} className="h-9 rounded-sm bg-brand-500 px-4 font-medium text-white disabled:opacity-50">{busy ? '处理中…' : '保存闲置锁设置'}</button>
      </div>
      {enabled && <p className="text-[11px] text-slate-500">已启用时，客户端只在当前服务器窗口上统计键盘、鼠标和触屏操作；离开窗口不会被其他应用的活动重置计时。</p>}

      <div className="grid grid-cols-1 gap-4 border-t border-slate-100 pt-4 lg:grid-cols-2">
        <form onSubmit={handleSetPin} className="space-y-2.5 rounded-sm border border-slate-200 p-3">
          <h4 className="flex items-center gap-1.5 font-semibold text-slate-800"><KeyRound className="h-4 w-4 text-brand-500" />本机 PIN</h4>
          <p className="text-[11px] leading-5 text-slate-500">PIN 为 4–12 位数字；用当前账套密码确认后保存。PIN 不以明文保存，哈希和其他本机配置由 Windows 系统密钥加密。</p>
          <label className="block space-y-1 text-slate-600">当前账套密码
            <input type="password" autoComplete="current-password" required value={pinPassword} onChange={(event) => setPinPassword(event.target.value)} disabled={busy || status.storageNeedsRepair} className="h-9 w-full rounded-sm border border-slate-300 px-2" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1 text-slate-600">新 PIN
              <input type="password" inputMode="numeric" autoComplete="new-password" pattern="[0-9]{4,12}" minLength={4} maxLength={12} required value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 12))} disabled={busy || status.storageNeedsRepair} className="h-9 w-full rounded-sm border border-slate-300 px-2 font-mono" />
            </label>
            <label className="space-y-1 text-slate-600">确认 PIN
              <input type="password" inputMode="numeric" autoComplete="new-password" pattern="[0-9]{4,12}" minLength={4} maxLength={12} required value={pinConfirm} onChange={(event) => setPinConfirm(event.target.value.replace(/\D/g, '').slice(0, 12))} disabled={busy || status.storageNeedsRepair} className="h-9 w-full rounded-sm border border-slate-300 px-2 font-mono" />
            </label>
          </div>
          <button type="submit" disabled={busy || status.storageNeedsRepair} className="rounded-sm border border-slate-300 px-3 py-2 text-slate-700 disabled:opacity-50">{status.hasPin ? '更新本机 PIN' : '设置本机 PIN'}</button>
        </form>

        <div className="space-y-3 rounded-sm border border-slate-200 p-3">
          <h4 className="flex items-center gap-1.5 font-semibold text-slate-800"><Fingerprint className="h-4 w-4 text-brand-500" />Windows Hello</h4>
          {status.helloSupported ? (
            <>
              <p className="text-[11px] leading-5 text-slate-500">Hello 是当前 Windows 设备的本机解锁因子，仅绑定到当前账套用户和 HTTPS 服务器。请在系统提示中完成面部、指纹或 PIN 验证。</p>
              <label className="block space-y-1 text-slate-600">当前账套密码（注册前确认身份）
                <input type="password" autoComplete="current-password" value={helloPassword} onChange={(event) => setHelloPassword(event.target.value)} disabled={busy || status.storageNeedsRepair} className="h-9 w-full rounded-sm border border-slate-300 px-2" />
              </label>
              <button type="button" disabled={busy || status.storageNeedsRepair || !helloPassword} onClick={() => void handleRegisterHello()} className="rounded-sm bg-slate-800 px-3 py-2 text-white disabled:opacity-50">{busy ? '等待 Windows Hello…' : status.hasHello ? '重新绑定 Windows Hello' : '设置 Windows Hello'}</button>
              {status.hasHello && <p className="text-[11px] text-emerald-700">当前服务器和账套用户已有 Hello 绑定。</p>}
              {status.hasHello && (
                <form onSubmit={handleClearHello} className="space-y-2 border-t border-slate-100 pt-3">
                  <label className="block space-y-1 text-slate-600">当前账套密码（移除时确认身份）
                    <input type="password" autoComplete="current-password" required value={clearHelloPassword} onChange={(event) => setClearHelloPassword(event.target.value)} disabled={busy || status.storageNeedsRepair} className="h-9 w-full rounded-sm border border-slate-300 px-2" />
                  </label>
                  <button type="submit" disabled={busy || status.storageNeedsRepair} className="rounded-sm border border-red-200 px-3 py-2 text-red-700 disabled:opacity-50">移除 Windows Hello 绑定</button>
                </form>
              )}
            </>
          ) : (
            <p className="text-[11px] leading-5 text-amber-700">此服务器地址未提供 Windows Hello 所需的安全上下文。请使用 HTTPS 地址（本机 localhost 除外）；账套密码和 PIN 解锁不受影响。</p>
          )}
          {status.enabled && !status.hasPin && !status.hasHello && <p className="text-[11px] leading-5 text-amber-700">建议至少设置本机 PIN，便于服务器暂时不可用时解锁。</p>}
        </div>
      </div>
    </section>
  );
}
