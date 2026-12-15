import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  acquireProductIdentityLock,
  hasNewProductRows,
  PRODUCT_IDENTITY_LOCK_NAME,
  resolveSalesOrderProductIds,
  type AutoCreateOrderRow,
} from '../src/lib/sales-product-autocreate';
import {
  purchaseSupplierSwitchBlockReason,
  salesCreateCustomerBlockReason,
  salesCustomerSwitchBlockReason,
} from '../src/lib/party-document-guards';

/**
 * v2.1.88 单测：销售改单自动建品保护 + 软删除往来方闸门
 *
 *  1. `PUT /api/sales/[id]` 与 `POST /api/sales` 共用 `src/lib/sales-product-autocreate.ts`：
 *     改单不再自己 `tx.product.create`（同单双行同一新商品建两个档案、撞库同名同规格再建一份、
 *     `variantId` 挂到新商品上都封掉），商品身份咨询锁在任何行锁之前取。
 *  2. `resolveSalesOrderProductIds` 的去重 / 复用 / 多规格冲突 / `variantId` / 未开自动建档 / 非 1:1 单位
 *     六个分支逐个断言（用假事务客户端驱动，真库行为由 PGlite 集成测试覆盖）。
 *  3. 软删除客户/供应商闸门：已删除一律拒绝（含退货单），已停用保留退货豁免，供应商一律拒绝。
 *
 * 路由源码契约钉在这里，真库行为钉在 `tests/v2.1.88-sales-autocreate-and-soft-delete-integration.test.ts`。
 */

const salesCreate = readFileSync('src/app/api/sales/route.ts', 'utf8');
const salesUpdate = readFileSync('src/app/api/sales/[id]/route.ts', 'utf8');
const purchaseUpdate = readFileSync('src/app/api/purchases/[id]/route.ts', 'utf8');
const autoCreateHelper = readFileSync('src/lib/sales-product-autocreate.ts', 'utf8');
const partyGuards = readFileSync('src/lib/party-document-guards.ts', 'utf8');

function indexOfOrFail(source: string, needle: string, label: string): number {
  const index = source.indexOf(needle);
  assert.ok(index >= 0, `${label} 未找到：${needle}`);
  return index;
}

// ---------------------------------------------------------------- 1. 路由源码契约

