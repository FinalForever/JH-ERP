const CSP_NONCE_PATTERN = /^[A-Za-z0-9+/]{16,128}={0,2}$/;

export function isValidCspNonce(nonce: string): boolean {
  return CSP_NONCE_PATTERN.test(nonce);
}

export function createCspNonce(): string {
  const bytes = new Uint8Array(18);
  globalThis.crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export function buildContentSecurityPolicy(nonce: string, isDevelopment = false): string {
  if (!isValidCspNonce(nonce)) throw new Error('Invalid CSP nonce');

  const scriptSrc = isDevelopment
    ? `script-src 'self' 'nonce-${nonce}' 'unsafe-eval'`
    : `script-src 'self' 'nonce-${nonce}'`;

  return [
    "default-src 'self'",
    scriptSrc,
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'none'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export function getDocumentCspNonceAttribute(): string {
  if (typeof document === 'undefined') return '';

  for (const script of document.querySelectorAll<HTMLScriptElement>('script[nonce]')) {
    const nonce = script.nonce;
    if (nonce && isValidCspNonce(nonce)) return ` nonce="${nonce}"`;
  }

  return '';
}
