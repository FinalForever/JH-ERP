import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { Prisma, PrintDocType, PrintPaperType } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { requirePermission } from '@/lib/permissions';
import { writeAuditLog } from '@/lib/audit';
import { currentPrintTemplateLayoutError } from '@/lib/print-template';
import { readJsonBody } from '@/lib/request-json';

const singleTemplateSchema = z.object({
  name: z.string().trim().min(1, '模板名称不能为空').max(60),
  docType: z
    .enum(['SALES_ORDER', 'QUOTE', 'PURCHASE_ORDER', 'RECEIPT', 'CUSTOMER_STATEMENT', 'PRODUCT_LABEL'])
    .default('SALES_ORDER'),
  paperType: z.enum(['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM']).default('HALF'),
  widthMm: z.coerce.number().min(30).max(500).default(241),
  heightMm: z.coerce.number().min(20).max(600).default(140),
  marginTop: z.coerce.number().min(0).max(50).default(5),
  marginBottom: z.coerce.number().min(0).max(50).default(6),
  marginLeft: z.coerce.number().min(0).max(50).default(5),
  marginRight: z.coerce.number().min(0).max(50).default(5),
  repeatHeader: z.boolean().default(true),
  repeatFooter: z.boolean().default(true),
  footerHeightMm: z.coerce.number().min(0).max(80).default(8),
  layoutJson: z.object({
    elements: z.array(z.record(z.string(), z.any())).max(200),
    guides: z.object({ v: z.array(z.number()).max(50).optional(), h: z.array(z.number()).max(50).optional() }).optional(),
  }),
});

/**
 * 导入打印模板（支持单模板 JSON 或多模板合集 JSON，严格校验结构并自动避免同名冲突）
 */
export async function POST(req: NextRequest) {
  // v2.1.91：导入打印模板同样需要 settings.print.manage
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError = requirePermission(auth.user, 'settings.print.manage');
  if (permissionError) return permissionError;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req, { allowArray: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: '无效的 JSON 文件内容' }, { status: 400 });
  }

  let rawList: unknown[] = [];
  if (Array.isArray((body as Record<string, unknown>).templates)) {
    rawList = (body as Record<string, unknown>).templates as unknown[];
  } else if (Array.isArray(body)) {
    rawList = body;
  } else if ((body as Record<string, unknown>).layoutJson) {
    rawList = [body];
  } else {
    return NextResponse.json(
      { error: '未识别的打印模板文件格式，请选择从本系统导出的 .json 打印模板文件' },
      { status: 400 }
    );
  }

  if (rawList.length === 0) {
    return NextResponse.json({ error: '导入文件中不包含任何打印模板' }, { status: 400 });
  }
  if (rawList.length > 50) {
    return NextResponse.json({ error: '单次最多导入 50 个打印模板' }, { status: 400 });
  }

  const validated: z.infer<typeof singleTemplateSchema>[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const parsed = singleTemplateSchema.safeParse(rawList[i]);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message || '字段格式错误';
      return NextResponse.json({ error: `第 ${i + 1} 个模板校验失败：${msg}` }, { status: 400 });
    }
    const layoutError = currentPrintTemplateLayoutError(parsed.data.layoutJson);
    if (layoutError) return NextResponse.json({ error: `第 ${i + 1} 个模板校验失败：${layoutError}` }, { status: 400 });
    validated.push(parsed.data);
  }

  const createdList = await prisma.$transaction(async (tx) => {
    // v2.1.91：同一 docType 的「默认模板」并发写入统一用事务级咨询锁串行化，
    // 锁名与 `POST /api/print-templates`、`PATCH /api/print-templates/[id]` 完全一致。
    // 旧代码在导入事务里不加锁：两个导入请求（或导入与新建）交错时各自都看到「还没有默认模板」，
    // 于是给同一 docType 各建一条 `isDefault: true`，打印时取哪条看排序。
    // 按 docType 去重升序取锁，与全库「先咨询锁、再行锁」与固定取锁顺序的规矩一致。
    for (const docType of Array.from(new Set(validated.map((item) => item.docType))).sort()) {
      const defaultLockKey = `jh-erp:print-template-default:${docType}`;
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${defaultLockKey})) IS NULL AS locked`;
    }
    const existing = await tx.printTemplate.findMany({
      select: { name: true, docType: true, isDefault: true },
    });

    const existingNamesByType = new Map<string, Set<string>>();
    const hasDefaultByType = new Set<string>();
    for (const ex of existing) {
      if (!existingNamesByType.has(ex.docType)) {
        existingNamesByType.set(ex.docType, new Set());
      }
      existingNamesByType.get(ex.docType)!.add(ex.name);
      if (ex.isDefault) hasDefaultByType.add(ex.docType);
    }

    const results = [];
    for (const item of validated) {
      const nameSet = existingNamesByType.get(item.docType) ?? new Set<string>();
      existingNamesByType.set(item.docType, nameSet);

      let finalName = item.name;
      if (nameSet.has(finalName)) {
        let idx = 1;
        let candidate = `${item.name} (导入)`;
        while (nameSet.has(candidate)) {
          idx += 1;
          candidate = `${item.name} (导入 ${idx})`;
        }
        finalName = candidate.slice(0, 60);
      }
      nameSet.add(finalName);

      // 若该单据类型尚无默认模板，则将首个导入模板设为默认，否则不覆盖用户现有默认模板
      const shouldBeDefault = !hasDefaultByType.has(item.docType);
      if (shouldBeDefault) hasDefaultByType.add(item.docType);

      const created = await tx.printTemplate.create({
        data: {
          name: finalName,
          docType: item.docType as PrintDocType,
          isDefault: shouldBeDefault,
          paperType: item.paperType as PrintPaperType,
          widthMm: item.widthMm,
          heightMm: item.heightMm,
          marginTop: item.marginTop,
          marginBottom: item.marginBottom,
          marginLeft: item.marginLeft,
          marginRight: item.marginRight,
          repeatHeader: item.repeatHeader,
          repeatFooter: item.repeatFooter,
          footerHeightMm: item.footerHeightMm,
          layoutJson: item.layoutJson as Prisma.InputJsonValue,
        },
      });
      results.push(created);
    }

    await writeAuditLog(
      {
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PRINT_TEMPLATE_IMPORT',
        entityType: 'PrintTemplate',
        ipAddress: getClientIp(req),
        summary: `导入 ${results.length} 个打印模板：${results.map((r) => r.name).join('、')}`,
      },
      tx
    );

    return results;
  });

  return NextResponse.json(
    {
      importedCount: createdList.length,
      items: createdList.map((t) => ({
        ...t,
        widthMm: Number(t.widthMm),
        heightMm: Number(t.heightMm),
        marginTop: Number(t.marginTop),
        marginBottom: Number(t.marginBottom),
        marginLeft: Number(t.marginLeft),
        marginRight: Number(t.marginRight),
        footerHeightMm: Number(t.footerHeightMm),
      })),
    },
    { status: 201 }
  );
}
