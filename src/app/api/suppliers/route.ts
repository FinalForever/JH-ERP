import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination } from '@/lib/money';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { limitIds, searchSuppliers } from '@/lib/search-cache';
import { hasNameConflict } from '@/lib/name-identity';
import { safeErrorMessage } from '@/lib/api-error';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal } from '@/lib/decimal-validation';
import { lockPurchaseOrdersOfSupplier, lockSuppliers } from '@/lib/row-locks';
import { supplierSoftDeleteBlockReason } from '@/lib/supplier-soft-delete';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'suppliers.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const sp = req.nextUrl.searchParams;
  const { page, pageSize, skip, take } = parsePagination(sp);
  const q = (sp.get('q') || '').trim();
  const canViewSupplierDebt = hasPermission(auth.user, 'sensitive.supplierDebt');
  const canViewSupplierPhone = hasPermission(auth.user, 'sensitive.customerPhone');

  // v2.2.64：复用内存 searchSuppliers 索引并严格按 canViewSupplierPhone 门控 contact 字段，避免并发触发 3 次全表密文扫描
  let cachedSupplierIds: string[] | null = null;
  if (q) {
    const matched = limitIds(
      await searchSuppliers(auth.user.tenantSchema, q, {
        activeOnly: true,
        fields: canViewSupplierPhone ? ['name', 'pinyin', 'contact'] : ['name', 'pinyin'],
      }),
      20000,
    );
    if (!matched.truncated) cachedSupplierIds = matched.ids;
  }
  const where = {
    isActive: true,
    ...(cachedSupplierIds !== null
      ? { id: { in: cachedSupplierIds } }
      : q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' as const } },
              { pinyin: { contains: q.toLowerCase() } },
              ...(canViewSupplierPhone ? [{ contact: { contains: q, mode: 'insensitive' as const } }] : []),
            ],
          }
        : {}),
  };
  const orderBy = canViewSupplierDebt
    ? [{ payableBalance: 'desc' as const }, { updatedAt: 'desc' as const }]
    : [{ updatedAt: 'desc' as const }, { id: 'asc' as const }];

  const [items, total, agg] = await Promise.all([
    prisma.supplier.findMany({ where, orderBy, skip, take }),
    prisma.supplier.count({ where }),
    canViewSupplierDebt
      ? prisma.supplier.aggregate({ where, _sum: { payableBalance: true } })
      : Promise.resolve(null),
  ]);

  return NextResponse.json(
    serializeForRole(
      {
        items,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        ...(canViewSupplierDebt ? { totalPayable: agg?._sum.payableBalance ?? 0 } : {}),
      },
      auth.user.role,
      auth.user.permissions
    )
  );
}

const createSupplierSchema = z.object({
  name: z.string().trim().min(1, '供应商名称不能为空').max(100),
  phone: z.string().trim().max(32).optional().nullable(),
  contact: z.string().trim().max(50).optional().nullable(),
  address: z.string().trim().max(200).optional().nullable(),
  payableBalance: z.number().refine((value) => isNonNegativeDecimal(value, 12, 2), '初始应付金额必须为非负且符合 Decimal(12,2) 精度范围').default(0),
  remark: z.string().trim().max(500).optional().nullable(),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'suppliers.manage');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createSupplierSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });

  const d = parsed.data;
  const payableBalance = d.payableBalance;
  if (payableBalance !== 0 && !hasPermission(auth.user, 'sensitive.supplierDebt')) {
    return NextResponse.json({ error: '无权录入供应商期初应付' }, { status: 403 });
  }
  let supplier: Awaited<ReturnType<typeof prisma.supplier.create>>;
  try {
    supplier = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:supplier-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
      const existingNames = await tx.supplier.findMany({ select: { name: true } });
      if (hasNameConflict(d.name, existingNames.map((item) => item.name))) throw new Error('SUPPLIER_NAME_DUPLICATE');
      const created = await tx.supplier.create({
        data: {
          name: d.name,
          pinyin: toPinyinInitials(d.name),
          phone: d.phone || null,
          contact: d.contact || null,
          address: d.address || null,
          payableBalance,
          remark: d.remark || null,
        },
      });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'SUPPLIER_CREATE',
        entityType: 'Supplier',
        entityId: created.id,
        ipAddress: getClientIp(req),
        summary: `新建供应商：${created.name}`,
      }, tx);
      return created;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'SUPPLIER_NAME_DUPLICATE') {
      return NextResponse.json({ error: `供应商名称「${d.name}」已存在，不能重复创建` }, { status: 409 });
    }
    throw err;
  }

  return NextResponse.json(serializeForRole({ supplier }, auth.user.role, auth.user.permissions), { status: 201 });
}

const updateSupplierSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, '供应商名称不能为空').max(100),
  phone: z.string().trim().max(32).optional().nullable(),
  contact: z.string().trim().max(50).optional().nullable(),
  address: z.string().trim().max(200).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
});

