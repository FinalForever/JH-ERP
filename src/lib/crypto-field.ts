import crypto from 'crypto';

export const ENC_PREFIX = 'enc:v1:';
export const DECRYPTION_ERROR_MARKER = '[JH-ERP 加密数据异常：密钥不匹配或密文损坏，无法解密]';
const DEVELOPMENT_FALLBACK_ENCRYPTION_KEY = 'dev-only-insecure-field-key';
export type EncryptionKeyEnvironment = {
  DATA_ENCRYPTION_KEY?: string;
  JWT_SECRET?: string;
};
let cachedKey: Buffer | null = null;
let cachedKeyMaterial: string | null = null;

function getProcessEncryptionKeyEnvironment(): EncryptionKeyEnvironment {
  return {
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
  };
}

function resolveRawEncryptionKey(env: EncryptionKeyEnvironment = getProcessEncryptionKeyEnvironment()): string {
  return (
    (env.DATA_ENCRYPTION_KEY || '').trim() ||
    (env.JWT_SECRET || '').trim() ||
    DEVELOPMENT_FALLBACK_ENCRYPTION_KEY
  );
}

export function assertEncryptionKeyConfigured(env: EncryptionKeyEnvironment = getProcessEncryptionKeyEnvironment()): void {
  const raw = resolveRawEncryptionKey(env);
  if (raw.length < 32 || raw === DEVELOPMENT_FALLBACK_ENCRYPTION_KEY) {
    throw new Error(
      '[ERP][CRYPTO] 需要有效的字段加密密钥：请配置 DATA_ENCRYPTION_KEY（至少 32 个字符）或 JWT_SECRET；拒绝使用开发回退密钥。',
    );
  }
}

/**
 * 只用于持久化数据库绑定：HMAC 的输入密钥是应用实际派生的 AES 密钥，
 * 输出带固定领域分隔标签的单向指纹；原始密钥与 AES 密钥都不会写入数据库。
 */
export function getEncryptionKeyFingerprint(env: EncryptionKeyEnvironment = getProcessEncryptionKeyEnvironment()): string {
  assertEncryptionKeyConfigured(env);
  const raw = resolveRawEncryptionKey(env);
  const aesKey = crypto.createHash('sha256').update(`jh-erp-aes256gcm-v1:${raw}`).digest();
  return crypto.createHmac('sha256', aesKey).update('jh-erp:encryption-key-binding:v1').digest('hex');
}

/**
 * Manual seed must not rely on the development fallback. An empty database has
 * no ciphertext sample to compare, so at minimum require the same configured
 * key source and length policy used by the application before any writes.
 */
export function assertSeedEncryptionKeyConfigured(env: EncryptionKeyEnvironment = getProcessEncryptionKeyEnvironment()): void {
  try {
    assertEncryptionKeyConfigured(env);
  } catch {
    throw new Error(
      '[ERP][SEED] 需要有效的字段加密密钥：请在应用与 seed 共用的环境中配置 DATA_ENCRYPTION_KEY（至少 32 个字符）或 JWT_SECRET；拒绝使用开发回退密钥。',
    );
  }
}

export function isDecryptionErrorValue(value: unknown): boolean {
  return typeof value === 'string' && value.includes(DECRYPTION_ERROR_MARKER);
}

/**
 * 派生 32 字节 AES-256 密钥（启动后缓存于内存，单次加解密仅约 5 微秒）
 * 强烈建议配置独立 DATA_ENCRYPTION_KEY；若未配置则从 JWT_SECRET 派生专用子密钥。
 */
function deriveEncryptionKey(raw: string): Buffer {
  return crypto.createHash('sha256').update(`jh-erp-aes256gcm-v1:${raw}`).digest();
}

function getEncryptionKey(): Buffer {
  if (process.env.NODE_ENV === 'production') {
    assertEncryptionKeyConfigured();
  }
  const raw = resolveRawEncryptionKey();
  if (cachedKey && cachedKeyMaterial === raw) return cachedKey;
  cachedKey = deriveEncryptionKey(raw);
  cachedKeyMaterial = raw;
  return cachedKey;
}

