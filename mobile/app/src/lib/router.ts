/**
 * Hash 路由（#/sales?tab=RETURN）。App 内置页面固定由 capacitor://localhost/erp/index.html 加载，
 * 不能使用 /erp/sales 这类路径路由：CapacitorRouter / JHStaticExportRouter 会把无扩展名路径
 * 映射到其他目录的 index.html。Hash 变化不会触发 WebView 重新加载，也不会离开 App 内置 UI。
 */

export interface ParsedLocation {
  path: string;
  query: URLSearchParams;
}

export function parseHash(hash: string): ParsedLocation {
  const raw = String(hash || '').replace(/^#/, '');
  const [rawPath, rawQuery = ''] = raw.split('?', 2);
  let path = rawPath.trim() || '/';
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return { path, query: new URLSearchParams(rawQuery) };
}

export function buildHash(path: string, query?: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  const normalized = parseHash(path).path;
  return `#${normalized}${text ? `?${text}` : ''}`;
}

/** 匹配 `/sales/:id` 形式的路由，返回参数；不匹配返回 null。 */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const patternParts = parseHash(pattern).path.split('/').filter(Boolean);
  const pathParts = parseHash(path).path.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i];
    const actual = pathParts[i];
    if (expected.startsWith(':')) {
      try { params[expected.slice(1)] = decodeURIComponent(actual); } catch { return null; }
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

export const TAB_ROUTES = ['/', '/analytics', '/mine'] as const;
export type TabRoute = (typeof TAB_ROUTES)[number];

/** 所有页面路由（顺序即匹配优先级，静态路径在参数路径之前）。 */
export const ROUTE_PATTERNS = [
  '/',
  '/analytics',
  '/mine',
  '/login',
  '/functions',
  '/sales',
  '/sales/new',
  '/sales/:id',
  '/sales/:id/edit',
  '/quick-price',
  '/products',
  '/products/new',
  '/products/:id',
  '/products/:id/edit',
  '/customers',
  '/customers/new',
  '/customers/:id',
  '/customers/:id/edit',
  '/suppliers',
  '/suppliers/new',
  '/suppliers/:id/edit',
  '/purchases',
  '/purchases/new',
  '/purchases/:id',
  '/inventory',
  '/stocktake',
  '/stocktake/new',
  '/stock-alerts',
  '/finance/orders',
  '/finance/orders/new',
  '/finance/daily',
  '/finance/daily/new',
  '/finance/flows',
  '/finance/accounts',
  '/reconciliation',
  '/reconciliation/:kind/:id',
  '/messages',
  '/shop',
  '/staff',
  '/devices',
  '/settings',
  '/settings/shop',
  '/settings/audit-logs',
] as const;

export type RoutePattern = (typeof ROUTE_PATTERNS)[number];

export interface ResolvedRoute {
  pattern: RoutePattern | null;
  params: Record<string, string>;
  path: string;
  query: URLSearchParams;
}

export function resolveRoute(hash: string): ResolvedRoute {
  const { path, query } = parseHash(hash);
  for (const pattern of ROUTE_PATTERNS) {
    const params = matchPath(pattern, path);
    if (params) return { pattern, params, path, query };
  }
  return { pattern: null, params: {}, path, query };
}

export function isTabRoute(path: string): path is TabRoute {
  return (TAB_ROUTES as readonly string[]).includes(parseHash(path).path);
}

/** 未登录时只能停留在登录页；登录后访问登录页回到首页。 */
export function guardRoute(path: string, loggedIn: boolean): string | null {
  const normalized = parseHash(path).path;
  if (!loggedIn && normalized !== '/login') return '/login';
  if (loggedIn && normalized === '/login') return '/';
  return null;
}
