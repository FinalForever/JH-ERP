import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';
import {
  APP_STATE_EVENT,
  BIOMETRIC_CONFIG_EVENT,
  BiometricLockController,
  authenticateBiometric,
  biometricBridge,
  biometricLabel,
  loadBiometricStatus,
} from '../lib/biometric-lock.ts';

/**
 * v2.1.16 生物识别解锁守卫：开启后 App 启动、从后台返回（超过宽限时间）时用不透明遮罩盖住界面并要求验证。
 * 遮罩下的页面保持挂载（未保存的开单内容不会丢失），只是不可见、不可操作。
 */
export function BiometricGate({ children }: { children: ReactNode }) {
  const controllerRef = useRef(new BiometricLockController());
  const [locked, setLocked] = useState(false);
  const [checking, setChecking] = useState(() => biometricBridge() !== null);
  const checkingRef = useRef(biometricBridge() !== null);
  const [label, setLabel] = useState('生物识别');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const unlock = useCallback(async () => {
    const controller = controllerRef.current;
    if (busyRef.current || !controller.locked) return;
    busyRef.current = true;
    setBusy(true);
    setMessage('');
    controller.beginAuth();
    const result = await authenticateBiometric('验证身份以解锁嘉恒进销存');
    if (!result.ok && result.code === 'UNAVAILABLE') {
      // 设备已删除全部生物识别且未设锁屏密码：无法验证，解除锁定并提示（不把用户锁死在 App 外）
      controller.unlockUnavailable();
      setMessage('');
    } else {
      controller.endAuth(result.ok, Date.now());
      if (!result.ok) setMessage(result.error && result.error !== 'cancelled' ? result.error : '');
    }
    setLocked(controller.locked);
    busyRef.current = false;
    setBusy(false);
  }, []);

  const applyStatus = useCallback(async (initial: boolean) => {
    if (!biometricBridge()) { checkingRef.current = false; setChecking(false); return; }
    const status = await loadBiometricStatus();
    const controller = controllerRef.current;
    // 开启后若设备已无任何验证方式，不上锁（设置页会显示不可用原因）
    const usable = status.available || status.deviceCredential;
    controller.configure(status.enabled && usable, status.graceSeconds);
    setLabel(biometricLabel(status.biometryType));
    if (initial) controller.launch();
    setLocked(controller.locked);
    checkingRef.current = false;
    setChecking(false);
  }, []);

  useEffect(() => {
    void applyStatus(true);
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ isActive?: boolean }>).detail;
      const controller = controllerRef.current;
      const wasLocked = controller.locked;
      const nowLocked = controller.appState(Boolean(detail?.isActive), Date.now());
      if (nowLocked !== wasLocked) setLocked(nowLocked);
    };
    const onConfig = () => { void applyStatus(false); };
    // v2.2.10：锁屏时返回键必须只被遮罩吃掉：preventDefault 只阻止桥做页面后退/退出 App，
    // 同时还要 stopImmediatePropagation，否则在同一个个 window 上后注册的 useBackClose 监听器
    // 照样会把遮罩下层的抽屉/预览关掉（用户看不见，锁屏解除后弹层已不知去向）。
    // v2.2.11：上面那套只在「锁屏监听器先注册」时成立。back-button.ts 的弹层栈监听器是
    // 第一次 useBackClose 时就装上的，往往比这个组件的 effect 早得多；同为冒泡阶段时
    // 顺序按注册先后，栈监听器会先跑、把弹层关掉（stopImmediatePropagation 已经来不反了）。
    // 改到捕获阶段：window 上的捕获监听先于同一目标上的所有冒泡监听执行，与注册顺序无关。
    const onBack = (event: Event) => {
      if (!checkingRef.current && !controllerRef.current.locked) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener(APP_STATE_EVENT, onState);
    window.addEventListener(BIOMETRIC_CONFIG_EVENT, onConfig);
    window.addEventListener('jh-mobile-back', onBack, true);
    return () => {
      window.removeEventListener(APP_STATE_EVENT, onState);
      window.removeEventListener(BIOMETRIC_CONFIG_EVENT, onConfig);
      window.removeEventListener('jh-mobile-back', onBack, true);
    };
  }, [applyStatus]);

  // 上锁且 App 处于前台时自动弹出验证
  useEffect(() => {
    if (!locked) return undefined;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return undefined;
    const timer = window.setTimeout(() => { void unlock(); }, 250);
    return () => window.clearTimeout(timer);
  }, [locked, unlock]);

  return (
    <>
      {children}
      {checking || locked ? (
        <div className="biometric-lock" role="dialog" aria-modal="true" aria-label="App 已锁定">
          {checking ? null : (
            <div className="biometric-lock-card">
              <span className="biometric-lock-icon"><Icon name="lock" size={34} /></span>
              <div className="biometric-lock-title">嘉恒进销存已锁定</div>
              <p className="sub">使用{label}解锁，失败时可使用设备密码</p>
              {message ? <p className="biometric-lock-error">{message}</p> : null}
              <button type="button" className="btn primary block" disabled={busy} onClick={() => void unlock()}>
                {busy ? '正在验证…' : `使用${label}解锁`}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}