export function encryptField(plain: string | null | undefined): string | null | undefined {
  if (plain === null || plain === undefined || plain === '') return plain;
  if (isDecryptionErrorValue(plain)) {
    throw new Error('[ERP][CRYPTO] 拒绝写入解密错误标记；请先恢复原值或录入已核实的新值。');
  }
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * 严格 AES-256-GCM 解密（不兼容未加密明文）：
 * 仅合法的 enc:v1:<iv>:<tag>:<cipher> 且密钥/认证标签校验通过才返回明文；
 * 若数据库泄露给无 DATA_ENCRYPTION_KEY 的第三方，所有业务文本均无法解密读取。
 */
function decryptFieldUsingKey(value: string | null | undefined, key: Buffer): string | null | undefined {
  if (value === null || value === undefined || value === '') return value;
  if (!value.startsWith(ENC_PREFIX)) {
    throw new Error('检测到未加密的明文敏感字段（当前已启用全库严格加密模式，请清空旧库并重新导入数据）');
  }

  const parts = value.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('密文格式损坏，无法解密');
  }
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  // v2.2.14：严格校验 AES-256-GCM 12 字节 IV 与 16 字节认证标签，拒绝截断 tag
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('密文格式损坏，无法解密');
  }
  const ciphertext = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function decryptField(value: string | null | undefined): string | null | undefined {
  return decryptFieldUsingKey(value, getEncryptionKey());
}

/** Verify a legacy ciphertext with the candidate application key, without changing process environment. */
export function decryptFieldWithEnvironment(
  value: string | null | undefined,
  env: EncryptionKeyEnvironment,
): string | null | undefined {
  assertEncryptionKeyConfigured(env);
  return decryptFieldUsingKey(value, deriveEncryptionKey(resolveRawEncryptionKey(env)));
}

/**
 * 全业务表核心敏感/业务文本字段加密清单（覆盖 17 张核心业务表）
 * 数据库中存储的客户/供应商/商品/订单/流水/店铺/员工/审计文本全部为 AES-256-GCM 密文。
 */
export const ENCRYPTED_MODEL_FIELDS: Record<string, string[]> = {
  RoleDefinition: ['description'],
  User: ['name', 'phone', 'email', 'totpSecret', 'roleLabel'],
  SystemSetting: [
    'orgEmail',
    'shopName',
    'shopAddress',
    'shopPhone',
    'defaultCustomerName',
    'defaultWholesaleCustomerName',
    'defaultPaymentTerms',
    'notificationTelegramToken',
    'notificationTelegramChatId',
    'notificationWebhookUrl',
    'notificationSmtpHost',
    'notificationSmtpUsername',
    'notificationSmtpPassword',
    'notificationEmailFrom',
    'notificationEmailTo',
  ],
  Product: [
    'name',
    'pinyin',
    'skuCode',
    'category',
    'supplierName',
    'brand',
    'weight',
    'origin',
    'taxCode',
    'remark',
    'spec',
  ],
  ProductVariant: ['specName', 'skuCode', 'barcode'],
  Customer: ['name', 'pinyin', 'category', 'phone', 'contact', 'address', 'paymentTerms', 'remark'],
  Supplier: ['name', 'pinyin', 'category', 'phone', 'contact', 'address', 'remark'],
  SalesOrder: [
    'customerName',
    'salespersonName',
    'creatorName',
    'deliveryCompany',
    'trackingNo',
    'deliveryAddress',
    'receiverName',
    'receiverPhone',
    'remark',
  ],
  SalesOrderItem: ['productName', 'spec', 'skuCode', 'barcode', 'remark'],
  PurchaseOrder: ['supplierName', 'creatorName', 'remark'],
  PurchaseOrderItem: ['productName', 'spec', 'skuCode', 'remark'],
  InventoryLog: ['operatorName', 'remark'],
  StocktakeOrder: ['operatorName', 'remark'],
  StocktakeItem: ['productName', 'remark'],
  FundFlow: ['salespersonName', 'operatorName', 'category', 'remark'],
  AuditLog: ['username', 'ipAddress', 'summary'],
  Tenant: ['shopName'],
  PlatformAdmin: ['name', 'totpSecret'],
  PlatformSetting: [
    'notificationTelegramToken',
    'notificationTelegramChatId',
    'notificationWebhookUrl',
    'notificationSmtpHost',
    'notificationSmtpUsername',
    'notificationSmtpPassword',
    'notificationEmailFrom',
    'notificationEmailTo',
  ],
  DeviceSession: ['deviceName', 'userAgent', 'ipAddress'],
  // v2.1.90：采购退货与客户期初欠款此前整表明文，含往来方可见的备注、经办人与 IP
  PurchaseReturn: ['remark', 'operatorName', 'ipAddress'],
  PurchaseReturnItem: ['productName', 'spec'],
  CustomerOpeningDebt: ['operatorName', 'remark'],
};

