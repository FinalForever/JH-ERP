export const MOBILE_APP_ORIGIN = 'capacitor://localhost';
export const MOBILE_IOS_CLIENT_ID = 'jh-mobile-ios/2.1.13';
export const MOBILE_IOS_USER_AGENT_MARKER = 'JHERPMobile/2.1.13 (iOS)';

export const MOBILE_CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const MOBILE_CORS_HEADERS = [
  'authorization',
  'content-type',
  'x-jh-client',
  'x-jh-elevated-token',
  'x-jh-system-init-token',
] as const;

interface HeaderReader {
  get(name: string): string | null;
}

export function isTrustedMobileRequest(headers: HeaderReader): boolean {
  return headers.get('origin') === MOBILE_APP_ORIGIN
    && headers.get('x-jh-client') === MOBILE_IOS_CLIENT_ID
    && (headers.get('user-agent') || '').includes(MOBILE_IOS_USER_AGENT_MARKER);
}

/**
 * CORS preflight does not carry the future request's X-JH-Client value.
 * It is therefore validated by the immutable Capacitor origin, native UA marker,
 * requested method, and a request-header allowlist; the actual API request must
 * still pass isTrustedMobileRequest before it receives mobile authentication.
 */
export function isTrustedMobilePreflight(headers: HeaderReader): boolean {
  if (headers.get('origin') !== MOBILE_APP_ORIGIN) return false;
  if (!(headers.get('user-agent') || '').includes(MOBILE_IOS_USER_AGENT_MARKER)) return false;

  const method = (headers.get('access-control-request-method') || '').toUpperCase();
  if (!MOBILE_CORS_METHODS.includes(method as (typeof MOBILE_CORS_METHODS)[number])) return false;

  const requestedHeaders = (headers.get('access-control-request-headers') || '')
    .toLowerCase()
    .split(',')
    .map((header) => header.trim())
    .filter(Boolean);
  if (!requestedHeaders.includes('x-jh-client')) return false;
  return requestedHeaders.every((header) => MOBILE_CORS_HEADERS.includes(header as (typeof MOBILE_CORS_HEADERS)[number]));
}
