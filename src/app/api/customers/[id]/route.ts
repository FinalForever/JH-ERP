import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { hasNameConflict, normalizeUniqueName } from '@/lib/name-identity';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const customer = await prisma.customer.findUnique({
    where: { id },
    include: {
      customerPrices: {
        include: {
          product: {
            select: { id: true, name: true, spec: true, skuCode: true, primaryUnit: true, wholesalePrice: true, retailPrice: true },
          },
        },
        orderBy: { updatedAt: 'desc' },
      },
    },
  });
  if (!customer) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

  const unpaidOrders = await prisma.salesOrder.findMany({
    where: {
      customerId: id,
      status: 'COMPLETED',
      orderType: 'SALE',
      unpaidAmount: { gt: 0 },
    },
    orderBy: { orderDate: 'asc' },
    select: {
      id: true,
      orderNo: true,
      orderDate: true,
      receivableAmount: true,
      receivedAmount: true,
      unpaidAmount: true,
      paymentStatus: true,
      remark: true,
    },
  });

  return NextResponse.json(serializeForRole({ customer, unpaidOrders }, auth.user.role, auth.user.permissions));
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'customers.edit');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema || 'public');
  try {
    const body = await req.json();
    enterTenantSchema(auth.user.tenantSchema || 'public');

    if (body.upsertPrice && body.productId) {
      // v1.37：可按规格设置专属价（variantId 为空表示单规格商品）
      const variantKey = body.variantId ? String(body.variantId) : '';
      const cp = await prisma.customerPrice.upsert({
        where: { customerId_productId_variantKey: { customerId: id, productId: String(body.productId), variantKey } },
        update: {
          customPrice: Number(body.customPrice ?? 0),
          lastDiscount: Number(body.lastDiscount ?? 100),
        },
        create: {
          customerId: id,
          productId: String(body.productId),
          variantKey,
          customPrice: Number(body.customPrice ?? 0),
          lastDiscount: Number(body.lastDiscount ?? 100),
        },
      });
      return NextResponse.json(serializeForRole({ customerPrice: cp }, auth.user.role, auth.user.permissions));
    }

    const existing = await prisma.customer.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    const data: Record<string, unknown> = {};
    if (typeof body.name === 'string' && body.name.trim()) {
      data.name = body.name.trim();
      data.pinyin = toPinyinInitials(body.name.trim());
    }
    if (body.phone !== undefined) data.phone = body.phone ? String(body.phone).trim() : null;
    if (body.contact !== undefined) data.contact = body.contact ? String(body.contact).trim() : null;
    if (body.address !== undefined) data.address = body.address ? String(body.address).trim() : null;
    if (typeof body.creditLimit === 'number' && Number.isFinite(body.creditLimit)) {
      data.creditLimit = body.creditLimit;
    }
    if (body.paymentTerms !== undefined) data.paymentTerms = body.paymentTerms ? String(body.paymentTerms).trim() : null;
    if (body.remark !== undefined) data.remark = body.remark ? String(body.remark).trim() : null;
    if (typeof body.isActive === 'boolean') data.isActive = body.isActive;
    // v2.1.23：停用 / 启用。系统默认零售客户 / 批发客户不能停用
    if (typeof body.isEnabled === 'boolean') {
      if (!body.isEnabled && (existing.isDefaultWalkIn || existing.isDefaultWholesale)) {
        return NextResponse.json({ error: '系统默认零售客户/批发客户不能停用' }, { status: 400 });
      }
      data.isEnabled = body.isEnabled;
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (typeof data.name === 'string' && normalizeUniqueName(data.name) !== normalizeUniqueName(existing.name)) {
        const lockName = 'jh-erp:customer-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const otherNames = await tx.customer.findMany({ where: { id: { not: id } }, select: { name: true } });
        if (hasNameConflict(data.name, otherNames.map((item) => item.name))) throw new Error('CUSTOMER_NAME_DUPLICATE');
      }
      const saved = await tx.customer.update({ where: { id }, data });
      if (typeof data.name === 'string' && data.name !== existing.name) {
        await tx.salesOrder.updateMany({
          where: { customerId: id },
          data: { customerName: data.name },
        });
      }
      return saved;
    });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'CUSTOMER_UPDATE',
      entityType: 'Customer',
      entityId: id,
      ipAddress: getClientIp(req),
      summary: typeof data.isEnabled === 'boolean' && Object.keys(data).length === 1
        ? `${data.isEnabled ? '启用' : '停用'}客户：${updated.name}`
        : `更新客户档案：${updated.name}`,
    });

    return NextResponse.json(serializeForRole({ customer: updated }, auth.user.role, auth.user.permissions));
  } catch (err) {
    if (err instanceof Error && err.message === 'CUSTOMER_NAME_DUPLICATE') {
      return NextResponse.json({ error: '该客户名称已被使用，不能重复保存' }, { status: 409 });
    }
    return NextResponse.json(
      { error: safeErrorMessage(err, '修改客户失败') },
      { status: 400 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError2 = requirePermission(auth.user, 'customers.delete');
  if (permissionError2) return permissionError2;
  enterTenantSchema(auth.user.tenantSchema || 'public');

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const existing = await prisma.customer.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: '客户不存在' }, { status: 404 });
  }
  if (existing.isDefaultWalkIn || existing.isDefaultWholesale) {
    return NextResponse.json({ error: '系统默认零售客户/批发客户不可删除，可在设置中改名' }, { status: 400 });
  }
  if (Number(existing.debtBalance) !== 0) {
    return NextResponse.json(
      { error: `该客户尚有未结清欠款 ¥${Number(existing.debtBalance).toFixed(2)}，请先核销结清后再删除` },
      { status: 400 }
    );
  }

  await prisma.customer.update({
    where: { id },
    data: { isActive: false },
  });

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'CUSTOMER_DELETE',
    entityType: 'Customer',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `删除客户档案：${existing.name}`,
  });

  return NextResponse.json({ ok: true });
}