/**
 * 关联子表映射（用于嵌套写入 items.create / variants.create 时自动递归加密，以及查询拦截时识别关联模型）
 */
export const RELATION_MODEL_MAP: Record<string, Record<string, string>> = {
  RoleDefinition: { users: 'User' },
  User: { customRole: 'RoleDefinition', auditLogs: 'AuditLog', deviceSessions: 'DeviceSession' },
  AuditLog: { user: 'User' },
  DeviceSession: { user: 'User' },
  Product: {
    variants: 'ProductVariant',
    customerPrices: 'CustomerPrice',
    salesItems: 'SalesOrderItem',
    purchaseItems: 'PurchaseOrderItem',
    inventoryLogs: 'InventoryLog',
    stocktakeItems: 'StocktakeItem',
  },
  ProductVariant: { product: 'Product' },
  Customer: {
    salesOrders: 'SalesOrder',
    customerPrices: 'CustomerPrice',
    fundFlows: 'FundFlow',
    openingDebt: 'CustomerOpeningDebt',
  },
  CustomerPrice: { customer: 'Customer', product: 'Product' },
  CustomerOpeningDebt: { customer: 'Customer' },
  Supplier: { purchaseOrders: 'PurchaseOrder', fundFlows: 'FundFlow', purchaseReturns: 'PurchaseReturn' },
  FundAccount: {
    salesOrders: 'SalesOrder',
    purchaseOrders: 'PurchaseOrder',
    fundFlows: 'FundFlow',
    purchaseReturns: 'PurchaseReturn',
  },
  SalesOrder: {
    customer: 'Customer',
    account: 'FundAccount',
    items: 'SalesOrderItem',
    allocations: 'PaymentAllocation',
    fundFlows: 'FundFlow',
  },
  SalesOrderItem: { order: 'SalesOrder', product: 'Product' },
  PurchaseOrder: {
    supplier: 'Supplier',
    account: 'FundAccount',
    items: 'PurchaseOrderItem',
    allocations: 'PaymentAllocation',
    fundFlows: 'FundFlow',
    purchaseReturns: 'PurchaseReturn',
    debtReturnAllocations: 'PurchaseReturnDebtAllocation',
  },
  PurchaseOrderItem: { order: 'PurchaseOrder', product: 'Product', returnItems: 'PurchaseReturnItem' },
  InventoryLog: { product: 'Product' },
  StocktakeOrder: { items: 'StocktakeItem' },
  StocktakeItem: { order: 'StocktakeOrder', product: 'Product' },
  FundFlow: {
    account: 'FundAccount',
    customer: 'Customer',
    supplier: 'Supplier',
    salesOrder: 'SalesOrder',
    purchaseOrder: 'PurchaseOrder',
    purchaseReturn: 'PurchaseReturn',
    allocations: 'PaymentAllocation',
  },
  PaymentAllocation: { fundFlow: 'FundFlow', salesOrder: 'SalesOrder', purchaseOrder: 'PurchaseOrder' },
  PlatformAdmin: { sessions: 'PlatformAdminSession' },
  PlatformAdminSession: { platformAdmin: 'PlatformAdmin' },
  PurchaseReturn: {
    sourcePurchaseOrder: 'PurchaseOrder',
    supplier: 'Supplier',
    account: 'FundAccount',
    refundFlow: 'FundFlow',
    items: 'PurchaseReturnItem',
    allocations: 'PurchaseReturnDebtAllocation',
  },
  PurchaseReturnItem: { return: 'PurchaseReturn', sourceItem: 'PurchaseOrderItem' },
  PurchaseReturnDebtAllocation: { return: 'PurchaseReturn', purchaseOrder: 'PurchaseOrder' },
};

export function isEncryptedField(model: string, field: string): boolean {
  const list = ENCRYPTED_MODEL_FIELDS[model];
  return Boolean(list && list.includes(field));
}

/**
 * v2.2.33：与 prisma/schema.prisma 中加密列上的 @default(...) 保持一致。
 * 创建记录未显式传入这些字段时，写入中间件先补齐默认值再统一 AES-256-GCM 加密，
 * 避免 PostgreSQL 落库明文默认值（零迁移兼容）。
 */
export const ENCRYPTED_CREATE_DEFAULTS: Record<string, Record<string, string>> = {
  Customer: { category: '未分类' },
  Supplier: { category: '未分类' },
  SystemSetting: {
    shopName: '嘉恒进销存',
    defaultCustomerName: '零售客户',
    defaultWholesaleCustomerName: '批发客户',
    defaultPaymentTerms: '月结30天',
  },
  PlatformAdmin: { name: '超级管理员' },
};

