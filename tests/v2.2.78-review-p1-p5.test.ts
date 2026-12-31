// v2.2.78 复审 P1–P5 回归：抹零流水备份恢复、超管初始化状态持久化、快速查价嵌套进货价屏蔽、上传配额单次扫描、初始化令牌强度校验
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKUP_DATA_COLLECTIONS, validateFullBackupPayload } from '../src/lib/backup-restore';
import { maskQuickPricePurchasePricesDeep } from '../src/lib/quick-price-mask';
import {
  UploadQuotaExceededError,
  assertTenantUploadQuota,
  getTenantUploadQuotaBytes,
  saveValidatedUploadBatch,
} from '../src/lib/upload';
import {
  clearSetupState,
  resetSetupStateForTests,
  setupTokenEnvProblem,
  setupTokenSource,
  verifySetupToken,
} from '../src/lib/superadmin-setup-token';

const read = (p: string) => readFileSync(p, 'utf8');

function validBackupPayload() {
  const data: Record<string, unknown> = Object.fromEntries(BACKUP_DATA_COLLECTIONS.map((key) => [key, []]));
  data.systemSettings = [{ id: 1, orgAccount: 'tenant-a' }];
  return {
    meta: { app: '嘉恒进销存', exportedAt: '2026-12-30T00:00:00.000Z', exportedBy: 'admin' },
    data,
  };
}

function fundFlowRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'flow-1',
    flowNo: 'R-20261230-001',
    flowType: 'CUSTOMER_RECEIPT',
    status: 'COMPLETED',
    direction: 'IN',
    amount: 0,
    discountAmount: 12.5,
    prepayDeduct: 0,
    bizDate: '2026-12-30T00:00:00.000Z',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

test('P1 备份恢复：全额抹零流水 amount=0/discountAmount>0 放行，三项全 0 拒绝', () => {
  const withFlow = (overrides: Record<string, unknown> = {}) => {
    const payload = validBackupPayload();
    (payload.data as Record<string, unknown[]>).fundFlows = [fundFlowRow(overrides)];
    return payload;
  };

  assert.equal(validateFullBackupPayload(withFlow()).ok, true, '合法抹零流水必须通过');
  assert.equal(validateFullBackupPayload(withFlow({ amount: 0, discountAmount: 0, prepayDeduct: 30 })).ok, true, '预收抵扣流水必须通过');
  assert.equal(validateFullBackupPayload(withFlow({ amount: '20.00', discountAmount: 0, prepayDeduct: 0 })).ok, true, '普通收款流水必须通过');

  const allZero = validateFullBackupPayload(withFlow({ amount: 0, discountAmount: 0, prepayDeduct: 0 }));
  assert.equal(allZero.ok, false, '三项全 0 的伪造流水必须拒绝');
  if (!allZero.ok) assert.match(allZero.error, /amount \+ discountAmount \+ prepayDeduct 必须大于 0/);

  const missingAmount = validBackupPayload();
  const row = fundFlowRow({ amount: 0, discountAmount: 0, prepayDeduct: 0 });
  delete (row as Record<string, unknown>).amount;
  (missingAmount.data as Record<string, unknown[]>).fundFlows = [row];
  assert.equal(validateFullBackupPayload(missingAmount).ok, false, '缺省 amount 视为 0 并联合拒绝');

  for (const bad of [{ amount: -1 }, { amount: 0, discountAmount: -0.01 }]) {
    assert.equal(validateFullBackupPayload(withFlow(bad)).ok, false, `负值必须拒绝: ${JSON.stringify(bad)}`);
  }
  const source = read('src/lib/backup-restore.ts');
  assert.doesNotMatch(source, /checkDecimalField\(row, 'amount', w, \{ min: 0, exclusiveMin: true \}\)/);
});

