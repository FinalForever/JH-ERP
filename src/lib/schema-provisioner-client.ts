import crypto from 'node:crypto';
import { TenantProvisionerQuotaExceededError, TenantProvisionerUnavailableError } from './tenant-registration-errors';

/**
 * v2.1.30：常驻 app 不再持有迁移账号口令。账套 schema 的创建、回滚、删除交给内部数据库结构服务（provisioner 容器）。
 * 未配置 ERP_SCHEMA_PROVISIONER_URL（非 Compose 的单机/兼容部署）时返回 false，调用方继续走本地迁移账号的旧逻辑。
 */
export function schemaProvisionerEnabled(): boolean {
  return Boolean(process.env.ERP_SCHEMA_PROVISIONER_URL?.trim());
}

function token(): string {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update('jh-erp-schema-provisioner-v1').digest('hex');
}

async function call(pathname: string, schemaName: string, timeoutMs: number): Promise<string | undefined> {
  const base = process.env.ERP_SCHEMA_PROVISIONER_URL!.trim().replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-jh-provisioner-token': token() },
      body: JSON.stringify({ schemaName }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if ((err instanceof TypeError && err.message.toLowerCase() === 'fetch failed') ||
      (err instanceof DOMException && ['AbortError', 'TimeoutError'].includes(err.name))) {
      throw new TenantProvisionerUnavailableError(err);
    }
    throw err;
  }
  const data = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
  if (res.status === 503) {
    throw new TenantProvisionerUnavailableError(new Error(data.error || 'database structure service is not ready'));
  }
  if (res.status === 429) throw new TenantProvisionerQuotaExceededError();
  if (!res.ok) throw new Error(`数据库结构服务返回 ${res.status}${data.error ? `：${data.error}` : ''}`);
  return data.result;
}

/** 新建账套 schema、授权运行账号并同步全部表结构。失败时 provisioner 已自行回滚。 */
export async function provisionTenantSchemaRemote(schemaName: string): Promise<void> {
  await call('/v1/tenant-schemas', schemaName, 150_000);
}

/** 新建流程后续步骤失败时回滚：只删除 provisioner 刚建、仍未登记的 schema；其余被拒绝（由后台归档）。 */
export async function rollbackTenantSchemaRemote(schemaName: string): Promise<void> {
  await call('/v1/tenant-schemas/rollback', schemaName, 60_000);
}

/** 删除账套 = 归档：schema 改名为 jh_d_*、收回运行账号权限，数据完整保留；物理删除只能由维护人员执行。 */
export async function archiveTenantSchemaRemote(schemaName: string): Promise<void> {
  await call('/v1/tenant-schemas/archive', schemaName, 60_000);
}
