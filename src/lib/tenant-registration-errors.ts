/** Publicly safe validation errors from tenant registration. */
export class TenantInputError extends Error {}

/** A known tenant identity conflict that should be returned as HTTP 409. */
export class TenantConflictError extends TenantInputError {}

/**
 * Map only known unique fields on the platform Tenant registry.
 * Other P2002 errors (for example, a per-tenant admin user constraint) must
 * not be mislabeled as an account-code or email conflict.
 */
export function tenantUniqueConflict(err: unknown): TenantConflictError | null {
  if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'P2002') return null;

  const meta = 'meta' in err && err.meta && typeof err.meta === 'object' ? err.meta : null;
  const target = meta && 'target' in meta ? meta.target : null;
  const targets = Array.isArray(target)
    ? target.filter((value): value is string => typeof value === 'string')
    : typeof target === 'string'
      ? [target]
      : [];
  const normalized = targets.map((value) => value.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const hasField = (field: string) => normalized.some((value) => value.includes(field.toLowerCase()));

  if (hasField('accountcode')) return new TenantConflictError('该主账号已被占用，请更换其他主账号');
  if (hasField('email')) return new TenantConflictError('该邮箱已被其他主账号绑定');
  if (hasField('schemaname')) return new TenantConflictError('账套注册空间发生冲突，请重新发起注册');
  return null;
}

/** Convert only known registry conflicts; preserve unknown P2002 errors as internal failures. */
export function normalizeTenantRegistrationError(err: unknown): unknown {
  return tenantUniqueConflict(err) ?? err;
}

/** Map user input to 400, known registration conflicts to 409, and internals to 500. */
export function publicTenantHttpStatus(err: unknown): 400 | 409 | 500 {
  if (err instanceof TenantConflictError) return 409;
  if (err instanceof TenantInputError) return 400;
  return 500;
}
