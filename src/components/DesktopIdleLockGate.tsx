'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, DesktopIdleLockStatus } from '@/lib/desktop-bridge';

function desktopBridge(): DesktopBridge | null {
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

export function DesktopIdleLockGate() {
  const [supported, setSupported] = useState(false);
  const [locked, setLocked] = useState(false);
  const [status, setStatus] = useState<DesktopIdleLockStatus | null>(null);
  const [mode, setMode] = useState<'pin' | 'password' | 'hello'>('password');
  const [pin, setPin] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  /** v2.1.98：同步闩拦同一 tick 的重复解锁（旧代码只判 working state） */
  const busyRef = useRef(false);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge) return;
    let active = true;
    // v2.1.91：锁屏状态变更（尤其是被系统锁上时）要重新拉一次完整状态——
    // 旧代码只把 locked 置 true，`status` 还是上一次（可能没开 PIN/Hello）的快照，
    // 锁屏弹窗可能列出已经失效的解锁方式，或根本不显示 PIN 输入。
    const refreshStatus = () => {
      bridge.getIdleLockStatus().then((nextStatus) => {
        if (!active) return;
        setStatus(nextStatus);
        setSupported(nextStatus.supported);
        setLocked(nextStatus.locked);
        setMode((previous) => {
          if (previous === 'pin' && !nextStatus.hasPin) return nextStatus.hasHello ? 'hello' : 'password';
          if (previous === 'hello' && !nextStatus.hasHello) return nextStatus.hasPin ? 'pin' : 'password';
          return previous;
        });
      }).catch(() => {
        // No local lock state is assumed when the desktop bridge is unavailable.
      });
    };
    const unsubscribe = bridge.onIdleLockState(({ locked: nextLocked }) => {
      if (!active) return;
      setLocked(Boolean(nextLocked));
      setError('');
      setPin('');
      setPassword('');
      if (!nextLocked) setWorking(false);
      refreshStatus();
    });
    bridge.getIdleLockStatus().then((nextStatus) => {
      if (!active) return;
      setStatus(nextStatus);
      setSupported(nextStatus.supported);
      setLocked(nextStatus.locked);
      setMode(nextStatus.hasPin ? 'pin' : 'password');
    }).catch(() => {
      // No local lock state is assumed when the desktop bridge is unavailable.
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!locked || !supported) return;
    desktopBridge()?.notifyIdleLockUiReady();
  }, [locked, supported]);

  async function handleUnlock(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    const bridge = desktopBridge();
    if (!bridge) return;
    busyRef.current = true;
    setError('');
    setWorking(true);
    try {
      let result;
      if (mode === 'pin') {
        result = await bridge.unlockWithPin(pin);
      } else if (mode === 'password') {
        result = await bridge.unlockWithPassword(password);
      } else {
        if (!window.isSecureContext || !navigator.credentials?.get) throw new Error('Windows Hello 需要通过受信任的 HTTPS 服务器页面使用');
        const options = await bridge.getWindowsHelloAssertionOptions();
        const credential = await navigator.credentials.get({
          publicKey: {
            challenge: fromBase64Url(options.challenge),
            rpId: options.rpId,
            timeout: 60_000,
            userVerification: 'required',
            allowCredentials: [{ type: 'public-key', id: fromBase64Url(options.credentialId || '') }],
          },
        }) as PublicKeyCredential | null;
        if (!credential) throw new Error('Windows Hello 验证未完成');
        const response = credential.response as AuthenticatorAssertionResponse;
        result = await bridge.unlockWithWindowsHello({
          rawId: toBase64Url(credential.rawId),
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.authenticatorData),
          signature: toBase64Url(response.signature),
        });
      }
      if (!result?.ok) throw new Error(result?.error || '解锁失败');
      setLocked(false);
      setPin('');
      setPassword('');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '解锁失败，请重试');
      setPin('');
    } finally {
      busyRef.current = false;
      setWorking(false);
    }
  }

  if (!supported || !locked) return null;

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-slate-950/85 p-4" role="dialog" aria-modal="true" aria-labelledby="desktop-idle-lock-title">
      <div className="desktop-drag-region desktop-titlebar-header fixed inset-x-0 top-0" aria-hidden="true" />
      <div className="w-full max-w-md space-y-5 rounded-2xl border border-white/10 bg-white p-6 shadow-2xl">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-brand-600">嘉恒进销存 · Windows</p>
          <h1 id="desktop-idle-lock-title" className="mt-2 text-xl font-bold text-slate-900">客户端已锁定</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">因闲置时间过长，本机窗口已锁定。解锁只恢复当前窗口，不会创建新的账套登录会话。</p>
        </div>
        {status?.storageNeedsRepair && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">本机加密安全设置无法读取。请联系管理员检查客户端配置；在修复前无法使用本机 PIN 或 Windows Hello。</p>}
        <div className="flex flex-wrap gap-2" aria-label="选择解锁方式">
          {status?.hasPin && <button type="button" onClick={() => { setMode('pin'); setError(''); }} className={`rounded-lg border px-3 py-2 text-sm ${mode === 'pin' ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'}`}>本机 PIN</button>}
          <button type="button" onClick={() => { setMode('password'); setError(''); }} className={`rounded-lg border px-3 py-2 text-sm ${mode === 'password' ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'}`}>账套密码</button>
          {status?.hasHello && <button type="button" onClick={() => { setMode('hello'); setError(''); }} className={`rounded-lg border px-3 py-2 text-sm ${mode === 'hello' ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'}`}>Windows Hello</button>}
        </div>
        <form onSubmit={handleUnlock} className="space-y-3">
          {mode === 'pin' && (
            <label className="block space-y-1.5 text-sm font-medium text-slate-700">本机 PIN
              <input autoFocus inputMode="numeric" autoComplete="off" type="password" pattern="[0-9]{4,12}" minLength={4} maxLength={12} required value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 12))} className="h-11 w-full rounded-lg border border-slate-300 px-3 font-mono tracking-[0.3em]" />
            </label>
          )}
          {mode === 'password' && (
            <label className="block space-y-1.5 text-sm font-medium text-slate-700">账套登录密码
              <input autoFocus autoComplete="current-password" type="password" required value={password} onChange={(event) => setPassword(event.target.value)} className="h-11 w-full rounded-lg border border-slate-300 px-3" />
            </label>
          )}
          {mode === 'hello' && <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">继续后将调用 Windows Hello 验证本机身份。</p>}
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
          <button type="submit" disabled={working || (mode === 'pin' && pin.length < 4)} className="w-full rounded-lg bg-brand-600 px-4 py-3 text-sm font-semibold text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50">
            {working ? '正在验证…' : mode === 'hello' ? '使用 Windows Hello 解锁' : '解锁客户端'}
          </button>
        </form>
        {!status?.hasPin && !status?.hasHello && <p className="text-xs leading-5 text-slate-500">本机没有配置离线解锁方式。账套密码验证需要连接账套服务器。</p>}
      </div>
    </div>
  );
}
