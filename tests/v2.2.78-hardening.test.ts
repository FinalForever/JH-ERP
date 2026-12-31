// v2.2.78：安全审查 H1/M2–M5/L6–L8/L10/L12 修复 + 高级查询清除按钮 + 快速查价进货价开关
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveItemSnapshot } from '../src/lib/order-snapshot';
import { divideRound4, decimalTextToNumber, round4, toScaledBigInt } from '../src/lib/money';
import { toBaseUnitPrice } from '../src/lib/customer-price';
import { calculatePurchaseInventoryPosting, round4Decimal } from '../src/lib/purchase-inventory';
import { TransferValidationError, assertTransferBalance } from '../src/lib/finance-transfer';
import { validateFullBackupPayload, BACKUP_DATA_COLLECTIONS } from '../src/lib/backup-restore';
import {
  ALLOWED_UPLOAD_ENTITIES,
  DEFAULT_TENANT_UPLOAD_QUOTA_MB,
  UploadQuotaExceededError,
  assertTenantUploadQuota,
  getTenantUploadQuotaBytes,
  saveValidatedUploadBatch,
} from '../src/lib/upload';
import {
  clearSetupState,
  getPendingTotpSecret,
  resetSetupStateForTests,
  resolveSetupToken,
  setPendingTotpSecret,
  setupTokenEnvProblem,
  setupTokenSource,
  verifySetupToken,
} from '../src/lib/superadmin-setup-token';
import { validateSettingsPatch, SETTINGS_FIELD_NAMES } from '../src/lib/settings-validation';
import { ADMIN_ONLY_SETTINGS_FIELDS, settingsPatchPermissionGap, settingsPatchPermissionMessage } from '../src/lib/settings-patch-permissions';
import { serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT } from '../src/lib/system-settings-response';

const read = (p: string) => readFileSync(p, 'utf8');

test('H1 bootstrap token：环境变量优先、随机生成 256-bit、timingSafeEqual 校验', () => {
  const prev = process.env.SUPERADMIN_SETUP_TOKEN;
  const validEnv = '3f7a9c1d5b2e8f406a1c9d3e7b5f2084c6d9e1a3b7f2048c6e9a1d3b5f7c2048';
  try {
    delete process.env.SUPERADMIN_SETUP_TOKEN;
    resetSetupStateForTests();
    assert.equal(setupTokenSource(), 'log');
    assert.equal(setupTokenEnvProblem(''), null);
    assert.equal(setupTokenSource(), 'log');
    const first = resolveSetupToken();
    assert.equal(first.source, 'log');
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.equal(resolveSetupToken().token, first.token, '未设置环境变量时同一进程复用同一随机 token');
    assert.equal(verifySetupToken(first.token), true);
    assert.equal(verifySetupToken(` ${first.token} `), true);
    assert.equal(verifySetupToken('wrong-token'), false);
    assert.equal(verifySetupToken(first.token.slice(0, 63)), false);
    assert.equal(verifySetupToken(null), false);
    clearSetupState();
    assert.notEqual(resolveSetupToken().token, first.token, '清空后重新生成新 token');

    process.env.SUPERADMIN_SETUP_TOKEN = validEnv;
    resetSetupStateForTests();
    assert.equal(setupTokenEnvProblem(validEnv), null);
    assert.equal(setupTokenSource(), 'env');
    assert.equal(verifySetupToken(validEnv), true);
    assert.equal(verifySetupToken('other'), false);
    const moduleSource = read('src/lib/superadmin-setup-token.ts');
    assert.match(moduleSource, /crypto\.timingSafeEqual/);
    assert.match(moduleSource, /crypto\.randomBytes\(32\)\.toString\('hex'\)/);
  } finally {
    if (prev === undefined) delete process.env.SUPERADMIN_SETUP_TOKEN;
    else process.env.SUPERADMIN_SETUP_TOKEN = prev;
    clearSetupState();
  }
});

