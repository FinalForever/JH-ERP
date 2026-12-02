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