export interface EncryptWriteOptions {
  applyCreateDefaults?: boolean;
}

/**
 * 递归克隆写入载荷中的纯对象与数组，保留 Date / Buffer / Prisma.Decimal 等实例不变。
 * 防止 Prisma 写入扩展原地改写调用方对象（例如事务重试循环复用同一 data 时触发二次加密），
 * 同时保持 encryptField 严格无条件加密（不恢复 enc:v1: 短路，防止密文解密预言机）。
 */
export function cloneWriteDataForEncryption<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneWriteDataForEncryption(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  if ('d' in (value as Record<string, unknown>) && 'e' in (value as Record<string, unknown>) && 's' in (value as Record<string, unknown>)) {
    return value;
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    cloned[key] = cloneWriteDataForEncryption((value as Record<string, unknown>)[key]);
  }
  return cloned as T;
}

export function encryptWriteData(model: string, data: unknown, options?: EncryptWriteOptions): void {
  if (!data || typeof data !== 'object') return;

  if (Array.isArray(data)) {
    for (const row of data) encryptWriteData(model, row, options);
    return;
  }

  const obj = data as Record<string, unknown>;
  if (options?.applyCreateDefaults) {
    const defaults = ENCRYPTED_CREATE_DEFAULTS[model];
    if (defaults) {
      for (const [field, defaultVal] of Object.entries(defaults)) {
        if (obj[field] === undefined) {
          obj[field] = defaultVal;
        }
      }
    }
  }
  const fields = ENCRYPTED_MODEL_FIELDS[model] || [];

  for (const field of fields) {
    const val = obj[field];
    if (typeof val === 'string' && val.length > 0) {
      obj[field] = encryptField(val);
    } else if (val && typeof val === 'object' && 'set' in (val as Record<string, unknown>)) {
      const setObj = val as { set?: unknown };
      if (typeof setObj.set === 'string' && setObj.set.length > 0) {
        setObj.set = encryptField(setObj.set);
      }
    }
  }

  // 递归加密嵌套关联写入（如 salesOrder.create({ data: { items: { create: [...] } } })）
  const relMap = RELATION_MODEL_MAP[model];
  if (relMap) {
    for (const [relKey, targetModel] of Object.entries(relMap)) {
      const relVal = obj[relKey];
      if (!relVal || typeof relVal !== 'object') continue;
      const rObj = relVal as Record<string, unknown>;
      if (rObj.create) encryptWriteData(targetModel, rObj.create, { applyCreateDefaults: true });
      if (rObj.createMany && typeof rObj.createMany === 'object') {
        const cm = rObj.createMany as Record<string, unknown>;
        if (cm.data) encryptWriteData(targetModel, cm.data, { applyCreateDefaults: true });
      }
      const encryptNestedUpdate = (entry: unknown) => {
        if (Array.isArray(entry)) {
          for (const item of entry) encryptNestedUpdate(item);
          return;
        }
        if (!entry || typeof entry !== 'object') return;
        const itemObj = entry as Record<string, unknown>;
        if (itemObj.data && typeof itemObj.data === 'object') {
          encryptWriteData(targetModel, itemObj.data);
        } else {
          encryptWriteData(targetModel, itemObj);
        }
      };
      if (rObj.update) encryptNestedUpdate(rObj.update);
      if (rObj.updateMany) encryptNestedUpdate(rObj.updateMany);
      if (rObj.upsert) {
        const upserts = Array.isArray(rObj.upsert) ? rObj.upsert : [rObj.upsert];
        for (const item of upserts) {
          if (!item || typeof item !== 'object') continue;
          const up = item as Record<string, unknown>;
          if (up.create) encryptWriteData(targetModel, up.create, { applyCreateDefaults: true });
          if (up.update) encryptWriteData(targetModel, up.update);
        }
      }
      if (rObj.connectOrCreate) {
        const items = Array.isArray(rObj.connectOrCreate) ? rObj.connectOrCreate : [rObj.connectOrCreate];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const cc = item as Record<string, unknown>;
          if (cc.create) encryptWriteData(targetModel, cc.create, { applyCreateDefaults: true });
        }
      }
    }
  }
}

/**
 * 递归还原返回对象中的 enc:v1: 密文字段（自动覆盖所有 include 嵌套关联对象）；
 * 单字段损坏时返回显式错误标记，底层 decryptField 仍保持严格抛错。
 */
