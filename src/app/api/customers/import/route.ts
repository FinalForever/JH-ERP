import { NextRequest, NextResponse } from 'next/server';
import { round2 } from '@/lib/money';
import { readFormDataWithLimit, RequestBodyTooLargeError, XLSX_IMPORT_MAX_FILE_BYTES, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { assertWorksheetWithinLimits, loadGuardedXlsxWorkbook, XlsxLimitError } from '@/lib/xlsx-guard';
import { isExportSummaryRow } from '@/lib/import-summary-row';
import { addRangeValidation } from '@/lib/import-helpers';
import { safeErrorMessage } from '@/lib/api-error';
import { getCustomerSearchRows, listCustomerNames } from '@/lib/search-cache';
import ExcelJS from 'exceljs';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { toPinyinInitials } from '@/lib/pinyin';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { normalizeUniqueName } from '@/lib/name-identity';
import { generateDocNo } from '@/lib/sequence';
import { lockCustomers } from '@/lib/row-locks';
import { hasAtMostDecimalPlaces } from '@/lib/input-bounds';
import { acquireImportReservation, checkImportJobConcurrency, createImportJob, runImportJob, updateImportJobProgress, type ImportJobProgressPatch } from '@/lib/import-jobs';

const MAX_IMPORT_SIZE = XLSX_IMPORT_MAX_FILE_BYTES;

type ImportSensitivePermissions = { customerDebt: boolean; customerPhone: boolean; customerAddress: boolean };

/** Shared row decisions ensure duplicate and existing-customer paths use the same import permissions. */
function customerImportPermissionErrors(
  rowNo: number,
  openingDebt: number,
  creditLimitProvided: boolean,
  permissions: ImportSensitivePermissions,
): string[] {
  const errors: string[] = [];
  if (openingDebt !== 0 && !permissions.customerDebt) errors.push(`第 ${rowNo} 行填写了期初欠款，但当前账号没有「客户欠款」权限`);
  if (creditLimitProvided && !permissions.customerDebt) errors.push(`第 ${rowNo} 行填写了授信额度，但当前账号没有「客户欠款」权限`);
  return errors;
}

function buildCustomerImportUpdatePatch(
  values: Record<string, string>,
  creditLimit: number,
  creditLimitProvided: boolean,
  permissions: ImportSensitivePermissions,
): Record<string, string | number> {
  const patch: Record<string, string | number> = {};
  if (permissions.customerPhone) {
    if (values.contact) patch.contact = values.contact;
    if (values.phone) patch.phone = values.phone;
  }
  if (permissions.customerAddress) {
    if (values.address) patch.address = values.address;
    if (values.remark) patch.remark = values.remark;
  }
  if (values.paymentTerms) patch.paymentTerms = values.paymentTerms;
  if (permissions.customerDebt && creditLimitProvided) patch.creditLimit = creditLimit;
  return patch;
}

function cellText(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined && val.result !== null) return String(val.result).trim();
    if ('richText' in val && Array.isArray(val.richText)) return val.richText.map((r) => r.text).join('').trim();
  }
  return String(val).trim();
}