test('销售改单：不再自己建商品，走与开单同一个共享函数；咨询锁先于 sales_orders 行锁', () => {
  const putStart = indexOfOrFail(salesUpdate, 'export async function PUT', 'PUT 函数');
  const putBody = salesUpdate.slice(putStart);

  assert.equal(/\bproduct\.create\(/.test(salesUpdate.slice(putStart)), false, '改单路由里不得再有裸的 product.create（旧代码就在这儿缺了全部保护）');
  assert.equal(/\bproduct\.create\(/.test(salesCreate), false, '开单路由同样不得自己建商品：建档只允许出现在共享 helper 里');
  assert.equal(
    autoCreateHelper.split('await tx.product.create(').length - 1,
    1,
    '建档语句只写一次（共享 helper）',
  );

  const helperCall = indexOfOrFail(putBody, 'await resolveSalesOrderProductIds(tx, {', '改单调用的共享 helper');
  const normalized = indexOfOrFail(putBody, 'const normalizedItems = newItemsRaw.map(', '改单明细归一化');
  assert.ok(helperCall < normalized, '先解析商品 ID，再生成 normalizedItems');

  // 咨询锁：只看请求里有没有 !productId 的行，不看 settings（settings 在行锁之后才读）
  const lockGuard = indexOfOrFail(putBody, 'if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);', '改单前置咨询锁');
  const rowLock = indexOfOrFail(putBody, 'SELECT id FROM sales_orders WHERE id = ${id} FOR UPDATE', '改单第一把行锁');
  assert.ok(lockGuard < rowLock, '咨询锁必须在主单据行锁之前发出（否则与商品建档/开单反序，AB/BA 死锁）');
  const lockBlock = putBody.slice(lockGuard, rowLock);
  assert.doesNotMatch(lockBlock, /systemSetting/, '取锁判断不得依赖 settings——那时还没读设置，读到就已经在行锁之后了');
  assert.doesNotMatch(lockBlock, /autoCreateProduct/, '取锁判断不得依赖「自动新增商品」开关');

  // 开单同样：判断只看请求
  const createGuard = indexOfOrFail(salesCreate, 'if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);', '开单前置咨询锁');
  const customerLock = indexOfOrFail(salesCreate, 'FROM customers WHERE id = ${d.customerId} FOR UPDATE', '开单客户行锁');
  assert.ok(createGuard < customerLock, '开单咨询锁必须早于 customers 行锁');
});

test('共享 helper：variantId 守卫、同单去重、同名同规格复用、多规格冲突拦截缺一不可', () => {
  assert.match(autoCreateHelper, /if \(row\.variantId\) throw new Error\(`第 \$\{line\} 行新商品不能指定已有规格 ID`\)/, 'variantId 守卫');
  assert.match(autoCreateHelper, /const identityKey = productIdentityKey\(\{ name: row\.productName, spec: row\.spec, skuCode: row\.skuCode, brand: null \}\)/, '身份键口径与商品建档一致');
  assert.match(autoCreateHelper, /const alreadyResolved = resolvedByIdentity\.get\(identityKey\)/, '同单去重');
  assert.match(autoCreateHelper, /await findProductIdsByExactName\(schema, row\.productName, tx\)/, '撞库查重走已解密名称索引（不触发密文全表扫描）');
  assert.match(autoCreateHelper, /const singleMatch = sameNameProducts\.find\(/, '同名同规格单规格商品复用');
  assert.match(autoCreateHelper, /已存在于多规格商品档案，请先选择商品并指定具体规格\/型号/, '多规格冲突拦截');
  assert.match(autoCreateHelper, /未开启“自动新增商品”/, '未开自动建档时明确报错');
  assert.match(autoCreateHelper, /只能使用 1:1 单位换算/, '新商品单位换算限制');
  assert.match(autoCreateHelper, /export async function acquireProductIdentityLock/, '咨询锁唯一的发出点');
  assert.equal(PRODUCT_IDENTITY_LOCK_NAME, 'jh-erp:product-identity-unique');
  assert.equal(autoCreateHelper.split('pg_advisory_xact_lock').length - 1, 1, '同一时刻只有一处咨询锁语句');
});

test('软删除闸门：开单/改单/进货改单各自只能调共享判定，旧的一体化判断已删除', () => {
  assert.match(salesCreate, /salesCreateCustomerBlockReason\(d\.orderType, \{/, '开单调共享判定');
  assert.match(salesUpdate, /salesCustomerSwitchBlockReason\(oldOrder\.orderType, \{/, '改单切客户调共享判定');
  assert.match(purchaseUpdate, /purchaseSupplierSwitchBlockReason\(\{ isActive: newSup\.isActive \}\)/, '进货改单切供应商调共享判定');

  // 旧写法：isActive 与 isEnabled 合并、还给退货单留了 isActive 豁免
  assert.doesNotMatch(salesCreate, /d\.orderType !== 'RETURN' && !lockedCustomers\[0\]\.is_active/, '开单不得再把 is_active 绑在退货豁免上');
  assert.doesNotMatch(
    salesUpdate,
    /\(newCust\.isEnabled === false \|\| newCust\.isActive === false\) && oldOrder\.orderType !== 'RETURN'/,
    '改单不得再把 is_active 塞进停用豁免',
  );
  assert.match(partyGuards, /if \(!customer\.isActive\) return '所选客户已删除，不能新建单据；请先恢复客户档案';/, '开单：已删除客户一律拒绝');
  assert.match(partyGuards, /if \(!customer\.isActive\) return '所选客户已删除，不能改为该客户；请先恢复客户档案';/, '改单：已删除客户一律拒绝');
  assert.match(partyGuards, /if \(!supplier\.isActive\) return '所选供应商已停用或删除，不能改为该供应商';/, '进货改单：已删除供应商一律拒绝');

  // 进货改单只在「换了供应商」时才拦——供应商没变的历史单据仍可编辑
  const purchasePutStart = indexOfOrFail(purchaseUpdate, 'export async function PUT', '进货改单 PUT 函数');
  const purchasePutBody = purchaseUpdate.slice(purchasePutStart);
  const purchaseGuard = indexOfOrFail(purchasePutBody, 'purchaseSupplierSwitchBlockReason', '进货改单供应商闸门');
  const purchaseLock = indexOfOrFail(purchasePutBody.slice(0, purchaseGuard), 'await lockSuppliers(tx, [existing.supplierId, d.supplierId]);', '进货供应商行锁');
  assert.ok(purchaseLock < purchaseGuard, '先按锁序锁供应商，再按持锁后的档案状态判定');
  assert.match(purchaseUpdate, /if \(d\.supplierId !== existing\.supplierId\) \{\s*const supplierSwitchBlockReason/, '只在切换供应商时判定');
});

// ---------------------------------------------------------------- 2. 闸门行为

test('开单客户闸门：软删除客户任何单据类型都拒绝，停用客户只放行退货单', () => {
  const deleted = { isActive: false, isEnabled: true };
  for (const orderType of ['SALE', 'RETURN', 'QUOTE']) {
    const reason = salesCreateCustomerBlockReason(orderType, deleted);
    assert.ok(reason, `${orderType} 单不能开给已删除客户`);
    assert.match(reason!, /已删除/);
    assert.match(reason!, /恢复客户档案/);
  }

  const disabled = { isActive: true, isEnabled: false };
  assert.match(salesCreateCustomerBlockReason('SALE', disabled)!, /已停用，不能新建销售单/);
  assert.match(salesCreateCustomerBlockReason('QUOTE', disabled)!, /已停用，不能新建销售单/);
  assert.equal(salesCreateCustomerBlockReason('RETURN', disabled), null, 'v2.1.23 的退货豁免仍在（处理历史单据要用）');

  assert.equal(salesCreateCustomerBlockReason('SALE', { isActive: true, isEnabled: true }), null);
  assert.equal(salesCreateCustomerBlockReason('RETURN', { isActive: true, isEnabled: null }), null, 'is_enabled 为 null 视为未停用');
});

test('改单客户闸门：换到软删除客户（含退货单）一律拒绝，停用客户只对原退货单放行', () => {
  const deleted = { isActive: false, isEnabled: true };
  for (const orderType of ['SALE', 'RETURN', 'QUOTE']) {
    assert.match(salesCustomerSwitchBlockReason(orderType, deleted)!, /已删除，不能改为该客户/);
  }

  const disabled = { isActive: true, isEnabled: false };
  assert.match(salesCustomerSwitchBlockReason('SALE', disabled)!, /已停用，不能改为该客户/);
  assert.equal(salesCustomerSwitchBlockReason('RETURN', disabled), null, '原单是退货单时换到停用客户仍允许');
  assert.equal(salesCustomerSwitchBlockReason('SALE', { isActive: true, isEnabled: true }), null);
});

test('进货改单供应商闸门：软删除供应商一律拒绝，启用中的供应商不受影响', () => {
  assert.match(purchaseSupplierSwitchBlockReason({ isActive: false })!, /已停用或删除，不能改为该供应商/);
  assert.equal(purchaseSupplierSwitchBlockReason({ isActive: true }), null);
});

// ---------------------------------------------------------------- 3. 自动建品解析（假事务客户端）

type FakeProduct = {
  id: string;
  name: string;
  spec: string | null;
  pinyin: string | null;
  skuCode: string | null;
  barcode: string | null;
  brand: string | null;
  category: string | null;
  supplierName: string | null;
  weight: string | null;
  origin: string | null;
  taxCode: string | null;
  remark: string | null;
  isActive: boolean;
  updatedAt: Date;
  hasMultiSpec: boolean;
  costPrice: number;
  purchasePrice: number;
  retailPrice: number;
  wholesalePrice: number;
  primaryUnit: string;
  multiUnits: unknown;
  variants: Array<{ id: string; specName: string; skuCode: string | null }>;
};

function fakeProduct(overrides: Partial<FakeProduct> & { name: string }): FakeProduct {
  return {
    id: overrides.id ?? `seed-${overrides.name}`,
    spec: null,
    pinyin: '',
    skuCode: null,
    barcode: null,
    brand: null,
    category: null,
    supplierName: null,
    weight: null,
    origin: null,
    taxCode: null,
    remark: null,
    isActive: true,
    updatedAt: new Date('2026-12-15T00:00:00Z'),
    hasMultiSpec: false,
    costPrice: 0,
    purchasePrice: 0,
    retailPrice: 0,
    wholesalePrice: 0,
    primaryUnit: '件',
    multiUnits: null,
    variants: [],
    ...overrides,
  };
}

/**
 * 只实现 `resolveSalesOrderProductIds` 用到的那几个动作：指纹（`$queryRawUnsafe`）、
 * 名称索引刷新（`product.findMany` 全量）、按 id 取同名候选（`product.findMany` + `id in`）、
 * 建档（`product.create`）。足以把六个分支逐个跑一遍，而且不碰连接池。
 */
function makeFakeTx(seed: FakeProduct[]) {
  const products = [...seed];
  const created: FakeProduct[] = [];
  const tx = {
    $queryRawUnsafe: async () => [{ m: null, c: products.length }],
    product: {
      findMany: async (args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in;
        return (ids ? products.filter((p) => ids.includes(p.id)) : products).map((p) => ({ ...p }));
      },
      create: async (args: { data: Record<string, unknown> }) => {
        const data = args.data;
        const row = fakeProduct({
          id: `new-${created.length + 1}`,
          name: String(data.name),
          spec: (data.spec as string | null) ?? null,
          skuCode: (data.skuCode as string | null) ?? null,
          barcode: (data.barcode as string | null) ?? null,
          primaryUnit: String(data.primaryUnit),
          wholesalePrice: Number(data.wholesalePrice) || 0,
          retailPrice: Number(data.retailPrice) || 0,
        });
        products.push(row);
        created.push(row);
        return { ...row };
      },
    },
  };
  return { tx, created, products };
}

let schemaSeq = 0;
const freshSchema = (label: string) => `v2188-unit-${label}-${++schemaSeq}`;

function row(overrides: Partial<AutoCreateOrderRow> & { productName: string }): AutoCreateOrderRow {
  return { unit: '件', unitPrice: 12.5, unitRate: 1, ...overrides };
}

test('同单两行同一个新商品：只建一个商品档案，两行拿到同一个商品 ID', async () => {
  const { tx, created } = makeFakeTx([]);
  const result = await resolveSalesOrderProductIds(tx as never, {
    schema: freshSchema('dedup'),
    autoCreate: true,
    items: [
      row({ productName: '验收新商品A' }),
      row({ productName: '验收新商品A' }),
      row({ productName: '验收新商品A', skuCode: 'SKU-A' }),
    ],
  });

  assert.equal(created.length, 2, '同名同规格只建 1 个；货号不同按另一个身份再建 1 个（与商品建档口径一致）');
  assert.deepEqual(result.productIds, [created[0].id, created[0].id, created[1].id]);
  assert.equal(result.autoProducts[0]!.created, true);
  assert.equal(result.autoProducts[1]!.created, true, '第二行命中去重表，不是再建一份');
  assert.equal(result.autoProducts[2]!.created, true);
  assert.equal(result.autoProducts[0]!.product.primaryUnit, '件');
});

test('撞库同名同规格（单规格）：直接复用已有商品，不再建重复档案', async () => {
  const existing = fakeProduct({ id: 'p-existing', name: '验收已有商品', spec: '500g', costPrice: 6.5 });
  const { tx, created } = makeFakeTx([existing]);
  const result = await resolveSalesOrderProductIds(tx as never, {
    schema: freshSchema('reuse'),
    autoCreate: true,
    items: [row({ productName: '验收已有商品', spec: '500g' })],
  });

  assert.equal(created.length, 0, '不许再建一份同名同规格商品');
  assert.equal(result.productIds[0], 'p-existing');
  assert.equal(result.autoProducts[0]!.created, false);
  assert.equal(result.autoProducts[0]!.unitCost, 6.5, '成本按已有档案的 costPrice 带出，与开单同一口径');
});

test('撞库同名且命中多规格商品的某个规格：拦截并要求先选规格', async () => {
  const multi = fakeProduct({
    id: 'p-multi', name: '验收多规格商品', hasMultiSpec: true,
    variants: [{ id: 'v-1', specName: '红色', skuCode: null }],
  });
  const { tx, created } = makeFakeTx([multi]);

  await assert.rejects(
    resolveSalesOrderProductIds(tx as never, {
      schema: freshSchema('multi'),
      autoCreate: true,
      items: [row({ productName: '验收多规格商品', spec: '红色' })],
    }),
    /第 1 行商品“验收多规格商品”已存在于多规格商品档案，请先选择商品并指定具体规格\/型号/,
  );
  assert.equal(created.length, 0, '拦截时不得留下半个商品档案');
});

test('新商品带 variantId / 未开自动建档 / 单位换算非 1:1：逐个拒绝且不建商品', async () => {
  const cases: Array<[string, Parameters<typeof resolveSalesOrderProductIds>[1], RegExp]> = [
    ['variantId', { schema: freshSchema('variant'), autoCreate: true, items: [row({ productName: '验收异常商品', variantId: 'v-1' })] },
      /第 1 行新商品不能指定已有规格 ID/],
    ['autoCreate off', { schema: freshSchema('off'), autoCreate: false, items: [row({ productName: '验收异常商品' })] },
      /第 1 行商品“验收异常商品”未在商品库中，且未开启“自动新增商品”/],
    ['unitRate', { schema: freshSchema('rate'), autoCreate: true, items: [row({ productName: '验收异常商品', unit: '箱', unitRate: 12 })] },
      /第 1 行新商品只能使用 1:1 单位换算/],
  ];
  for (const [label, options, expected] of cases) {
    const { tx, created } = makeFakeTx([]);
    await assert.rejects(resolveSalesOrderProductIds(tx as never, options), expected, label);
    assert.equal(created.length, 0, `${label}：拦截时不得建商品`);
  }
});

test('hasNewProductRows：只看 productId 是否为空，与单位/价格无关', () => {
  assert.equal(hasNewProductRows([]), false);
  assert.equal(hasNewProductRows([{ productId: 'p-1' }, { productId: 'p-2' }]), false);
  assert.equal(hasNewProductRows([{ productId: 'p-1' }, { productId: null }]), true);
  assert.equal(hasNewProductRows([{ productId: '' }]), true, '空字符串等同没选商品（与路由里 `row.productId || ...` 一致）');
});

test('acquireProductIdentityLock：锁语句参数化，锁名只来自常量', async () => {
  // 假客户端只验证语句形态：参数化后仍是 pg_advisory_xact_lock(hashtext(...))，且不返回行
  let captured = '';
  const fakeTx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      captured = strings.join('?') + '|' + values.join(',');
      return [{ locked: true }];
    },
  };
  await acquireProductIdentityLock(fakeTx as never);
  assert.match(captured, /pg_advisory_xact_lock\(hashtext\(\?\)\)/, '锁名走参数绑定，不拼进 SQL');
  assert.ok(captured.endsWith(`|${PRODUCT_IDENTITY_LOCK_NAME}`), '绑定参数就是唯一的锁名常量');
});