export interface DecryptResultContext {
  model?: string;
  field?: string;
  recordId?: string | number;
}

type DecryptFieldLocation = DecryptResultContext;

// 同一「模型+字段+记录」的降级告警在进程内只打一次，避免列表页批量损坏时刷屏。
const decryptionDegradedWarned = new Set<string>();
const DECRYPTION_DEGRADED_WARN_CAP = 500;

function warnDecryptionDegraded(location: DecryptFieldLocation | undefined, err: unknown): void {
  const dedupeKey = `${location?.model ?? ''}|${location?.field ?? ''}|${location?.recordId ?? ''}`;
  if (decryptionDegradedWarned.has(dedupeKey)) return;
  if (decryptionDegradedWarned.size >= DECRYPTION_DEGRADED_WARN_CAP) decryptionDegradedWarned.clear();
  decryptionDegradedWarned.add(dedupeKey);
  // 只记录失败类别，严禁把明文或密文写入日志。
  const message = err instanceof Error ? err.message : String(err);
  const reason = /authenticate|GCM|auth/i.test(message) ? 'gcm-auth-failed' : 'decrypt-failed';
  console.warn(
    '[ERP][CRYPTO] 字段解密失败，已降级为异常标记：' +
      JSON.stringify({
        model: location?.model ?? null,
        field: location?.field ?? null,
        recordId: location?.recordId ?? null,
        reason,
      }),
  );
}

export function decryptResultDeep<T>(value: T, context?: DecryptResultContext): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return (value.startsWith(ENC_PREFIX) ? decryptResultField(value, context) : value) as unknown as T;
  }
  if (typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = decryptResultDeep(value[i], context);
    }
    return value;
  }

  // 跳过 Prisma Decimal 实例（保留原样，不破坏数值方法）
  if ('d' in (value as Record<string, unknown>) && 'e' in (value as Record<string, unknown>) && 's' in (value as Record<string, unknown>)) {
    return value;
  }

  const obj = value as Record<string, unknown>;
  const recordId = typeof obj.id === 'string' || typeof obj.id === 'number' ? obj.id : undefined;
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (typeof v === 'string') {
      if (v.startsWith(ENC_PREFIX)) {
        obj[key] = decryptResultField(v, { ...context, field: key, recordId });
      }
    } else if (v && typeof v === 'object') {
      obj[key] = decryptResultDeep(v, context);
    }
  }
  return value;
}

/**
 * Read-result recovery is deliberately field-scoped and visibly marked.
 * Strict callers must continue using decryptField directly so corrupted data
 * cannot be mistaken for a valid value in business calculations.
 */
function decryptResultField(value: string, location?: DecryptFieldLocation): string {
  try {
    return decryptField(value) as string;
  } catch (err) {
    warnDecryptionDegraded(location, err);
    return DECRYPTION_ERROR_MARKER;
  }
}

/**
 * 检测 Prisma where 条件是否命中了任意加密字段（含 OR / AND / 嵌套关联字段）
 */
function unwrapRelationWhere(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const relationOperators = ['some', 'every', 'none', 'is', 'isNot'];
  const nestedConditions = relationOperators
    .filter((key) => Object.prototype.hasOwnProperty.call(obj, key))
    .map((key) => obj[key]);
  if (nestedConditions.length === 1) return nestedConditions[0];
  if (nestedConditions.length > 1) return { AND: nestedConditions };
  return value;
}

export function hasEncryptedWhereFilter(model: string, where: unknown): boolean {
  if (!where || typeof where !== 'object') return false;
  const w = where as Record<string, unknown>;
  const relMap = RELATION_MODEL_MAP[model] || {};

  for (const [key, val] of Object.entries(w)) {
    if (val === undefined || val === null) continue;
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      const arr = Array.isArray(val) ? val : [val];
      if (arr.some((sub) => hasEncryptedWhereFilter(model, sub))) return true;
    } else if (isEncryptedField(model, key)) {
      return true;
    } else if (relMap[key] && typeof val === 'object' && val !== null) {
      if (hasEncryptedWhereFilter(relMap[key], unwrapRelationWhere(val))) return true;
    }
  }
  return false;
}

/**
 * 剔除 where 中涉及加密字段的条件，保留其余可在 PostgreSQL 层高效下推的条件（如日期、状态、外键、isActive 等）
 */