test('P2 超管初始化状态：令牌摘要与加密待绑定 TOTP 落库 public.platform_settings，初始化事务内清空', () => {
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /model PlatformSetting \{[\s\S]*superadminSetupState\s+String\?\s+@map\("superadmin_setup_state"\)/);
  assert.match(read('.env.example'), /SUPERADMIN_SETUP_TOKEN=/);
  const moduleSource = read('src/lib/superadmin-setup-token.ts');
  assert.match(moduleSource, /encryptField/);
  assert.match(moduleSource, /decryptField/);
  assert.match(moduleSource, /platformSetting\.upsert|platformSetting\.update/);
  assert.match(moduleSource, /superadminSetupState/);
  assert.match(moduleSource, /pg_advisory_xact_lock/);
  assert.match(moduleSource, /export async function ensureSetupTokenState/);
  assert.match(moduleSource, /export async function persistSetupState/);
  assert.match(moduleSource, /hashSetupToken/);
  const route = read('src/app/api/superadmin/setup/route.ts');
  assert.match(route, /persistSetupState\(\)/);
  assert.match(route, /superadminSetupState: null/);
  assert.match(route, /await ensureSetupTokenLogged\(\)/);
});

test('P3 快速查价屏蔽：开关关闭时顶层与任意嵌套层都不含非空 purchasePrice，其他价格保留', () => {
  const product = {
    id: 'p1',
    name: '测试商品',
    purchasePrice: 12.5,
    retailPrice: 20,
    wholesalePrice: 18,
    multiUnits: [
      { unit: '箱', rate: 12, purchasePrice: 120, retailPrice: 200, wholesalePrice: 180 },
      { unit: '包', rate: 1, purchasePrice: 10, retailPrice: 20 },
    ],
    variants: [
      {
        id: 'v1',
        specName: '红色',
        purchasePrice: 11,
        retailPrice: 19,
        subPrices: [
          { unit: '箱', rate: 10, purchasePrice: 100, retailPrice: 180 },
          { unit: '包', rate: 1, purchasePrice: 9, retailPrice: 19, wholesalePrice: 17 },
        ],
      },
    ],
    customAttrs: { color: 'red', nested: { purchasePrice: 99 } },
  };
  const masked = maskQuickPricePurchasePricesDeep(product);
  assert.equal(masked.purchasePrice, null);
  assert.equal(masked.multiUnits[0].purchasePrice, null);
  assert.equal(masked.multiUnits[1].purchasePrice, null);
  assert.equal(masked.variants[0].purchasePrice, null);
  assert.equal(masked.variants[0].subPrices![0].purchasePrice, null);
  assert.equal(masked.variants[0].subPrices![1].purchasePrice, null);
  assert.equal(masked.customAttrs.nested.purchasePrice, null);
  // 非进货价字段不受影响，且不修改原对象
  assert.equal(masked.retailPrice, 20);
  assert.equal(masked.multiUnits[0].retailPrice, 200);
  assert.equal(masked.variants[0].subPrices![0].retailPrice, 180);
  assert.equal(masked.customAttrs.color, 'red');
  assert.equal(product.purchasePrice, 12.5);
  assert.equal(product.variants[0].subPrices![0].purchasePrice, 100);
  // 递归扫描：响应体中任意层都不含非空 purchasePrice
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'purchasePrice') assert.equal(child, null, '任何嵌套层都不得保留非空 purchasePrice');
        walk(child);
      }
    }
  };
  walk(masked);

  const route = read('src/app/api/products/quick-price/route.ts');
  assert.match(route, /maskQuickPricePurchasePricesDeep\(rest\)/);
  assert.match(route, /const maskPurchasePrice = hidePurchasePriceInQuickPrice && !purchaseScope && !suggestionMode;/);
  assert.match(route, /const suggestionMode = purchaseScope \|\| sp\.get\('mode'\) === 'suggest';/);
});

