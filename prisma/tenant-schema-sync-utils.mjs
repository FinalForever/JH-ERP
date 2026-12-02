export function isTenantSchema(schemaName) {
  return typeof schemaName === 'string' && /^jh_t_[a-z0-9_]{3,40}$/.test(schemaName);
}

export function buildSchemaDatabaseUrl(baseUrl, schemaName) {
  if (!isTenantSchema(schemaName)) {
    throw new Error(`拒绝同步不安全或不受支持的租户 Schema 名称：${String(schemaName)}`);
  }

  const url = new URL(baseUrl);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error('DATABASE_URL 必须使用 PostgreSQL 协议');
  }

  url.searchParams.set('schema', schemaName);
  if (!url.searchParams.has('connection_limit')) {
    url.searchParams.set('connection_limit', '5');
  }
  return url.toString();
}
