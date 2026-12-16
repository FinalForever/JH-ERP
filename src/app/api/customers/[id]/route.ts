import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { serializeForRole } from '@/lib/security';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { hasPermission, requirePermission } from '@/lib/permissions';
import { buildCustomerSensitiveTextPatch, customerSoftDeleteBlockReason, validateCustomerCreditLimitPatch, validateCustomerPatchBody } from '@/lib/customer-patch';
import { hasNameConflict } from '@/lib/name-identity';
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
  // v2.1.91：还要 `sensitive.unpaidAmount`——否则没有该权限的人用「应收 − 实收」即可反推欠款，
  // 与收付款单/对账表的脱敏口径矛盾。
  const canSeeUnpaidOrders = (hasPermission(auth.user, 'sales.view') || hasPermission(auth.user, 'finance.collect'))
    && hasPermission(auth.user, 'sensitive.unpaidAmount');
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
      // v2.1.91：专属价写入前校验客户与商品都还在用——旧代码直接 upsert，
      // 已软删除的客户/商品也能被写进 customer_prices，之后「恢复档案」时会带出一份来历不明的价格。
      const priceCustomer = await prisma.customer.findUnique({ where: { id }, select: { isActive: true } });
      if (!priceCustomer || priceCustomer.isActive !== true) {
        return NextResponse.json({ error: '客户不存在或已删除，请先恢复档案' }, { status: 400 });
      }
      const priceProduct = await prisma.product.findUnique({ where: { id: String(body.productId) }, select: { id: true, isActive: true } });
      if (!priceProduct || priceProduct.isActive !== true) {
        return NextResponse.json({ error: '商品不存在或已删除，请先恢复档案' }, { status: 400 });
      }
      if (variantKey) {
        const priceVariant = await prisma.productVariant.findUnique({ where: { id: variantKey }, select: { productId: true } });
        if (!priceVariant || priceVariant.productId !== String(body.productId)) {
          return NextResponse.json({ error: '规格不存在或不属于该商品' }, { status: 400 });
        }
      }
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
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'CUSTOMER_PRICE_UPDATE',
        entityType: 'CustomerPrice',
        entityId: cp.id,
        ipAddress: getClientIp(req),
        summary: `设置客户专属价：客户 ${id}，商品 ${String(body.productId)}${variantKey ? `（规格 ${variantKey}）` : ''}，专属价 ¥${Number(cp.customPrice).toFixed(2)}，折扣 ${Number(cp.lastDiscount)}%`,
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
    // v2.1.91：事务外的 `nameChanged` 只用来决定「开始改名前要不要先锁历史销售单」，
    // 真正的判定与写回都在锁住 customers 行之后按锁定行重算（参照 v2.1.90 的 `PATCH /api/suppliers`）。
    // 旧写法用事务外快照算 `nameChanged`：快照说不改名、锁定后才发现名字已被并发改掉时，
    // 既不会回写历史销售单（单据名与档案名对不上），也不会报冲突——静默留下不一致的数据。
    const snapshotNameChanged = nextName.length > 0 && nextName !== existing.name;
    const updated = await prisma.$transaction(async (tx) => {
      // v2.1.93：只要请求里带了非空 name（= 要改名），一律先取客户重名咨询锁，再按锁后数据查重。
      // 旧写法用事务外的 `existing.name` 判断「名字是否变了」：并发改名时快照说没变就不取锁，
      // 两次改名各自写入，重名检查完全失效。咨询锁必须先于任何行锁（全库锁序），因此放在事务的第一批语句。
      if (typeof data.name === 'string') {
        const lockName = 'jh-erp:customer-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const otherNames = await tx.customer.findMany({ where: { id: { not: id } }, select: { name: true } });
        if (hasNameConflict(data.name, otherNames.map((item) => item.name))) throw new Error('CUSTOMER_NAME_DUPLICATE');
      }
      const preLock = await tx.customer.findUnique({ where: { id }, select: { name: true } });
      if (!preLock) throw new Error('CUSTOMER_NOT_FOUND');
      const mayRename = snapshotNameChanged || (nextName.length > 0 && nextName !== preLock.name);
      if (mayRename) {
        // v2.1.87：改名要回写历史销售单的 customerName。按全库统一锁序（主单据 → 往来方），
        // 先把该客户的历史销售单按 id 升序锁齐，再锁 customers 行；旧写法「先改 customer、再 updateMany 销售单」
        // 与销售改单/作废的「先 sales_orders、后 customers」相反，同一客户一边改名一边改单会 AB/BA 死锁。
        await lockSalesOrdersOfCustomer(tx, id);
      }
      await lockCustomers(tx, [id]);
      const locked = await tx.customer.findUnique({ where: { id } });
      if (!locked) throw new Error('CUSTOMER_NOT_FOUND');
      if (softDeleteChange === 'delete') {
        const blockReason = customerSoftDeleteBlockReason(locked);
        if (blockReason) throw new Error(blockReason);
      }
      // v2.1.93：锁定后才发现客户已被软删除（并发删除、另一标签页删过）时，除「恢复档案」外的任何写入
      // 一律拒绝——旧代码只在 DELETE 语义下校验，改电话/改专属价会顺手写进已删除的档案。
      if (locked.isActive !== true && softDeleteChange !== 'restore') {
        throw new Error('CUSTOMER_INACTIVE');
      }
      // v2.1.91：改名的最终判定基于「锁住的行」（快照与 `preLock` 都只是加锁前的普通读）。
      // 快照/预读都说不改名、锁后却发现名字变了（并发改名）：此刻倒序补锁 sales_orders 会与
      // 「先 sales_orders、后 customers」相反，直接让前端刷新重试。
      const nameChanged = nextName.length > 0 && nextName !== locked.name;
      if (nameChanged && !mayRename) throw new Error('CUSTOMER_NAME_CHANGED_RETRY');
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
    if (err instanceof Error && err.message === 'CUSTOMER_NOT_FOUND') {
      return NextResponse.json({ error: '客户不存在或已被其他操作删除，请刷新后重试' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'CUSTOMER_INACTIVE') {
      return NextResponse.json({ error: '该客户已被删除，请先在客户档案中恢复后再修改' }, { status: 400 });
    }
    if (err instanceof Error && err.message === 'CUSTOMER_NAME_CHANGED_RETRY') {
      return NextResponse.json({ error: '客户名称在保存过程中被其他操作修改，请刷新后重试' }, { status: 409 });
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
