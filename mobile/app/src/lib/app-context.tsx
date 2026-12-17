import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createApiClient, type ApiClient } from './api.ts';
import { resetSessionCaches } from './session-cache.ts';
import { buildHash, resolveRoute, type ResolvedRoute } from './router.ts';
import { bridge } from './bridge.ts';

export interface SessionUser {
  id: string;
  username: string;
  name: string;
  role: 'ADMIN' | 'STAFF';
  roleLabel?: string | null;
  permissions?: Record<string, boolean> | null;
  isSuperAdmin?: boolean;
  totpEnabled?: boolean;
}

export interface AppSettings {
  shopName: string;
  shopAddress?: string;
  shopPhone?: string;
  shopLogoUrl?: string | null;
  shopStampUrl?: string | null;
  defaultUnit?: string;
  defaultCustomerName?: string;
  enableMultiUnit?: boolean;
  enableMultiSpec?: boolean;
  enableLineDiscount?: boolean;
  allowNegativeStock?: boolean;
  autoFillCustomerPrice?: boolean;
  mergeSameProductOnScan?: boolean;
  defaultFullPayment?: boolean;
  roundingRule?: 'NONE' | 'DROP_FEN' | 'DROP_JIAO' | 'ROUND_YUAN';
  priceDecimals?: number;
  qtyDecimals?: number;
  [key: string]: unknown;
}

export interface AppContextValue {
  api: ApiClient;
  route: ResolvedRoute;
  user: SessionUser | null;
  settings: AppSettings | null;
  booting: boolean;
  bootError: string;
  navigate: (path: string, query?: Record<string, string | number | null | undefined>, options?: { replace?: boolean }) => void;
  back: (fallback?: string) => void;
  toast: (text: string) => void;
  refreshSession: () => Promise<void>;
  setSession: (user: SessionUser | null, settings?: AppSettings | null) => void;
  logout: () => Promise<void>;
  /** ADMIN 拥有全部权限；STAFF 的细粒度权限由服务器判定（无权限时接口返回 403 并在页面提示）。 */
  can: (key: string) => boolean;
  hideAmounts: boolean;
  setHideAmounts: (value: boolean) => void;
}

/** 导出仅供测试注入（v2.1.18 渲染开单路由测试） */
export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('AppContext 缺失');
  return value;
}

const HIDE_AMOUNT_KEY = 'jh.mobile.hideAmounts';