/**
 * GET /api/customers/import?template=1 -> 下载客户导入标准模板 (.xlsx)
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'customers.import');
  if (permissionError0) return permissionError0;
  enterTenantSchema(auth.user.tenantSchema);

  if (req.nextUrl.searchParams.get('template') !== '1') {
    return NextResponse.json({ error: '无效请求' }, { status: 400 });
  }

  // v1.51：模板与导入规则一一对应；第 1 行表头，第 2 行起为数据；附「填写说明」工作表
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('客户数据');
  ws.columns = [
    { header: '客户名称（必填）', key: 'name', width: 26 },
    { header: '联系人', key: 'contact', width: 14 },
    { header: '联系电话', key: 'phone', width: 18 },
    { header: '详细地址', key: 'address', width: 34 },
    { header: '期初欠款', key: 'debtBalance', width: 14 },
    { header: '账期', key: 'paymentTerms', width: 14 },
    { header: '授信额度', key: 'creditLimit', width: 14 },
    { header: '备注', key: 'remark', width: 26 },
  ];
  ws.addRow({ name: '示例批发客户（可删除此行）', contact: '陈经理', phone: '13900139000', address: '广州市白云区建材城A区10号', debtBalance: 1200.5, paymentTerms: '月结30天', creditLimit: 50000, remark: '示例行导入时会自动跳过' });
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6FAFC' } };
  ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E2' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.getColumn('phone').numFmt = '@';
  for (const key of ['debtBalance', 'creditLimit']) ws.getColumn(key).numFmt = '0.00';
  // 用区域数据验证，不预先生成空行（否则在表格末尾追加数据会落到第 2000 行之后）
  addRangeValidation(ws, 'E2:E2000', { type: 'decimal', operator: 'between', formulae: [-99999999, 99999999], allowBlank: true, showErrorMessage: true, errorTitle: '期初欠款', error: '请输入数字，最多两位小数' });
  addRangeValidation(ws, 'G2:G2000', { type: 'decimal', operator: 'between', formulae: [0, 99999999], allowBlank: true, showErrorMessage: true, errorTitle: '授信额度', error: '请输入不小于 0 的数字' });
  const help = wb.addWorksheet('填写说明');
  help.columns = [{ header: '列', key: 'k', width: 16 }, { header: '说明', key: 'v', width: 90 }];
  help.getRow(1).font = { bold: true };
  [
    ['客户名称', '必填，最多 100 字。与系统里已有客户同名（忽略空格和大小写）时，按导入页选择的方式「跳过」或「更新」。'],
    ['联系人 / 联系电话 / 详细地址', '选填。电话只允许数字、空格、+、-、括号、转、#；最多 32 位。地址最多 200 字。'],
    ['期初欠款', '选填，最多两位小数。正数 = 客户欠我们；负数 = 期初预收。只对新建的客户生效，会生成一张「期初欠款单」，一键校准不会抹掉；已存在的客户不会改动欠款。需要「客户欠款」权限。'],
    ['账期', '选填，最多 50 字，如「月结30天」。'],
    ['授信额度', '选填，不小于 0，最多两位小数。'],
    ['备注', '选填，最多 500 字。'],
    ['更新模式', '选「更新」时只改表格里填了值的单元格；空单元格保留系统原值，不会被清空。'],
    ['出错处理', '任何一行有错（数字格式、超长、权限），整份表格都不会导入，并列出出错的行号，改好后重新上传即可。'],
    ['示例行', '名称里带「示例…可删除」的行导入时自动跳过。'],
  ].forEach(([k, v]) => help.addRow({ k, v }));
  help.getColumn('v').alignment = { wrapText: true, vertical: 'top' };

  const buf = await wb.xlsx.writeBuffer();
  return new NextResponse(Buffer.from(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('客户导入标准模板.xlsx')}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * POST /api/customers/import
 * 兼容常见进销存《客户导入模板-v1.6.xlsx》（2行合并表头）与单行表头 Excel
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError1 = requirePermission(auth.user, 'customers.import');
  if (permissionError1) return permissionError1;
  enterTenantSchema(auth.user.tenantSchema);

  const ip = getClientIp(req);

  // 第三轮审查 A-01：同步与异步（?async=1）统一在读取上传体之前占用导入并发槽位（单租户 2 / 全局 6）。
  // 同步模式槽位覆盖读体、预检、ExcelJS 解析与写库，由 finally 释放；异步模式读完体后原子交接为后台任务。
  let importSlot: { release: () => void; pin: () => void } | null = null;
  try {
    const busy = acquireImportReservation(auth.user.tenantSchema);
    if (!busy.allowed) return NextResponse.json({ error: busy.error }, { status: 429 });
    importSlot = busy;
    const formData = await readFormDataWithLimit(req, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES);
    enterTenantSchema(auth.user.tenantSchema);
    const file = formData.get('file');
    const duplicateMode = String(formData.get('mode') || 'skip'); // 'skip' | 'update'

    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请先选择要导入的 .xlsx 文件' }, { status: 400 });
    }
    if (file.size === 0 || file.size > MAX_IMPORT_SIZE) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 400 });
    }

    const arrayBuf = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
      return NextResponse.json({ error: '仅支持真实 .xlsx 格式的 Excel 文件' }, { status: 400 });
    }
    // 读体完成：后续解析/写库阶段不再按读体占位超时回收槽位（仍由 finally 释放）
    importSlot.pin();

    // v2.2.62：解析、全表预校验与分批写库抽成可复用执行体；同步模式（默认）与异步模式共用同一套逻辑。
    const runCustomersImport = async (reportProgress: (patch: ImportJobProgressPatch) => void): Promise<NextResponse> => {
    try {
    reportProgress({ phase: 'parsing' });
    const wb = new ExcelJS.Workbook();
    await loadGuardedXlsxWorkbook(wb, buffer);
    const ws = wb.getWorksheet('客户数据') || wb.worksheets[0];
    if (ws) assertWorksheetWithinLimits(ws);
    if (!ws) return NextResponse.json({ error: 'Excel 中未找到有效工作表' }, { status: 400 });

    const colCount = Math.min(ws.columnCount || 30, 50);
    let headerRow = 1;
    for (let r = 1; r <= Math.min(4, ws.rowCount); r++) {
      for (let c = 1; c <= colCount; c++) {
        if (cellText(ws.getRow(r).getCell(c).value).includes('客户名称')) {
          headerRow = r;
          break;
        }
      }
      if (headerRow > 1) break;
    }

    const colIdx: Record<string, number> = {};
    for (let c = 1; c <= colCount; c++) {
      const h = cellText(ws.getRow(headerRow).getCell(c).value);
      if (h.includes('客户名称')) colIdx.name = c;
      else if (h === '联系人') colIdx.contact = c;
      else if (h === '联系电话') colIdx.phone = c;
      else if (h === '详细地址' || h === '收货地址') colIdx.address = c;
      else if (h === '收货人') colIdx.receiver = c;
      else if (h === '收货人联系电话') colIdx.receiverPhone = c;
      else if (h === '收货详细地址') colIdx.receiverAddress = c;
      else if (h.includes('期初欠款') || h.includes('初始欠款') || h.includes('累计欠款') || h.includes('欠款')) colIdx.debtBalance = c;
      else if (h.includes('账期')) colIdx.paymentTerms = c;
      else if (h.includes('授信额度')) colIdx.creditLimit = c;
      else if (h === '备注') colIdx.remark = c;
    }

    if (!colIdx.name) {
      return NextResponse.json({ error: '未识别到“客户名称”列，请确认上传的是客户导入表' }, { status: 400 });
    }
    reportProgress({ phase: 'validating', currentBatch: 0, totalBatches: 0, processed: 0, total: Math.max(0, ws.rowCount - headerRow) });

    // v1.38：客户名称为密文，改从内存检索索引取（不再全表解密）
    const existingList = await getCustomerSearchRows(auth.user.tenantSchema);
    const byName = new Map<string, string>(existingList.map((c) => [normalizeUniqueName(c.name), c.id]));
    const existingById = new Map(existingList.map((c) => [c.id, c]));

    // v1.51：逐行校验（长度、数字格式），任何一行有错就整份拒绝并列出行号，避免「部分写入 + 静默清零」
    const importPermissions: ImportSensitivePermissions = {
      customerDebt: auth.user.role === 'ADMIN' || auth.user.permissions?.['sensitive.customerDebt'] === true,
      customerPhone: auth.user.role === 'ADMIN' || auth.user.permissions?.['sensitive.customerPhone'] === true,
      customerAddress: auth.user.role === 'ADMIN' || auth.user.permissions?.['sensitive.customerAddress'] === true,
    };
    const rowErrors: string[] = [];
    const warnings: string[] = [];
    const LIMITS: Record<string, [string, number]> = { name: ['客户名称', 100], contact: ['联系人', 50], phone: ['联系电话', 32], address: ['详细地址', 200], paymentTerms: ['账期', 50], remark: ['备注', 500] };
    const strictNum = (raw: string, label: string, rowNo: number, opts: { min?: number; max?: number }) => {
      const text = raw.replace(/[,，\s¥￥]/g, '');
      if (!text) return 0;
      const n = Number(text);
      if (!Number.isFinite(n)) { rowErrors.push(`第 ${rowNo} 行「${label}」不是数字：${raw}`); return 0; }
      if (opts.min !== undefined && n < opts.min) { rowErrors.push(`第 ${rowNo} 行「${label}」不能小于 ${opts.min}：${raw}`); return 0; }
      if (opts.max !== undefined && Math.abs(n) > opts.max) { rowErrors.push(`第 ${rowNo} 行「${label}」超出范围：${raw}`); return 0; }
      if (!hasAtMostDecimalPlaces(n, 2)) { rowErrors.push(`第 ${rowNo} 行「${label}」最多两位小数：${raw}`); return 0; }
      return round2(n);
    };

    const toCreate: Prisma.CustomerCreateManyInput[] = [];
    const openingDebtByName = new Map<string, number>();
    const pendingIdx = new Map<string, number>();
    const toUpdateMap = new Map<string, Prisma.CustomerUpdateInput>();
    let skipped = 0;

    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = cellText(row.getCell(colIdx.name).value);
      if (!name) continue;
      if (/示例.*可删除/.test(name)) continue; // 模板自带示例行
      const nameKey = normalizeUniqueName(name);
      const pick = (...keys: string[]) => {
        for (const key of keys) {
          if (colIdx[key]) {
            const v = cellText(row.getCell(colIdx[key]).value);
            if (v) return v;
          }
        }
        return '';
      };
      const values: Record<string, string> = {
        name,
        contact: pick('contact', 'receiver'),
        phone: pick('phone', 'receiverPhone'),
        address: pick('address', 'receiverAddress'),
        paymentTerms: pick('paymentTerms'),
        remark: pick('remark'),
      };
      // v2.1.25（I5）：跳过客户导出表末尾的「合计」汇总行，避免回灌导出表时多出一个带全部欠款合计的假客户
      if (isExportSummaryRow(name, [values.contact, values.phone, values.address, values.paymentTerms, values.remark])) continue;
      for (const [key, [label, max]] of Object.entries(LIMITS)) {
        if (values[key].length > max) rowErrors.push(`第 ${r} 行「${label}」超过 ${max} 个字`);
      }
      if (values.phone && !/^[0-9+\-()（）\s转#,，/]{3,32}$/.test(values.phone)) rowErrors.push(`第 ${r} 行「联系电话」格式不对：${values.phone}`);
      const creditLimitRaw = colIdx.creditLimit ? pick('creditLimit') : '';
      const creditLimitProvided = Boolean(colIdx.creditLimit && creditLimitRaw);
      const creditLimit = colIdx.creditLimit ? strictNum(creditLimitRaw, '授信额度', r, { min: 0, max: 99999999 }) : 0;
      const openingDebt = colIdx.debtBalance ? strictNum(pick('debtBalance'), '期初欠款', r, { max: 99999999 }) : 0;
      rowErrors.push(...customerImportPermissionErrors(r, openingDebt, creditLimitProvided, importPermissions));

      const existingId = byName.get(nameKey);
      // 更新模式只改表格里填了值的列；空单元格或表格里没有的列保留原值（原先会被清空）
      const patch = buildCustomerImportUpdatePatch(
        values,
        creditLimit,
        creditLimitProvided,
        importPermissions,
      ) as Prisma.CustomerUpdateInput;

      if (existingId === 'PENDING') {
        const idx = pendingIdx.get(nameKey);
        if (duplicateMode === 'update' && idx !== undefined) {
          toCreate[idx] = { ...toCreate[idx], ...(patch as Prisma.CustomerCreateManyInput) };
          if (openingDebt !== 0) openingDebtByName.set(nameKey, openingDebt);
        } else {
          skipped++;
        }
        continue;
      }

      if (existingId) {
        // v2.1.90：覆盖更新不得改写已软删除（is_active = false）的客户档案——它在列表里看不见，改了也没人知道。
        if (duplicateMode === 'update' && existingById.get(existingId)?.isActive === false) {
          rowErrors.push(`第 ${r} 行「${name}」命中已删除的客户档案，不能覆盖更新；请先在客户档案中恢复后再导入`);
          continue;
        }
        if (openingDebt !== 0) warnings.push(`第 ${r} 行「${name}」已存在，期初欠款只在新建客户时生效，本次未改动其欠款`);
        if (duplicateMode === 'update') {
          if (Object.keys(patch).length) toUpdateMap.set(existingId, { ...(toUpdateMap.get(existingId) || {}), ...patch });
          else skipped++;
        } else {
          skipped++;
        }
        continue;
      }

      if (openingDebt !== 0) {
        openingDebtByName.set(nameKey, openingDebt);
      }
      byName.set(nameKey, 'PENDING');
      pendingIdx.set(nameKey, toCreate.length);
      toCreate.push({
        name,
        pinyin: toPinyinInitials(name),
        contact: values.contact || null,
        phone: values.phone || null,
        address: values.address || null,
        debtBalance: 0,
        paymentTerms: values.paymentTerms || null,
        creditLimit,
        remark: values.remark || null,
      });
    }

    if (rowErrors.length) {
      const shown = rowErrors.slice(0, 20).join('；');
      return NextResponse.json(
        { error: `表格有 ${rowErrors.length} 处问题，未导入任何数据，请修改后重新上传：${shown}${rowErrors.length > 20 ? '……' : ''}`, rowErrors },
        { status: 400 },
      );
    }

    // v1.38：分批提交（每批 500 家，各自一个小事务），失败批次回滚、其余批次保留，并返回失败批次与原因
    const BATCH = 500;
    const schemaName = auth.user.tenantSchema;
    let createdCount = 0;
    let updatedCount = 0;
    // v2.2.12：真正提交成功的批次数。旧代码只看 failedBatches.length：所有批次都失败、一家客户都没写入时
    // 仍回 207（部分成功），前端会把「全部写入失败」当「部分成功」处理，用户以为已经导入了一部分。
    let committedBatches = 0;
    const failedBatches: Array<{ kind: '新增' | '更新'; from: number; to: number; error: string }> = [];

    const plannedCustomerBatches = Math.ceil(toCreate.length / 500) + Math.ceil(toUpdateMap.size / 500);
    const plannedCustomerItems = toCreate.length + toUpdateMap.size;
    let progressBatch = 0;
    let progressProcessed = 0;
    reportProgress({ phase: 'importing', currentBatch: 0, totalBatches: plannedCustomerBatches, processed: 0, total: plannedCustomerItems });
    for (let i = 0; i < toCreate.length; i += BATCH) {
      const batch = toCreate.slice(i, i + BATCH);
      try {
        const result = await prisma.$transaction(async (tx) => {
          const lockName = 'jh-erp:customer-name-unique';
          await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
          // 名称是密文：加锁后经内存检索索引取已提交的全部客户名（不再每批全表解密）
          const currentNames = new Set((await listCustomerNames(schemaName, tx)).map((n) => normalizeUniqueName(n)));
          let localSkipped = 0;
          const safe = batch.filter((item) => {
            const key = normalizeUniqueName(item.name);
            if (currentNames.has(key)) {
              localSkipped++;
              return false;
            }
            currentNames.add(key);
            return true;
          });
          const plain = safe.filter((item) => !openingDebtByName.has(normalizeUniqueName(item.name)));
          const withDebt = safe.filter((item) => openingDebtByName.has(normalizeUniqueName(item.name)));
          const res = plain.length ? await tx.customer.createMany({ data: plain }) : { count: 0 };
          // v1.51：期初欠款与手工新建客户一致——生成「期初欠款单」并计入欠款，一键校准不会抹掉
          for (const item of withDebt) {
            const amount = openingDebtByName.get(normalizeUniqueName(item.name)) || 0;
            const created = await tx.customer.create({ data: { ...item, debtBalance: amount } as Prisma.CustomerCreateInput, select: { id: true } });
            const bizDate = new Date();
            const docNo = await generateDocNo(tx, 'QCQ', bizDate);
            await tx.customerOpeningDebt.create({
              data: { docNo, customerId: created.id, amount, bizDate, operatorId: auth.user.userId, operatorName: auth.user.name, remark: amount < 0 ? 'Excel 导入的期初预收' : 'Excel 导入的期初欠款' },
            });
          }
          return { created: res.count + withDebt.length, skipped: localSkipped };
        }, { maxWait: 15_000, timeout: 60_000 });
        createdCount += result.created;
        skipped += result.skipped;
        committedBatches += 1;
      } catch (err) {
        failedBatches.push({ kind: '新增', from: i + 1, to: i + batch.length, error: safeErrorMessage(err, '该批写入失败') });
      }
      progressBatch += 1;
      progressProcessed += batch.length;
      reportProgress({ phase: 'importing', currentBatch: progressBatch, totalBatches: plannedCustomerBatches, processed: progressProcessed, total: plannedCustomerItems });
    }

    const toUpdate = Array.from(toUpdateMap.entries()).map(([id, data]) => ({ id, data }));
    for (let i = 0; i < toUpdate.length; i += BATCH) {
      const batch = toUpdate.slice(i, i + BATCH);
      // v2.1.87：按 `id` 升序排序后一次性 `lockCustomers` 锁齐再逐条更新。
      // 旧写法按 Map 插入顺序（表格行序）逐条 `customer.update`，与并发开单/改档的升序锁序相反，会 AB/BA 死锁。
      const sorted = [...batch].sort((left, right) => left.id.localeCompare(right.id));
      try {
        await prisma.$transaction(async (tx) => {
          await lockCustomers(tx, sorted.map((item) => item.id));
          // v2.1.91：`isActive` 的判定发生在事务外（`getCustomerSearchRows` 的快照），加锁前别人可能刚把客户软删除。
          // 持锁重读一次，命中已删除档案就整批回滚——否则这批更新会写进客户列表里看不见的档案（"改了也没人知道"）。
          const lockedRows = await tx.customer.findMany({
            where: { id: { in: sorted.map((item) => item.id) } },
            select: { id: true, name: true, isActive: true },
          });
          const deleted = lockedRows.find((row) => !row.isActive);
          if (deleted) throw new Error(`客户「${deleted.name}」已删除，请先在客户档案中恢复后再导入`);
          // 同一事务内逐条更新（不在一个事务里并发 Promise.all）
          for (const item of sorted) await tx.customer.update({ where: { id: item.id }, data: item.data });
        }, { maxWait: 15_000, timeout: 60_000 });
        updatedCount += batch.length;
        committedBatches += 1;
      } catch (err) {
        failedBatches.push({ kind: '更新', from: i + 1, to: i + batch.length, error: safeErrorMessage(err, '该批更新失败') });
      }
      progressBatch += 1;
      progressProcessed += batch.length;
      reportProgress({ phase: 'importing', currentBatch: progressBatch, totalBatches: plannedCustomerBatches, processed: progressProcessed, total: plannedCustomerItems });
    }

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'CUSTOMER_IMPORT',
      entityType: 'Customer',
      ipAddress: ip,
      summary: `Excel 导入客户（${file.name}）：新增 ${createdCount} 家，更新 ${updatedCount} 家，跳过 ${skipped} 家${failedBatches.length ? `，失败 ${failedBatches.length} 批` : ''}`,
    });

    const partial = failedBatches.length > 0 && committedBatches > 0;
    const failedEntirely = failedBatches.length > 0 && committedBatches === 0;
    return NextResponse.json(
      {
        created: createdCount,
        updated: updatedCount,
        skipped,
        failedBatches,
        warnings,
        ...(failedBatches.length ? {
          error: partial
            ? `部分批次导入失败（成功批次已保留，可修正后重新导入，已存在的客户会自动跳过或更新）：${failedBatches.map((b) => `${b.kind}第 ${b.from}-${b.to} 条：${b.error}`).join('；')}`
            : `全部批次导入失败，未写入任何客户，请修正后重新上传：${failedBatches.map((b) => `${b.kind}第 ${b.from}-${b.to} 条：${b.error}`).join('；')}`,
        } : {}),
      },
      { status: partial ? 207 : failedEntirely ? 400 : 200 },
    );
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    if (err instanceof XlsxLimitError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: `导入失败：${safeErrorMessage(err, '客户 Excel 解析失败')}` },
      { status: 400 }
    );
  }
    };

    // v2.2.62：`?async=1` 时只做鉴权、权限与文件接收校验，立刻返回 202 + jobId，
    // 解析/全表校验/分批写库在后台继续并实时更新进度；默认仍同步执行以兼容既有调用方与 E2E。
    if (req.nextUrl.searchParams.get('async') === '1') {
      // 同步释放读体窗口预占位并立即做最终并发核验与建任务（无 await 间隙，原子交接）
      importSlot.release();
      importSlot = null;
      const concurrency = checkImportJobConcurrency(auth.user.tenantSchema);
      if (!concurrency.allowed) {
        return NextResponse.json({ error: concurrency.error }, { status: 429, headers: { 'Cache-Control': 'no-store' } });
      }
      const job = createImportJob({
        kind: 'customers',
        tenantSchema: auth.user.tenantSchema,
        userId: auth.user.userId,
        fileName: file.name,
      });
      setImmediate(() => {
        void runImportJob(job.jobId, async () => {
          const response = await runCustomersImport((patch) => updateImportJobProgress(job.jobId, patch));
          const body = await response.json().catch(() => ({}));
          return { httpStatus: response.status, body };
        });
      });
      return NextResponse.json({ jobId: job.jobId, status: 'queued' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }

    // 必须在 try 内 await：若直接 return 未 await 的 Promise，finally 会立即执行并在同步导入开始前就释放槽位。
    return await runCustomersImport(() => {});
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '文件不能为空且大小不能超过 20MB' }, { status: 413 });
    }
    console.error('Customer import request error:', err);
    return NextResponse.json(
      { error: `导入失败：${safeErrorMessage(err, '客户 Excel 解析失败')}` },
      { status: 400 }
    );
  } finally {
    importSlot?.release();
  }
}