export async function PATCH(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError2 = requirePermission(auth.user, 'suppliers.manage');
  if (permissionError2) return permissionError2;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateSupplierSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });

  const d = parsed.data;
  let supplier: Awaited<ReturnType<typeof prisma.supplier.update>>;
  try {
    supplier = await prisma.$transaction(async (tx) => {
      // v2.1.90：存在性与「是否改名」都在事务内、锁之后重读判定。
      // 旧代码用事务外快照算 nameChanged：并发下改名判定可能过期，供应商被并发删除时还会
      // 直接落到 `tx.supplier.update` 抛 Prisma P2025 → 500（前端只看到「服务器错误」）。
      // 锁序按全库统一：咨询锁 → 历史进货单（主单据）→ suppliers 行；快照说不改名、锁定后却发现
      // 名字变了（并发改名），不在这里倒序补锁，直接让客户端重试。
      const snapshot = await tx.supplier.findUnique({ where: { id: d.id }, select: { name: true } });
      if (!snapshot) throw new Error('SUPPLIER_NOT_FOUND');
      // v2.1.91：`mayRename` / `nameChanged` 是「要不要加单据锁并回写历史单据名」的判断，必须是精确比较——
      // 只改大小写或首尾空白时 `normalizeUniqueName` 认为没变，于是跳过锁与回写，历史进货单还留着旧写法；
      // 查重（`hasNameConflict`）继续用归一化口径，两者职责不同。
      const mayRename = snapshot.name !== d.name;
      if (mayRename) {
        const lockName = 'jh-erp:supplier-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        await lockPurchaseOrdersOfSupplier(tx, d.id);
      }
      await lockSuppliers(tx, [d.id]);
      const existingSup = await tx.supplier.findUnique({ where: { id: d.id } });
      if (!existingSup) throw new Error('SUPPLIER_NOT_FOUND');
      // v2.1.91：已软删除的供应商不再接受改名/改联系人——档案在列表与对账里都看不到，
      // 改了也只能从回收站恢复后才被发现；需要修改请先恢复档案。
      if (!existingSup.isActive) throw new Error('SUPPLIER_DELETED');
      const nameChanged = existingSup.name !== d.name;
      if (nameChanged && !mayRename) throw new Error('SUPPLIER_RENAME_RETRY');
      if (nameChanged) {
        const otherNames = await tx.supplier.findMany({ where: { id: { not: d.id } }, select: { name: true } });
        if (hasNameConflict(d.name, otherNames.map((item) => item.name))) throw new Error('SUPPLIER_NAME_DUPLICATE');
      }
      const saved = await tx.supplier.update({
        where: { id: d.id },
        data: {
          name: d.name,
          pinyin: toPinyinInitials(d.name),
          ...(hasPermission(auth.user, 'sensitive.customerPhone')
            ? {
                ...(d.phone !== undefined ? { phone: d.phone ?? null } : {}),
                ...(d.contact !== undefined ? { contact: d.contact ?? null } : {}),
              }
            : {}),
          ...(hasPermission(auth.user, 'sensitive.customerAddress')
            ? {
                ...(d.address !== undefined ? { address: d.address ?? null } : {}),
                ...(d.remark !== undefined ? { remark: d.remark ?? null } : {}),
              }
            : {}),
        },
      });
      if (nameChanged) {
        await tx.purchaseOrder.updateMany({
          where: { supplierId: d.id },
          data: { supplierName: d.name },
        });
      }
      return saved;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'SUPPLIER_NAME_DUPLICATE') {
      return NextResponse.json({ error: '该供应商名称已被使用，不能重复保存' }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'SUPPLIER_NOT_FOUND') {
      return NextResponse.json({ error: '供应商不存在或已被其他操作删除，请刷新后重试' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'SUPPLIER_DELETED') {
      return NextResponse.json({ error: '该供应商已删除，请先在供应商档案中恢复后再修改' }, { status: 400 });
    }
    if (err instanceof Error && err.message === 'SUPPLIER_RENAME_RETRY') {
      return NextResponse.json({ error: '供应商名称在保存过程中被其他操作修改，请刷新后重试' }, { status: 409 });
    }
    throw err;
  }

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'SUPPLIER_UPDATE',
    entityType: 'Supplier',
    entityId: supplier.id,
    ipAddress: getClientIp(req),
    summary: `编辑供应商：${supplier.name}`,
  });

  return NextResponse.json(serializeForRole({ supplier }, auth.user.role, auth.user.permissions));
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError3 = requirePermission(auth.user, 'suppliers.manage');
  if (permissionError3) return permissionError3;
  enterTenantSchema(auth.user.tenantSchema);

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) return NextResponse.json({ error: '缺少供应商 ID' }, { status: 400 });

  const existing = await prisma.supplier.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: '供应商不存在' }, { status: 404 });
  // v2.1.85：旧代码只拦 `payableBalance > 0`，负应付（预付/多付）会直接放行；而且判定用的是事务外读的余额。
  // 现在先按全库统一锁序 `lockSuppliers` 锁住该行，持锁重读后按 |应付| <= 0.005 判，正负两个方向都拦。
  try {
    await prisma.$transaction(async (tx) => {
      await lockSuppliers(tx, [id]);
      const locked = await tx.supplier.findUnique({ where: { id } });
      if (!locked) throw new Error('供应商不存在或已被其他操作删除，请刷新后重试');
      const blockReason = supplierSoftDeleteBlockReason(locked);
      if (blockReason) throw new Error(blockReason);
      await tx.supplier.update({
        where: { id },
        data: { isActive: false },
      });
    });
  } catch (err) {
    return NextResponse.json({ error: safeErrorMessage(err, '删除供应商失败') }, { status: 400 });
  }

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'SUPPLIER_DELETE',
    entityType: 'Supplier',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `删除供应商：${existing.name}`,
  });

  return NextResponse.json({ ok: true });
}
