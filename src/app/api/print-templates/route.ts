import { NextRequest, NextResponse } from 'next/server';
import { safeErrorMessage } from '@/lib/api-error';
import { invalidEnumQuery } from '@/lib/query-enum';
import { z } from 'zod';
import { Prisma, PrintDocType, PrintPaperType } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { currentPrintTemplateLayoutError, getBuiltinDefaultTemplates, getBuiltinThirdTemplates } from '@/lib/print-template';
import { readJsonBody } from '@/lib/request-json';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const docType = req.nextUrl.searchParams.get('docType') as PrintDocType | null;
  const badEnum = invalidEnumQuery(req.nextUrl.searchParams, { docType: PrintDocType });
  if (badEnum) return badEnum;
  const where = docType ? { docType } : {};

  // 老账套按 (单据类型, 纸型) 补缺；已有任意模板/自定义三等分模板均保留，不重置默认选择。
  // 2.1.28p：补缺放进事务并按账套加 advisory lock，避免多个并发 GET（多标签页/多设备同时打开）重复插入。
  const lockKey = `jh-erp:print-template-seed:${auth.user.tenantSchema}`;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))::text AS locked`;
    const existingTemplates = await tx.printTemplate.findMany({ select: { docType: true, paperType: true } });
    const presentTypes = new Set(existingTemplates.map((t) => t.docType));
    const presentThirdTypes = new Set(existingTemplates.filter((t) => t.paperType === 'THIRD').map((t) => t.docType));
    // v2.1.30：三等分模板每个账套只补一次（记录在 system_settings.print_third_seeded_at），
    // 之后用户删除内置三等分模板不会在下次打开时又被加回来。
    const seedState = await tx.systemSetting.findUnique({ where: { id: 1 }, select: { printThirdSeededAt: true } });
    const thirdAlreadySeeded = Boolean(seedState?.printThirdSeededAt);
    const templatesToCreate = [
      ...getBuiltinDefaultTemplates().filter((t) => !presentTypes.has(t.docType as PrintDocType)),
      ...(thirdAlreadySeeded ? [] : getBuiltinThirdTemplates().filter((t) => !presentThirdTypes.has(t.docType as PrintDocType))),
    ];
    if (templatesToCreate.length > 0) {
      await tx.printTemplate.createMany({
        data: templatesToCreate.map((t) => ({
          ...t,
          docType: t.docType as PrintDocType,
          paperType: t.paperType as PrintPaperType,
          layoutJson: t.layoutJson as Prisma.InputJsonValue,
        })),
      });
    }
    if (seedState && !thirdAlreadySeeded) {
      await tx.systemSetting.update({ where: { id: 1 }, data: { printThirdSeededAt: new Date() } });
    }
  });

  const items = await prisma.printTemplate.findMany({
    where,
    orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
  });

  // v2.1.58：旧格式模板由 provisioner 启动时一次性迁移；仍无法识别的单条模板跳过并记日志，
  // 不再让整类模板列表 500（其余模板照常返回，invalidCount 供前端/排障参考）。
  const validItems = items.filter((item) => {
    const layoutError = currentPrintTemplateLayoutError(item.layoutJson);
    if (layoutError) {
      console.warn(`[ERP][PRINT] 跳过无效打印模板 id=${item.id} docType=${item.docType}：${layoutError}`);
      return false;
    }
    return true;
  });

  return NextResponse.json({
    invalidCount: items.length - validItems.length,
    items: validItems.map((t) => ({
      ...t,
      widthMm: Number(t.widthMm),
      heightMm: Number(t.heightMm),
      marginTop: Number(t.marginTop),
      marginBottom: Number(t.marginBottom),
      marginLeft: Number(t.marginLeft),
      marginRight: Number(t.marginRight),
      footerHeightMm: Number(t.footerHeightMm),
    })),
  });
}

const createTemplateSchema = z.object({
  name: z.string().trim().min(1, '模板名称不能为空').max(80, '模板名称不能超过 80 个字符'),
  docType: z.enum(['SALES_ORDER', 'QUOTE', 'PURCHASE_ORDER', 'RECEIPT', 'CUSTOMER_STATEMENT', 'PRODUCT_LABEL']).default('SALES_ORDER'),
  isDefault: z.boolean().default(false),
  paperType: z.enum(['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM']).default('HALF'),
  widthMm: z.coerce.number().min(20).max(600).default(241),
  heightMm: z.coerce.number().min(20).max(1000).default(140),
  marginTop: z.coerce.number().min(0).max(150).default(5),
  marginBottom: z.coerce.number().min(0).max(150).default(6),
  marginLeft: z.coerce.number().min(0).max(150).default(5),
  marginRight: z.coerce.number().min(0).max(150).default(5),
  repeatHeader: z.boolean().default(true),
  repeatFooter: z.boolean().default(true),
  footerHeightMm: z.coerce.number().min(0).max(150).default(8),
  layoutJson: z.object({ elements: z.array(z.any()).max(200), guides: z.object({ v: z.array(z.number()).max(50).optional(), h: z.array(z.number()).max(50).optional() }).optional() }),
});

export async function POST(req: NextRequest) {
  // v2.1.91：打印模板的写操作对齐 `settings.print.manage`（与「管理打印模板与印章」权限项一致），
  // 不再用 `requireAdmin()` 把有该权限的员工挡在外面。
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'settings.print.manage');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  try {
    const jsonBody = await readJsonBody(req);
    if (!jsonBody.ok) return jsonBody.response;
    const body = jsonBody.body;
    enterTenantSchema(auth.user.tenantSchema);
    const parsed = createTemplateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || '模板参数错误' }, { status: 400 });
    }

    const d = parsed.data;
    const layoutError = currentPrintTemplateLayoutError(d.layoutJson);
    if (layoutError) return NextResponse.json({ error: layoutError }, { status: 400 });

    const created = await prisma.$transaction(async (tx) => {
      if (d.isDefault) {
        // v2.1.90：同一 docType 的「设默认」并发写入用事务级咨询锁串行化。
        // 旧代码只做 updateMany(isDefault:false) 再 create(isDefault:true)：两个请求交错时
        // 会先互相清空、再各自写入 true，同一 docType 留下多条默认模板（打印时取哪条看排序）。
        const defaultLockKey = `jh-erp:print-template-default:${d.docType}`;
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${defaultLockKey})) IS NULL AS locked`;
        await tx.printTemplate.updateMany({
          where: { docType: d.docType as PrintDocType, isDefault: true },
          data: { isDefault: false },
        });
      }
      return tx.printTemplate.create({
        data: {
          name: d.name,
          docType: d.docType as PrintDocType,
          isDefault: d.isDefault,
          paperType: d.paperType as PrintPaperType,
          widthMm: d.widthMm,
          heightMm: d.heightMm,
          marginTop: d.marginTop,
          marginBottom: d.marginBottom,
          marginLeft: d.marginLeft,
          marginRight: d.marginRight,
          repeatHeader: d.repeatHeader,
          repeatFooter: d.repeatFooter,
          footerHeightMm: d.footerHeightMm,
          layoutJson: d.layoutJson as Prisma.InputJsonValue,
        },
      });
    });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PRINT_TEMPLATE_CREATE',
      entityType: 'PrintTemplate',
      entityId: created.id,
      ipAddress: getClientIp(req),
      summary: `新建打印模板「${created.name}」(${created.docType}, ${d.widthMm}×${d.heightMm}mm)`,
    }).catch(() => {});

    return NextResponse.json(
      {
        template: {
          ...created,
          widthMm: Number(created.widthMm),
          heightMm: Number(created.heightMm),
          marginTop: Number(created.marginTop),
          marginBottom: Number(created.marginBottom),
          marginLeft: Number(created.marginLeft),
          marginRight: Number(created.marginRight),
          footerHeightMm: Number(created.footerHeightMm),
        },
      },
      { status: 201 }
    );
  } catch (err) {
    console.error('Create print template error:', err);
    // v2.1.90：不再把原始 err.message（可能含 SQL/表结构细节）直接回给客户端
    return NextResponse.json({ error: safeErrorMessage(err, '保存打印模板失败，请重试') }, { status: 500 });
  }
}
