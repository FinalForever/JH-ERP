import { createHash, createHmac } from 'node:crypto';

const TENANT_SCHEMA_RE = /^jh_t_[a-z0-9_]{3,40}$/;
const TENANT_LOGIN_CONTEXT = 'jh-erp-tenant-db-login-v2:';
const SECRET_RE = /^[a-f0-9]{64}$/i;

/** @param {string} schemaName */
export function requireTenantLoginSchema(schemaName) {
  if (typeof schemaName !== 'string' || !TENANT_SCHEMA_RE.test(schemaName)) {
    throw new Error('JH-ERP: 拒绝为非法账套 Schema 派生数据库凭据');
  }
  return schemaName;
}

/** @param {string} rawUrl */
export function tenantDatabaseNameFromUrl(rawUrl) {
  let databaseName = '';
  try {
    databaseName = decodeURIComponent(new URL(rawUrl).pathname.replace(/^\/+/, ''));
  } catch {
    throw new Error('JH-ERP: 无法从 PostgreSQL 连接串读取数据库名');
  }
  if (!databaseName || Buffer.byteLength(databaseName, 'utf8') > 63) {
    throw new Error('JH-ERP: PostgreSQL 数据库名缺失或无效');
  }
  return databaseName;
}

/** @param {string | undefined} [databaseName] */
export function requireTenantDatabaseName(databaseName) {
  const name = databaseName ?? tenantDatabaseNameFromUrl(
    process.env.DATABASE_URL || process.env.DATABASE_MIGRATOR_URL || '',
  );
  if (typeof name !== 'string' || !name || Buffer.byteLength(name, 'utf8') > 63) {
    throw new Error('JH-ERP: PostgreSQL 数据库名缺失或无效');
  }
  return name;
}

/** @param {string} schemaName @param {string | undefined} [databaseName] */
export function tenantRoleName(schemaName, databaseName) {
  const schema = requireTenantLoginSchema(schemaName);
  const database = requireTenantDatabaseName(databaseName);
  const databaseTag = createHash('sha256').update(database, 'utf8').digest('hex').slice(0, 16);
  return `jh_tr_${databaseTag}_${schema.slice('jh_t_'.length)}`;
}

/**
 * @param {string} schemaName
 * @param {string | undefined} [secret]
 * @param {string | undefined} [databaseName]
 */
export function tenantLoginCredentials(schemaName, secret, databaseName) {
  const schema = requireTenantLoginSchema(schemaName);
  const database = requireTenantDatabaseName(databaseName);
  const key = secret ?? process.env.ERP_TENANT_LOGIN_SECRET ?? '';
  if (!SECRET_RE.test(key)) {
    throw new Error('JH-ERP: ERP_TENANT_LOGIN_SECRET 必须是 64 位十六进制随机密钥');
  }
  return {
    roleName: tenantRoleName(schema, database),
    password: createHmac('sha256', key)
      .update(`${TENANT_LOGIN_CONTEXT}${database}:${schema}`, 'utf8')
      .digest('base64url'),
  };
}