test('P4 上传配额：预检查用量传入批次保存后不再重复扫目录，默认直调仍校验配额', async () => {
  const prevQuota = process.env.TENANT_UPLOAD_QUOTA_MB;
  const prevUpload = process.env.UPLOAD_DIR;
  const prevFallback = process.env.UPLOAD_FALLBACK_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'jh-upload-p4-'));
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c636001000000050001' +
    '0d0a2db40000000049454e44ae426082',
    'hex',
  );
  try {
    process.env.TENANT_UPLOAD_QUOTA_MB = '0.0001'; // ~104 字节
    process.env.UPLOAD_DIR = dir;
    process.env.UPLOAD_FALLBACK_DIR = join(dir, 'fallback');
    const quota = getTenantUploadQuotaBytes();
    assert.ok(quota > png.length && quota < png.length * 2, `配额 ${quota} 应介于单张与两张 PNG 之间`);
    await saveValidatedUploadBatch([png], 'jh_t_p78a');
    // 传入预检查用量 0：若不使用预计算值而重扫目录（已用 png.length），这次会超限失败
    await saveValidatedUploadBatch([png], 'jh_t_p78a', undefined, { precomputedUsageBytes: 0 });
    // 不传预检查用量：保持默认全量校验，必须抛 UploadQuotaExceededError
    await assert.rejects(() => saveValidatedUploadBatch([png], 'jh_t_p78a'), UploadQuotaExceededError);
    // assertTenantUploadQuota 传入预计算用量不再扫目录
    await assertTenantUploadQuota('jh_t_p78a', 1, 0);
    await assert.rejects(() => assertTenantUploadQuota('jh_t_p78a', 1, quota), UploadQuotaExceededError);

    const route = read('src/app/api/uploads/route.ts');
    assert.match(route, /const usedBytes = await getTenantUploadUsageBytes\(auth\.user\.tenantSchema\);/);
    assert.match(route, /assertTenantUploadQuota\(auth\.user\.tenantSchema, files\.reduce\(\(sum, file\) => sum \+ file\.size, 0\), usedBytes\)/);
    assert.match(route, /saveValidatedUploadBatch\(buffers, auth\.user\.tenantSchema, auth\.user\.userId, \{ precomputedUsageBytes: usedBytes \}\)/);
    assert.match(read('src/lib/upload.ts'), /options\?\.precomputedUsageBytes/);
  } finally {
    if (prevQuota === undefined) delete process.env.TENANT_UPLOAD_QUOTA_MB;
    else process.env.TENANT_UPLOAD_QUOTA_MB = prevQuota;
    if (prevUpload === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUpload;
    if (prevFallback === undefined) delete process.env.UPLOAD_FALLBACK_DIR;
    else process.env.UPLOAD_FALLBACK_DIR = prevFallback;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 SUPERADMIN_SETUP_TOKEN 强度校验：短值/占位词/低熵视为未配置并告警', () => {
  const prev = process.env.SUPERADMIN_SETUP_TOKEN;
  const validToken = '9c4e2f7a1b8d6035e7a2c9f4d1b6038a5e2c7f9d4b1a6035e8c2f7a9d4b1e603';
  try {
    resetSetupStateForTests();
    assert.equal(setupTokenEnvProblem(validToken), null);
    assert.equal(setupTokenEnvProblem('123456'), 'too_short');
    assert.equal(setupTokenEnvProblem('CHANGE_ME_REPLACE_WITH_PLEASE_SUPERADMIN_TOKEN'), 'placeholder');
    assert.equal(setupTokenEnvProblem('example-placeholder-value-0123456789abcdef'), 'placeholder');
    assert.equal(setupTokenEnvProblem('a'.repeat(64)), 'low_entropy');
    assert.equal(setupTokenEnvProblem('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz'), 'low_entropy');
    assert.equal(setupTokenEnvProblem(''), null);

    process.env.SUPERADMIN_SETUP_TOKEN = 'CHANGE_ME_SUPERADMIN_SETUP_TOKEN_0123456789';
    resetSetupStateForTests();
    assert.equal(setupTokenSource(), 'log', '占位环境变量视为未配置');
    assert.equal(verifySetupToken('CHANGE_ME_SUPERADMIN_SETUP_TOKEN_0123456789'), false);

    process.env.SUPERADMIN_SETUP_TOKEN = '123456';
    resetSetupStateForTests();
    assert.equal(setupTokenSource(), 'log');
    assert.equal(verifySetupToken('123456'), false);

    process.env.SUPERADMIN_SETUP_TOKEN = validToken;
    resetSetupStateForTests();
    assert.equal(setupTokenSource(), 'env');
    assert.equal(verifySetupToken(validToken), true);
    assert.equal(verifySetupToken('other'), false);

    const moduleSource = read('src/lib/superadmin-setup-token.ts');
    assert.match(moduleSource, /jwtSecretProblem/);
    assert.match(moduleSource, /console\.warn/);
    assert.match(moduleSource, /\[ERP\]\[SUPERADMIN-SETUP\]/);
  } finally {
    if (prev === undefined) delete process.env.SUPERADMIN_SETUP_TOKEN;
    else process.env.SUPERADMIN_SETUP_TOKEN = prev;
    clearSetupState();
  }
});
