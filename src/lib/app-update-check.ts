export interface ServerVersionSnapshot {
  version: string;
  buildId: string;
}

export const SKIP_PAGEHIDE_LOGOUT_KEY = 'jh-erp-skip-pagehide-logout-until';
const DEFAULT_SKIP_PAGEHIDE_TTL_MS = 10_000;

export function markSkipNextPageHideLogout(
  ttlMs: number = DEFAULT_SKIP_PAGEHIDE_TTL_MS,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage === undefined
    ? (typeof window !== 'undefined' ? window.sessionStorage : null)
    : storage;
  if (!target) return;
  try {
    target.setItem(SKIP_PAGEHIDE_LOGOUT_KEY, String(Date.now() + Math.max(0, ttlMs)));
  } catch {
    // 忽略无痕/受限环境下的 sessionStorage 异常
  }
}

export function consumeSkipNextPageHideLogout(
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null,
  nowMs: number = Date.now(),
): boolean {
  const target = storage === undefined
    ? (typeof window !== 'undefined' ? window.sessionStorage : null)
    : storage;
  if (!target) return false;
  try {
    const raw = target.getItem(SKIP_PAGEHIDE_LOGOUT_KEY);
    if (raw == null) return false;
    target.removeItem(SKIP_PAGEHIDE_LOGOUT_KEY);
    const expiresAt = Number(raw);
    return Number.isFinite(expiresAt) && expiresAt >= nowMs;
  } catch {
    return false;
  }
}

export function parseServerVersionSnapshot(
  payload: unknown,
  buildIdHeader: string | null | undefined,
): ServerVersionSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const rawVersion = (payload as { version?: unknown }).version;
  if (typeof rawVersion !== 'string') return null;
  const version = rawVersion.trim();
  if (!version) return null;
  const buildId = typeof buildIdHeader === 'string' && buildIdHeader.trim()
    ? buildIdHeader.trim()
    : version;
  return { version, buildId };
}

export function hasServerVersionChanged(
  baseline: ServerVersionSnapshot,
  latest: ServerVersionSnapshot,
): boolean {
  if (latest.version !== baseline.version) return true;
  if (baseline.buildId && latest.buildId && latest.buildId !== baseline.buildId) return true;
  return false;
}

export async function clearClientCachesAndReload(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage('CLEAR_APP_CACHE');
    }
  } catch {
    // 忽略不支持或受限的 Service Worker 环境
  }
  try {
    if ('caches' in window && typeof window.caches?.keys === 'function') {
      const keys = await Promise.race([
        window.caches.keys(),
        new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 500)),
      ]);
      await Promise.all(
        keys
          .filter((k) => k.startsWith('jh-erp-'))
          .map((k) => window.caches.delete(k).catch(() => false)),
      );
    }
  } catch {
    // 忽略缓存清理失败，直接继续刷新
  }
  markSkipNextPageHideLogout();
  try {
    if (typeof window.erpDesktop?.reloadWindow === 'function') {
      await window.erpDesktop.reloadWindow();
      return;
    }
  } catch {
    // 桌面端 IPC 不可用时回退浏览器刷新
  }
  window.location.reload();
}