export function stripEncryptedWhere(model: string, where: unknown): Record<string, unknown> | undefined {
  if (!where || typeof where !== 'object') return undefined;
  const w = where as Record<string, unknown>;
  const relMap = RELATION_MODEL_MAP[model] || {};
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(w)) {
    if (val === undefined) continue;
    if (key === 'OR') {
      // 如果 OR 任一分支包含加密字段，则整组 OR 需交由应用层解密后评估（避免 SQL 层漏掉命中项）
      const arr = Array.isArray(val) ? val : [val];
      if (!arr.some((sub) => hasEncryptedWhereFilter(model, sub))) {
        out.OR = val;
      }
    } else if (key === 'AND') {
      const arr = Array.isArray(val) ? val : [val];
      const kept = arr
        .map((sub) => stripEncryptedWhere(model, sub))
        .filter((x): x is Record<string, unknown> => Boolean(x && Object.keys(x).length > 0));
      if (kept.length > 0) out.AND = kept;
    } else if (key === 'NOT') {
      const arr = Array.isArray(val) ? val : [val];
      if (!arr.some((sub) => hasEncryptedWhereFilter(model, sub))) {
        out.NOT = val;
      }
    } else if (isEncryptedField(model, key)) {
      continue;
    } else if (relMap[key] && typeof val === 'object' && val !== null) {
      if (!hasEncryptedWhereFilter(relMap[key], unwrapRelationWhere(val))) {
        out[key] = val;
      }
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * 收集 where 中引用的关联关系名，确保在应用层评估过滤条件前这些关联已随主记录一并查出
 */
export function collectWhereRelations(model: string, where: unknown, acc = new Set<string>()): Set<string> {
  if (!where || typeof where !== 'object') return acc;
  const w = where as Record<string, unknown>;
  const relMap = RELATION_MODEL_MAP[model] || {};
  for (const [key, val] of Object.entries(w)) {
    if (!val || typeof val !== 'object') continue;
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      const arr = Array.isArray(val) ? val : [val];
      arr.forEach((sub) => collectWhereRelations(model, sub, acc));
    } else if (relMap[key]) {
      if (hasEncryptedWhereFilter(relMap[key], unwrapRelationWhere(val))) acc.add(key);
    }
  }
  return acc;
}

function collectWhereSelectInto(
  model: string,
  where: unknown,
  select: Record<string, unknown>
): void {
  if (!where || typeof where !== 'object') return;
  const w = where as Record<string, unknown>;
  const relMap = RELATION_MODEL_MAP[model] || {};

  for (const [key, val] of Object.entries(w)) {
    // v2.2.14：保留 val === null（如 OR/NOT 中的 { field: null }），避免该列未查出导致解密过滤误判
    if (val === undefined) continue;
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      const arr = Array.isArray(val) ? val : [val];
      arr.forEach((sub) => collectWhereSelectInto(model, sub, select));
    } else if (relMap[key] && (val === null || typeof val === 'object')) {
      const current = select[key] as { select?: Record<string, unknown> } | undefined;
      const nestedSelect = current?.select || { id: true };
      select[key] = { select: nestedSelect };
      collectWhereSelectInto(relMap[key], unwrapRelationWhere(val), nestedSelect);
    } else {
      select[key] = true;
    }
  }
}

/**
 * 为应用层解密过滤构造最小 Prisma select；只读取 where 涉及的标量和关联字段。
 */
export function collectWhereSelect(model: string, where: unknown): Record<string, unknown> {
  const select: Record<string, unknown> = { id: true };
  collectWhereSelectInto(model, where, select);
  return select;
}

function comparableNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isNaN(value) ? null : value;
  if (typeof value === 'bigint') return Number(value);
  if (value && typeof value === 'object' && 'toNumber' in value && typeof value.toNumber === 'function') {
    const number = value.toNumber();
    return typeof number === 'number' && !Number.isNaN(number) ? number : null;
  }
  return null;
}

function toDateTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function scalarEquals(actual: unknown, expected: unknown, insensitive = false): boolean {
  if (actual === expected) return true;
  if (actual === null || actual === undefined || expected === null || expected === undefined) return false;
  if (actual instanceof Date || expected instanceof Date) {
    const a = toDateTimestamp(actual);
    const b = toDateTimestamp(expected);
    return a !== null && b !== null && a === b;
  }
  const actualNumber = comparableNumber(actual);
  const expectedNumber = comparableNumber(expected);
  if (actualNumber !== null && expectedNumber !== null) return actualNumber === expectedNumber;
  if (typeof actual === 'string' && typeof expected === 'string') {
    return insensitive ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  }
  return false;
}

