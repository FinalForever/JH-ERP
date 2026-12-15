import crypto from 'crypto';
import {
  assertEncryptionKeyConfigured,
  decryptFieldWithEnvironment,
  ENC_PREFIX,
  ENCRYPTED_MODEL_FIELDS,
  getEncryptionKeyFingerprint,
  type EncryptionKeyEnvironment,
} from './crypto-field';

type BindingReader = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

type BindingClient = BindingReader & {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};

type DmmfField = { name: string; dbName: string | null };
type DmmfModel = { name: string; dbName: string | null; fields: DmmfField[] };

/**
 * v2.0：Prisma 7 不再公开 Prisma.dmmf。这里写明含加密字段的模型对应的表名，
 * 列名按 schema 统一的 @map 规则（驼峰 → 下划线）推出；tests/v2.0-prisma7.test.ts 会对照 schema.prisma 校验。
 */
export const ENCRYPTED_MODEL_TABLES: Record<string, string> = {
  RoleDefinition: 'roles',
  User: 'users',
  DeviceSession: 'device_sessions',
  SystemSetting: 'system_settings',
  PlatformSetting: 'platform_settings',
  Product: 'products',
  ProductVariant: 'product_variants',
  Customer: 'customers',
  Supplier: 'suppliers',
  SalesOrder: 'sales_orders',
  SalesOrderItem: 'sales_order_items',
  PurchaseOrder: 'purchase_orders',
  PurchaseOrderItem: 'purchase_order_items',
  InventoryLog: 'inventory_logs',
  StocktakeOrder: 'stocktake_orders',
  StocktakeItem: 'stocktake_items',
  FundFlow: 'fund_flows',
  // v2.1.90：采购退货 / 退货明细 / 客户期初欠款纳入字段级加密（备注、经办人、IP、商品名、规格）
  PurchaseReturn: 'purchase_returns',
  PurchaseReturnItem: 'purchase_return_items',
  CustomerOpeningDebt: 'customer_opening_debts',
  AuditLog: 'audit_logs',
  Tenant: 'tenants',
  PlatformAdmin: 'platform_admins',
};