test('H1 待绑定 TOTP 密钥：init-totp 暂存、消费/清空后失效', () => {
  resetSetupStateForTests();
  assert.equal(getPendingTotpSecret(), null);
  setPendingTotpSecret('JBSWY3DPEHPK3PXP');
  assert.deepEqual(getPendingTotpSecret(), { secret: 'JBSWY3DPEHPK3PXP' });
  clearSetupState();
  assert.equal(getPendingTotpSecret(), null);
  // 过期密钥不可用
  resetSetupStateForTests({ pendingTotp: { secret: 'EXPIRED', expiresAt: Date.now() - 1 } });
  assert.equal(getPendingTotpSecret(), null);
  resetSetupStateForTests();
});

test('H1 setup 路由：GET 不吐密钥、POST 校验 token 且强制 enableTotp:true、init-totp 校验 token', () => {
  const route = read('src/app/api/superadmin/setup/route.ts');
  const getSection = route.slice(route.indexOf('export async function GET'), route.indexOf('export async function POST'));
  assert.doesNotMatch(getSection, /totpSetup|qrCodeDataUrl|secret/);
  assert.match(getSection, /setupTokenSource/);
  assert.match(route, /action === 'init-totp'|action: 'init-totp'|init-totp/);
  assert.match(route, /verifySetupToken\(/);
  assert.match(route, /enableTotp !== true/);
  assert.match(route, /getPendingTotpSecret\(\)/);
  assert.match(route, /persistSetupState\(\)/);
  assert.match(route, /await ensureSetupTokenLogged\(\)/);
  assert.match(route, /superadminSetupState: null/);
  assert.match(route, /clearSetupState\(\)/);
  assert.match(route, /verifyTotpCode\(/);
  const loginPage = read('src/app/login/page.tsx');
  assert.match(loginPage, /setupToken/);
  assert.match(loginPage, /init-totp/);
  assert.match(loginPage, /初始化令牌/);
  assert.match(read('.env.example'), /SUPERADMIN_SETUP_TOKEN=/);
  for (const compose of ['docker-compose.yaml', 'docker-compose.local.yaml']) {
    assert.match(read(compose), /SUPERADMIN_SETUP_TOKEN:\s*\$\{SUPERADMIN_SETUP_TOKEN:-\}/);
  }
});

test('M2 超管危险操作二次验证：tenants 创建/平台设置/备注与 invites 增删改全覆盖且前端弹窗', () => {
  const tenants = read('src/app/api/tenants/route.ts');
  assert.match(tenants, /actionLabel:\s*'创建账套'/);
  assert.match(tenants, /actionLabel:\s*'修改平台设置'/);
  assert.match(tenants, /actionLabel:\s*'修改账套备注'/);
  const inviteRoute = read('src/app/api/superadmin/invites/route.ts');
  assert.match(inviteRoute, /actionLabel:\s*'新建注册邀请码'/);
  assert.match(inviteRoute, /actionLabel:\s*'修改注册邀请码'/);
  assert.match(inviteRoute, /actionLabel:\s*'删除注册邀请码'/);
  const inviteCount = (inviteRoute.match(/verifySuperAdminReauth\(/g) || []).length;
  assert.ok(inviteCount >= 3, `invites 写操作都需二次验证，实际 ${inviteCount}`);

  const workspace = read('src/components/SuperAdminWorkspace.tsx');
  assert.match(workspace, /kind:\s*'create_tenant'/);
  assert.match(workspace, /kind:\s*'platform_settings'/);
  assert.match(workspace, /kind:\s*'edit_remark'/);
  assert.match(workspace, /<SuperAdminReauthDialog/);
  assert.match(workspace, /totpEnabled=\{totpEnabled\}/);
  assert.match(workspace, /<InviteCodePanel\s+totpEnabled=\{totpEnabled\}/);
  const invitePanel = read('src/components/superadmin/InviteCodePanel.tsx');
  assert.match(invitePanel, /SuperAdminReauthDialog/);
  assert.match(invitePanel, /submitInviteReauth/);
  assert.match(invitePanel, /totpCode/);
});

test('M3 db push 去掉 --accept-data-loss，并加进程内全局并发信号量', () => {
  assert.doesNotMatch(read('src/lib/tenant.ts'), /--accept-data-loss/);
  assert.doesNotMatch(read('scripts/schema-provisioner.mjs'), /--accept-data-loss/);
  const tenant = read('src/lib/tenant.ts');
  assert.match(tenant, /const PRISMA_DB_PUSH_MAX_CONCURRENCY = 2;/);
  assert.match(tenant, /__jhErpPrismaDbPushState/);
  assert.match(tenant, /withPrismaDbPushSlot/);
  assert.match(tenant, /CI: 'true'/);
});

test('M4 快照字段覆盖：已有商品/规格一率用库内真值，仅自动新建商品采信输入', () => {
  assert.deepEqual(resolveItemSnapshot({ name: '库内商品', spec: '库内规格', skuCode: 'DB-SKU', barcode: '690001' }), {
    productName: '库内商品', spec: '库内规格', skuCode: 'DB-SKU', barcode: '690001',
  });
  assert.deepEqual(resolveItemSnapshot(
    { name: '库内商品', spec: '默认规格', skuCode: 'DB-SKU', barcode: '690001' },
    { specName: '红色 XL', skuCode: 'DB-V-SKU', barcode: '690002' },
  ), {
    productName: '库内商品', spec: '红色 XL', skuCode: 'DB-V-SKU', barcode: '690002',
  });
  for (const file of [
    'src/app/api/sales/route.ts',
    'src/app/api/sales/[id]/route.ts',
    'src/app/api/purchases/route.ts',
    'src/app/api/purchases/[id]/route.ts',
  ]) {
    assert.match(read(file), /resolveItemSnapshot\(/, `${file} 必须用库内真值覆盖快照`);
  }
  assert.match(read('src/app/api/sales/[id]/route.ts'), /sku_code/);
  assert.match(read('src/app/api/sales/route.ts'), /specName: true, skuCode: true/);
});

test('M5 设备恢复 list 一次性：写审计标记、重复 list 409、同一 token 仍可 revoke', () => {
  const route = read('src/app/api/auth/device-recovery/route.ts');
  assert.match(route, /DEVICE_RECOVERY_CHALLENGE_LISTED/);
  assert.match(route, /if \(listed\) return \{ kind: 'already-listed' as const \}/);
  assert.match(route, /\}, 409\)/);
  assert.match(route, /设备列表已读取，请重新登录后再试/);
  assert.match(route, /const sessionId = parsed\.data\.sessionId;/);
  assert.match(route, /DEVICE_RECOVERY_CHALLENGE_USED/);
  const loginPage = read('src/app/login/page.tsx');
  assert.doesNotMatch(loginPage, /刷新设备列表/);
});

test('L6 BigInt 十进制口径：round4 / divideRound4 / 历史价字符串 / 折算价 / 加权成本 / 转账校验', () => {
  assert.equal(round4(1.00505), 1.0051);
  assert.equal(round4(-1.00505), -1.0051);
  assert.equal(round4Decimal(2.12345), 2.1235);
  assert.equal(divideRound4(100, 12), 8.3333);
  assert.equal(divideRound4(120, 12), 10);
  assert.equal(divideRound4(100, 3), 33.3333);
  assert.equal(divideRound4(1, 8), 0.125);
  assert.equal(divideRound4(10, 0), 0);
  assert.equal(decimalTextToNumber('8.33335', 4), 8.3334);
  assert.equal(decimalTextToNumber('1.00005', 4), 1.0001);
  assert.equal(toScaledBigInt(0.1 + 0.2, 2), 30n);

  assert.equal(toBaseUnitPrice(100, 12), 8.3333);
  assert.equal(toBaseUnitPrice(120, 12), 10);
  assert.equal(toBaseUnitPrice(9.99, null), 9.99);

  const posting = calculatePurchaseInventoryPosting({ beforeQty: 3, currentCost: 1.005, qty: 1, unitRate: 1, unitPrice: 1.015 });
  assert.equal(posting.addQty, 1);
  assert.equal(posting.afterQty, 4);
  assert.equal(posting.unitBasePrice, 1.015);
  assert.equal(posting.weightedCost, 1.0075);

  assert.equal(assertTransferBalance(10.3, 0.1), 10.2);
  assert.equal(assertTransferBalance(5.1, 0.3), 4.8);
  assert.equal(assertTransferBalance(1.01, 0.01), 1);
  assert.throws(() => assertTransferBalance(10, 10.01), TransferValidationError);
  assert.throws(() => assertTransferBalance(1, 0), TransferValidationError);
});

test('L7 未知账套登录锁定键归一化到 __unknown__ 桶', () => {
  const route = read('src/app/api/auth/login/route.ts');
  assert.match(route, /tenant:\$\{\(tenant\?\.accountCode \|\| '__unknown__'\)\.toLowerCase\(\)\}:\$\{username\.toLowerCase\(\)\}/);
  assert.equal((route.match(/await recordLoginFailure\(ip, lockKey\)/g) || []).length, 8);
  assert.equal((route.match(/notifyLoginFailureAtLockout\(\{ lockedNow: fail\.lockedNow/g) || []).length, 8);
});

test('L8 上传白名单与租户配额：默认 2048MB、可调、超限抛 UploadQuotaExceededError 且 413', async () => {
  const prevQuota = process.env.TENANT_UPLOAD_QUOTA_MB;
  const prevUpload = process.env.UPLOAD_DIR;
  const prevFallback = process.env.UPLOAD_FALLBACK_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'jh-upload-quota-'));
  try {
    delete process.env.TENANT_UPLOAD_QUOTA_MB;
    assert.equal(getTenantUploadQuotaBytes(), DEFAULT_TENANT_UPLOAD_QUOTA_MB * 1024 * 1024);
    process.env.TENANT_UPLOAD_QUOTA_MB = '0.0001'; // ~104 bytes
    assert.equal(getTenantUploadQuotaBytes(), Math.floor(0.0001 * 1024 * 1024));
    process.env.UPLOAD_DIR = dir;
    process.env.UPLOAD_FALLBACK_DIR = join(dir, 'fallback');
    assert.ok(ALLOWED_UPLOAD_ENTITIES.includes('product'));
    await assertTenantUploadQuota('jh_t_q78a', 50);
    // 用合法的 1x1 PNG（~70 字节）占掉大部分配额，第二张即超限
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636001000000050001' + '0d0a2db40000000049454e44ae426082', 'hex');
    await saveValidatedUploadBatch([png], 'jh_t_q78a');
    await assert.rejects(() => saveValidatedUploadBatch([png], 'jh_t_q78a'), UploadQuotaExceededError);
    const route = read('src/app/api/uploads/route.ts');
    assert.match(route, /UploadQuotaExceededError/);
    assert.match(route, /status: 413/);
    assert.match(route, /ALLOWED_UPLOAD_ENTITIES/);
    assert.match(read('src/lib/upload.ts'), /TENANT_UPLOAD_QUOTA_MB/);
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

test('L10 全量备份恢复行级校验：拦截非法数值/枚举/日期/越界，正常数据通过', () => {
  const valid = () => {
    const data: Record<string, unknown> = Object.fromEntries(BACKUP_DATA_COLLECTIONS.map((key) => [key, []]));
    data.systemSettings = [{ id: 1, orgAccount: 'tenant-a' }];
    data.salesOrders = [{
      id: 'sale-1', orderNo: 'S-1', orderType: 'SALE', status: 'COMPLETED', paymentStatus: 'UNPAID',
      invoiceStatus: 'UNINVOICED', printStatus: 'UNPRINTED', totalQty: 2, goodsAmount: '20.00',
      discountPercent: 0, discountedAmount: '20.00', freightAmount: 0, receivableAmount: '20.00',
      receivedAmount: 0, unpaidAmount: '20.00', orderDate: '2026-12-01T00:00:00.000Z',
      items: [{ id: 'sale-item-1', lineNo: 1, productName: '商品', qty: 2, unitRate: 1, unitPrice: '10.00', amount: '20.00', discountPercent: 0 }],
    }];
    data.purchaseOrders = [{ id: 'purchase-1', orderNo: 'P-1', status: 'COMPLETED', paymentStatus: 'PAID', orderDate: '2026-12-01T00:00:00.000Z', items: [] }];
    data.stocktakeOrders = [{ id: 'stocktake-1', orderNo: 'T-1', orderDate: '2026-12-01T00:00:00.000Z', items: [] }];
    return { meta: { app: '嘉恒进销存', exportedAt: '2026-12-30T00:00:00.000Z', exportedBy: 'admin' }, data };
  };
  assert.equal(validateFullBackupPayload(valid()).ok, true);

  const badQty = valid();
  ((badQty.data as any).salesOrders[0].items[0] as Record<string, unknown>).qty = 0;
  assert.equal(validateFullBackupPayload(badQty).ok, false);

  const badType = valid();
  ((badType.data as any).salesOrders[0].items[0] as Record<string, unknown>).amount = 'abc';
  assert.equal(validateFullBackupPayload(badType).ok, false);

  const badEnum = valid();
  ((badEnum.data as any).salesOrders[0] as Record<string, unknown>).status = 'HACKED';
  assert.equal(validateFullBackupPayload(badEnum).ok, false);

  const badDate = valid();
  ((badDate.data as any).salesOrders[0] as Record<string, unknown>).orderDate = 'not-a-date';
  assert.equal(validateFullBackupPayload(badDate).ok, false);

  const overflow = valid();
  ((overflow.data as any).salesOrders[0] as Record<string, unknown>).goodsAmount = 1e12;
  assert.equal(validateFullBackupPayload(overflow).ok, false);

  const badPercent = valid();
  ((badPercent.data as any).salesOrders[0] as Record<string, unknown>).discountPercent = 101;
  assert.equal(validateFullBackupPayload(badPercent).ok, false);

  const badBool = valid();
  ((badBool.data as any).salesOrders[0] as Record<string, unknown>).ledgerApplied = 'yes';
  assert.equal(validateFullBackupPayload(badBool).ok, false);
});

test('L12 Compose app/backup 容器最小权限：cap_drop ALL + 最小 cap_add（含 KILL）+ no-new-privileges', () => {
  for (const file of ['docker-compose.yaml', 'docker-compose.local.yaml']) {
    const compose = read(file);
    const appStart = compose.indexOf('\n  app:');
    const appEnd = compose.indexOf('\n  provisioner:', appStart);
    const appBlock = compose.slice(appStart, appEnd > appStart ? appEnd : undefined);
    assert.match(appBlock, /cap_drop:\s*\n\s*- ALL/);
    for (const cap of ['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'SETUID', 'SETGID', 'KILL']) {
      assert.match(appBlock, new RegExp(`- ${cap}`));
    }
    assert.match(appBlock, /no-new-privileges:true/);

    const backupStart = compose.indexOf('\n  backup:');
    assert.ok(backupStart > appStart, `${file} 应包含 backup 服务`);
    const backupBlock = compose.slice(backupStart, compose.indexOf('\nnetworks:', backupStart));
    assert.match(backupBlock, /cap_drop:\s*\n\s*- ALL/);
    for (const cap of ['CHOWN', 'FOWNER', 'DAC_READ_SEARCH', 'SETUID', 'SETGID', 'KILL']) {
      assert.match(backupBlock, new RegExp(`- ${cap}`));
    }
    assert.match(backupBlock, /no-new-privileges:true/);
  }
});

test('UI 高级查询清除按钮：带 label 的 SearchClearButton 与 AdvancedSearchInput 覆盖销售/进货/商品/收付款选单', () => {
  const clearBtn = read('src/components/SearchClearButton.tsx');
  assert.match(clearBtn, /label\?: string/);
  assert.match(clearBtn, /type="button"/);
  const input = read('src/components/AdvancedSearchInput.tsx');
  assert.match(input, /visible=\{Boolean\(value\)\}/);
  assert.match(input, /label=\{clearLabel\}/);
  assert.match(input, /pr-7/);
  assert.match(input, /type="button"|<SearchClearButton/);

  const sales = read('src/components/modules/SalesOrderListView.tsx');
  for (const label of ['清除商品名称', '清除规格', '清除货号', '清除税收编码', '清除条形码', '清除客户', '清除商品备注', '清除单据备注', '清除快递单号']) {
    assert.ok(sales.includes(label), `销售单高级查询缺少 ${label}`);
  }
  assert.match(sales, /setAdv\(\{ \.\.\.adv, customerId: '', customerName: '' \}\)/);
  assert.match(sales, /setCustomerDropdownOpen\(false\)/);

  const purchases = read('src/components/modules/PurchasesView.tsx');
  for (const label of ['清除商品名称', '清除规格', '清除货号', '清除单据备注', '清除行备注']) {
    assert.ok(purchases.includes(label), `进货单高级查询缺少 ${label}`);
  }
  assert.match(purchases, /value=\{adv\.productName\}/);
  assert.match(purchases, /setAdv\(\{ \.\.\.adv, productName: e\.target\.value \}\)/);

  const products = read('src/components/modules/ProductsView.tsx');
  assert.match(products, /AdvancedSearchInput/);
  assert.match(products, /clearLabel=\{`清除\$\{label\}`\}/);
  assert.ok((products.match(/<AdvancedSearchInput/g) || []).length >= 2);

  const finance = read('src/components/modules/FinanceOrderManager.tsx');
  assert.match(finance, /clearLabel="清除单据编号"/);
  assert.match(finance, /clearLabel="清除备注"/);
});

test('快速查价进货价开关：设置项白名单/仅 ADMIN/公开响应/服务端不下发/前端列门控', () => {
  assert.ok(SETTINGS_FIELD_NAMES.includes('showPurchasePriceInQuickPrice'));
  assert.equal(validateSettingsPatch({ showPurchasePriceInQuickPrice: false }).success, true);
  assert.equal(validateSettingsPatch({ showPurchasePriceInQuickPrice: 'false' }).success, false);
  assert.ok((ADMIN_ONLY_SETTINGS_FIELDS as readonly string[]).includes('showPurchasePriceInQuickPrice'));
  const gap = settingsPatchPermissionGap(['showPurchasePriceInQuickPrice'], { isAdmin: false, settingsEdit: true, productsSettingsEdit: true });
  assert.deepEqual(gap, { required: 'admin', field: 'showPurchasePriceInQuickPrice' });
  assert.match(settingsPatchPermissionMessage(gap!), /只能由管理员修改/);
  assert.ok(Object.prototype.hasOwnProperty.call(SYSTEM_SETTINGS_PUBLIC_SELECT, 'showPurchasePriceInQuickPrice'));
  assert.equal(serializeSystemSettingsForClient({ showPurchasePriceInQuickPrice: false }).showPurchasePriceInQuickPrice, false);

  assert.match(read('prisma/schema.prisma'), /showPurchasePriceInQuickPrice Boolean\s+@default\(true\)/);
  const route = read('src/app/api/products/quick-price/route.ts');
  assert.match(route, /showPurchasePriceInQuickPrice/);
  assert.match(route, /hidePurchasePriceInQuickPrice/);
  assert.match(route, /maskPurchasePrice/);
  assert.match(route, /maskQuickPricePurchasePricesDeep/);
  assert.match(read('src/lib/quick-price-mask.ts'), /purchasePrice: null|key === 'purchasePrice' \? null/);
  const modal = read('src/components/QuickPriceModal.tsx');
  assert.match(modal, /showPurchasePriceInQuickPrice\?: boolean/);
  assert.match(modal, /hasUserPermission\(currentUser, 'sensitive\.purchasePrice'\) && showPurchasePriceInQuickPrice !== false/);
  const workspace = read('src/components/ErpWorkspace.tsx');
  assert.match(workspace, /showPurchasePriceInQuickPrice=\{settings\.showPurchasePriceInQuickPrice !== false\}/);
  const settingsView = read('src/components/modules/SettingsView.tsx');
  assert.match(settingsView, /showPurchasePriceInQuickPrice/);
  assert.match(settingsView, /关闭后，老板在快速查价里也不显示进货价/);
});
