'use client';

import { useEffect } from 'react';
import { consumeSkipNextPageHideLogout } from './app-update-check';
import { navigateWithFullReload } from './full-page-navigation';

/**
 * SSR 登录校验后仍在客户端复核一次；浏览器从 BFCache 恢复旧工作台时也重新验证。
 * 网络/服务器暂时不可用时不伪报“退出成功”，401/403 才清除旧界面并回到登录页。
 */
export function useSessionGuard(options: { logoutOnPageHide?: boolean } = {}): void {
  const { logoutOnPageHide = false } = options;

  useEffect(() => {
    let active = true;
    let inFlight: Promise<void> | null = null;
    let pageIsLeaving = false;

    const verify = (): Promise<void> => {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const response = await fetch('/api/auth/me', { cache: 'no-store' });
          if (active && (response.status === 401 || response.status === 403)) {
            navigateWithFullReload('/login');
          }
        } catch {
          // 网络错误不等于身份已失效；服务端页面/API 仍会独立 fail closed。
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    };

    void verify();
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (logoutOnPageHide) {
        navigateWithFullReload('/login');
        return;
      }
      void verify();
    };
    const onPageHide = () => {
      if (!logoutOnPageHide || pageIsLeaving) return;
      if (consumeSkipNextPageHideLogout()) return;
      pageIsLeaving = true;
      // Keep the request alive while the tab closes; the server revokes this one platform session.
      void fetch('/api/auth/logout', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        keepalive: true,
      }).catch(() => {});
    };

    window.addEventListener('pageshow', onPageShow);
    if (logoutOnPageHide) window.addEventListener('pagehide', onPageHide);
    return () => {
      active = false;
      window.removeEventListener('pageshow', onPageShow);
      if (logoutOnPageHide) window.removeEventListener('pagehide', onPageHide);
    };
  }, [logoutOnPageHide]);
}