export function toSnakeColumn(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

const ENCRYPTED_MODEL_STORAGE: DmmfModel[] = Object.entries(ENCRYPTED_MODEL_FIELDS).map(([name, fields]) => ({
  name,
  dbName: ENCRYPTED_MODEL_TABLES[name] ?? null,
  fields: [{ name: 'id', dbName: null }, ...fields.map((f) => ({ name: f, dbName: toSnakeColumn(f) }))],
}));
type StoredBinding = { fingerprint: string; fingerprint_version: number };
type EncryptedProbe = { model: string; field: string; id: string; ciphertext: string };

export type EncryptionKeyBindingResult = {
  initialized: boolean;
  checkedCiphertextCount: number;
  fingerprintVersion: 1;
};

function assertSchemaName(schemaName: string): void {
  if (schemaName !== 'public' && !/^jh_t_[a-z0-9_]{1,48}$/.test(schemaName)) {
    throw new Error('[ERP][CRYPTO] 拒绝使用无效数据库 schema 名称进行密钥绑定。');
  }
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function bindingTable(schemaName: string): string {
  return `${quoteIdentifier(schemaName)}.${quoteIdentifier('encryption_key_bindings')}`;
}

async function readBinding(client: BindingReader, schemaName: string): Promise<StoredBinding | null> {
  try {
    const rows = await client.$queryRawUnsafe<StoredBinding[]>(
      `SELECT ${quoteIdentifier('fingerprint')}, ${quoteIdentifier('fingerprint_version')} ` +
        `FROM ${bindingTable(schemaName)} WHERE ${quoteIdentifier('id')} = 1`,
    );
    return rows[0] || null;
  } catch {
    throw new Error(
      `[ERP][CRYPTO] ${schemaName} schema 尚无加密密钥绑定表；请先完成 Prisma schema 同步，再启动应用或运行 seed。`,
    );
  }
}

function assertBindingMatches(binding: StoredBinding, expectedFingerprint: string, schemaName: string): void {
  if (binding.fingerprint_version !== 1 || typeof binding.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(binding.fingerprint)) {
    throw new Error(`[ERP][CRYPTO] ${schemaName} schema 的加密密钥绑定记录版本或格式无效；拒绝继续启动。`);
  }
  const actual = Buffer.from(binding.fingerprint, 'hex');
  const expected = Buffer.from(expectedFingerprint, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error(
      `[ERP][CRYPTO] ${schemaName} schema 已绑定到另一把字段加密密钥；应用/seed 已停止。请恢复原密钥，或按备份与专用重加密迁移流程恢复，禁止直接改写绑定记录。`,
    );
  }
}

/**
 * For a schema without a binding, verify that the candidate key can decrypt at
 * least one existing encrypted value before claiming the schema. An empty schema
 * has no ciphertext to verify and may safely receive its first binding.
 */
export async function verifyLegacyCiphertexts(
  client: BindingReader,
  schemaName: string,
  env: EncryptionKeyEnvironment = {
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
  },
): Promise<number> {
  assertSchemaName(schemaName);
  assertEncryptionKeyConfigured(env);

  const existingColumns = await client.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
    'SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1',
    schemaName,
  );
  const columnSet = new Set(existingColumns.map((column) => `${column.table_name}.${column.column_name}`));
  const models = ENCRYPTED_MODEL_STORAGE;
  const selects: string[] = [];

  for (const [modelName, fieldNames] of Object.entries(ENCRYPTED_MODEL_FIELDS)) {
    const model = models.find((candidate) => candidate.name === modelName);
    if (!model) continue;
    const tableName = model.dbName || model.name;
    const idField = model.fields.find((field) => field.name === 'id');
    if (!idField) continue;
    const idColumn = idField.dbName || idField.name;

    for (const fieldName of fieldNames) {
      const field = model.fields.find((candidate) => candidate.name === fieldName);
      if (!field) continue;
      const columnName = field.dbName || field.name;
      if (!columnSet.has(`${tableName}.${columnName}`)) continue;

      selects.push(
        `(SELECT ${quoteLiteral(modelName)}::text AS model, ${quoteLiteral(fieldName)}::text AS field, ` +
          `${quoteIdentifier(idColumn)}::text AS id, ${quoteIdentifier(columnName)}::text AS ciphertext ` +
          `FROM ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)} ` +
          `WHERE ${quoteIdentifier(columnName)}::text LIKE ${quoteLiteral(`${ENC_PREFIX}%`)} ` +
          `ORDER BY ${quoteIdentifier(idColumn)}::text LIMIT 16)`,
      );
    }
  }

  if (selects.length === 0) return 0;
  const probes = await client.$queryRawUnsafe<EncryptedProbe[]>(selects.join('\nUNION ALL\n'));
  if (probes.length === 0) return 0;

  let decryptableCount = 0;
  let firstFailure: EncryptedProbe | null = null;
  for (const probe of probes) {
    if (typeof probe.ciphertext !== 'string' || !probe.ciphertext.startsWith(ENC_PREFIX)) continue;
    try {
      decryptFieldWithEnvironment(probe.ciphertext, env);
      decryptableCount += 1;
    } catch {
      firstFailure ||= probe;
    }
  }

  if (decryptableCount === 0) {
    const location = firstFailure ? `${firstFailure.model}.${firstFailure.field} (id=${firstFailure.id})` : '现存加密字段';
    throw new Error(
      `[ERP][CRYPTO] 当前字段加密密钥无法验证 ${schemaName} schema 的现存密文 ${location}；` +
        '未创建绑定记录、未写入业务数据。请恢复原 DATA_ENCRYPTION_KEY/JWT_SECRET；若原密钥丢失，需从备份恢复或使用经审计的专用重加密迁移。',
    );
  }

  return probes.length;
}

/** App-only bootstrap. A keyless legacy schema is verified before the binding is atomically claimed. */
export async function ensureAppEncryptionKeyBinding(
  client: BindingClient,
  schemaName: string,
  env: EncryptionKeyEnvironment = {
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
  },
): Promise<EncryptionKeyBindingResult> {
  assertSchemaName(schemaName);
  assertEncryptionKeyConfigured(env);
  const expectedFingerprint = getEncryptionKeyFingerprint(env);
  const existing = await readBinding(client, schemaName);
  if (existing) {
    assertBindingMatches(existing, expectedFingerprint, schemaName);
    return { initialized: false, checkedCiphertextCount: 0, fingerprintVersion: 1 };
  }

  const checkedCiphertextCount = await verifyLegacyCiphertexts(client, schemaName, env);
  try {
    await client.$executeRawUnsafe(
      `INSERT INTO ${bindingTable(schemaName)} ` +
        `(${quoteIdentifier('id')}, ${quoteIdentifier('fingerprint')}, ${quoteIdentifier('fingerprint_version')}, ${quoteIdentifier('created_at')}) ` +
        'VALUES (1, $1, 1, NOW()) ON CONFLICT ("id") DO NOTHING',
      expectedFingerprint,
    );
  } catch {
    throw new Error(`[ERP][CRYPTO] 无法在 ${schemaName} schema 中建立密钥绑定；应用拒绝启动。`);
  }

  // Re-read after ON CONFLICT so concurrent app instances must agree on the same key.
  const established = await readBinding(client, schemaName);
  if (!established) throw new Error(`[ERP][CRYPTO] ${schemaName} schema 密钥绑定写入后未能读取；应用拒绝启动。`);
  assertBindingMatches(established, expectedFingerprint, schemaName);
  return { initialized: true, checkedCiphertextCount, fingerprintVersion: 1 };
}

/** Seed is read-only with respect to the binding: app startup must establish it first. */
export async function assertSeedEncryptionKeyBinding(
  client: BindingReader,
  schemaName: string,
  env: EncryptionKeyEnvironment = {
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
  },
): Promise<{ fingerprintVersion: 1 }> {
  assertSchemaName(schemaName);
  assertEncryptionKeyConfigured(env);
  const existing = await readBinding(client, schemaName);
  if (!existing) {
    throw new Error(
      `[ERP][SEED] ${schemaName} schema 尚未建立应用加密密钥绑定；请先启动完成 schema 同步的应用，再运行 seed。未创建绑定或写入业务数据。`,
    );
  }
  assertBindingMatches(existing, getEncryptionKeyFingerprint(env), schemaName);
  return { fingerprintVersion: 1 };
}
