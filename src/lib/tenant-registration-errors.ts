/** Publicly safe validation errors from tenant registration. */
export class TenantInputError extends Error {}

/** A known tenant identity conflict that should be returned as HTTP 409. */
export class TenantConflictError extends TenantInputError {}

/** The internal schema service is temporarily unreachable or explicitly not ready. */
export class TenantProvisionerUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('数据库结构服务暂时不可用', { cause });
    this.name = 'TenantProvisionerUnavailableError';
  }
}

/** The hourly tenant-schema creation quota has been reached. */
export class TenantProvisionerQuotaExceededError extends TenantInputError {
  constructor() {
    super('一小时内新建账套过多，请稍后再试');
    this.name = 'TenantProvisionerQuotaExceededError';
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' ? value as Record<string, unknown> : null;
const stringsFrom = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : typeof value === 'string' ? [value] : [];

/**
 * Map only known unique fields on the platform Tenant registry.
 * Other P2002 errors (for example, a per-tenant admin user constraint) must
 * not be mislabeled as an account-code or email conflict.
 */
export function tenantUniqueConflict(err: unknown): TenantConflictError | null {
  if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'P2002') return null;

  const meta = asRecord('meta' in err ? err.meta : null);
  const driverAdapterError = asRecord(meta?.driverAdapterError);
  const adapterCause = asRecord(driverAdapterError?.cause);
  const constraint = asRecord(adapterCause?.constraint);
  // Prisma's JS query engine uses meta.target; Prisma 7's pg driver adapter
  // instead nests the postgres constraint name/columns under this cause.
  const targets = [
    ...stringsFrom(meta?.target),
    ...stringsFrom(constraint?.index),
    ...stringsFrom(constraint?.fields),
  ];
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
export function publicTenantHttpStatus(err: unknown): 400 | 409 | 429 | 500 | 503 {
  if (err instanceof TenantProvisionerQuotaExceededError) return 429;
  if (err instanceof TenantProvisionerUnavailableError) return 503;
  if (err instanceof TenantConflictError) return 409;
  if (err instanceof TenantInputError) return 400;
  return 500;
}