export function compareScalars(actual: unknown, expected: unknown, insensitive = false): number | null {
  if (actual === null || actual === undefined || expected === null || expected === undefined) return null;
  if (actual instanceof Date || expected instanceof Date) {
    const a = toDateTimestamp(actual);
    const b = toDateTimestamp(expected);
    if (a === null || b === null) return null;
    return a - b;
  }
  const actualNumber = comparableNumber(actual);
  const expectedNumber = comparableNumber(expected);
  if (actualNumber !== null && expectedNumber !== null) return actualNumber - expectedNumber;
  if (typeof actual === 'string' && typeof expected === 'string') {
    const a = insensitive ? actual.toLowerCase() : actual;
    const b = insensitive ? expected.toLowerCase() : expected;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return null;
}

type TriBool = true | false | null;

function andTri(a: TriBool, b: TriBool): TriBool {
  if (a === false || b === false) return false;
  if (a === null || b === null) return null;
  return true;
}

function orTri(a: TriBool, b: TriBool): TriBool {
  if (a === true || b === true) return true;
  if (a === null || b === null) return null;
  return false;
}

function notTri(v: TriBool): TriBool {
  return v === null ? null : !v;
}

function matchScalarCondition(actual: unknown, cond: unknown, inheritedInsensitive = false): TriBool {
  if (isDecryptionErrorValue(actual)) return null;
  const isActualNull = actual === null || actual === undefined;
  if (cond === undefined) return true;
  if (cond === null || typeof cond !== 'object' || cond instanceof Date || Array.isArray(cond)) {
    if (cond === null) return isActualNull;
    if (isActualNull) return null;
    return scalarEquals(actual, cond, inheritedInsensitive);
  }

  const c = cond as Record<string, unknown>;
  const insensitive = c.mode === 'insensitive' || inheritedInsensitive;
  const operators = ['equals', 'in', 'notIn', 'not', 'gt', 'gte', 'lt', 'lte', 'contains', 'startsWith', 'endsWith'];
  if (!operators.some((operator) => Object.prototype.hasOwnProperty.call(c, operator))) {
    if (isActualNull) return null;
    return scalarEquals(actual, cond, insensitive);
  }

  let result: TriBool = true;
  if (Object.prototype.hasOwnProperty.call(c, 'equals') && c.equals !== undefined) {
    const eq: TriBool =
      c.equals === null
        ? isActualNull
        : isActualNull
          ? null
          : scalarEquals(actual, c.equals, insensitive);
    result = andTri(result, eq);
  }
  if (Array.isArray(c.in)) {
    const inRes: TriBool =
      c.in.length === 0
        ? false
        : isActualNull
          ? null
          : c.in.some((candidate) => scalarEquals(actual, candidate, insensitive));
    result = andTri(result, inRes);
  }
  if (Array.isArray(c.notIn)) {
    const notInRes: TriBool =
      c.notIn.length === 0
        ? true
        : isActualNull
          ? null
          : !c.notIn.some((candidate) => scalarEquals(actual, candidate, insensitive));
    result = andTri(result, notInRes);
  }
  if (Object.prototype.hasOwnProperty.call(c, 'not') && c.not !== undefined) {
    result = andTri(result, notTri(matchScalarCondition(actual, c.not, insensitive)));
  }

  for (const operator of ['gt', 'gte', 'lt', 'lte'] as const) {
    if (!Object.prototype.hasOwnProperty.call(c, operator) || c[operator] === undefined) continue;
    if (isActualNull) {
      result = andTri(result, null);
      continue;
    }
    const comparison = compareScalars(actual, c[operator], insensitive);
    if (comparison === null) {
      result = andTri(result, false);
    } else {
      const ok =
        operator === 'gt'
          ? comparison > 0
          : operator === 'gte'
            ? comparison >= 0
            : operator === 'lt'
              ? comparison < 0
              : comparison <= 0;
      result = andTri(result, ok);
    }
  }

  if (typeof c.contains === 'string') {
    if (isActualNull) {
      result = andTri(result, null);
    } else {
      const value = String(actual);
      const target = insensitive ? c.contains.toLowerCase() : c.contains;
      result = andTri(result, (insensitive ? value.toLowerCase() : value).includes(target));
    }
  }
  if (typeof c.startsWith === 'string') {
    if (isActualNull) {
      result = andTri(result, null);
    } else {
      const value = String(actual);
      const target = insensitive ? c.startsWith.toLowerCase() : c.startsWith;
      result = andTri(result, (insensitive ? value.toLowerCase() : value).startsWith(target));
    }
  }
  if (typeof c.endsWith === 'string') {
    if (isActualNull) {
      result = andTri(result, null);
    } else {
      const value = String(actual);
      const target = insensitive ? c.endsWith.toLowerCase() : c.endsWith;
      result = andTri(result, (insensitive ? value.toLowerCase() : value).endsWith(target));
    }
  }
  return result;
}

function evalWhere(model: string, row: Record<string, unknown>, where: unknown): TriBool {
  if (!where || typeof where !== 'object') return true;
  const w = where as Record<string, unknown>;
  const relMap = RELATION_MODEL_MAP[model] || {};
  let result: TriBool = true;

  for (const [key, val] of Object.entries(w)) {
    if (val === undefined) continue;
    if (key === 'OR') {
      const arr = Array.isArray(val) ? val : [val];
      const orRes = arr.reduce<TriBool>((acc, sub) => orTri(acc, evalWhere(model, row, sub)), false);
      result = andTri(result, orRes);
    } else if (key === 'AND') {
      const arr = Array.isArray(val) ? val : [val];
      const andRes = arr.reduce<TriBool>((acc, sub) => andTri(acc, evalWhere(model, row, sub)), true);
      result = andTri(result, andRes);
    } else if (key === 'NOT') {
      const arr = Array.isArray(val) ? val : [val];
      const notRes = arr.reduce<TriBool>((acc, sub) => andTri(acc, notTri(evalWhere(model, row, sub))), true);
      result = andTri(result, notRes);
    } else if (relMap[key] && typeof val === 'object' && val !== null) {
      const target = relMap[key];
      const relCond = val as Record<string, unknown>;
      const relData = row[key];
      let relMatch = true;
      if (Object.prototype.hasOwnProperty.call(relCond, 'some')) {
        if (!Array.isArray(relData) || !relData.some((item) => matchesDecryptedWhere(target, item as Record<string, unknown>, relCond.some))) relMatch = false;
      }
      if (relMatch && Object.prototype.hasOwnProperty.call(relCond, 'every')) {
        if (!Array.isArray(relData) || !relData.every((item) => matchesDecryptedWhere(target, item as Record<string, unknown>, relCond.every))) relMatch = false;
      }
      if (relMatch && Object.prototype.hasOwnProperty.call(relCond, 'none')) {
        if (!Array.isArray(relData) || relData.some((item) => matchesDecryptedWhere(target, item as Record<string, unknown>, relCond.none))) relMatch = false;
      }
      if (relMatch && Object.prototype.hasOwnProperty.call(relCond, 'is')) {
        if (relCond.is === null) {
          if (relData !== null && relData !== undefined) relMatch = false;
        } else if (!relData || typeof relData !== 'object' || !matchesDecryptedWhere(target, relData as Record<string, unknown>, relCond.is)) {
          relMatch = false;
        }
      }
      if (relMatch && Object.prototype.hasOwnProperty.call(relCond, 'isNot')) {
        if (relCond.isNot === null) {
          if (relData === null || relData === undefined) relMatch = false;
        } else if (relData && typeof relData === 'object' && matchesDecryptedWhere(target, relData as Record<string, unknown>, relCond.isNot)) {
          relMatch = false;
        }
      }
      const relationOperators = ['some', 'every', 'none', 'is', 'isNot'];
      if (relMatch && !relationOperators.some((operator) => Object.prototype.hasOwnProperty.call(relCond, operator))) {
        if (!relData || typeof relData !== 'object' || !matchesDecryptedWhere(target, relData as Record<string, unknown>, relCond)) relMatch = false;
      }
      result = andTri(result, relMatch);
    } else {
      result = andTri(result, matchScalarCondition(row[key], val));
    }
    if (result === false) return false;
  }
  return result;
}

/**
 * 在解密后的对象上执行完整的 Prisma where 过滤匹配
 */
export function matchesDecryptedWhere(model: string, row: Record<string, unknown>, where: unknown): boolean {
  return evalWhere(model, row, where) === true;
}

/** v1.52：从字段加密主密钥按用途派生独立子密钥（例如账套备份文件加密），与字段密文互不复用 */
export function deriveSubKey(info: string, env: EncryptionKeyEnvironment = getProcessEncryptionKeyEnvironment()): Buffer {
  if (process.env.NODE_ENV === 'production') {
    assertEncryptionKeyConfigured(env);
  }
  const raw = resolveRawEncryptionKey(env);
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(raw, 'utf8'), Buffer.from('jh-erp-subkey-v1', 'utf8'), Buffer.from(info, 'utf8'), 32));
}
