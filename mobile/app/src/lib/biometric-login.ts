import { bridge } from './bridge.ts';

export interface BiometricLoginStatus {
  available: boolean;
  enabled: boolean;
  biometryType: string;
  reason: string;
}

export interface BiometricLoginCredential {
  serverUrl: string;
  account: string;
  username: string;
  password: string;
}

export interface BiometricLoginResult {
  ok: boolean;
  error?: string;
  code?: string;
  credential?: BiometricLoginCredential;
}

interface BiometricLoginBridge {
  biometricLoginStatus?: () => Promise<BiometricLoginStatus>;
  saveBiometricLoginCredential?: (options: BiometricLoginCredential) => Promise<BiometricLoginResult>;
  getBiometricLoginCredential?: (options: { serverUrl: string; reason?: string }) => Promise<BiometricLoginResult>;
  clearBiometricLoginCredential?: () => Promise<BiometricLoginResult>;
}

const UNAVAILABLE: BiometricLoginStatus = {
  available: false,
  enabled: false,
  biometryType: 'none',
  reason: '仅 iOS / Android App 内可用',
};

function nativeBridge(): BiometricLoginBridge | null {
  const native = bridge() as unknown as BiometricLoginBridge | null;
  return native && typeof native.biometricLoginStatus === 'function'
    && typeof native.saveBiometricLoginCredential === 'function'
    && typeof native.getBiometricLoginCredential === 'function'
    && typeof native.clearBiometricLoginCredential === 'function'
    ? native
    : null;
}

export function hasBiometricLoginBridge(): boolean {
  return nativeBridge() !== null;
}

export async function loadBiometricLoginStatus(): Promise<BiometricLoginStatus> {
  const native = nativeBridge();
  if (!native?.biometricLoginStatus) return UNAVAILABLE;
  try {
    const status = await native.biometricLoginStatus();
    return {
      ...UNAVAILABLE,
      ...status,
      available: Boolean(status?.available),
      enabled: Boolean(status?.enabled),
      biometryType: status?.biometryType || 'none',
      reason: status?.reason || '',
    };
  } catch {
    return { ...UNAVAILABLE, reason: '当前 App 版本不支持生物识别直接登录' };
  }
}

export async function saveBiometricLoginCredential(credential: BiometricLoginCredential): Promise<BiometricLoginResult> {
  const native = nativeBridge();
  if (!native?.saveBiometricLoginCredential) return { ok: false, error: '仅 iOS / Android App 内可用' };
  try {
    return await native.saveBiometricLoginCredential(credential);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function getBiometricLoginCredential(serverUrl: string): Promise<BiometricLoginResult> {
  const native = nativeBridge();
  if (!native?.getBiometricLoginCredential) return { ok: false, error: '仅 iOS / Android App 内可用' };
  try {
    return await native.getBiometricLoginCredential({ serverUrl, reason: '验证后直接登录嘉恒进销存' });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function clearBiometricLoginCredential(): Promise<BiometricLoginResult> {
  const native = nativeBridge();
  if (!native?.clearBiometricLoginCredential) return { ok: false, error: '仅 iOS / Android App 内可用' };
  try {
    return await native.clearBiometricLoginCredential();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
