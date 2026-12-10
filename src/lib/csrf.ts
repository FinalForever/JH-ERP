export function mutationHostFromHeaders(headers: Pick<Headers, 'get'>): string {
  // X-Forwarded-Host is client-controlled unless an upstream proxy authenticates and replaces it.
  // The incoming Host header is the only request-host value used for the same-origin CSRF check.
  return (headers.get('host') || '').toLowerCase();
}

export function isMutationOriginAllowed(input: {
  origin: string | null;
  host: string;
  hasSessionCookie: boolean;
}): boolean {
  if (!input.origin) return !input.hasSessionCookie;
  if (!input.host) return false;
  try {
    return new URL(input.origin).host.toLowerCase() === input.host.toLowerCase();
  } catch {
    return false;
  }
}
