import { NextRequest, NextResponse } from 'next/server';
import { round2 } from '@/lib/money';
import { generateDocNo } from '@/lib/sequence';
import { Prisma, UserRole } from '@/generated/prisma/client';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination } from '@/lib/money';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { hasNameConflict, normalizeUniqueName } from '@/lib/name-identity';
import { CUSTOMER_CACHED_SORT_FIELDS, limitIds, listCustomerNames, pageIdsBySortKey, searchCustomers } from '@/lib/search-cache';
import { appendCustomerIdTieBreaker, buildCustomerSearchWhere, CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT } from '@/lib/customer-search.mjs';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal } from '@/lib/decimal-validation';
import { hasAtMostDecimalPlaces } from '@/lib/input-bounds';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const loadAll = sp.get('all') === '1';
  const { page, pageSize, skip, take } = parsePagination(sp);
  const q = (sp.get('q') || '').trim();
  const sort = sp.get('sort') || (loadAll ? 'picker' : 'debt'); // debt | updated | picker
  const onlyDebtors = sp.get('onlyDebtors') === '1';
  // v2.1.23：默认只返回启用中的客户（开单 / 选择客户场景）；客户管理、对账、筛选等传 includeDisabled=1 同时返回已停用客户
  const includeDisabled = sp.get('includeDisabled') === '1';
  const requestedSortBy = sp.get('sortBy') || '';
  const sortDirection = sp.get('sortDir') === 'asc' ? 'asc' : 'desc';
  const sortableFields = new Set(['name', 'contact', 'phone', 'address', 'paymentTerms', 'creditLimit', 'debtBalance', 'updatedAt']);
  const canViewCustomerDebt = auth.user.role === UserRole.ADMIN || auth.user.permissions?.['sensitive.customerDebt'] === true;
  const canViewCustomerPhone = auth.user.role === UserRole.ADMIN || auth.user.permissions?.['sensitive.customerPhone'] === true;
  const canViewCustomerAddress = auth.user.role === UserRole.ADMIN || auth.user.permissions?.['sensitive.customerAddress'] === true;
  if (onlyDebtors && !canViewCustomerDebt) {
    return NextResponse.json({ error: '无权查看欠款客户名单' }, { status: 403 });
  }
  let sortBy = sortableFields.has(requestedSortBy) ? requestedSortBy : '';
  if ((sortBy === 'debtBalance' || sortBy === 'creditLimit') && !canViewCustomerDebt) sortBy = '';
  if ((sortBy === 'phone' || sortBy === 'contact') && !canViewCustomerPhone) sortBy = '';
  if (sortBy === 'address' && !canViewCustomerAddress) sortBy = '';
  const querySort = (requestedSortBy === 'debtBalance' || requestedSortBy === 'creditLimit') && !canViewCustomerDebt ? 'updated' : sort;

  const where: Prisma.CustomerWhereInput = { isActive: true };
  if (q) {
    // v1.36：客户名称/拼音/电话/联系人均为密文，改为在内存已解密索引中匹配 ID（无电话权限的员工不能按电话/联系人反查）
    const matched = limitIds(await searchCustomers(auth.user.tenantSchema, q, {
      activeOnly: true,
      fields: canViewCustomerPhone ? ['name', 'pinyin', 'phone', 'contact'] : ['name', 'pinyin'],
    }), CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT);
    // ID 快路径上限被触及时恢复相同的解密 contains 条件；绝不能静默少算客户或截断分页。
    Object.assign(where, buildCustomerSearchWhere(matched, q, canViewCustomerPhone));
  }
  if (onlyDebtors) {
    where.debtBalance = { gt: 0 };
  }
  if (!includeDisabled) {
    where.isEnabled = true;
  }

  const orderBy: Prisma.CustomerOrderByWithRelationInput[] =
    querySort === 'picker'
      ? canViewCustomerDebt
        ? [{ isDefaultWalkIn: 'desc' }, { isDefaultWholesale: 'desc' }, { debtBalance: 'desc' }, { updatedAt: 'desc' }]
        : [{ isDefaultWalkIn: 'desc' }, { isDefaultWholesale: 'desc' }, { updatedAt: 'desc' }]
      : querySort === 'debt' && canViewCustomerDebt
      ? [{ debtBalance: 'desc' }, { isDefaultWalkIn: 'desc' }, { isDefaultWholesale: 'desc' }, { updatedAt: 'desc' }]
      : [{ isDefaultWalkIn: 'desc' }, { isDefaultWholesale: 'desc' }, { updatedAt: 'desc' }];
  appendCustomerIdTieBreaker(orderBy);

  // 自动同步默认零售客户与默认批发客户（保证设置改名立即生效，且零售客户/批发客户始终就绪）
  try {
    // v1.36 快速路径：默认零售/批发客户均已就绪且无需改名时，跳过加全局锁 + 全量读取客户表的同步事务
    const defaults = await prisma.customer.findMany({
      where: { OR: [{ isDefaultWalkIn: true }, { isDefaultWholesale: true }] },
      select: { id: true, name: true, isDefaultWalkIn: true, isDefaultWholesale: true, isActive: true },
    });
    const defaultsReady =
      defaults.some((c) => c.isDefaultWalkIn && c.isActive && c.name !== '零售散客') &&
      defaults.some((c) => c.isDefaultWholesale && c.isActive);
    if (!defaultsReady) {
      const sysSet = await prisma.systemSetting.findUnique({
        where: { id: 1 },
        select: { defaultCustomerName: true, defaultWholesaleCustomerName: true },
      });
      const retailName = (sysSet?.defaultCustomerName || '零售客户').trim() || '零售客户';
      const wholesaleName = (sysSet?.defaultWholesaleCustomerName || '批发客户').trim() || '批发客户';

      await prisma.$transaction(async (tx) => {
        const lockName = 'jh-erp:customer-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const customers = await tx.customer.findMany({
          select: { id: true, name: true, isDefaultWalkIn: true, isDefaultWholesale: true, isActive: true },
        });
        let walkIn = customers.find((customer) => customer.isDefaultWalkIn);
        const wholesale = customers.find((customer) => customer.isDefaultWholesale);

        if (walkIn && walkIn.name === '零售散客' && !customers.some((customer) => customer.id !== walkIn?.id && normalizeUniqueName(customer.name) === normalizeUniqueName(retailName))) {
          await tx.customer.update({ where: { id: walkIn.id }, data: { name: retailName, pinyin: toPinyinInitials(retailName), isActive: true } });
          walkIn = { ...walkIn, name: retailName, isActive: true };
        }

        if (!walkIn) {
          const candidate = customers.find((customer) => !customer.isDefaultWholesale && normalizeUniqueName(customer.name) === normalizeUniqueName(retailName));
          if (candidate) {
            await tx.customer.update({ where: { id: candidate.id }, data: { isDefaultWalkIn: true, isActive: true } });
          } else if (!customers.some((customer) => normalizeUniqueName(customer.name) === normalizeUniqueName(retailName))) {
            await tx.customer.create({
              data: { name: retailName, pinyin: toPinyinInitials(retailName), isDefaultWalkIn: true, creditLimit: 0, debtBalance: 0, isActive: true },
            });
          }
        } else if (!walkIn.isActive) {
          await tx.customer.update({ where: { id: walkIn.id }, data: { isActive: true } });
        }

        if (!wholesale) {
          const candidate = customers.find((customer) => !customer.isDefaultWalkIn && normalizeUniqueName(customer.name) === normalizeUniqueName(wholesaleName));
          if (candidate) {
            await tx.customer.update({ where: { id: candidate.id }, data: { isDefaultWholesale: true, isActive: true } });
          } else if (!customers.some((customer) => normalizeUniqueName(customer.name) === normalizeUniqueName(wholesaleName))) {
            await tx.customer.create({
              data: { name: wholesaleName, pinyin: toPinyinInitials(wholesaleName), isDefaultWholesale: true, creditLimit: 0, debtBalance: 0, isActive: true },
            });
          }
        } else if (!wholesale.isActive) {
          await tx.customer.update({ where: { id: wholesale.id }, data: { isActive: true } });
        }
      }, { maxWait: 15_000, timeout: 120_000 });
    }
  } catch (err) {
    console.warn('[ERP][CUSTOMERS] 同步默认批发客户状态失败：', err instanceof Error ? err.message : err);
  }

  // v1.37：按明文列（额度/欠款/更新时间）排序走 SQL；按加密列排序只取 ID，用内存已解密排序键排好本页后再取整行
  const schemaName = auth.user.tenantSchema;
  const pageSkip = loadAll ? 0 : skip;
  const pageTake = loadAll ? 5000 : take;
  const cachedSort = sortBy && (CUSTOMER_CACHED_SORT_FIELDS as readonly string[]).includes(sortBy);
  const [total, debtAgg] = await Promise.all([
    prisma.customer.count({ where }),
    canViewCustomerDebt
      ? prisma.customer.aggregate({ where, _sum: { debtBalance: true } })
      : Promise.resolve(null),
  ]);
  let items;
  if (cachedSort) {
    const idRows = await prisma.customer.findMany({ where, select: { id: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
    const pageIds = await pageIdsBySortKey('customer', schemaName, idRows.map((r) => r.id), sortBy, sortDirection, pageSkip, pageTake);
    const pageRows = pageIds.length ? await prisma.customer.findMany({ where: { id: { in: pageIds } } }) : [];
    const byId = new Map(pageRows.map((r) => [r.id, r]));
    items = pageIds.map((id) => byId.get(id)).filter((r) => r !== undefined);
  } else {
    items = await prisma.customer.findMany({
      where,
      orderBy: sortBy ? [{ [sortBy]: sortDirection } as Prisma.CustomerOrderByWithRelationInput, { updatedAt: 'desc' }, { id: 'asc' }] : orderBy,
      skip: pageSkip,
      take: pageTake,
    });
  }

  return NextResponse.json(
    serializeForRole(
      {
        items,
        total,
        totalDebt: debtAgg?._sum.debtBalance ?? 0,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const createCustomerSchema = z.object({
  name: z.string().trim().min(1, '客户名称不能为空').max(100),
  phone: z.string().trim().max(32).optional().nullable(),
  contact: z.string().trim().max(50).optional().nullable(),
  address: z.string().trim().max(200).optional().nullable(),
  creditLimit: z.number().refine((value) => isNonNegativeDecimal(value, 12, 2), '信用额度必须为非负且符合 Decimal(12,2) 精度范围').default(0),
  // v1.37：期初欠款（负数=期初预收），会生成一张期初欠款单留痕，一键校准会计入它
  debtBalance: z.number().finite('期初欠款必须是有效数字').min(-99999999).max(99999999)
    .refine((value) => hasAtMostDecimalPlaces(value, 2), '期初欠款最多支持两位小数').default(0),
  paymentTerms: z.string().trim().max(50).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'customers.create');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createCustomerSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '客户参数错误' }, { status: 400 });
  }

  const d = parsed.data;
  if (d.creditLimit !== 0 && !hasPermission(auth.user, 'sensitive.customerDebt')) {
    return NextResponse.json({ error: '无权录入客户信用额度' }, { status: 403 });
  }
  if (d.debtBalance !== 0 && auth.user.role !== UserRole.ADMIN && auth.user.permissions?.['sensitive.customerDebt'] !== true) {
    return NextResponse.json({ error: '无权录入客户期初欠款' }, { status: 403 });
  }
  let customer: Awaited<ReturnType<typeof prisma.customer.create>>;
  try {
    customer = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:customer-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
      // v1.36：名称为密文，改用内存已解密索引（加锁后刷新，能看到已提交的并发新建）
      const existingNames = await listCustomerNames(auth.user.tenantSchema, tx);
      if (hasNameConflict(d.name, existingNames)) throw new Error('CUSTOMER_NAME_DUPLICATE');

      // v2.1.91：主表欠款、审计日志、期初欠款单统一用同一取整口径，避免分差。
      const openingAmount = round2(d.debtBalance);
      const created = await tx.customer.create({
        data: {
          name: d.name,
          pinyin: toPinyinInitials(d.name),
          phone: d.phone || null,
          contact: d.contact || null,
          address: d.address || null,
          creditLimit: d.creditLimit,
          debtBalance: openingAmount,
          paymentTerms: d.paymentTerms || null,
          remark: d.remark || null,
        },
      });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'CUSTOMER_CREATE',
        entityType: 'Customer',
        entityId: created.id,
        ipAddress: getClientIp(req),
        summary: `新建客户：${created.name}（期初欠款 ¥${openingAmount}）`,
      }, tx);
      if (openingAmount !== 0) {
        const bizDate = new Date();
        const docNo = await generateDocNo(tx, 'QCQ', bizDate);
        await tx.customerOpeningDebt.create({
          data: {
            docNo,
            customerId: created.id,
            amount: openingAmount,
            bizDate,
            operatorId: auth.user.userId,
            operatorName: auth.user.name,
            remark: openingAmount < 0 ? '新建客户时录入的期初预收' : '新建客户时录入的期初欠款',
          },
        });
      }
      return created;
    }, { maxWait: 15_000, timeout: 30_000 });
  } catch (err) {
    if (err instanceof Error && err.message === 'CUSTOMER_NAME_DUPLICATE') {
      return NextResponse.json({ error: `客户名称「${d.name}」已存在，不能重复创建` }, { status: 409 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ customer }, auth.user.role, auth.user.permissions), { status: 201 });
}
