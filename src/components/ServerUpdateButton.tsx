'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import {
  clearClientCachesAndReload,
  hasServerVersionChanged,
  parseServerVersionSnapshot,
  type ServerVersionSnapshot,
} from '@/lib/app-update-check';
import { SERVER_VERSION } from '@/lib/server-version';

const POLL_INTERVAL_MS = 5 * 60 * 1000;
const FOCUS_THROTTLE_MS = 30 * 1000;

export function ServerUpdateButton() {
  const [available, setAvailable] = useState<ServerVersionSnapshot | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  const baselineRef = useRef<ServerVersionSnapshot | null>(null);
  const lastCheckAtRef = useRef<number>(0);
  const checkingRef = useRef<boolean>(false);

  useEffect(() => {
    let active = true;

    async function checkForUpdate(force = false) {
      if (!active || checkingRef.current) return;
      if (!force && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < FOCUS_THROTTLE_MS) return;

      checkingRef.current = true;
      lastCheckAtRef.current = now;
      try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!active || !res.ok) return;
        const data = await res.json().catch(() => null);
        const latest = parseServerVersionSnapshot(data, res.headers.get('x-app-build-id'));
        if (!active || !latest) return;

        if (!baselineRef.current) {
          // 首次核对：若页面打包版本已落后于当前服务端版本，立即提示更新
          if (latest.version !== SERVER_VERSION) {
            baselineRef.current = { version: SERVER_VERSION, buildId: SERVER_VERSION };
            setAvailable(latest);
            return;
          }
          baselineRef.current = latest;
          return;
        }

        if (hasServerVersionChanged(baselineRef.current, latest)) {
          setAvailable(latest);
        }
      } catch {
        // 服务端重启或网络波动期间静默忽略
      } finally {
        checkingRef.current = false;
      }
    }

    void checkForUpdate(true);

    const timer = window.setInterval(() => {
      void checkForUpdate(false);
    }, POLL_INTERVAL_MS);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, []);

  if (!available) return null;
  const updateKey = `${available.version}:${available.buildId}`;
  if (dismissedKey === updateKey) return null;

  const title = available.version !== SERVER_VERSION
    ? `发现新版本 v${available.version}，点击刷新即可更新，无需重装客户端`
    : '服务端已发布新更新，点击刷新即可加载最新版本';

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center rounded-full bg-amber-400/20 border border-amber-300/50 text-amber-100 text-xs overflow-hidden"
    >
      <button
        type="button"
        disabled={reloading}
        onClick={() => {
          setReloading(true);
          void clearClientCachesAndReload();
        }}
        title={title}
        aria-label="发现新版本，点击刷新更新"
        className="flex items-center gap-1.5 pl-2.5 pr-2 py-1 hover:bg-amber-400/30 transition disabled:opacity-70"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse" aria-hidden="true" />
        <RefreshCw className={`w-3 h-3 ${reloading ? 'animate-spin' : ''}`} />
        <span className="hidden sm:inline font-medium">
          {reloading ? '更新中…' : `有新版本 v${available.version}`}
        </span>
        <span className="sm:hidden font-medium">
          {reloading ? '更新中' : '有更新'}
        </span>
      </button>
      {!reloading && (
        <button
          type="button"
          onClick={() => setDismissedKey(updateKey)}
          title="稍后提醒"
          aria-label="关闭新版本提醒"
          className="px-1.5 py-1 hover:bg-amber-400/30 text-amber-200 hover:text-white transition"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}
