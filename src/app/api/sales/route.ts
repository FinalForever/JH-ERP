import { hasAtMostDecimalPlaces, optionalBusinessDateSchema } from '@/lib/input-bounds';
import { netSalesSummary, resolveSalesListSummaryMode, salesSummaryWhere, type SalesAmountSummary } from '@/lib/order-list-summary';
import {formatBusinessDate, parseBusinessDate } from '@/lib/business-date';
import { sanitizeSpreadsheetText } from '@/lib/spreadsheet-text';
import { safeErrorMessage } from '@/lib/api-error';
import { decryptResultDeep } from '@/lib/crypto-field';
import { recordCustomerSalePrice } from '@/lib/customer-price';
import { NextRequest, NextResponse } from 'next/server';
import { invalidEnumQuery } from '@/lib/query-enum';
import { withNoStore } from '@/lib/api-cache';
import { z } from 'zod';
import { isValidAttachmentUploadReference } from '@/lib/upload-reference.mjs';
import {
  FundDirection,
  FundFlowType,
  InventoryBizType,
  OrderStatus,
  OrderType,
  PaymentStatus,
  Prisma,
  UserRole,
} from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { applyRoundingRule, parsePagination, round2 } from '@/lib/money';
import { calculateSalesSettlement } from '@/lib/sales-settlement';
import { generateDocNo } from '@/lib/sequence';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requireAnyPermission, requirePermission } from '@/lib/permissions';
import { acquireProductIdentityLock, hasNewProductRows, resolveSalesOrderProductIds } from '@/lib/sales-product-autocreate';
import { resolveItemSnapshot } from '@/lib/order-snapshot';
import { salesCreateCustomerBlockReason } from '@/lib/party-document-guards';
import { BELOW_PURCHASE_PERMISSION, BelowPurchasePriceError, firstBelowPurchaseLineNo } from '@/lib/below-purchase-guard';
import { assertConfiguredOrderUnit, calculateOrderLineTotals } from '@/lib/order-units';
import { MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, MAX_DECIMAL_12_4, assertDocumentAmountWithinLimit, assertLineAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit } from '@/lib/order-amount-limits';
import { ORDER_DELIVERY_ADDRESS_MAX, ORDER_DOC_REMARK_MAX, ORDER_ITEM_REMARK_MAX, ORDER_SHORT_TEXT_MAX, ORDER_TINY_TEXT_MAX } from '@/lib/order-text-limits';
import { customerNameRanks, limitIds, searchCustomers, searchProducts, searchProductsByFilters } from '@/lib/search-cache';
import { lockFundAccounts, lockProductVariants, lockProducts, sortedUniqueIds } from '@/lib/row-locks';
import {
  buildSalesOrderMatchCriteria,
  fetchRowsInIdOrder,
  filterSalesOrderIdsByStatus,
  ORDER_INDEX_INLINE_MAX_IDS,
  resolveSalesOrderMatch,
  sortSalesOrderIdsInIndexOrder,
  sumSalesOrderAmounts,
  type SalesOrderSortField,
} from '@/lib/order-search-cache';
import { resolveOrderIdsByProducts } from '@/lib/order-item-match.mjs';
import { buildSalesEncryptedWhereFallback } from '@/lib/sales-encrypted-where';
import {
  intersectProductIdSets,
  isItemMasterFilterTermTooLong,
  resolveTaxCodeProductIds,
} from '@/lib/item-master-filters';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { firstInvalidBusinessDateQueryParam } from '@/lib/input-bounds';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const facetsOnly = req.nextUrl.searchParams.get('facets') === '1';
  // v2.2.38：只有退货/报价开单权限、没有 sales.view 的员工也能打开对应的列表页：
  // 列表按 orderType=RETURN / QUOTE 查询时，分别允许 sales.return.create / sales.quote.create。
  const listOrderType = req.nextUrl.searchParams.get('orderType');
  const permissionError = facetsOnly
    ? requireAnyPermission(auth.user, ['sales.view', 'sales.create', 'sales.return.create', 'sales.quote.create'])
    : hasPermission(auth.user, 'sales.view')
      ? null
      : listOrderType === 'RETURN'
        ? requirePermission(auth.user, 'sales.return.create')
        : listOrderType === 'QUOTE'
          ? requirePermission(auth.user, 'sales.quote.create')
          : requirePermission(auth.user, 'sales.view');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;

  // 高级查询下拉选项（业务员、制单人），所有登录角色可用
  if (sp.get('facets') === '1') {
    const [users, spRows, crRows] = await Promise.all([
      prisma.user.findMany({ where: { isActive: true }, select: { name: true }, orderBy: { createdAt: 'asc' } }),
      prisma.salesOrder.findMany({ select: { salespersonName: true }, distinct: ['salespersonName'] }),
      prisma.salesOrder.findMany({ select: { creatorName: true }, distinct: ['creatorName'] }),
    ]);
    const salespeople = Array.from(
      new Set([
        ...users.map((u) => u.name).filter(Boolean),
        ...spRows.map((r) => r.salespersonName).filter(Boolean),
      ])
    );
    const creators = Array.from(
      new Set([
        ...users.map((u) => u.name).filter(Boolean),
        ...crRows.map((r) => r.creatorName).filter(Boolean),
      ])
    );
    return NextResponse.json({ salespeople, creators });
  }

  const { page, pageSize, skip, take } = parsePagination(sp);

  const hideVoided = sp.get('hideVoided') !== '0';
  const orderType = sp.get('orderType') as OrderType | null;
  const status = sp.get('status') as OrderStatus | null;
  const q = (sp.get('q') || '').trim();
  const startDate = (sp.get('startDate') || '').trim();
  const endDate = (sp.get('endDate') || '').trim();
  if (firstInvalidBusinessDateQueryParam(sp, ['startDate', 'endDate'])) return NextResponse.json({ error: '日期无效' }, { status: 400 });
  const requestedSortBy = sp.get('sortBy') || 'orderDate';
  const sortDirection = sp.get('sortDir') === 'asc' ? 'asc' : 'desc';
  const sortableFields = new Set(['orderDate', 'orderNo', 'customerName', 'receivableAmount', 'receivedAmount', 'unpaidAmount', 'paymentStatus', 'invoiceStatus', 'status', 'printStatus']);
  let sortBy = sortableFields.has(requestedSortBy) ? requestedSortBy : 'orderDate';
  const canSortUnpaidAmount = auth.user.role === UserRole.ADMIN || auth.user.permissions?.['sensitive.unpaidAmount'] === true;
  if ((sortBy === 'unpaidAmount' || sortBy === 'receivedAmount') && !canSortUnpaidAmount) sortBy = 'orderDate';
  const sortCustomerInMemory = sortBy === 'customerName';

  // 高级查询条件
  const productName = (sp.get('productName') || '').trim();
  const spec = (sp.get('spec') || '').trim();
  const skuCode = (sp.get('skuCode') || '').trim();
  const barcode = (sp.get('barcode') || '').trim();
  // v2.1.78：税收编码是商品主数据字段（Product.taxCode 密文 / ProductVariant.taxCode 明文），
  // 销售明细表没有 taxCode 列，因此这里解析成商品 ID 后再按明细 productId 过滤（见 item-master-filters.ts）
  const taxCode = (sp.get('taxCode') || '').trim();
  if (isItemMasterFilterTermTooLong(taxCode)) return NextResponse.json({ error: '查询条件过长' }, { status: 400 });
  const customerId = (sp.get('customerId') || '').trim();
  const customerName = (sp.get('customerName') || '').trim();
  const salespersonId = (sp.get('salespersonId') || '').trim();
  const salespersonName = (sp.get('salespersonName') || '').trim();
  const creatorId = (sp.get('creatorId') || '').trim();
  const creatorName = (sp.get('creatorName') || '').trim();
  const paymentStatus = sp.get('paymentStatus') as PaymentStatus | null;
  const invoiceStatus = sp.get('invoiceStatus') as 'UNINVOICED' | 'INVOICED' | null;
  const badEnum = invalidEnumQuery(sp, { orderType: OrderType, status: OrderStatus, paymentStatus: PaymentStatus, invoiceStatus: ['UNINVOICED', 'INVOICED'] });
  if (badEnum) return withNoStore(badEnum);
  const trackingNo = (sp.get('trackingNo') || '').trim();
  const remark = (sp.get('remark') || '').trim();
  const itemRemark = (sp.get('itemRemark') || '').trim();
  const canViewRemark = hasPermission(auth.user, 'sensitive.customerAddress');

  const where: Prisma.SalesOrderWhereInput = {};

  if (status) {
    where.status = status;
  } else if (hideVoided) {
    where.status = { not: OrderStatus.VOIDED };
  }

  if (orderType && ['SALE', 'RETURN', 'QUOTE'].includes(orderType)) {
    where.orderType = orderType;
  }
  const searchSchema = auth.user.tenantSchema;
  let searchTruncated = false;
  if (customerId) where.customerId = customerId;
  else if (customerName) {
    // v1.36：客户名称为密文，先在已解密内存索引中匹配客户 ID，再走 customer_id 索引
    const matched = limitIds(await searchCustomers(searchSchema, customerName, { fields: ['name', 'pinyin'] }));
    searchTruncated = searchTruncated || matched.truncated;
    where.customerId = { in: matched.ids };
  }
  if (salespersonId) where.salespersonId = salespersonId;
  else if (salespersonName) where.salespersonName = { contains: salespersonName, mode: 'insensitive' };
  if (creatorId) where.creatorId = creatorId;
  else if (creatorName) where.creatorName = { contains: creatorName, mode: 'insensitive' };
  if (paymentStatus && ['UNPAID', 'PARTIAL', 'PAID'].includes(paymentStatus)) {
    where.paymentStatus = paymentStatus;
  }
  if (invoiceStatus && ['UNINVOICED', 'INVOICED'].includes(invoiceStatus)) {
    where.invoiceStatus = invoiceStatus;
  }
  if (startDate || endDate) {
    where.orderDate = {};
    if (startDate) where.orderDate.gte = new Date(`${startDate}T00:00:00+08:00`);
    if (endDate) where.orderDate.lte = new Date(`${endDate}T23:59:59.999+08:00`);
  }

  if (q) {
    // v1.36：综合关键字 = 单号（明文，走 SQL）+ 客户名称/拼音 + 商品名称/货号/条码/拼音。
    // 客户与商品先在内存已解密索引中解析为 ID 集合，避免对全部单据和明细逐行解密。
    // 备注为密文，请使用高级查询中的「备注」条件单独检索。
    const [custMatches, prodMatches] = await Promise.all([
      searchCustomers(searchSchema, q, { fields: ['name', 'pinyin'] }),
      searchProducts(searchSchema, q),
    ]);
    const cust = limitIds(custMatches);
    const prod = limitIds(prodMatches);
    searchTruncated = searchTruncated || cust.truncated || prod.truncated;
    // 商品命中先用 (product_id, order_id) 索引解析成唯一的单据 ID 列表，
    // count / aggregate / findMany 共用 id IN (...)，明细表只扫一次；
    // 命中单据过多（truncated）时回退到 items.some 子查询（总数保持精确）。
    const matchedOrders = prod.ids.length
      ? await resolveOrderIdsByProducts(prisma.salesOrderItem, prod.ids)
      : null;
    where.OR = [
      { orderNo: { contains: q, mode: 'insensitive' } },
      ...(cust.ids.length ? [{ customerId: { in: cust.ids } }] : []),
      ...(matchedOrders && !matchedOrders.truncated
        ? [{ id: { in: matchedOrders.ids } }]
        : prod.ids.length
          ? [{ items: { some: { productId: { in: prod.ids } } } }]
          : []),
    ];
  }

  const itemConditions: Prisma.SalesOrderItemWhereInput = {};
  let itemProductIds: string[] | null = null;
  if (productName) {
    // v2.2.62：高级查询的「商品名称」只匹配商品名称（含多规格名），不再误走全字段搜索把条形码/货号/规格含关键字的商品也带出来。
    const prod = limitIds(await searchProductsByFilters(searchSchema, '', { name: productName }));
    searchTruncated = searchTruncated || prod.truncated;
    itemProductIds = prod.ids;
  }
  // v2.1.78：税收编码 → 商品 ID（商品自身编码或其任一规格编码命中即算）。
  // 与商品名称同属「同一行明细」的条件，两个一起给出时取交集；解析结果直接进入下面共用的
  // itemProductIds，因此密文索引路径与逐行解密降级路径拿到的是同一个商品 ID 集合，不会分叉。
  if (taxCode) {
    const byTaxCode = await resolveTaxCodeProductIds(searchSchema, taxCode);
    searchTruncated = searchTruncated || byTaxCode.truncated;
    itemProductIds = intersectProductIdSets(itemProductIds, byTaxCode.ids);
  }

  // v2.1.77：密文筛选（备注、行备注、快递单号、规格、货号、条码）交给进程内已解密索引解析成
  // **精确**（不截断）的单据 ID 集合，不再把整表读进内存逐行解密。
  // 没有密文条件时返回 null；索引不可用（超内存预算 / 加载失败）时 match* 返回 null，
  // 此时退回原有的逐行解密路径，宁可慢一次也不返回错误结果。
  // 商品名称 / 税收编码没匹配到商品（itemProductIds 为空数组）时同样不用索引：让下面的回填把
  // `productId IN ()` 交给旧路径，零行结果与旧路径完全一致（不允许退化成「不带该条件」）。
  const criteriaResult = (productName || taxCode) && itemProductIds?.length === 0
    ? null
    : buildSalesOrderMatchCriteria({
        remark, itemRemark, trackingNo, spec, skuCode, barcode, productIds: itemProductIds, canViewRemark,
      });
  if (criteriaResult && 'error' in criteriaResult) {
    return NextResponse.json({ error: '查询条件过长' }, { status: 400 });
  }
  const encryptedCriteria = criteriaResult?.criteria ?? null;
  const indexMatch = encryptedCriteria ? await resolveSalesOrderMatch(searchSchema, encryptedCriteria) : null;
  const matchedOrderIds = indexMatch ? indexMatch.ids : null;
  // 明细级密文条件（规格/货号/条码/行备注，连同商品名称）已在索引里按「同一行明细」求过交集
  const indexCoversItemFilter = Boolean(encryptedCriteria?.item);

  if (!matchedOrderIds) {
    // P1 修复：只要索引没有给出命中集合（与是否存在明细条件无关）就完整回填密文条件，
    // 交回原有逐行解密路径。旧代码把这个回填套在「索引未覆盖明细条件」里，
    // 于是「索引不可用 + 明细条件」会静默丢掉 spec / skuCode / barcode / itemRemark，
    // 列表、总数、汇总与 CSV 导出全部多返回数据。
    const fallback = buildSalesEncryptedWhereFallback({
      remark, itemRemark, trackingNo, spec, skuCode, barcode, canViewRemark, productIds: itemProductIds,
    });
    Object.assign(where, fallback.order);
    Object.assign(itemConditions, fallback.item);
  }

  if (!indexCoversItemFilter || matchedOrderIds === null) {
    if (Object.keys(itemConditions).length > 0) {
      // 只剩「商品名称 / 税收编码」这类解析成商品 ID 的条件时，把命中单据解析成 id IN (...)
      //（(product_id, order_id) 复合索引）；
      // 其余条件（规格/货号/条码/行备注）是密文列，属于上面的回填路径，仍需逐行解密。
      const resolved = itemProductIds && Object.keys(itemConditions).length === 1
        ? await resolveOrderIdsByProducts(prisma.salesOrderItem, itemProductIds)
        : { ids: [], truncated: true };
      if (itemProductIds && !resolved.truncated) where.id = { in: resolved.ids };
      else where.items = { some: itemConditions };
    }
  }

  /**
   * 命中集合与明文条件的交集：大命中集合（> ORDER_INDEX_INLINE_MAX_IDS）时只回 id，
   * 让排序/分页在内存索引上完成。
   */
  const scopedWhere: Prisma.SalesOrderWhereInput | null = matchedOrderIds === null
    ? where
    : matchedOrderIds.length <= ORDER_INDEX_INLINE_MAX_IDS
      ? { AND: [where, { id: { in: matchedOrderIds } }] }
      : null;
  // 明文条件只剩状态（列表默认 hideVoided 就是这一种）：状态已在索引里，不必让数据库再扫一遍回 ID
  const plainStatusOnly = Boolean(scopedWhere === null && !sortCustomerInMemory
    && !q && !startDate && !endDate && !customerId && !customerName && !salespersonId && !salespersonName
    && !creatorId && !creatorName && !paymentStatus && !invoiceStatus && !orderType
    && (indexCoversItemFilter || !itemProductIds));
  /**
   * 大命中集合（> ORDER_INDEX_INLINE_MAX_IDS）的排序/分页/汇总全部依赖已解密索引快照。
   *
   * `matchedOrderIds` 只可能由 `resolveSalesOrderMatch` 产生，而它同时把索引快照（store）交回来，
   * 所以这条路径一定有 store；旧代码却在 `indexMatch` 之外又去 `getSalesOrderIndexStore()` 重取一次，
   * 并在拿不到时用**未受 matchedOrderIds 约束的 where** 算 count/aggregate——那会把命中集合之外的
   * 单据算进总数与汇总金额（列表只有命中页、金额却是全量口径）。这里改为只认这次请求的快照，
   * 快照缺失、已被清空或已被 LRU 淘汰（`invalidated`，见 order-search-cache.ts）就明确报错让客户端重试，
   * 宁可一次重试，也不返回口径不一致的列表与金额。
   */
  const bigMatchStore = matchedOrderIds !== null && matchedOrderIds.length > ORDER_INDEX_INLINE_MAX_IDS
    ? (indexMatch && !indexMatch.store.invalidated && indexMatch.store.size > 0 ? indexMatch.store : null)
    : null;
  if (scopedWhere === null && !bigMatchStore) {
    return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
  }
  const resolveLargeMatch = async () => {
    const plain = await prisma.salesOrder.findMany({ where, select: { id: true, customerId: true } });
    const allowed = new Set(plain.map((row) => row.id));
    const customerIdOf = new Map(plain.map((row) => [row.id, row.customerId]));
    return { ids: (matchedOrderIds ?? []).filter((id) => allowed.has(id)), customerIdOf };
  };

  // CSV 导出支持（写审计日志）
  if (sp.get('export') === 'csv') {
    const exportPermissionError = requirePermission(auth.user, 'sales.export');
    if (exportPermissionError) return exportPermissionError;
    const MAX_SALES_CSV_EXPORT_ROWS = 30_000;
    const exportOrderBy: Prisma.SalesOrderOrderByWithRelationInput[] = [{ orderDate: 'desc' }, { createdAt: 'desc' }];
    let exportRows: Array<Awaited<ReturnType<typeof prisma.salesOrder.findMany>>[number]>;
    if (scopedWhere) {
      const exportCount = await prisma.salesOrder.count({ where: scopedWhere });
      if (exportCount > MAX_SALES_CSV_EXPORT_ROWS) {
        return NextResponse.json(
          { error: `导出单据过多（共 ${exportCount} 条，单次上限 ${MAX_SALES_CSV_EXPORT_ROWS} 条），请缩小筛选范围后重试` },
          { status: 400 },
        );
      }
      exportRows = await prisma.salesOrder.findMany({ where: scopedWhere, orderBy: exportOrderBy });
    } else {
      // 大命中集合：先在内存索引上排序，再分块回查（不生成超长 IN 列表）。
      // 只认本次请求交回的同一份快照：它在导出途中被清空或淘汰时排序结果会少行，
      // 于是 CSV 与列表的筛选条件/条数就对不上——同样 503 让客户端重试，不交出少行的表格。
      const { ids } = await resolveLargeMatch();
      if (ids.length > MAX_SALES_CSV_EXPORT_ROWS) {
        return NextResponse.json(
          { error: `导出单据过多（共 ${ids.length} 条，单次上限 ${MAX_SALES_CSV_EXPORT_ROWS} 条），请缩小筛选范围后重试` },
          { status: 400 },
        );
      }
      if (!bigMatchStore || bigMatchStore.invalidated) {
        return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
      }
      const ordered = sortSalesOrderIdsInIndexOrder(bigMatchStore, ids, { field: 'orderDate', direction: 'desc' });
      if (ordered.length !== ids.length) {
        return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
      }
      exportRows = await fetchRowsInIdOrder(
        (chunk) => prisma.salesOrder.findMany({ where: { id: { in: chunk } } }),
        ordered,
        500,
      ) as typeof exportRows;
    }
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'DATA_EXPORT',
      entityType: 'SalesOrder',
      ipAddress: getClientIp(req),
      summary: `导出销售单 CSV，共 ${exportRows.length} 条记录`,
    });
    const canExportRemark = canViewRemark;
    // v2.2.78 M-1：实收金额与待收金额同属敏感字段，统一受 sensitive.unpaidAmount 门控（无权限输出空串）。
    const canViewUnpaidAmount = hasPermission(auth.user, 'sensitive.unpaidAmount') || auth.user.role === 'ADMIN';
    const csvText = (value: unknown) => `"${sanitizeSpreadsheetText(value).replace(/"/g, '""')}"`;
    const header = '业务日期,单据编号,单据类型,客户,应收金额,实收金额,待收金额,收款状态,开票状态,打印状态,备注\n';
    const lines = exportRows
      .map((r) =>
        [
          formatBusinessDate(r.orderDate),
          csvText(r.orderNo),
          csvText(r.orderType),
          csvText(r.customerName),
          Number(r.receivableAmount).toFixed(2),
          canViewUnpaidAmount ? Number(r.receivedAmount).toFixed(2) : '',
          canViewUnpaidAmount ? Number(r.unpaidAmount).toFixed(2) : '',
          csvText(r.paymentStatus),
          csvText(r.invoiceStatus),
          csvText(r.printStatus),
          csvText(canExportRemark ? r.remark : ''),
        ].join(',')
      )
      .join('\n');
    return new NextResponse('\uFEFF' + header + lines, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="sales-orders-${Date.now()}.csv"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const orderBy: Prisma.SalesOrderOrderByWithRelationInput[] = sortCustomerInMemory
    ? [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }]
    : [{ [sortBy]: sortDirection } as Prisma.SalesOrderOrderByWithRelationInput, { createdAt: 'desc' }, { id: 'asc' }];
  const orderInclude = {
    items: { orderBy: { lineNo: 'asc' as const }, include: { product: { select: { name: true, spec: true, skuCode: true, barcode: true, brand: true, category: true, supplierName: true, weight: true, origin: true, taxCode: true, images: true, customAttrs: true, primaryUnit: true, multiUnits: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, variants: { select: { id: true, barcode: true, skuCode: true, specName: true, image: true, taxCode: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, subPrices: true } } } } } },
    customer: { select: { name: true } },
    account: { select: { id: true, name: true } },
  };
  // v1.37：按客户名排序时只取 (id, customer_id) 两列，用内存中已解密客户名的排名排序，再只取本页整单（不再全量读入并解密）
  const pageIdsPromise = sortCustomerInMemory && scopedWhere
    ? (async () => {
        const [idRows, ranks] = await Promise.all([
          prisma.salesOrder.findMany({ where: scopedWhere, select: { id: true, customerId: true }, orderBy }),
          customerNameRanks(searchSchema),
        ]);
        const sign = sortDirection === 'asc' ? 1 : -1;
        const missing = Number.MAX_SAFE_INTEGER;
        return idRows
          .map((row, index) => ({ id: row.id, index, rank: ranks.get(row.customerId) ?? missing }))
          .sort((a, b) => {
            if (a.rank === b.rank) return a.index - b.index;
            if (a.rank === missing || b.rank === missing) return a.rank === missing ? 1 : -1;
            return (a.rank - b.rank) * sign;
          })
          .slice(skip, skip + take)
          .map((row) => row.id);
      })()
    : null;

  const loadPage = async (ids: string[]) => {
    if (!ids.length) return [];
    const found = await prisma.salesOrder.findMany({ where: { id: { in: ids } }, include: orderInclude });
    const byId = new Map(found.map((r) => [r.id, r]));
    return ids.map((id) => byId.get(id)).filter((r) => r !== undefined);
  };
  /** 从实际查询推导带 include 的行类型，避免手写交互型导致漏字段 */
  const loadSalesPage = (where: Prisma.SalesOrderWhereInput) =>
    prisma.salesOrder.findMany({ where, include: orderInclude, orderBy, skip, take });
  type SalesRowWithInclude = Awaited<ReturnType<typeof loadSalesPage>>[number];
  type AmountSummary = { receivableAmount: number | Prisma.Decimal; receivedAmount: number | Prisma.Decimal; unpaidAmount: number | Prisma.Decimal; grossProfit: number | Prisma.Decimal };

  let rows: SalesRowWithInclude[];
  let total: number;
  let summary: AmountSummary;
  /**
   * v2.1.91：表尾金额的口径与列表筛选解耦（见 `src/lib/order-list-summary.ts`）——
   * 只算已完成单据；混合视图排除报价单、退货单按负数抵扣；单类型视图按该类型汇总。
   */
  const summaryMode = resolveSalesListSummaryMode(orderType);
  const sumWhere = (where: Prisma.SalesOrderWhereInput, mode = summaryMode) => prisma.salesOrder.aggregate({
    where: salesSummaryWhere(where, mode),
    _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
  });
  const summaryOf = (agg: { _sum: { receivableAmount?: unknown; receivedAmount?: unknown; unpaidAmount?: unknown; grossProfit?: unknown } }): SalesAmountSummary => ({
    receivableAmount: Number(agg._sum.receivableAmount ?? 0),
    receivedAmount: Number(agg._sum.receivedAmount ?? 0),
    unpaidAmount: Number(agg._sum.unpaidAmount ?? 0),
    grossProfit: Number(agg._sum.grossProfit ?? 0),
  });
  if (scopedWhere) {
    // 常规路径（含命中集合 ≤ ORDER_INDEX_INLINE_MAX_IDS：总数/分页/排序交给数据库，排序语义与无筛选时完全一致）
    const [pageRows, count, aggForward, aggReturn] = await Promise.all([
      pageIdsPromise
        ? pageIdsPromise.then((ids) => loadPage(ids) as Promise<SalesRowWithInclude[]>)
        : loadSalesPage(scopedWhere),
      prisma.salesOrder.count({ where: scopedWhere }),
      // 混合视图正向合计只算 SALE，退货另行 aggReturn 抵扣；若正向也用 mixed（含 RETURN）再减退货等于没扣
      sumWhere(scopedWhere, summaryMode === 'mixed' ? 'sale-only' : summaryMode),
      summaryMode === 'mixed'
        ? sumWhere(scopedWhere, 'return')
        : Promise.resolve(null),
    ]);
    rows = pageRows;
    total = count;
    summary = netSalesSummary(
      summaryOf(aggForward),
      aggReturn ? summaryOf(aggReturn) : { receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0, grossProfit: 0 },
      summaryMode,
    );
  } else {
    // 大命中集合（十万级全命中）：排序/分页在内存索引上完成，汇总由一次参数化 SUM 完成
    //（求和仍由 PostgreSQL 计算，与 aggregate 语义一致）；明文条件多于状态时先在 SQL 里求一次 id 交集。
    // store 就是本次请求交回的索引快照（见 bigMatchStore 的注释），这里不再重取、也不再保留
    // 用未受 matchedOrderIds 约束的 where 求总数/汇总的兜底分支。
    const store = bigMatchStore!;
    const resolved = plainStatusOnly
      ? {
          ids: filterSalesOrderIdsByStatus(store, matchedOrderIds ?? [], {
            equals: status && ['DRAFT', 'COMPLETED', 'VOIDED'].includes(status) ? status : undefined,
            notEquals: !status && hideVoided ? 'VOIDED' : undefined,
          }),
          customerIdOf: null,
        }
      : await resolveLargeMatch();
    const { ids, customerIdOf } = resolved;
    const ranks = sortCustomerInMemory ? await customerNameRanks(searchSchema) : null;
    const ordered = sortSalesOrderIdsInIndexOrder(store, ids, {
      field: sortBy as SalesOrderSortField,
      direction: sortDirection,
      customerRankOf: ranks && customerIdOf ? (orderId) => ranks.get(customerIdOf.get(orderId) ?? '') : undefined,
    });
    if (!bigMatchStore || bigMatchStore.invalidated || ordered.length !== ids.length) {
      // 快照在本次请求中途被清空/淘汰（备份恢复的 invalidateOrderSearchCache、LRU 淘汰、超上限降级）：
      // 排序列缺失会把部分命中默默丢掉，`plainStatusOnly` 的命中集合本身由索引派生、还会整段退化成空集合，
      // 于是「页与总数/汇总」对不上。此时宁可让客户端重试，也不返回不一致的一页。
      return NextResponse.json({ error: '检索索引已刷新，请重试' }, { status: 503 });
    }
    rows = (await loadPage(ordered.slice(skip, skip + take))) as SalesRowWithInclude[];
    total = ids.length;
    summary = await sumSalesOrderAmounts(searchSchema, ids, summaryMode);
  }

  const items = rows;
  const syncedItems = items.map((o) => ({
    ...o,
    customerName: o.customer?.name || o.customerName,
    items: (o.items || []).map((it) => ({
      ...it,
      productName: it.product?.name || it.productName,
      /**
       * v2.1.91：多规格明细优先取**该规格**的条码/货号/规格名。
       * 旧代码一律用主商品字段：子规格的条码与货号被主商品的覆盖（打印、扫码、对账都对不上），
       * 且 `product` 里带出的 `barcode` 也是主商品的，前端分辨不出是哪一件。
       */
      ...(() => {
        const variant = it.variantId ? it.product?.variants.find((v) => v.id === it.variantId) : undefined;
        const barcode = variant?.barcode ?? it.product?.barcode ?? it.barcode;
        return {
          barcode,
          skuCode: variant?.skuCode ?? (it.variantId ? it.skuCode : it.product?.skuCode ?? it.skuCode),
          spec: variant?.specName ?? (it.variantId ? it.spec : it.product?.spec ?? it.spec),
          product: it.product ? { ...it.product, barcode, skuCode: variant?.skuCode ?? it.product.skuCode } : null,
        };
      })(),
    })),
  }));

  return NextResponse.json(
    serializeForRole(
      {
        items: syncedItems,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        searchTruncated,
        summary,
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const orderItemSchema = z.object({
  productId: z.string().optional().nullable(),
  variantId: z.string().optional().nullable(),
  productName: z.string().trim().min(1, '商品名称不能为空').max(120, '商品名称不能超过 120 个字符'),
  // v2.1.93：文本字段补长度上限（详见 src/lib/order-text-limits.ts）
  spec: z.string().max(ORDER_SHORT_TEXT_MAX, `规格不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  skuCode: z.string().max(ORDER_SHORT_TEXT_MAX, `货号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  barcode: z.string().max(ORDER_SHORT_TEXT_MAX, `条码不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  unit: z.string().max(ORDER_TINY_TEXT_MAX, `单位不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).default('件'),
  // v2.1.93：数量 Decimal(12,2)、换算率 Decimal(12,4)，超限在 zod 里就 400，不要等到写库 22003 → 500
  unitRate: z.number().finite().positive().max(MAX_DECIMAL_12_4, '单位换算率超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 4), '单位换算率最多支持 4 位小数').default(1),
  qty: z.number().finite().positive('数量必须大于 0').max(MAX_DECIMAL_12_2, '数量超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '数量最多支持 2 位小数'),
  unitPrice: z.number().finite().min(0, '单价不能为负').max(9_999_999_999.99, '单价超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '单价最多支持 2 位小数'),
  discountPercent: z.number().finite().min(0).max(100).refine((v) => hasAtMostDecimalPlaces(v, 2), '折扣比例最多支持 2 位小数').default(100),
  remark: z.string().max(ORDER_ITEM_REMARK_MAX, `明细备注不能超过 ${ORDER_ITEM_REMARK_MAX} 个字符`).optional().nullable(),
});

const createOrderSchema = z.object({
  orderType: z.enum(['SALE', 'RETURN', 'QUOTE']).default('SALE'),
  status: z.enum(['DRAFT', 'COMPLETED']).default('COMPLETED'),
  orderDate: optionalBusinessDateSchema,
  customerId: z.string().min(1, '请选择客户'),
  salespersonId: z.string().optional().nullable(),
  salespersonName: z.string().max(ORDER_TINY_TEXT_MAX, `业务员名称不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional(),
  discountPercent: z.number().finite().min(0).max(100).refine((v) => hasAtMostDecimalPlaces(v, 2), '整单折扣最多支持 2 位小数').default(100),
  freightAmount: z.number().finite().min(0).max(9_999_999_999.99, '运费超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '运费最多支持 2 位小数').default(0),
  receivedAmount: z.number().finite().min(0).max(9_999_999_999.99, '实收金额超出可处理范围').refine((v) => hasAtMostDecimalPlaces(v, 2), '实收金额最多支持 2 位小数').default(0),
  accountId: z.string().optional().nullable(),
  // v2.1.93：配送信息的长度上限（旧代码全裸，超长地址会被原样写库并出现在打印/导出里）
  deliveryCompany: z.string().max(ORDER_SHORT_TEXT_MAX, `物流公司不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  trackingNo: z.string().max(ORDER_SHORT_TEXT_MAX, `运单号不能超过 ${ORDER_SHORT_TEXT_MAX} 个字符`).optional().nullable(),
  deliveryAddress: z.string().max(ORDER_DELIVERY_ADDRESS_MAX, `收货地址不能超过 ${ORDER_DELIVERY_ADDRESS_MAX} 个字符`).optional().nullable(),
  receiverName: z.string().max(ORDER_TINY_TEXT_MAX, `收货人不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional().nullable(),
  receiverPhone: z.string().max(ORDER_TINY_TEXT_MAX, `收货电话不能超过 ${ORDER_TINY_TEXT_MAX} 个字符`).optional().nullable(),
  remark: z.string().max(ORDER_DOC_REMARK_MAX, `备注不能超过 ${ORDER_DOC_REMARK_MAX} 个字符`).optional().nullable(),
  attachments: z.array(z.string().refine(isValidAttachmentUploadReference, '附件必须使用本站上传的图片或 PDF 文件')).max(5).default([]),
  items: z.array(orderItemSchema).min(1, '请至少录入一行商品明细').max(500, '单张单据最多 500 行明细'),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const createPermissionError = requirePermission(auth.user, 'sales.create');
  if (createPermissionError) return createPermissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '开单数据校验失败' }, { status: 400 });
  }

  const d = parsed.data;
  const specializedPermissionError = d.orderType === 'RETURN'
    ? requirePermission(auth.user, 'sales.return.create')
    : d.orderType === 'QUOTE'
      ? requirePermission(auth.user, 'sales.quote.create')
      : null;
  if (specializedPermissionError) return specializedPermissionError;
  // v2.2.04：低于进货价开单要看 `sensitive.belowPurchase`。旧代码只在前端做了红字预警，
  // 接口层完全不拦：没有该权限的销售一样能以任意低价开单（毛利被负着往下扣）。退货单与
  // 报价单不涉及销售毛利，沿用原口径不拦（报价单只是报价，不改库存与欠款）。
  const canBelowPurchase = hasPermission(auth.user, BELOW_PURCHASE_PERMISSION);
  // v2.2.38：业务员必须指向账套里真实存在且启用中的账号，姓名一律用库里的账号姓名。
  // 旧代码直接采用前端传来的 salespersonId / salespersonName，能任意伪造业绩归属。
  let resolvedSalespersonId = auth.user.userId;
  let resolvedSalespersonName = auth.user.name;
  if (d.salespersonId && d.salespersonId !== auth.user.userId) {
    const sp = await prisma.user.findFirst({ where: { id: d.salespersonId, isActive: true }, select: { id: true, name: true } });
    if (!sp) return NextResponse.json({ error: '所选业务员不存在或已停用' }, { status: 400 });
    resolvedSalespersonId = sp.id;
    resolvedSalespersonName = sp.name;
  }
  const ip = getClientIp(req);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const settings = await tx.systemSetting.findUnique({ where: { id: 1 } });
      const allowNeg = settings?.allowNegativeStock ?? true;
      const autoCreate = settings?.autoCreateProduct ?? true;
      const roundingRule = settings?.roundingRule ?? 'NONE';

      // v2.1.84：全局咨询锁先于任何行锁。明细里有需要自动建档的商品时，本事务后面会取
      // `jh-erp:product-identity-unique`；若等到锁完 customers 行（下一句）再到循环里才取，
      // 就与「商品建档 / 商品导入 / 商品改档」的「咨询锁 → 行锁」顺序相反，并发时 AB/BA 死锁。
      // v2.1.88：判断只看请求里有没有无 productId 的行（与改单同一口径），不看 settings——
      // settings 虽然读在行锁之前，但把「要不要取锁」绑在它上面，会让关闭自动建档时并发建档
      // 仍然与开单交错（同一份商品查重结果就被两个事务各自用了一次）。
      if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);

      // 锁定客户行防并发欠款覆盖
      const lockedCustomers = await tx.$queryRaw<Array<{ id: string; name: string; is_default_walk_in: boolean; is_active: boolean; is_enabled: boolean }>>`
        SELECT id, name, is_default_walk_in, is_active, is_enabled FROM customers WHERE id = ${d.customerId} FOR UPDATE
      `;
      if (lockedCustomers.length === 0) throw new Error('所选客户不存在');
      // v2.1.88：已软删除的客户**任何单据类型**都不能再写（退货单也一样，否则应收冲减挂在一个
      // 已删除的档案上）；停用客户保留 v2.1.23 的退货豁免（便于处理历史单据）。
      const customerBlockReason = salesCreateCustomerBlockReason(d.orderType, {
        isActive: lockedCustomers[0].is_active,
        isEnabled: lockedCustomers[0].is_enabled,
      });
      if (customerBlockReason) throw new Error(customerBlockReason);
      const customer = decryptResultDeep(lockedCustomers)[0];

      // 确定商品列表（若开启自动新增商品，自动入库）
      const resolvedItems: Array<{
        lineNo: number;
        productId: string;
        variantId: string | null;
        productName: string;
        spec: string | null;
        skuCode: string | null;
        barcode: string | null;
        unit: string;
        unitRate: number;
        qty: number;
        unitPrice: number;
        discountPercent: number;
        amount: number;
        unitCost: number;
        costAmount: number;
        grossProfit: number;
        remark: string | null;
      }> = [];
      // v2.2.04：逐行记下进货价（商品或规格档案上的 purchase_price），供低于进货价开单的权限校验用；
      // 与 `resolvedItems` 同下标对齐。0 表示未设置，不参与校验。
      const linePurchasePrices: number[] = [];
      // v2.1.88：先把「没有 productId 的行」一次性解析成商品 ID（查重、多规格冲突、同单去重、建档），
      // 与 `PUT /api/sales/[id]` 调同一个函数，口径只写在 `src/lib/sales-product-autocreate.ts`。
      const productResolution = await resolveSalesOrderProductIds(tx, {
        schema: auth.user.tenantSchema,
        items: d.items,
        autoCreate,
      });

      for (let idx = 0; idx < d.items.length; idx++) {
        const row = d.items[idx];
        const autoProduct = productResolution.autoProducts[idx];
        let productId = row.productId || '';
        let unitCost = 0;
        let variantSpec: string | null = null;
        let unitProduct: { primaryUnit: string; multiUnits: unknown; barcode?: string | null; purchasePrice?: unknown; retailPrice?: unknown; wholesalePrice?: unknown } | null = null;
        let unitVariant: { specName?: string | null; skuCode?: string | null; barcode?: string | null; purchasePrice?: unknown; retailPrice?: unknown; wholesalePrice?: unknown; subPrices?: unknown } | null = null;
        // v2.2.78（M4）：快照字段默认取客户端输入，但仅用于本次自动新建的商品行；
        // 已有商品（及自动建档复用的同名同规格商品）一律以库内真实字段覆盖，防止伪造名称/货号/条码污染打印、导出与备份。
        let snapshot = {
          productName: row.productName,
          spec: row.spec || null,
          skuCode: row.skuCode || null,
          barcode: row.barcode || null,
        };

        if (autoProduct) {
          // v2.1.88：新商品的 variantId 守卫 / 同名同规格复用 / 多规格冲突拦截 / 同单去重 / 建档
          // 统一由 `resolveSalesOrderProductIds` 处理（与 `PUT /api/sales/[id]` 同一口径）。
          // `jh-erp:product-identity-unique` 已在本事务开头（锁 customers 之前）取到，这里不再重复取锁
          // ——重复取同一把事务级咨询锁虽然可重入，但会把顺序重新写在循环里，将来有人抄这段代码就会抄回
          // 「先锁客户再取咨询锁」。
          productId = autoProduct.productId;
          unitCost = autoProduct.unitCost;
          unitProduct = autoProduct.product;
          snapshot = resolveItemSnapshot(autoProduct.product);
        } else {
          const prod = await tx.product.findUnique({ where: { id: productId } });
          if (!prod) throw new Error(`第 ${idx + 1} 行商品不存在`);
          if (d.orderType !== 'RETURN' && !prod.isActive) throw new Error(`第 ${idx + 1} 行商品已停用，不能新建销售单`);
          unitProduct = prod;
          if (prod.hasMultiSpec && !row.variantId) throw new Error(`第 ${idx + 1} 行是多规格商品，必须选择具体规格`);
          if (!prod.hasMultiSpec && row.variantId) throw new Error(`第 ${idx + 1} 行单规格商品不能关联多规格变体`);
          if (row.variantId) {
            const variant = await tx.productVariant.findFirst({ where: { id: row.variantId, productId }, select: { id: true, specName: true, skuCode: true, initialCost: true, purchasePrice: true, retailPrice: true, wholesalePrice: true, barcode: true, subPrices: true, isDisabled: true } });
            if (!variant) throw new Error(`第 ${idx + 1} 行商品与所选规格不匹配`);
            if (d.orderType !== 'RETURN' && variant.isDisabled) throw new Error(`第 ${idx + 1} 行商品规格已停用，不能新建销售单`);
            variantSpec = variant.specName;
            unitCost = Number(variant.initialCost || variant.purchasePrice || 0);
            unitVariant = variant;
          } else {
            unitCost = Number(prod.costPrice || prod.purchasePrice || 0);
          }
          snapshot = resolveItemSnapshot(prod, unitVariant);
        }

        // 新商品只允许 1:1 单位换算的检查已在 `resolveSalesOrderProductIds` 里做到（与改单一致），
        // 走到这里 `unitProduct` 一定有值。
        linePurchasePrices.push(Number(unitVariant?.purchasePrice ?? unitProduct?.purchasePrice ?? 0));
        assertConfiguredOrderUnit(unitProduct, unitVariant, row.unit, row.unitRate, settings?.enableMultiUnit ?? true);
        const lineTotals = calculateOrderLineTotals({ qty: row.qty, unitRate: row.unitRate, unitPrice: row.unitPrice, discountPercent: row.discountPercent, lineNo: idx + 1 });
        const amount = lineTotals.amount;
        const costAmount = round2(lineTotals.baseQty * unitCost);
        const grossProfit = round2(amount - costAmount);
        // v2.1.93：行金额之外，成本金额与毛利同样是 Decimal(12,2) 列，也要在算出来的地方拦一道
        assertLineAmountWithinLimit(costAmount, idx + 1, '成本金额');
        assertLineAmountWithinLimit(grossProfit, idx + 1, '毛利');

        resolvedItems.push({
          lineNo: idx + 1,
          productId,
          variantId: row.variantId || null,
          productName: snapshot.productName,
          spec: variantSpec ?? snapshot.spec,
          skuCode: snapshot.skuCode,
          barcode: snapshot.barcode,
          unit: row.unit || '件',
          unitRate: lineTotals.unitRate,
          qty: lineTotals.qty,
          unitPrice: lineTotals.unitPrice,
          discountPercent: row.discountPercent,
          amount,
          unitCost,
          costAmount,
          grossProfit,
          remark: row.remark || null,
        });
      }

      const totalQty = round2(resolvedItems.reduce((s, r) => s + r.qty, 0));
      // v2.2.04：正式销售单里任何一行折后单价低于进货价，都要 `sensitive.belowPurchase`。
      // 明细行在这一步已经解析出商品 / 规格（下面锁商品后不再改售价），进货价取行上的商品或规格档案。
      if (d.orderType === 'SALE' && !canBelowPurchase) {
        const belowLineNo = firstBelowPurchaseLineNo(
          d.items.map((row, idx) => ({
            lineNo: idx + 1,
            unitPrice: resolvedItems[idx].unitPrice,
            unitRate: resolvedItems[idx].unitRate,
            discountPercent: row.discountPercent,
            purchasePrice: Number(linePurchasePrices[idx] ?? 0),
          })),
          d.discountPercent,
        );
        if (belowLineNo !== null) throw new BelowPurchasePriceError(belowLineNo);
      }
      // v2.1.93：合计数量是 Decimal(12,2)，单行合规也可能合计溢出
      assertQtyWithinLimit(totalQty, '销售单总数量');
      const goodsAmount = round2(resolvedItems.reduce((s, r) => s + r.amount, 0));
      const discountedAmount = round2(goodsAmount * (d.discountPercent / 100));
      // v2.1.93：每行金额各自合规也可能合计溢出（Decimal(12,2)），单据级再拦一道，
      // 否则到 `salesOrder.create` 才由 PostgreSQL 抛 22003 → 整个事务 500。
      assertDocumentAmountWithinLimit(goodsAmount, '商品金额合计');
      assertDocumentAmountWithinLimit(discountedAmount, '折后金额');
      const freightAmount = round2(d.freightAmount);
      const rawReceivable = round2(discountedAmount + freightAmount);
      assertDocumentAmountWithinLimit(rawReceivable, '应收金额');
      const receivableAmount = d.orderType === 'SALE' ? applyRoundingRule(rawReceivable, roundingRule) : rawReceivable;
      // v2.1.97：取整规则会把应收再挪一次（`ROUND_YUAN` 进位可超过原值），拦完原值仍可能溢出 Decimal(12,2)；
      // 取整后的值同样要在写库前拦一道，否则到 `salesOrder.create` 才由 PostgreSQL 抛 22003 → 整单 500。
      assertDocumentAmountWithinLimit(receivableAmount, '应收金额');
      const settlement = calculateSalesSettlement({
        orderType: d.orderType,
        status: d.status,
        isDefaultWalkIn: Boolean(customer.is_default_walk_in),
        receivableAmount,
        requestedReceivedAmount: d.receivedAmount,
      });
      const { receivedAmount, unpaidAmount, paymentStatus } = settlement;
      let totalCost = round2(resolvedItems.reduce((s, r) => s + r.costAmount, 0));
      let totalProfit = round2(receivableAmount - freightAmount - totalCost);
      assertDocumentAmountWithinLimit(totalCost, '成本金额合计');
      assertDocumentAmountWithinLimit(totalProfit, '毛利合计');

      const orderDate = parseBusinessDate(d.orderDate);
      const prefix = d.orderType === 'RETURN' ? 'XST' : d.orderType === 'QUOTE' ? 'BJD' : 'XSD';
      const orderNo = await generateDocNo(tx, prefix, orderDate);

      let accountId = d.orderType === 'QUOTE' ? null : d.accountId || null;
      if (receivedAmount > 0 && !accountId) {
        const defAcc = await tx.fundAccount.findFirst({ where: { isDefault: true, isActive: true } });
        accountId = defAcc?.id ?? null;
      }
      if (accountId && receivedAmount <= 0) {
        const existingAcc = await tx.fundAccount.findUnique({ where: { id: accountId }, select: { id: true } });
        if (!existingAcc) throw new Error('所选结算账户不存在');
      }

      // v2.1.81：统一全库锁序——主单据之前先锁 customers（上面已锁），本单涉及的
      // products（按 id 升序）→ product_variants（按 id 升序）→ fund_accounts。
      // 旧代码先锁 fund_accounts 再逐条锁 products，与进货/盘点/资金路由的顺序相反，
      // 并发时（A 单先账户后商品、B 单先商品后账户）会互相等待成死锁。
      const postsLedger = d.status === 'COMPLETED' && d.orderType !== 'QUOTE';
      const uniqueProdIds = postsLedger ? sortedUniqueIds(resolvedItems.map((i) => i.productId)) : [];
      if (postsLedger) {
        const uniqueVariantIds = sortedUniqueIds(resolvedItems.map((i) => i.variantId));
        await lockProducts(tx, uniqueProdIds);
        await lockProductVariants(tx, uniqueVariantIds);
        // v2.2.57：持锁后统一重读商品/规格最新成本与进货价，同步刷新行成本/毛利与低于进货价复检
        const lockedProductRows = uniqueProdIds.length
          ? await tx.product.findMany({
              where: { id: { in: uniqueProdIds } },
              select: { id: true, costPrice: true, purchasePrice: true },
            })
          : [];
        const lockedVariantRows = uniqueVariantIds.length
          ? await tx.productVariant.findMany({
              where: { id: { in: uniqueVariantIds } },
              select: { id: true, initialCost: true, purchasePrice: true },
            })
          : [];
        const lockedProductMap = new Map(lockedProductRows.map((p) => [p.id, p]));
        const lockedVariantMap = new Map(lockedVariantRows.map((v) => [v.id, v]));
        for (let idx = 0; idx < resolvedItems.length; idx++) {
          const resolved = resolvedItems[idx];
          const lockedUnitCost = resolved.variantId
            ? Number(lockedVariantMap.get(resolved.variantId)?.initialCost || lockedVariantMap.get(resolved.variantId)?.purchasePrice || 0)
            : Number(lockedProductMap.get(resolved.productId)?.costPrice || lockedProductMap.get(resolved.productId)?.purchasePrice || 0);
          const lockedBaseQty = round2(resolved.qty * resolved.unitRate);
          const lockedCostAmount = round2(lockedBaseQty * lockedUnitCost);
          const lockedGrossProfit = round2(resolved.amount - lockedCostAmount);
          assertLineAmountWithinLimit(lockedCostAmount, idx + 1, '成本金额');
          assertLineAmountWithinLimit(lockedGrossProfit, idx + 1, '毛利');
          resolved.unitCost = lockedUnitCost;
          resolved.costAmount = lockedCostAmount;
          resolved.grossProfit = lockedGrossProfit;
        }
        totalCost = round2(resolvedItems.reduce((s, r) => s + r.costAmount, 0));
        totalProfit = round2(receivableAmount - freightAmount - totalCost);
        assertDocumentAmountWithinLimit(totalCost, '成本金额合计');
        assertDocumentAmountWithinLimit(totalProfit, '毛利合计');
        // v2.2.13：持锁后重读商品/规格最新进货价复检低于进货价权限，消除锁前快照与并发调价之间的 TOCTOU
        if (d.orderType === 'SALE' && !canBelowPurchase) {
          const lockedBelowLineNo = firstBelowPurchaseLineNo(
            d.items.map((row, idx) => {
              const resolved = resolvedItems[idx];
              return {
                lineNo: idx + 1,
                unitPrice: row.unitPrice,
                unitRate: resolved.unitRate,
                discountPercent: row.discountPercent,
                purchasePrice: resolved.variantId
                  ? Number(lockedVariantMap.get(resolved.variantId)?.purchasePrice ?? 0)
                  : Number(lockedProductMap.get(resolved.productId)?.purchasePrice ?? 0),
              };
            }),
            d.discountPercent,
          );
          if (lockedBelowLineNo !== null) throw new BelowPurchasePriceError(lockedBelowLineNo);
        }
      }
      if (postsLedger && receivedAmount > 0) {
        if (!accountId) throw new Error('存在实收/退款金额时必须选择有效的结算账户');
        await lockFundAccounts(tx, [accountId]);
        const lockedAccount = await tx.fundAccount.findUnique({ where: { id: accountId }, select: { isActive: true, balance: true } });
        if (!lockedAccount?.isActive) throw new Error('所选结算账户不存在或已停用');
        if (d.orderType === 'RETURN' && round2(Number(lockedAccount.balance) - receivedAmount) < 0) throw new Error('退款金额超过锁定后的账户可用余额');
      }

      const order = await tx.salesOrder.create({
        data: {
          orderNo,
          orderType: d.orderType,
          status: d.status,
          orderDate,
          customerId: customer.id,
          customerName: customer.name,
          salespersonId: resolvedSalespersonId,
          salespersonName: resolvedSalespersonName,
          creatorId: auth.user.userId,
          creatorName: auth.user.name,
          totalQty,
          goodsAmount,
          discountPercent: d.discountPercent,
          discountedAmount,
          freightAmount,
          receivableAmount,
          receivedAmount,
          unpaidAmount,
          costAmount: totalCost,
          grossProfit: totalProfit,
          paymentStatus,
          accountId,
          deliveryCompany: d.deliveryCompany || null,
          trackingNo: d.trackingNo || null,
          deliveryAddress: d.deliveryAddress || null,
          receiverName: d.receiverName || null,
          receiverPhone: d.receiverPhone || null,
          remark: d.remark || null,
          attachments: d.attachments.slice(0, 5),
          items: { create: resolvedItems },
        },
        include: { items: true },
      });

      // 正式单据（非草稿、非报价单）：行级锁原子更新库存、欠款、资金账户、客户历史报价
      if (postsLedger) {
        const stockSign = d.orderType === 'RETURN' ? 1 : -1;

        // v1.36：抽出客户历史成交价记录，单规格与多规格明细都要记录（旧版多规格明细被 continue 跳过）
        // v1.37：历史成交价按商品+规格分别记录，并折算为每基本单位价格（避免按箱价被当成按个价带出）
        const recordCustomerPrice = async (pid: string, item: (typeof resolvedItems)[number]) => {
          if (d.orderType !== 'SALE') return;
          await recordCustomerSalePrice(tx, {
            customerId: customer.id,
            productId: pid,
            variantId: item.variantId,
            unitPrice: item.unitPrice,
            unitRate: item.unitRate,
            discountPercent: item.discountPercent,
          });
        };

        for (const pid of uniqueProdIds) {
          // 行锁已在建单前按统一顺序取齐（见 postsLedger 处的 lockProducts），这里只读当前值。
          // v2.1.96：连 `is_active` 一起读回来——事务外那段校验看的是打开表单时的快照，
          // 中间另一位员工可能刚把商品软删除；只改库存与写流水而不复查，就会把货“卖”到一个已删除的档案上。
          const lockedProds = await tx.$queryRaw<Array<{ id: string; name: string; stock_qty: number; has_multi_spec: boolean; is_active: boolean }>>`
            SELECT id, name, stock_qty::float8 AS stock_qty, has_multi_spec, is_active FROM products WHERE id = ${pid}
          `;
          if (lockedProds.length === 0) continue;
          // v2.1.97：`products.name` 是字段级加密列，`$queryRaw` 绕过了 Prisma 扩展的解密，
          // 拿到的 `name` 是 `enc:v1:...` 密文。旧代码把它直接拼进错误提示（「商品“enc:v1:…”已停用」），
          // 前端弹窗就把密文露给了用户。这里按同仓库的写法先解密再用。
          const lockedProd = decryptResultDeep(lockedProds)[0];
          // 退货单只进库存（不扣库存、不校验停用），非退货单持锁后必须仍是启用状态
          if (d.orderType !== 'RETURN' && lockedProd.is_active !== true) {
            throw new Error(`商品“${lockedProd.name}”已停用，不能新建销售单`);
          }
          let currentQty = lockedProd.stock_qty;
          const hasMultiSpec = lockedProd.has_multi_spec;

          const relatedItems = resolvedItems.filter((i) => i.productId === pid);
          for (const item of relatedItems) {
            const delta = round2(item.qty * item.unitRate * stockSign);
            if (hasMultiSpec && !item.variantId) throw new Error(`多规格商品“${item.productName}”缺少规格 ID，不能提交单据`);
            if (!hasMultiSpec && item.variantId) throw new Error(`单规格商品“${item.productName}”不能关联规格 ID`);
            if (item.variantId) {
              const variants = await tx.$queryRaw<Array<{ id: string; product_id: string; stock_qty: number; is_disabled: boolean }>>`
                SELECT id, product_id, stock_qty::float8 AS stock_qty, is_disabled FROM product_variants WHERE id = ${item.variantId}
              `;
              if (!variants[0] || variants[0].product_id !== pid) throw new Error(`商品“${item.productName}”与所选规格不匹配`);
              // v2.1.96：规格停用同样要在持锁后复查。事务外只看打开表单时的 `is_disabled`，
              // 中间停用掉的规格旧代码会照样出库（非退货单）。
              if (d.orderType !== 'RETURN' && variants[0].is_disabled === true) {
                throw new Error(`规格“${item.spec || item.productName}”已停用，不能新建销售单`);
              }
              const beforeQty = variants[0].stock_qty;
              const afterQty = round2(beforeQty + delta);
              if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`规格“${item.spec || item.productName}”本次出/入库后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
              if (!allowNeg && afterQty < 0) throw new Error(`规格“${item.spec || item.productName}”当前库存 ${beforeQty}，不允许负库存出库`);
              await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });
              await tx.inventoryLog.create({ data: { productId: pid, variantId: item.variantId, changeQty: delta, beforeQty, afterQty, unitCost: item.unitCost, bizType: d.orderType === 'RETURN' ? InventoryBizType.RETURN : InventoryBizType.SALE, bizId: order.id, bizNo: order.orderNo, operatorId: auth.user.userId, operatorName: auth.user.name, remark: `${d.orderType === 'RETURN' ? '销售退货入库' : '销售开单出库'} (${customer.name}) - ${item.spec || '规格'}` } });
              await recordCustomerPrice(pid, item);
              continue;
            }
            const afterQty = round2(currentQty + delta);
            if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)) throw new Error(`商品“${item.productName}”本次出/入库后库存超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
            if (!allowNeg && afterQty < 0) {
              throw new Error(`商品“${item.productName}”当前库存 ${currentQty}，不允许负库存出库`);
            }
            await tx.inventoryLog.create({
              data: {
                productId: pid,
                variantId: item.variantId,
                changeQty: delta,
                beforeQty: currentQty,
                afterQty,
                unitCost: item.unitCost,
                bizType: d.orderType === 'RETURN' ? InventoryBizType.RETURN : InventoryBizType.SALE,
                bizId: order.id,
                bizNo: order.orderNo,
                operatorId: auth.user.userId,
                operatorName: auth.user.name,
                remark: `${d.orderType === 'RETURN' ? '销售退货入库' : '销售开单出库'} (${customer.name})`,
              },
            });
            currentQty = afterQty;
            await recordCustomerPrice(pid, item);
          }

          if (hasMultiSpec) {
            const variants = await tx.productVariant.findMany({ where: { productId: pid }, select: { stockQty: true, specName: true } });
            currentQty = round2(variants.reduce((sum, v) => sum + Number(v.stockQty), 0));
            // v2.1.98：多规格父档案库存是各规格之和，合计也可能溢出 Decimal(12,2)
            if (exceedsDecimalLimit(currentQty, MAX_DECIMAL_12_2)) throw new Error(`多规格商品“${lockedProd.name}”的规格库存合计超出可处理范围（上限 ${MAX_DECIMAL_12_2_TEXT}），请调小数量或换算率`);
          }
          await tx.product.update({ where: { id: pid }, data: { stockQty: currentQty } });
        }

        // 原子更新客户累计欠款（v2.2.30：持锁后校验 Decimal(12,2) 上限，避免写库 22003 报错）
        const debtDelta = d.orderType === 'RETURN' ? -unpaidAmount : unpaidAmount;
        if (debtDelta !== 0) {
          const debtRows = await tx.$queryRaw<Array<{ debt_balance: number }>>`SELECT debt_balance::float8 AS debt_balance FROM customers WHERE id = ${customer.id}`;
          if (debtRows.length && exceedsDecimalLimit(round2(Number(debtRows[0].debt_balance) + debtDelta), MAX_DECIMAL_12_2)) {
            throw new Error(`客户累计欠款超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
          }
          await tx.customer.update({
            where: { id: customer.id },
            data: { debtBalance: { increment: debtDelta } },
          });
        }

        // 随单收款/退款流水与资金账户余额更新
        if (receivedAmount > 0 && accountId) {
          const isReturn = d.orderType === 'RETURN';
          const flowNo = await generateDocNo(tx, isReturn ? 'FKD' : 'SKD', orderDate);
          if (!isReturn) {
            const accRows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}`;
            if (accRows.length && exceedsDecimalLimit(round2(Number(accRows[0].balance) + receivedAmount), MAX_DECIMAL_12_2)) {
              throw new Error(`资金账户余额超出可处理范围（上限 ¥${MAX_DECIMAL_12_2_TEXT}）`);
            }
          }
          await tx.fundAccount.update({
            where: { id: accountId },
            data: { balance: isReturn ? { decrement: receivedAmount } : { increment: receivedAmount } },
          });
          await tx.fundFlow.create({
            data: {
              flowNo,
              flowType: isReturn ? FundFlowType.SALE_REFUND : FundFlowType.SALE_RECEIPT,
              direction: isReturn ? FundDirection.OUT : FundDirection.IN,
              accountId,
              amount: receivedAmount,
              customerId: customer.id,
              salesOrderId: order.id,
              bizDate: orderDate,
              operatorId: auth.user.userId,
              operatorName: auth.user.name,
              remark: `${order.orderNo} 随单${isReturn ? '退款' : '收款'}`,
            },
          });
        }
      }

      await writeAuditLog(
        {
          userId: auth.user.userId,
          username: auth.user.username,
          action: d.status === 'DRAFT' ? 'ORDER_DRAFT' : 'ORDER_CREATE',
          entityType: 'SalesOrder',
          entityId: order.id,
          ipAddress: ip,
          summary: `${d.status === 'DRAFT' ? '挂单暂存' : '开立'}${order.orderNo}（客户:${customer.name}，应收:¥${receivableAmount}，实收:¥${receivedAmount}，挂账:¥${unpaidAmount}）`,
        },
        tx
      );

      // v2.1.91：保存后马上打印的「累计欠款」要拿**本单入库后**的实时欠款（上面刚 increment 过）；
      // 旧接口只回 order.items，前端只能用表单里重置前的客户对象，改单/退货/预收款时打印欠款全错。
      // 同时带上结算账户名给打印模板的 `account_name`。
      const freshCustomer = await tx.customer.findUnique({
        where: { id: customer.id },
        select: { id: true, name: true, debtBalance: true },
      });
      const freshAccount = accountId
        ? await tx.fundAccount.findUnique({ where: { id: accountId }, select: { id: true, name: true } })
        : null;
      return { ...order, customer: freshCustomer, account: freshAccount };
    });

    void dispatchTenantNotification(auth.user.tenantSchema, 'sales_created', {
      docNo: created.orderNo, amount: created.receivableAmount, operator: auth.user.name,
    });
    return NextResponse.json(serializeForRole({ order: created }, auth.user.role, auth.user.permissions), { status: 201 });  } catch (err) {
    if (err instanceof BelowPurchasePriceError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    const message = safeErrorMessage(err, '保存销售单失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
