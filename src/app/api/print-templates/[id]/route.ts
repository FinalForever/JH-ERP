import { NextRequest, NextResponse } from 'next/server';
import { safeErrorMessage } from '@/lib/api-error';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { currentPrintTemplateLayoutError } from '@/lib/print-template';
import { readJsonBody } from '@/lib/request-json';
import { PRINT_TEMPLATE_FOOTER_HEIGHT_MM, PRINT_TEMPLATE_HEIGHT_MM, PRINT_TEMPLATE_MARGIN_MM, PRINT_TEMPLATE_NAME_MAX, PRINT_TEMPLATE_WIDTH_MM } from '@/lib/print-template-limits';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  // v2.2.07：同 GET /api/print-templates——超级管理员不读账套打印模板
  if (auth.user.isSuperAdmin) {
    return NextResponse.json({ error: '平台超级管理员不能访问账套打印模板' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);
  const tpl = await prisma.printTemplate.findUnique({ where: { id } });
  if (!tpl) return NextResponse.json({ error: '打印模板不存在' }, { status: 404 });
  const layoutError = currentPrintTemplateLayoutError(tpl.layoutJson);
  if (layoutError) {
    // v2.1.58：存量数据格式无效属于数据问题而非服务器故障，返回明确的 422，不再 500。
    console.warn(`[ERP][PRINT] 打印模板 id=${tpl.id} 布局无效：${layoutError}`);
    return NextResponse.json(
      { error: `该打印模板格式无效，无法读取（${layoutError}）。请删除后重新创建，或从其他模板复制。`, code: 'PRINT_TEMPLATE_INVALID' },
      { status: 422 }
    );
  }

  return NextResponse.json({
    template: {
      ...tpl,
      widthMm: Number(tpl.widthMm),
      heightMm: Number(tpl.heightMm),
      marginTop: Number(tpl.marginTop),
      marginBottom: Number(tpl.marginBottom),
      marginLeft: Number(tpl.marginLeft),
      marginRight: Number(tpl.marginRight),
      footerHeightMm: Number(tpl.footerHeightMm),
    },
  });
}

function toSafeNum(val: unknown, min: number, max: number): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, n));
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  // v2.1.91：与 POST /api/print-templates 同口径，需要 settings.print.manage
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'settings.print.manage');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  try {
    const { id } = await context.params;
    enterTenantSchema(auth.user.tenantSchema);
    const jsonBody = await readJsonBody(req);
    if (!jsonBody.ok) return jsonBody.response;
    const body = jsonBody.body;
    enterTenantSchema(auth.user.tenantSchema);

    const existing = await prisma.printTemplate.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ error: '打印模板不存在' }, { status: 404 });
    if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'layoutJson')) {
      const layoutError = currentPrintTemplateLayoutError(body.layoutJson);
      if (layoutError) return NextResponse.json({ error: layoutError }, { status: 400 });
    }

    // v2.1.90：paperType 走枚举白名单，非法值直接 400（旧代码原样交给 Prisma，抛错成 500）
    if (body.paperType !== undefined) {
      const paperTypes = ['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM'];
      if (typeof body.paperType !== 'string' || !paperTypes.includes(body.paperType)) {
        return NextResponse.json({ error: '纸张类型无效' }, { status: 400 });
      }
    }
    const updated = await prisma.$transaction(async (tx) => {
      // v2.1.91：`isDefault` 的读改写必须持同一把咨询锁。
      //   · 设为默认：先锁再清其他人的默认（原有行为）；
      //   · 取消默认：锁后重读当前记录，若它仍是默认模板就拒绝——否则同一 docType 会变成「一个默认都没有」，
      //     打印时取不到默认模板。
      if (body.isDefault === true || body.isDefault === false) {
        const defaultLockKey = `jh-erp:print-template-default:${existing.docType}`;
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${defaultLockKey})) IS NULL AS locked`;
        const lockedTemplate = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true } });
        if (!lockedTemplate) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
        if (body.isDefault === false && lockedTemplate.isDefault) throw new Error('PRINT_TEMPLATE_DEFAULT_KEEP');
      }
      if (body.isDefault === true) {
        const defaultLockKey = `jh-erp:print-template-default:${existing.docType}`;
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${defaultLockKey})) IS NULL AS locked`;
        await tx.printTemplate.updateMany({
          where: { docType: existing.docType, isDefault: true, id: { not: id } },
          data: { isDefault: false },
        });
      }

      const data: Prisma.PrintTemplateUpdateInput = {};
      if (typeof body.name === 'string' && body.name.trim()) data.name = body.name.trim().slice(0, PRINT_TEMPLATE_NAME_MAX);
      if (typeof body.isDefault === 'boolean') data.isDefault = body.isDefault;
      if (body.paperType) data.paperType = body.paperType;
      const w = toSafeNum(body.widthMm, PRINT_TEMPLATE_WIDTH_MM.min, PRINT_TEMPLATE_WIDTH_MM.max);
      if (w !== undefined) data.widthMm = w;
      const h = toSafeNum(body.heightMm, PRINT_TEMPLATE_HEIGHT_MM.min, PRINT_TEMPLATE_HEIGHT_MM.max);
      if (h !== undefined) data.heightMm = h;
      const mt = toSafeNum(body.marginTop, PRINT_TEMPLATE_MARGIN_MM.min, PRINT_TEMPLATE_MARGIN_MM.max);
      if (mt !== undefined) data.marginTop = mt;
      const mb = toSafeNum(body.marginBottom, PRINT_TEMPLATE_MARGIN_MM.min, PRINT_TEMPLATE_MARGIN_MM.max);
      if (mb !== undefined) data.marginBottom = mb;
      const ml = toSafeNum(body.marginLeft, PRINT_TEMPLATE_MARGIN_MM.min, PRINT_TEMPLATE_MARGIN_MM.max);
      if (ml !== undefined) data.marginLeft = ml;
      const mr = toSafeNum(body.marginRight, PRINT_TEMPLATE_MARGIN_MM.min, PRINT_TEMPLATE_MARGIN_MM.max);
      if (mr !== undefined) data.marginRight = mr;
      if (typeof body.repeatHeader === 'boolean') data.repeatHeader = body.repeatHeader;
      if (typeof body.repeatFooter === 'boolean') data.repeatFooter = body.repeatFooter;
      const fh = toSafeNum(body.footerHeightMm, PRINT_TEMPLATE_FOOTER_HEIGHT_MM.min, PRINT_TEMPLATE_FOOTER_HEIGHT_MM.max);
      if (fh !== undefined) data.footerHeightMm = fh;
      if (body.layoutJson !== undefined) data.layoutJson = body.layoutJson as Prisma.InputJsonValue;

      return tx.printTemplate.update({ where: { id }, data });
    });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PRINT_TEMPLATE_UPDATE',
      entityType: 'PrintTemplate',
      entityId: id,
      ipAddress: getClientIp(req),
      summary: `更新打印模板「${updated.name}」${updated.isDefault ? '（已设为默认）' : ''}`,
    }).catch(() => {});

    return NextResponse.json({
      template: {
        ...updated,
        widthMm: Number(updated.widthMm),
        heightMm: Number(updated.heightMm),
        marginTop: Number(updated.marginTop),
        marginBottom: Number(updated.marginBottom),
        marginLeft: Number(updated.marginLeft),
        marginRight: Number(updated.marginRight),
        footerHeightMm: Number(updated.footerHeightMm),
      },
    });
  } catch (err) {
    if (
      (err instanceof Error && err.message === 'PRINT_TEMPLATE_NOT_FOUND') ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025')
    ) {
      return NextResponse.json({ error: '打印模板不存在' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'PRINT_TEMPLATE_DEFAULT_KEEP') {
      return NextResponse.json({ error: '不能直接取消默认模板；请改把其他模板设为默认' }, { status: 400 });
    }
    console.error('Update print template error:', err);
    // v2.1.90：与 POST 一致，500 响应不再回显原始 err.message
    return NextResponse.json({ error: safeErrorMessage(err, '更新打印模板失败，请重试') }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'settings.print.manage');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const { id } = await context.params;
  enterTenantSchema(auth.user.tenantSchema);

  /**
   * v2.1.91：先读 `docType` → 取该 docType 的「默认模板」咨询锁 → 锁后重读 `isDefault` 再删。
   * 旧代码「读一次 isDefault 就直接 delete」：另一笔请求刚把这张模板设成默认时，删除会照样执行，
   * 同一 docType 的默认模板凭空消失（打印时又取不到默认模板）。
   */
  let deletedName = '';
  try {
    deletedName = await prisma.$transaction(async (tx) => {
      const snapshot = await tx.printTemplate.findUnique({ where: { id }, select: { docType: true, name: true } });
      if (!snapshot) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
      const defaultLockKey = `jh-erp:print-template-default:${snapshot.docType}`;
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${defaultLockKey})) IS NULL AS locked`;
      const locked = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true, name: true } });
      if (!locked) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
      if (locked.isDefault) throw new Error('PRINT_TEMPLATE_DELETE_DEFAULT');
      await tx.printTemplate.delete({ where: { id } });
      return locked.name;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'PRINT_TEMPLATE_NOT_FOUND') {
      return NextResponse.json({ error: '模板不存在' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'PRINT_TEMPLATE_DELETE_DEFAULT') {
      return NextResponse.json({ error: '默认模板不可直接删除，请先将其他模板设为默认' }, { status: 400 });
    }
    throw err;
  }

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'PRINT_TEMPLATE_DELETE',
    entityType: 'PrintTemplate',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `删除打印模板「${deletedName}」`,
  }).catch(() => {});

  return NextResponse.json({ ok: true });
}
