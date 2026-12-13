import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { parsePagination } from '@/lib/money';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { hasNameConflict, normalizeUniqueName } from '@/lib/name-identity';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal } from '@/lib/decimal-validation';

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

  const where = {
    isActive: true,
    ...(q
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
  phone: z.string().optional().nullable(),
  contact: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  payableBalance: z.number().refine((value) => isNonNegativeDecimal(value, 12, 2), '初始应付金额必须为非负且符合 Decimal(12,2) 精度范围').default(0),
  remark: z.string().optional().nullable(),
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
  phone: z.string().optional().nullable(),
  contact: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  remark: z.string().optional().nullable(),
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
  const existingSup = await prisma.supplier.findUnique({ where: { id: d.id } });
  let supplier: Awaited<ReturnType<typeof prisma.supplier.update>>;
  try {
    supplier = await prisma.$transaction(async (tx) => {
      if (!existingSup || normalizeUniqueName(existingSup.name) !== normalizeUniqueName(d.name)) {
        const lockName = 'jh-erp:supplier-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const otherNames = await tx.supplier.findMany({ where: { id: { not: d.id } }, select: { name: true } });
        if (hasNameConflict(d.name, otherNames.map((item) => item.name))) throw new Error('SUPPLIER_NAME_DUPLICATE');
      }
      const saved = await tx.supplier.update({
        where: { id: d.id },
        data: {
          name: d.name,
          pinyin: toPinyinInitials(d.name),
          ...(hasPermission(auth.user, 'sensitive.customerPhone')
            ? { phone: d.phone ?? null, contact: d.contact ?? null }
            : {}),
          ...(hasPermission(auth.user, 'sensitive.customerAddress')
            ? { address: d.address ?? null, remark: d.remark ?? null }
            : {}),
        },
      });
      if (!existingSup || existingSup.name !== d.name) {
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
  if (Number(existing.payableBalance) > 0) {
    return NextResponse.json({ error: `该供应商尚有 ¥${Number(existing.payableBalance).toFixed(2)} 应付欠款，结清后再删除` }, { status: 400 });
  }

  await prisma.supplier.update({
    where: { id },
    data: { isActive: false },
  });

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
