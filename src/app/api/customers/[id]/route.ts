import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { buildCustomerSensitiveTextPatch, customerSoftDeleteBlockReason, validateCustomerCreditLimitPatch, validateCustomerPatchBody } from '@/lib/customer-patch';
import { hasNameConflict, normalizeUniqueName } from '@/lib/name-identity';
import { readJsonBody } from '@/lib/request-json';
import { isNonNegativeDecimal, isDecimalInRange } from '@/lib/decimal-validation';
import { lockCustomers, lockSalesOrdersOfCustomer } from '@/lib/row-locks';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.view');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const customer = await prisma.customer.findUnique({
    where: { id },
  });
  if (!customer) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

  const settings = await prisma.systemSetting.findUnique({
    where: { id: 1 },
    select: { showUnpaidSalesOrders: true },
  });
  // v2.1.30：未结销售单含单号与欠款金额，除开关外还要求销售查看或收款权限。
  const canSeeUnpaidOrders = hasPermission(auth.user, 'sales.view') || hasPermission(auth.user, 'finance.collect');
  const unpaidOrders = settings?.showUnpaidSalesOrders === true && canSeeUnpaidOrders
    ? await prisma.salesOrder.findMany({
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
      })
    : [];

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
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  try {
    const jsonBody = await readJsonBody(req);
    if (!jsonBody.ok) return jsonBody.response;
    const body = jsonBody.body;
    enterTenantSchema(auth.user.tenantSchema);
    // v2.1.25（N11）：布尔开关等字段做类型校验，错误类型返回 400，不再静默忽略
    const validation = validateCustomerPatchBody(body);
    if (!validation.ok) return NextResponse.json({ error: validation.error }, { status: 400 });

    if (body.upsertPrice && body.productId) {
      const customPrice = body.customPrice ?? 0;
      const lastDiscount = body.lastDiscount ?? 100;
      if (!isNonNegativeDecimal(customPrice, 12, 2)) return NextResponse.json({ error: '客户专属价必须为非负且符合金额精度范围（最多两位小数）' }, { status: 400 });
      if (!isDecimalInRange(lastDiscount, 0, 100, 5, 2)) return NextResponse.json({ error: '折扣必须在 0 到 100 之间且最多两位小数' }, { status: 400 });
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

    const creditLimitValidation = validateCustomerCreditLimitPatch(
      body.creditLimit,
      existing.creditLimit,
      hasPermission(auth.user, 'sensitive.customerDebt')
    );
    if (!creditLimitValidation.ok) {
      return NextResponse.json({ error: creditLimitValidation.error }, { status: creditLimitValidation.status });
    }

    const data: Record<string, unknown> = {};
    if (typeof body.name === 'string' && body.name.trim()) {
      data.name = body.name.trim();
      data.pinyin = toPinyinInitials(body.name.trim());
    }
    Object.assign(data, buildCustomerSensitiveTextPatch(body, {
      customerPhone: hasPermission(auth.user, 'sensitive.customerPhone'),
      customerAddress: hasPermission(auth.user, 'sensitive.customerAddress'),
    }));
    if (creditLimitValidation.creditLimit !== undefined) data.creditLimit = creditLimitValidation.creditLimit;
    if (body.paymentTerms !== undefined) data.paymentTerms = body.paymentTerms ? String(body.paymentTerms).trim() : null;
    // v2.1.25（N3）：isActive 是软删除标记。PATCH 改它等同于删除 / 恢复删除，必须与 DELETE 相同：
    // 需要 customers.delete 权限；删除时还要通过默认客户与欠款校验。停用 / 启用请用 isEnabled。
    let softDeleteChange: 'delete' | 'restore' | null = null;
    if (typeof body.isActive === 'boolean' && body.isActive !== existing.isActive) {
      const deletePermissionError = requirePermission(auth.user, 'customers.delete');
      if (deletePermissionError) return deletePermissionError;
      if (body.isActive === false) {
        // v2.1.85：欠款/默认客户的实际判定移到事务内、拿到客户行锁之后再做（见下方 $transaction），
        // 这里只标记意图；否则「读余额 → 写 isActive」之间进来的收款会把余额改掉，删除会基于过期快照放行。
        softDeleteChange = 'delete';
      } else {
        softDeleteChange = 'restore';
      }
      data.isActive = body.isActive;
    } else if (body.isActive === false && (existing.isDefaultWalkIn || existing.isDefaultWholesale)) {
      return NextResponse.json({ error: '系统默认零售客户/批发客户不能停用或删除' }, { status: 400 });
    }
    // v2.1.23：停用 / 启用。系统默认零售客户 / 批发客户不能停用
    if (typeof body.isEnabled === 'boolean') {
      if (!body.isEnabled && (existing.isDefaultWalkIn || existing.isDefaultWholesale)) {
        return NextResponse.json({ error: '系统默认零售客户/批发客户不能停用' }, { status: 400 });
      }
      data.isEnabled = body.isEnabled;
    }

    const nextName = typeof data.name === 'string' ? data.name : '';
    const nameChanged = nextName.length > 0 && nextName !== existing.name;
    const updated = await prisma.$transaction(async (tx) => {
      if (typeof data.name === 'string' && normalizeUniqueName(data.name) !== normalizeUniqueName(existing.name)) {
        const lockName = 'jh-erp:customer-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const otherNames = await tx.customer.findMany({ where: { id: { not: id } }, select: { name: true } });
        if (hasNameConflict(data.name, otherNames.map((item) => item.name))) throw new Error('CUSTOMER_NAME_DUPLICATE');
      }
      if (nameChanged) {
        // v2.1.87：改名要回写历史销售单的 customerName。按全库统一锁序（主单据 → 往来方），
        // 先把该客户的历史销售单按 id 升序锁齐，再锁 customers 行；旧写法「先改 customer、再 updateMany 销售单」
        // 与销售改单/作废的「先 sales_orders、后 customers」相反，同一客户一边改名一边改单会 AB/BA 死锁。
        await lockSalesOrdersOfCustomer(tx, id);
        await lockCustomers(tx, [id]);
      }
      if (softDeleteChange === 'delete') {
        // v2.1.85：按全库统一锁序（咨询锁 → customers 行）锁住这一行，持锁重读余额后再判闸门。
        // v2.1.87：改名分支已锁过同一行（它排在历史销售单之后），这里不再重复取锁。
        if (!nameChanged) await lockCustomers(tx, [id]);
        const locked = await tx.customer.findUnique({ where: { id } });
        if (!locked) throw new Error('客户不存在或已被其他操作删除，请刷新后重试');
        const blockReason = customerSoftDeleteBlockReason(locked);
        if (blockReason) throw new Error(blockReason);
      }
      const saved = await tx.customer.update({ where: { id }, data });
      if (nameChanged) {
        await tx.salesOrder.updateMany({
          where: { customerId: id },
          data: { customerName: nextName },
        });
      }
      return saved;
    });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: softDeleteChange === 'delete' ? 'CUSTOMER_DELETE' : 'CUSTOMER_UPDATE',
      entityType: 'Customer',
      entityId: id,
      ipAddress: getClientIp(req),
      summary: softDeleteChange === 'delete'
        ? `删除客户档案：${updated.name}`
        : softDeleteChange === 'restore'
          ? `恢复已删除客户档案：${updated.name}`
          : typeof data.isEnabled === 'boolean' && Object.keys(data).length === 1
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
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const existing = await prisma.customer.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: '客户不存在' }, { status: 404 });
  }
  // v2.1.25：DELETE 与 PATCH {isActive:false} 共用同一组业务校验（默认客户、未结欠款）；
  // v2.1.85：判定必须在事务内、拿到 `lockCustomers` 行锁并重读之后做，避免并发收款/开单把余额改在判定之后。
  try {
    await prisma.$transaction(async (tx) => {
      await lockCustomers(tx, [id]);
      const locked = await tx.customer.findUnique({ where: { id } });
      if (!locked) throw new Error('客户不存在或已被其他操作删除，请刷新后重试');
      const blockReason = customerSoftDeleteBlockReason(locked);
      if (blockReason) throw new Error(blockReason);
      await tx.customer.update({
        where: { id },
        data: { isActive: false },
      });
    });
  } catch (err) {
    return NextResponse.json({ error: safeErrorMessage(err, '删除客户失败') }, { status: 400 });
  }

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