export function AppProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<ResolvedRoute>(() => resolveRoute(window.location.hash));
  const [user, setUser] = useState<SessionUser | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [toastText, setToastText] = useState('');
  const [hideAmounts, setHideAmountsState] = useState(() => localStorage.getItem(HIDE_AMOUNT_KEY) === '1');
  const toastTimer = useRef<number | null>(null);
  const navDepth = useRef(0);
  const pendingHashNav = useRef(0);
  const userRef = useRef<SessionUser | null>(null);
  userRef.current = user;

  const toast = useCallback((text: string) => {
    if (!text) return;
    setToastText(text);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(''), 2200);
  }, []);

  const api = useMemo(() => createApiClient({
    onUnauthorized: () => {
      if (!userRef.current) return;
      // v2.1.91：会话失效也按「换账号」处理——设置与模块级缓存不能留给下一个登录的人
      setUser(null);
      setSettings(null);
      resetSessionCaches();
      // v2.1.94：会话失效（设备被下线/令牌过期）与主动登出必须走同一套清理：旧代码只在 `logout()` 里
      // 调 `clearAuthContext()`，401 分支把原生层保存的 mobileToken/elevatedToken 与图片 blob 缓存
      // 留在设备上——换账号登录后同一台手机还能用旧令牌拉旧账号的图片，退出去再进来也还在。
      try { void bridge()?.clearAuthContext?.(); } catch { /* 桥不可用时（普通浏览器预览）忽略 */ }
      toast('登录已失效或设备已被下线，请重新登录');
      navDepth.current = 0;
      const loginHash = buildHash('/login');
      if (window.location.hash !== loginHash) {
        pendingHashNav.current += 1;
        window.location.replace(loginHash);
      }
    },
  }), [toast]);

  useEffect(() => {
    const onHash = () => {
      if (pendingHashNav.current > 0) {
        pendingHashNav.current -= 1;
      } else if (navDepth.current > 0) {
        navDepth.current -= 1;
      }
      setRoute(resolveRoute(window.location.hash));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback<AppContextValue['navigate']>((path, query, options) => {
    const hash = buildHash(path, query);
    if (window.location.hash === hash) return;
    if (options?.replace) {
      pendingHashNav.current += 1;
      window.location.replace(hash);
    } else {
      navDepth.current += 1;
      pendingHashNav.current += 1;
      window.location.hash = hash;
    }
  }, []);

  const back = useCallback((fallback = '/') => {
    if (navDepth.current > 0) {
      navDepth.current -= 1;
      pendingHashNav.current += 1;
      window.history.back();
    } else {
      const target = buildHash(fallback);
      if (window.location.hash !== target) {
        pendingHashNav.current += 1;
        window.location.replace(target);
      }
    }
  }, []);

  const refreshSession = useCallback(async () => {
    setBootError('');
    try {
      const me = await api.get<{ user?: SessionUser | null; settings?: AppSettings | null }>('/api/auth/me');
      if (!me?.user) throw new Error('服务器未返回有效登录用户');
      let nextSettings: AppSettings | null = null;
      if (!me.user.isSuperAdmin) {
        const data = await api.get<{ settings?: AppSettings }>('/api/settings');
        nextSettings = data?.settings || null;
      }
      setUser(me.user);
      setSettings(nextSettings);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) {
        // v2.1.95：启动时的会话探测也不是 401 就只把 user 置空——`/api/auth/me` 能回 401/403
        // 而没走 onUnauthorized（如设备已被下线、令牌已被服务端吊销），旧代码此时 settings 与模块级缓存
        // 全部留着，原生层保存的 mobileToken/elevatedToken 与旧账号的图片 blob 缓存也还在设备上。
        // 与 `logout()` / `onUnauthorized` 走同一套清理。
        setUser(null);
        setSettings(null);
        resetSessionCaches();
        navDepth.current = 0;
        try { void bridge()?.clearAuthContext?.(); } catch { /* 桥不可用时（普通浏览器预览）忽略 */ }
      } else {
        setBootError(error instanceof Error ? error.message : '无法连接服务器');
      }
    } finally {
      setBooting(false);
    }
  }, [api]);

  useEffect(() => { void refreshSession(); }, [refreshSession]);

  const setSession = useCallback((nextUser: SessionUser | null, nextSettings?: AppSettings | null) => {
    setUser(nextUser);
    if (nextSettings !== undefined) setSettings(nextSettings);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {
      // 网络异常时也清除本机令牌（服务器会话随过期时间失效）
    }
    try { await bridge()?.clearAuthContext?.(); } catch { /* ignore */ }
    setUser(null);
    setSettings(null);
    resetSessionCaches();
    navDepth.current = 0;
    const loginHash = buildHash('/login');
    if (window.location.hash !== loginHash) {
      pendingHashNav.current += 1;
      window.location.replace(loginHash);
    }
  }, [api]);

  const can = useCallback((key: string) => {
    if (!user) return false;
    if (user.role === 'ADMIN') return true;
    // v2.1.91：默认拒绝。旧写法在 permissions 缺失时恒返回 true，一旦接口漏下发权限表，
    // 移动端全部细粒度门控静默失效；现在 /api/auth/me 已补齐 permissions，缺失即视为无权。
    if (!user.permissions) return false;
    return user.permissions[key] === true;
  }, [user]);

  const setHideAmounts = useCallback((value: boolean) => {
    setHideAmountsState(value);
    localStorage.setItem(HIDE_AMOUNT_KEY, value ? '1' : '0');
  }, []);

  const value = useMemo<AppContextValue>(() => ({
    api, route, user, settings, booting, bootError, navigate, back, toast, refreshSession, setSession, logout, can, hideAmounts, setHideAmounts,
  }), [api, route, user, settings, booting, bootError, navigate, back, toast, refreshSession, setSession, logout, can, hideAmounts, setHideAmounts]);

  return (
    <AppContext.Provider value={value}>
      {children}
      {toastText ? <div className="toast" role="status">{toastText}</div> : null}
    </AppContext.Provider>
  );
}
