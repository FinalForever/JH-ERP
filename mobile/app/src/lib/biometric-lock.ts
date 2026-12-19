/**
 * v2.1.16 生物识别解锁（Face ID / Touch ID / Android BiometricPrompt）。
 *
 * - 开关与宽限时间保存在原生本机存储（iOS UserDefaults / Android SharedPreferences），只对本设备生效，不写服务器；
 * - 开启后：App 启动时、以及从后台返回且离开时间 ≥ 宽限时间（默认 30 秒）时要求验证；
 * - 验证由原生层完成，失败或不可用时允许系统回退到设备密码（iOS deviceOwnerAuthentication / Android DEVICE_CREDENTIAL）；
 * - 设备不支持或未录入生物识别时，设置页开关置灰并说明原因；
 * - 界面只通过 window.erpMobile 调用，平台无关；普通浏览器预览中不可用。
 * 纯逻辑（BiometricLockController）不依赖 DOM，可在 node:test 中测试。
 */
import { bridge } from './bridge.ts';

export type BiometryType = 'faceId' | 'touchId' | 'fingerprint' | 'face' | 'biometric' | 'none';

export interface BiometricStatus {
  available: boolean;
  biometryType: BiometryType | string;
  deviceCredential: boolean;
  reason: string;
  enabled: boolean;
  graceSeconds: number;
}

export interface BiometricResult {
  ok: boolean;
  error?: string | null;
  code?: string;
}

export interface BiometricBridge {
  biometricStatus?: () => Promise<BiometricStatus>;
  biometricAuthenticate?: (options?: { reason?: string }) => Promise<BiometricResult>;
  setBiometricLock?: (options: { enabled?: boolean; graceSeconds?: number }) => Promise<BiometricResult & { enabled?: boolean; graceSeconds?: number }>;
}

/** 回到前台的宽限时间选项（秒）：0 = 每次从后台返回都验证 */
export const BIOMETRIC_GRACE_OPTIONS = [0, 30, 60, 300] as const;
export const DEFAULT_BIOMETRIC_GRACE_SECONDS = 30;
/** 验证结束后短时间内忽略前后台事件（iOS 面容弹窗、Android 设备密码界面会触发一次「非活跃 → 活跃」） */
export const BIOMETRIC_SETTLE_MS = 1500;
/** 设置页修改开关或宽限时间后派发，解锁守卫据此重新读取配置 */
export const BIOMETRIC_CONFIG_EVENT = 'jh-biometric-config';
/** erp-mobile-bridge.js 派发的前后台事件 */
export const APP_STATE_EVENT = 'jh-mobile-app-state';

const UNAVAILABLE_STATUS: BiometricStatus = {
  available: false, biometryType: 'none', deviceCredential: false, reason: '仅 App 内可用', enabled: false, graceSeconds: DEFAULT_BIOMETRIC_GRACE_SECONDS,
};

export function biometricBridge(): BiometricBridge | null {
  const native = bridge() as unknown as BiometricBridge | null;
  return native && typeof native.biometricStatus === 'function' && typeof native.biometricAuthenticate === 'function' ? native : null;
}

export function biometricLabel(type: string | null | undefined): string {
  switch (type) {
    case 'faceId': return '面容 ID';
    case 'touchId': return '触控 ID';
    case 'fingerprint': return '指纹';
    case 'face': return '人脸识别';
    default: return '生物识别';
  }
}

export function graceLabel(seconds: number): string {
  if (seconds <= 0) return '立即';
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
}

export function normalizeGraceSeconds(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_BIOMETRIC_GRACE_SECONDS;
  return Math.min(3600, Math.round(n));
}

export async function loadBiometricStatus(): Promise<BiometricStatus> {
  const native = biometricBridge();
  if (!native?.biometricStatus) return UNAVAILABLE_STATUS;
  try {
    const s = await native.biometricStatus();
    return { ...UNAVAILABLE_STATUS, ...s, reason: s?.reason || '', graceSeconds: normalizeGraceSeconds(s?.graceSeconds) };
  } catch {
    return { ...UNAVAILABLE_STATUS, reason: '当前 App 版本不支持生物识别' };
  }
}

export async function authenticateBiometric(reason: string): Promise<BiometricResult> {
  const native = biometricBridge();
  if (!native?.biometricAuthenticate) return { ok: false, error: '仅 App 内可用', code: 'UNAVAILABLE' };
  try {
    return await native.biometricAuthenticate({ reason });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function saveBiometricLock(options: { enabled?: boolean; graceSeconds?: number }): Promise<BiometricResult> {
  const native = biometricBridge();
  if (!native?.setBiometricLock) return { ok: false, error: '仅 App 内可用' };
  const result = await native.setBiometricLock(options);
  if (result?.ok !== false && typeof window !== 'undefined') {
    try { window.dispatchEvent(new CustomEvent(BIOMETRIC_CONFIG_EVENT)); } catch { /* ignore */ }
  }
  return result;
}

/**
 * 锁定状态机（纯逻辑）：
 * - launch()：开启时启动即锁定；
 * - appState(false)：记录进入后台的时间；appState(true)：离开时间 ≥ 宽限时间则锁定（宽限 0 = 每次返回都锁定）；
 * - 验证进行中及结束后 BIOMETRIC_SETTLE_MS 内忽略前后台事件，避免面容弹窗 / 设备密码界面导致反复上锁。
 */
export class BiometricLockController {
  enabled = false;
  graceMs = DEFAULT_BIOMETRIC_GRACE_SECONDS * 1000;
  locked = false;
  backgroundAt: number | null = null;
  authenticating = false;
  ignoreUntil = 0;

  configure(enabled: boolean, graceSeconds: number): void {
    this.enabled = enabled;
    this.graceMs = normalizeGraceSeconds(graceSeconds) * 1000;
    if (!enabled) this.locked = false;
  }

  launch(): boolean {
    this.locked = this.enabled;
    this.backgroundAt = null;
    return this.locked;
  }

  appState(isActive: boolean, now: number): boolean {
    if (this.authenticating) return this.locked;
    if (!isActive) {
      if (this.backgroundAt == null) this.backgroundAt = now;
      return this.locked;
    }
    if (now < this.ignoreUntil) {
      this.backgroundAt = null;
      return this.locked;
    }
    if (this.backgroundAt != null) {
      const away = now - this.backgroundAt;
      this.backgroundAt = null;
      if (this.enabled && away >= this.graceMs) this.locked = true;
    }
    return this.locked;
  }

  beginAuth(): void {
    this.authenticating = true;
  }

  endAuth(success: boolean, now: number): boolean {
    this.authenticating = false;
    this.ignoreUntil = now + BIOMETRIC_SETTLE_MS;
    this.backgroundAt = null;
    if (success) this.locked = false;
    return this.locked;
  }

  /** 设备已无任何身份验证方式（未录入生物识别且未设锁屏密码）：解除锁定，避免把用户永久锁在 App 外 */
  unlockUnavailable(): void {
    this.locked = false;
    this.authenticating = false;
  }
}
