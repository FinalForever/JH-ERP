import assert from 'node:assert/strict';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

/**
 * v2.1.78 真库对照：销售列表「税收编码」筛选与采购列表「单据备注」筛选。
 *
 * - 税收编码：`SalesOrderItem` 没有 taxCode 列，`Product.taxCode` 是 AES-256-GCM 密文、
 *   `ProductVariant.taxCode` 是明文。这里先在真实库里证明「明文 SQL 无法按编码匹配」，
 *   再用已解密商品索引把编码解析成商品 ID，并把同一组商品 ID 分别喂给
 *   「密文检索索引路径」与「逐行解密回填路径」，断言两边命中集合完全相同、且与造数时的预期一致。
 * - 单据备注：`?remark=` 在索引路径（`buildPurchaseOrderMatchCriteria`）与回填路径
 *   （`buildPurchaseRemarkWhere`）上给出同一命中集合，无 `sensitive.customerAddress` 时两边都不生效。
 *
 * 跑完删除本次造的全部数据并断言零残留。
 */
test('item master filters (sales taxCode / purchase barcode) and purchase remark agree on a real database', { skip: !canRunIntegration }, async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { invalidateOrderSearchCache, matchPurchaseOrderIds, matchSalesOrderIds } = await import('../src/lib/order-search-cache');
  const { buildSalesOrderMatchCriteria, buildPurchaseOrderMatchCriteria } = await import('../src/lib/order-search-cache');
  const { buildSalesEncryptedWhereFallback } = await import('../src/lib/sales-encrypted-where');
  const { buildPurchaseItemWhere, buildPurchaseRemarkWhere } = await import('../src/lib/purchase-search.mjs');
  const { invalidateSearchCache } = await import('../src/lib/search-cache');
  const { resolveBarcodeProductIds, resolveTaxCodeProductIds } = await import('../src/lib/item-master-filters');
  const { resolveLineTaxCode } = await import('../src/lib/line-tax-code');

  const prisma = getPrismaForSchema('public');
  const token = `tax_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const includes = (value: string) => ({ contains: value, mode: 'insensitive' as const });

  const PRODUCT_COUNT = 12;
  const SALES_TOTAL = 30;
  const PURCHASE_TOTAL = 15;
  const createdOrderIds: string[] = [];
  const createdPurchaseIds: string[] = [];
  const productIds: string[] = [];
  /** 造数用的商品 → 明细行商品（line1 / line2 的下标） */
  const lineProducts: Array<[string, string]> = [];
  /** 商品自身的税收编码 / 规格税收编码（预期值来源，与库内密文无关） */
  const expectedReadings: Record<string, { taxCode: string | null; variantTaxCodes: string[]; barcode: string | null; variantBarcodes: string[] }> = {};
  let leftover = -1;

  const customer = await prisma.customer.create({ data: { id: `${token}-cust`, name: `${token} 客户`, pinyin: 'kh' } });
  const user = await prisma.user.create({ data: { id: `${token}-user`, username: `${token}-u`, name: '测试员', passwordHash: 'x' } });
  const supplier = await prisma.supplier.create({ data: { id: `${token}-sup`, name: `${token} 供应商`, pinyin: 'gys' } });

  try {
    // ---------------------------------------------------------------------------------------
    // 造数：商品税收编码（商品级密文 + 规格级明文）
    // ---------------------------------------------------------------------------------------
    for (let index = 0; index < PRODUCT_COUNT; index++) {
      const id = `${token}-p${index}`;
      const taxCode = index === 0 ? 'TAX-A-001' : index === 2 ? 'TAX-B-001' : null;
      const variantTaxCodes = index === 1 ? ['TAX-A-002'] : index === 3 ? ['TAX-C-777'] : [];
      // 条码：商品级（明文、唯一）p4 一个、规格级（密文）p5 一个，用来验证明细表没有条码列时的解析
      const barcode = index === 4 ? `${token}-BAR-A-001` : null;
      const variantBarcodes = index === 5 ? [`${token}-BAR-A-002`] : [];
      expectedReadings[id] = { taxCode, variantTaxCodes, barcode, variantBarcodes };
      const product = await prisma.product.create({
        data: {
          id,
          name: `${token} 商品 ${index}`,
          pinyin: 'sp',
          skuCode: `TAXSKU-${index}`,
          taxCode,
          barcode,
          stockQty: 0,
          variants: {

            // 规格数量按「有税收编码的规格」与「有条码的规格」取并集（p5 只有条码、没有规格级税收编码）
            create: Array.from({ length: Math.max(variantTaxCodes.length, variantBarcodes.length) }, (_, variantIndex) => ({
              id: `${id}-v${variantIndex}`,
              specName: `规格-${variantIndex}`,
              skuCode: `TAXSKU-${index}-V${variantIndex}`,
              taxCode: variantTaxCodes[variantIndex] ?? null,
              barcode: variantBarcodes[variantIndex] ?? null,
              stockQty: 0,
            })),
          },
        },
      });
      productIds.push(product.id);
    }

    // ---------------------------------------------------------------------------------------
    // 1. 库内事实：商品税收编码是密文，规格税收编码是明文 → SQL LIKE 对商品级编码永远零命中
    // ---------------------------------------------------------------------------------------
    const rawProduct = await prisma.$queryRaw<Array<{ tax_code: string | null }>>`
      SELECT tax_code FROM products WHERE id = ${`${token}-p0`}
    `;
    assert.match(String(rawProduct[0]?.tax_code), /^enc:v1:/, 'Product.taxCode 必须是 AES-256-GCM 密文');
    const rawVariant = await prisma.$queryRaw<Array<{ tax_code: string | null }>>`
      SELECT tax_code FROM product_variants WHERE id = ${`${token}-p1-v0`}
    `;
    assert.equal(rawVariant[0]?.tax_code, 'TAX-A-002', 'ProductVariant.taxCode 是明文列（加密清单里没有它）');
    const sqlLikeHits = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE tax_code LIKE ${'%TAX-A%'}
    `;
    assert.equal(sqlLikeHits.length, 0, '密文列上的 LIKE 永远不命中：税收编码必须先在已解密商品索引里解析');

    // ---------------------------------------------------------------------------------------
    // 2. 税收编码 → 商品 ID（商品自身编码 + 全部规格编码，大小写不敏感子串）
    // ---------------------------------------------------------------------------------------
    const expectedProductIds = (term: string): string[] => {
      const lower = term.trim().toLowerCase();
      return Object.entries(expectedReadings)
        .filter(([, reading]) => [reading.taxCode, ...reading.variantTaxCodes]
          .some((value) => (value || '').toLowerCase().includes(lower)))
        .map(([id]) => id)
        .sort();
    };

    invalidateSearchCache();
    for (const term of ['TAX-A', 'tax-a-001', 'TAX-A-002', 'TAX-C', '没有这个编码']) {
      const resolved = await resolveTaxCodeProductIds('public', term);
      assert.deepEqual([...resolved.ids].sort(), expectedProductIds(term), `税收编码 ${term} 解析出的商品必须与造数预期一致`);
      assert.equal(resolved.truncated, false);
    }
    assert.deepEqual((await resolveTaxCodeProductIds('public', 'TAX-A')).ids.sort(), [`${token}-p0`, `${token}-p1`].sort());

    // ---------------------------------------------------------------------------------------
    // 3. 销售单与明细（明细行引用商品 / 规格；规格与行备注是密文）
    // ---------------------------------------------------------------------------------------
    for (let index = 0; index < SALES_TOTAL; index++) {
      const line1Product = productIds[index % PRODUCT_COUNT];
      const line2Product = productIds[(index * 7 + 3) % PRODUCT_COUNT];
      lineProducts.push([line1Product, line2Product]);
      createdOrderIds.push(`${token}-so-${index}`);
    }
    for (let start = 0; start < SALES_TOTAL; start += 100) {
      const orders: Array<Record<string, unknown>> = [];
      for (let index = start; index < Math.min(start + 100, SALES_TOTAL); index++) {
        orders.push({
          id: `${token}-so-${index}`,
          orderNo: `TAXSD${String(index).padStart(6, '0')}`,
          orderType: 'SALE',
          status: 'COMPLETED',
          orderDate: new Date(Date.UTC(2026, 5, 1) + index * 3_600_000),
          customerId: customer.id,
          customerName: customer.name,
          salespersonId: user.id,
          salespersonName: user.name,
          creatorId: user.id,
          creatorName: user.name,
          totalQty: 2,
          receivableAmount: index + 0.5,
          unpaidAmount: index + 0.5,
          paymentStatus: 'UNPAID',
          remark: index % 3 === 0 ? `${token} 单据备注` : null,
        });
      }
      await prisma.salesOrder.createMany({ data: orders as never });
    }
    for (let start = 0; start < SALES_TOTAL; start += 100) {
      const items: Array<Record<string, unknown>> = [];
      for (let index = start; index < Math.min(start + 100, SALES_TOTAL); index++) {
        const [line1Product, line2Product] = lineProducts[index];
        items.push({
          id: `${token}-si-${index}-1`,
          orderId: `${token}-so-${index}`,
          lineNo: 1,
          productId: line1Product,
          productName: `${token} 商品明细`,
          spec: `规格-${index % 5}`,
          skuCode: `SKU-${index}-1`,
          barcode: `69${String(index).padStart(9, '0')}1`,
          unit: '件',
          unitRate: 1,
          qty: 1,
          unitPrice: 10,
          amount: 10,
        });
        items.push({
          id: `${token}-si-${index}-2`,
          orderId: `${token}-so-${index}`,
          lineNo: 2,
          productId: line2Product,
          productName: `${token} 商品明细`,
          spec: '通用规格',
          skuCode: `SKU-${index}-2`,
          unit: '件',
          unitRate: 1,
          qty: 1,
          unitPrice: 10,
          amount: 10,
        });
      }
      await prisma.salesOrderItem.createMany({ data: items as never });
    }

    const expectedOrderIdsForProducts = (ids: readonly string[]): string[] => {
      const allowed = new Set(ids);
      return lineProducts
        .map((products, index) => ({ products, id: `${token}-so-${index}` }))
        .filter((entry) => entry.products.some((productId) => allowed.has(productId)))
        .map((entry) => entry.id)
        .sort();
    };

    // 税收编码唯一命中的商品 p1 只有「规格」带编码：证明规格编码命中会带回该商品的单据
    const variantOnly = await resolveTaxCodeProductIds('public', 'TAX-A-002');
    assert.deepEqual(variantOnly.ids, [`${token}-p1`]);
    const variantOnlyExpected = expectedOrderIdsForProducts(variantOnly.ids);
    assert.ok(variantOnlyExpected.length > 0);

    // ---------------------------------------------------------------------------------------
    // 4. 销售单：税收编码只在「已解析成商品 ID」这一层出现
    //    —— 明文 SQL 路径（无密文条件）与索引路径 + 回填路径必须给出同一集合
    // ---------------------------------------------------------------------------------------
    const taxTerm = 'TAX-A';
    const taxProductIds = (await resolveTaxCodeProductIds('public', taxTerm)).ids;
    const expectedOrders = expectedOrderIdsForProducts(taxProductIds);
    assert.deepEqual(expectedOrders, expectedOrderIdsForProducts([`${token}-p0`, `${token}-p1`]));

    // 4.1 只有税收编码（路由走明文 SQL：items.some productId IN (...)）
    const plainPath = await prisma.salesOrder.findMany({
      where: { items: { some: { productId: { in: taxProductIds } } }, id: { startsWith: token } },
      select: { id: true },
    });
    assert.deepEqual(plainPath.map((row) => row.id).sort(), expectedOrders, '税收编码筛选（明文商品 ID 路径）必须命中预期单据');

    // 4.2 税收编码 + 规格（密文条件）：索引路径与旧逐行解密回填路径逐项一致
    const criteria = buildSalesOrderMatchCriteria({
      remark: '', itemRemark: '', trackingNo: '', spec: '规格-3', skuCode: '', barcode: '',
      productIds: taxProductIds, canViewRemark: true,
    });
    assert.ok(criteria && 'criteria' in criteria);
    const indexed = await matchSalesOrderIds('public', criteria.criteria);
    assert.ok(indexed, '索引必须可用');
    const indexedScoped = indexed.filter((id) => id.startsWith(token)).sort();

    const fallback = buildSalesEncryptedWhereFallback({
      remark: '', itemRemark: '', trackingNo: '', spec: '规格-3', skuCode: '', barcode: '',
      productIds: taxProductIds, canViewRemark: true,
    });
    const legacyRows = await prisma.salesOrder.findMany({
      where: { AND: [{ items: { some: fallback.item } }, { id: { startsWith: token } }] },
      select: { id: true },
    });
    assert.deepEqual(indexedScoped, legacyRows.map((row) => row.id).sort(), '税收编码 + 规格：索引与旧路径命中集合必须一致');

    // 预期：**同一行明细**同时满足「商品税收编码命中」与「规格含 规格-3」的单据。
    // 第一行规格是 `规格-${index % 5}`、第二行固定「通用规格」，因此只有 index % 5 === 3
    // 且第一行商品在税收编码命中集里的单据才算——税收编码命中第二行、规格命中第一行的单据不算。
    const expectedWithSpec = expectedOrders.filter((id) => {
      const index = Number(id.slice(`${token}-so-`.length));
      const [line1Product] = lineProducts[index];
      return index % 5 === 3 && taxProductIds.includes(line1Product);
    });
    assert.ok(expectedWithSpec.length > 0, '造数必须保证至少一张命中单据同时满足规格条件');
    const crossLineOnly = expectedOrders.filter((id) => !expectedWithSpec.includes(id));
    assert.ok(crossLineOnly.length > 0, '造数必须包含「编码命中行与规格命中行不是同一行」的单据，用来证明同一行语义');
    assert.deepEqual(indexedScoped, expectedWithSpec.sort());

    // 4.3 规格编码命中（商品 p1 的唯一明细行规格为「通用规格」时不该命中规格-3）
    const variantCriteria = buildSalesOrderMatchCriteria({
      remark: '', itemRemark: '', trackingNo: '', spec: '规格-3', skuCode: '', barcode: '',
      productIds: variantOnly.ids, canViewRemark: true,
    });
    const variantIndexed = variantCriteria && 'criteria' in variantCriteria
      ? await matchSalesOrderIds('public', variantCriteria.criteria)
      : null;
    assert.ok(variantIndexed);
    const variantLegacy = await prisma.salesOrder.findMany({
      where: {
        AND: [
          { items: { some: { productId: { in: variantOnly.ids }, spec: includes('规格-3') } } },
          { id: { startsWith: token } },
        ],
      },
      select: { id: true },
    });
    assert.deepEqual(
      variantIndexed.filter((id) => id.startsWith(token)).sort(),
      variantLegacy.map((row) => row.id).sort(),
      '规格税收编码命中时，索引与旧路径结果必须一致',
    );

    // 4.4 税收编码零命中：两条路径都必须得到零行（不允许退化成「不带该条件」）
    const emptyTax = await resolveTaxCodeProductIds('public', '没有这个编码');
    assert.deepEqual(emptyTax.ids, []);
    const emptyCriteria = buildSalesOrderMatchCriteria({
      remark: '', itemRemark: '', trackingNo: '', spec: '规格-3', skuCode: '', barcode: '',
      productIds: emptyTax.ids, canViewRemark: true,
    });
    assert.ok(emptyCriteria && 'criteria' in emptyCriteria);
    assert.equal((emptyCriteria.criteria.item as { productIds?: string[] }).productIds, undefined, '索引条件不带空商品集合（由路由拦下走回填）');
    const emptyFallback = buildSalesEncryptedWhereFallback({
      remark: '', itemRemark: '', trackingNo: '', spec: '规格-3', skuCode: '', barcode: '',
      productIds: emptyTax.ids, canViewRemark: true,
    });
    assert.deepEqual(emptyFallback.item.productId, { in: [] });
    const emptyRows = await prisma.salesOrder.findMany({
      where: { AND: [{ items: { some: emptyFallback.item } }, { id: { startsWith: token } }] },
      select: { id: true },
    });
    assert.deepEqual(emptyRows, [], '编码零命中必须零行');

    // ---------------------------------------------------------------------------------------
    // 4.5 销售 Excel 导出的税收编码列：真库读出行后「规格编码优先、商品编码回退」
    //    （商品级编码是密文、规格级是明文；明细与规格间只有 variantId，没有关联）
    // ---------------------------------------------------------------------------------------
    // 额外造一个「商品级有编码 + 一个没填编码的规格」的商品，专门验证回退分支
    const fallbackProductId = `${token}-p12`;
    await prisma.product.create({
      data: {
        id: fallbackProductId,
        name: `${token} 商品 12`,
        pinyin: 'sp',
        taxCode: 'TAX-E-001',
        hasMultiSpec: true,
        stockQty: 0,
        variants: {
          create: [{ id: `${fallbackProductId}-v0`, specName: '规格-0', skuCode: 'TAXSKU-12-V0', taxCode: null, stockQty: 0 }],
        },
      },
    });
    productIds.push(fallbackProductId);

    const exportOrderId = `${token}-so-export`;
    createdOrderIds.push(exportOrderId);
    await prisma.salesOrder.create({
      data: {
        id: exportOrderId,
        orderNo: `TAXEXP${token.slice(-6)}`,
        orderType: 'SALE',
        status: 'DRAFT',
        orderDate: new Date(Date.UTC(2026, 5, 2)),
        customerId: customer.id,
        customerName: customer.name,
        salespersonId: user.id,
        salespersonName: user.name,
        creatorId: user.id,
        creatorName: user.name,
        totalQty: 3,
        receivableAmount: 30,
        unpaidAmount: 30,
        paymentStatus: 'UNPAID',
        items: {
          create: [
            // 规格有编码、商品级编码为空 → 用规格编码
            { lineNo: 1, productId: `${token}-p1`, variantId: `${token}-p1-v0`, productName: '导出行1', spec: '规格-0', unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 },
            // 规格存在但没填编码 → 回退商品编码
            { lineNo: 2, productId: fallbackProductId, variantId: `${fallbackProductId}-v0`, productName: '导出行2', spec: '规格-0', unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 },
            // 单规格商品（明细不带 variantId）→ 商品编码
            { lineNo: 3, productId: `${token}-p0`, productName: '导出行3', unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 },
          ],
        },
      },
    });
    // 与 /api/export/excel 的 sales 分支完全相同的读取口径
    const exportRows = await prisma.salesOrder.findMany({
      where: { id: exportOrderId },
      include: {
        items: {
          orderBy: { lineNo: 'asc' },
          include: { product: { select: { taxCode: true, variants: { select: { id: true, taxCode: true } } } } },
        },
      },
    });
    assert.equal(exportRows.length, 1);
    assert.deepEqual(
      exportRows[0].items.map((item) => resolveLineTaxCode(item)),
      ['TAX-A-002', 'TAX-E-001', 'TAX-A-001'],
      '导出税收编码：规格编码优先，规格没填编码时回退商品编码（密文商品编码读出后必须已解密）',
    );
    // 对照：只看商品级编码会让第一行空白（这是本次要修的回归）
    assert.equal(exportRows[0].items[0].product?.taxCode ?? '', '', '第一行的商品级编码为空，只有规格带编码');

    // ---------------------------------------------------------------------------------------
    // 5. 采购单「单据备注」：索引路径与回填路径一致，无权限时两边都不生效
    // ---------------------------------------------------------------------------------------
    for (let index = 0; index < PURCHASE_TOTAL; index++) {
      const id = `${token}-po-${index}`;
      createdPurchaseIds.push(id);
      await prisma.purchaseOrder.create({
        data: {
          id,
          orderNo: `TAXJHD${String(index).padStart(6, '0')}`,
          status: 'COMPLETED',
          orderDate: new Date(Date.UTC(2026, 5, 1) + index * 3_600_000),
          supplierId: supplier.id,
          supplierName: supplier.name,
          creatorId: user.id,
          creatorName: user.name,
          totalQty: 1,
          payableAmount: index + 0.5,
          unpaidAmount: index + 0.5,
          paymentStatus: 'UNPAID',
          remark: index % 3 === 0 ? `${token} 对账备注 Batch` : index % 3 === 1 ? `${token} 零散` : null,
          items: {
            create: [{
              id: `${token}-pi-${index}`,
              lineNo: 1,
              productId: productIds[index % PRODUCT_COUNT],
              productName: `${token} 采购商品`,
              spec: index % 4 === 0 ? '规格-1' : `规格-${index % 7}`,
              skuCode: `PKU-${index}`,
              unit: '件',
              unitRate: 1,
              qty: 1,
              unitPrice: 5,
              amount: 5,
            }],
          },
        },
      });
    }
    const purchaseProductOf = new Map<number, string>(
      Array.from({ length: PURCHASE_TOTAL }, (_, index) => [index, productIds[index % PRODUCT_COUNT]] as const),
    );
    const expectedPurchaseForProducts = (ids: readonly string[]): string[] => {
      const allowed = new Set(ids);
      return Array.from({ length: PURCHASE_TOTAL }, (_, index) => index)
        .filter((index) => allowed.has(purchaseProductOf.get(index) as string))
        .map((index) => `${token}-po-${index}`)
        .sort();
    };

    const remarkTerm = `${token} 对账备注 batch`;
    const purchaseCriteria = buildPurchaseOrderMatchCriteria({
      remark: remarkTerm, itemRemark: '', spec: '', skuCode: '', productIds: null, canViewRemark: true,
    });
    assert.ok(purchaseCriteria && 'criteria' in purchaseCriteria);
    const purchaseIndexed = await matchPurchaseOrderIds('public', purchaseCriteria.criteria);
    assert.ok(purchaseIndexed, '采购索引必须可用');
    const purchaseIndexedScoped = purchaseIndexed.filter((id) => id.startsWith(token)).sort();

    const legacyPurchase = await prisma.purchaseOrder.findMany({
      where: { AND: [{ ...buildPurchaseRemarkWhere(remarkTerm, true) } as never, { id: { startsWith: token } }] },
      select: { id: true },
    });
    const expectedPurchase = Array.from({ length: PURCHASE_TOTAL }, (_, index) => index)
      .filter((index) => index % 3 === 0)
      .map((index) => `${token}-po-${index}`)
      .sort();
    assert.deepEqual(purchaseIndexedScoped, expectedPurchase, '采购单据备注（大小写不敏感子串）命中集合必须与预期一致');
    assert.deepEqual(legacyPurchase.map((row) => row.id).sort(), expectedPurchase, '采购备注回填路径必须与索引路径一致');

    // 无权限：条件被彻底丢弃（索引条件为 null、回填条件为 {}），结果等于不带备注条件
    const deniedCriteria = buildPurchaseOrderMatchCriteria({
      remark: remarkTerm, itemRemark: '', spec: '', skuCode: '', productIds: null, canViewRemark: false,
    });
    assert.equal(deniedCriteria, null, '无 sensitive.customerAddress 时采购备注条件必须被丢弃');
    assert.deepEqual(buildPurchaseRemarkWhere(remarkTerm, false), {});
    const deniedFallbackRows = await prisma.purchaseOrder.findMany({
      where: { AND: [{ ...buildPurchaseRemarkWhere(remarkTerm, false) } as never, { id: { startsWith: token } }] },
      select: { id: true },
    });
    assert.equal(deniedFallbackRows.length, PURCHASE_TOTAL, '无权限时回填路径不带备注条件（与界面隐藏一致）');

    // ---------------------------------------------------------------------------------------
    // 6. 采购单 `?barcode=`：明细表没有条码列 → 先在商品主数据里解析成商品 ID，再按明细过滤
    //    （Product.barcode 明文、ProductVariant.barcode 密文；两者都在已解密商品索引里）
    // ---------------------------------------------------------------------------------------
    const rawProductBarcode = await prisma.$queryRaw<Array<{ barcode: string | null }>>`
      SELECT barcode FROM products WHERE id = ${`${token}-p4`}
    `;
    assert.equal(rawProductBarcode[0]?.barcode, `${token}-BAR-A-001`, 'Product.barcode 是明文列');
    const rawVariantBarcode = await prisma.$queryRaw<Array<{ barcode: string | null }>>`
      SELECT barcode FROM product_variants WHERE id = ${`${token}-p5-v0`}
    `;
    assert.match(String(rawVariantBarcode[0]?.barcode), /^enc:v1:/, 'ProductVariant.barcode 是密文');
    const barcodeSqlHits = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM product_variants WHERE barcode LIKE ${'%BAR-A%'}
    `;
    assert.equal(barcodeSqlHits.length, 0, '规格条码在库内无法 LIKE：必须走已解密商品索引');

    const barcodeTerm = 'BAR-A';
    const barcodeProductIds = (await resolveBarcodeProductIds('public', barcodeTerm)).ids;
    assert.deepEqual([...barcodeProductIds].sort(), [`${token}-p4`, `${token}-p5`].sort(), '商品条码与规格条码都必须命中');
    assert.deepEqual([...(await resolveBarcodeProductIds('public', 'bar-a-002')).ids], [`${token}-p5`], '大小写不敏感');
    assert.deepEqual((await resolveBarcodeProductIds('public', '不存在的条码')).ids, [], '零命中返回空集合');

    const expectedBarcodeOrders = expectedPurchaseForProducts(barcodeProductIds);
    assert.ok(expectedBarcodeOrders.length > 0);

    // 6.1 只有条码（明文商品 ID 路径）：items.some productId IN (...)
    const barcodeRows = await prisma.purchaseOrder.findMany({
      where: {
        AND: [
          { items: { some: buildPurchaseItemWhere({ productIds: barcodeProductIds }) as never } },
          { id: { startsWith: token } },
        ],
      },
      select: { id: true },
    });
    assert.deepEqual(barcodeRows.map((row) => row.id).sort(), expectedBarcodeOrders, '条码筛选必须命中预期采购单');

    // 6.2 条码 + 规格（密文条件）：索引路径与逐行解密回填路径逐项一致
    const barcodeCriteria = buildPurchaseOrderMatchCriteria({
      remark: '', itemRemark: '', spec: '规格-1', skuCode: '', productIds: barcodeProductIds, canViewRemark: true,
    });
    assert.ok(barcodeCriteria && 'criteria' in barcodeCriteria);
    const barcodeIndexed = await matchPurchaseOrderIds('public', barcodeCriteria.criteria);
    assert.ok(barcodeIndexed);
    const barcodeFallbackRows = await prisma.purchaseOrder.findMany({
      where: {
        AND: [
          { items: { some: buildPurchaseItemWhere({ spec: '规格-1', productIds: barcodeProductIds }) as never } },
          { id: { startsWith: token } },
        ],
      },
      select: { id: true },
    });
    assert.deepEqual(
      barcodeIndexed.filter((id) => id.startsWith(token)).sort(),
      barcodeFallbackRows.map((row) => row.id).sort(),
      '条码 + 规格：索引与旧路径命中集合必须一致',
    );
    // 预期：明细商品在条码命中集里、且这一行规格为「规格-1」（index % 4 === 0）的采购单
    const expectedBarcodeWithSpec = expectedBarcodeOrders.filter((id) => {
      const index = Number(id.slice(`${token}-po-`.length));
      return index % 4 === 0;
    });
    assert.deepEqual(barcodeIndexed.filter((id) => id.startsWith(token)).sort(), expectedBarcodeWithSpec.sort());

    // 6.3 条码零命中：回填条件就是 productId IN () → 零张单据（不许退化成不带条件）
    const emptyBarcodeIds = (await resolveBarcodeProductIds('public', '不存在的条码')).ids;
    const emptyBarcodeWhere = buildPurchaseItemWhere({ productIds: emptyBarcodeIds });
    assert.deepEqual(emptyBarcodeWhere, { productId: { in: [] } });
    const emptyBarcodeRows = await prisma.purchaseOrder.findMany({
      where: { AND: [{ items: { some: emptyBarcodeWhere as never } }, { id: { startsWith: token } }] },
      select: { id: true },
    });
    assert.deepEqual(emptyBarcodeRows, [], '条码零命中必须零张单据');
  } finally {
    invalidateOrderSearchCache();
    invalidateSearchCache();
    await prisma.salesOrder.deleteMany({ where: { id: { in: createdOrderIds } } });
    await prisma.purchaseOrder.deleteMany({ where: { id: { in: createdPurchaseIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.customer.deleteMany({ where: { id: customer.id } });
    await prisma.supplier.deleteMany({ where: { id: supplier.id } });
    await prisma.user.deleteMany({ where: { id: user.id } });

    leftover = 0;
    leftover += await prisma.salesOrder.count({ where: { id: { in: createdOrderIds } } });
    leftover += await prisma.salesOrderItem.count({ where: { orderId: { in: createdOrderIds } } });
    leftover += await prisma.purchaseOrder.count({ where: { id: { in: createdPurchaseIds } } });
    leftover += await prisma.product.count({ where: { id: { in: productIds } } });
    leftover += await prisma.customer.count({ where: { id: customer.id } });
    leftover += await prisma.supplier.count({ where: { id: supplier.id } });
    leftover += await prisma.user.count({ where: { id: user.id } });
    if (leftover !== 0) console.error(`[integration] 清理后仍残留 ${leftover} 行测试数据`);
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  }

  assert.equal(leftover, 0, '清理后不应残留任何测试数据');
});
