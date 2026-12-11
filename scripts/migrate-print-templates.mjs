// v2.1.58：打印模板旧格式一次性迁移（provisioner 启动时、表结构同步之后执行；纯 Docker 无 provisioner 时由 app 迁移路径执行）。
// - 覆盖 public（主账套）与 public.tenants 登记的全部独立账套 Schema；
// - 能转换的旧模板（v2.1.14 合并选项、v2.1.16 前的行高字段、针式纸近似页高）补齐后写回，updated_at 保持不变；
// - 无法转换的模板原样保留、跳过并记录日志：列表接口会隐藏它，单条读取返回 422，不影响其他模板；
// - 幂等：已是当前格式的模板不会被改写；每次启动都会检查，覆盖从旧备份恢复的数据。
// 迁移出现数据库错误时只记录错误、不阻止启动（读取路径已能安全处理无效模板）。
import { pathToFileURL } from 'node:url';
import { createPgClient } from '../prisma/pg-client.mjs';
import { isTenantSchema } from '../prisma/tenant-schema-sync-utils.mjs';
import { migrateStoredPrintTemplate } from '../src/lib/print-template-layout.mjs';

const LOCK_KEY = 'jh-erp:print-template-legacy-migration';

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

export async function migrateSchemaPrintTemplates(client, schemaName, log = console) {
  const exists = await client.query(
    "SELECT to_regclass($1) IS NOT NULL AS ok",
    [`${quoteIdent(schemaName)}.print_templates`]
  );
  if (!exists.rows[0]?.ok) return { schemaName, scanned: 0, migrated: 0, invalid: 0, skippedNoTable: true };

  const table = `${quoteIdent(schemaName)}.print_templates`;
  let scanned = 0;
  let migrated = 0;
  let invalid = 0;
  await client.query('BEGIN');
  try {
    const { rows } = await client.query(
      `SELECT id, paper_type::text AS paper_type, height_mm::float8 AS height_mm, layout_json FROM ${table} ORDER BY id FOR UPDATE`
    );
    for (const row of rows) {
      scanned += 1;
      const result = migrateStoredPrintTemplate({ layoutJson: row.layout_json, paperType: row.paper_type, heightMm: row.height_mm });
      if (result.status === 'invalid') {
        invalid += 1;
        log.warn(`[ERP][PRINT][MIGRATE] ${schemaName} 打印模板 id=${row.id} 无法自动转换，已跳过（列表隐藏、单条读取 422）：${result.error}`);
        continue;
      }
      if (result.status !== 'migrated') continue;
      if (result.heightMm !== null) {
        await client.query(`UPDATE ${table} SET layout_json = $2::jsonb, height_mm = $3 WHERE id = $1`, [row.id, JSON.stringify(result.layoutJson), result.heightMm]);
      } else {
        await client.query(`UPDATE ${table} SET layout_json = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(result.layoutJson)]);
      }
      migrated += 1;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
  return { schemaName, scanned, migrated, invalid, skippedNoTable: false };
}

export async function migrateAllPrintTemplates(client, log = console) {
  const hasTenants = await client.query("SELECT to_regclass('public.tenants') IS NOT NULL AS ok");
  const tenantSchemas = hasTenants.rows[0]?.ok
    ? (await client.query("SELECT schema_name FROM public.tenants WHERE schema_name <> 'public' ORDER BY schema_name")).rows.map((r) => String(r.schema_name || ''))
    : [];
  const schemas = ['public', ...new Set(tenantSchemas.filter((name) => {
    if (isTenantSchema(name)) return true;
    log.warn(`[ERP][PRINT][MIGRATE] 跳过不受支持的账套 Schema 名称：${name}`);
    return false;
  }))];
  const results = [];
  for (const schemaName of schemas) {
    try {
      results.push(await migrateSchemaPrintTemplates(client, schemaName, log));
    } catch (error) {
      log.error(`[ERP][PRINT][MIGRATE][ERROR] ${schemaName} 打印模板迁移失败（不阻止启动）：${error instanceof Error ? error.message : 'unknown error'}`);
      results.push({ schemaName, scanned: 0, migrated: 0, invalid: 0, error: true });
    }
  }
  return results;
}

async function main() {
  const client = createPgClient({ useMigrator: true });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_KEY]);
    const results = await migrateAllPrintTemplates(client);
    const total = results.reduce((acc, r) => ({ scanned: acc.scanned + r.scanned, migrated: acc.migrated + r.migrated, invalid: acc.invalid + r.invalid }), { scanned: 0, migrated: 0, invalid: 0 });
    console.log(`[ERP][PRINT][MIGRATE] 打印模板检查完成：${results.length} 个账套，扫描 ${total.scanned}，转换 ${total.migrated}，无法转换 ${total.invalid}`);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => {});
    await client.end().catch(() => {});
  }
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[ERP][PRINT][MIGRATE][ERROR] 打印模板迁移未完成（不阻止启动）：', error instanceof Error ? error.message : 'unknown error');
  });
}
