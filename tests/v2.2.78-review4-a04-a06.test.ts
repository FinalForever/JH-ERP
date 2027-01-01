// v2.2.78 第四轮全面审查 A-04 / A-05 / A-06 回归单测（版本号仍 2.2.78）
// A-04 workbook.xml 的 <sheet> 数量与 sheetId 上限；A-05 整本工作簿实际 <c> 单元格总量预算；
// A-06 附件上传在缓冲请求体前的轻量级进程内并发槽位（用户 / 账套 / 全局）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { strToU8, zipSync } from 'fflate';
import {
  XLSX_MAX_SHEET_ID,
  XLSX_MAX_SHEETS,
  XLSX_MAX_TOTAL_CELLS,
  XlsxLimitError,
  assertSafeXlsxArchive,
  loadGuardedXlsxWorkbook,
} from '../src/lib/xlsx-guard';
import {
  UPLOAD_CONCURRENCY_SLOT_TTL_MS,
  UPLOAD_MAX_CONCURRENT_GLOBAL,
  UPLOAD_MAX_CONCURRENT_PER_TENANT,
  UPLOAD_MAX_CONCURRENT_PER_USER,
  acquireUploadConcurrencySlot,
  resetUploadConcurrencySlotsForTests,
} from '../src/lib/upload';

const read = (p: string) => readFileSync(p, 'utf8');

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const MIN_SHEET_XML =
  `<worksheet xmlns="${NS}">` +
  '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品</t></is></c></row></sheetData></worksheet>';

function buildXlsx(workbookXml: string, sheetPaths: string[] = ['xl/worksheets/sheet1.xml']): Buffer {
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8(workbookXml),
  };
  for (const p of sheetPaths) entries[p] = strToU8(MIN_SHEET_XML);
  return Buffer.from(zipSync(entries));
}

const wbXml = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${NS}">${inner}</workbook>`;
const sheetsXml = (sheetTags: string) => wbXml(`<sheets>${sheetTags}</sheets>`);

function makeFakeWorkbook() {
  const state = { loadCalled: false };
  const wb = {
    xlsx: {
      load: async () => {
        state.loadCalled = true;
      },
    },
  } as unknown as ExcelJS.Workbook;
  return { wb, state };
}

const asLimitError = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof XlsxLimitError, `应抛 XlsxLimitError，实际：${String(error)}`);
  assert.match((error as Error).message, pattern);
  return true;
};

// ------------------------------------------------------------------ A-04

test('A-04 常量导出：XLSX_MAX_SHEETS = 256、XLSX_MAX_SHEET_ID = 1024', () => {
  assert.equal(XLSX_MAX_SHEETS, 256);
  assert.equal(XLSX_MAX_SHEET_ID, 1024);
});

test('A-04 非法/超大/重复 sheetId 与超量工作表均在 ExcelJS load 之前被拒', async () => {
  const badCases: Array<{ label: string; workbookXml: string; sheetPaths?: string[]; pattern: RegExp }> = [
    {
      label: '超大 sheetId=4294967295',
      workbookXml: sheetsXml('<sheet name="S1" sheetId="4294967295"/>'),
      pattern: /sheetId 超过上限 1024/,
    },
    {
      label: '超过 XLSX_MAX_SHEET_ID（1025）',
      workbookXml: sheetsXml('<sheet name="S1" sheetId="1025"/>'),
      pattern: /sheetId 超过上限 1024/,
    },
    {
      label: '重复 sheetId',
      workbookXml: sheetsXml('<sheet name="S1" sheetId="7"/><sheet name="S2" sheetId="7"/>'),
      sheetPaths: ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml'],
      pattern: /重复的 sheetId（7）/,
    },
    { label: 'sheetId=0', workbookXml: sheetsXml('<sheet name="S1" sheetId="0"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '负 sheetId= -1', workbookXml: sheetsXml('<sheet name="S1" sheetId="-1"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '小数 sheetId=1.5', workbookXml: sheetsXml('<sheet name="S1" sheetId="1.5"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '科学计数法 sheetId=1e3', workbookXml: sheetsXml('<sheet name="S1" sheetId="1e3"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '非数字 sheetId="abc"', workbookXml: sheetsXml('<sheet name="S1" sheetId="abc"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '前导 0 sheetId="01"', workbookXml: sheetsXml('<sheet name="S1" sheetId="01"/>'), pattern: /sheetId 缺失或非法/ },
    { label: '空 sheetId=""', workbookXml: sheetsXml('<sheet name="S1" sheetId=""/>'), pattern: /sheetId 缺失或非法/ },
    { label: '缺少 sheetId', workbookXml: sheetsXml('<sheet name="S1"/>'), pattern: /缺少 sheetId/ },
    { label: '未加引号的 sheetId=1', workbookXml: sheetsXml('<sheet name="S1" sheetId=1/>'), pattern: /sheetId 缺失或非法/ },
    {
      label: '自闭合 sheet 同样校验（超大 id）',
      workbookXml: sheetsXml('<sheet name="S1" sheetId="9999" />'),
      pattern: /sheetId 超过上限/,
    },
  ];

  for (const c of badCases) {
    const buf = buildXlsx(c.workbookXml, c.sheetPaths);
    const { wb, state } = makeFakeWorkbook();
    await assert.rejects(loadGuardedXlsxWorkbook(wb, buf), asLimitError(c.pattern), `${c.label} 应被拒`);
    assert.equal(state.loadCalled, false, `${c.label} 必须在 ExcelJS load 之前拒绝`);
    // 直接走压缩包预检同样拒绝
    await assert.rejects(assertSafeXlsxArchive(buf), XlsxLimitError, `${c.label} assertSafeXlsxArchive 应拒绝`);
  }

  // 超 XLSX_MAX_SHEETS：257 张表（sheetId 1..257 均在 sheetId 上限内）
  const tooMany = Array.from({ length: XLSX_MAX_SHEETS + 1 }, (_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}"/>`).join('');
  const tooManyBuf = buildXlsx(wbXml(`<sheets>${tooMany}</sheets>`));
  const { wb: wbTooMany, state: stateTooMany } = makeFakeWorkbook();
  await assert.rejects(loadGuardedXlsxWorkbook(wbTooMany, tooManyBuf), asLimitError(/工作表数量超过 256 个/));
  assert.equal(stateTooMany.loadCalled, false, '超量工作表必须在 ExcelJS load 之前拒绝');
});

test('A-04 兼容命名空间前缀/大小写/单双引号/空白与自闭合 <sheet/>，不误伤 <sheets> 容器；合法多表通过', async () => {
  // 带命名空间前缀、大小写混合、单引号、等号两侧空白、自闭合
  const variant = wbXml(
    `<x:Sheets xmlns:x="urn:test"><x:Sheet name='A' sheetId = '1'/><X:SHeeT name="B" sheetId="2" /></x:Sheets>`,
  );
  await assertSafeXlsxArchive(buildXlsx(variant, ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']));

  // 恰好 256 张表（sheetId 1..256）允许
  const exact = Array.from({ length: XLSX_MAX_SHEETS }, (_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}"/>`).join('');
  await assertSafeXlsxArchive(buildXlsx(sheetsXml(exact)));

  // 真实 ExcelJS 多工作表 .xlsx 经 loadGuardedXlsxWorkbook 正常加载
  const real = new ExcelJS.Workbook();
  const s1 = real.addWorksheet('商品');
  s1.addRow(['商品名称', '价格']);
  s1.addRow(['测试商品', 12.5]);
  const s2 = real.addWorksheet('客户');
  s2.addRow(['客户名称', '电话']);
  s2.addRow(['客户A', '13800000000']);
  const buf = Buffer.from(await real.xlsx.writeBuffer());
  const guarded = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(guarded, buf);
  assert.equal(guarded.worksheets.length, 2);
  assert.equal(guarded.getWorksheet('商品')?.getCell('A2').value, '测试商品');
  assert.equal(guarded.getWorksheet('客户')?.getCell('B2').value, '13800000000');
});

// ------------------------------------------------------------------ A-05

function sheetGridXml(rows: number, cols: number): string {
  const rowXml = `<row>${'<c/>'.repeat(cols)}</row>`;
  return `<worksheet xmlns="${NS}"><sheetData>${rowXml.repeat(rows)}</sheetData></worksheet>`;
}

function buildGridXlsx(specs: Array<{ rows: number; cols: number }>): Buffer {
  const sheetTags = specs.map((_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}"/>`).join('');
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8(sheetsXml(sheetTags)),
  };
  specs.forEach((spec, i) => {
    entries[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetGridXml(spec.rows, spec.cols));
  });
  return Buffer.from(zipSync(entries));
}

test('A-05 常量导出：XLSX_MAX_TOTAL_CELLS = 500000，覆盖 10,000 × 30–40 列正常导入', () => {
  assert.equal(XLSX_MAX_TOTAL_CELLS, 500_000);
  assert.ok(XLSX_MAX_TOTAL_CELLS >= 10_000 * 40, '应能容纳 10,000 行 × 40 列的正常业务导入');
  assert.ok(XLSX_MAX_TOTAL_CELLS < 10_000 * 100, '应拒绝 10,000 行 × 100 列 = 1,000,000 格样本');
});

test('A-05 10,000 行 × 100 列（1,000,000 格）样本在 ExcelJS load 之前被拒', async () => {
  // 行列各自都合法（100 ≤ 256 列、10,000 ≤ 100,000 行），只有整本单元格总量超限
  const buf = buildGridXlsx([{ rows: 10_000, cols: 100 }]);
  const { wb, state } = makeFakeWorkbook();
  await assert.rejects(loadGuardedXlsxWorkbook(wb, buf), asLimitError(/单元格总数超过 500000 格/));
  assert.equal(state.loadCalled, false, '必须在交给 ExcelJS load 之前就拒绝');
  await assert.rejects(assertSafeXlsxArchive(buf), asLimitError(/单元格总数超过 500000 格/));
});

test('A-05 跨多张工作表累计超限同样被拒；单表 200,000 格与 10,000 × 40 = 400,000 格正常样本通过', async () => {
  // 单表 2,000 × 100 = 200,000 格（≤ 500,000）通过，证明下面拒绝来自跨表累计
  await assertSafeXlsxArchive(buildGridXlsx([{ rows: 2_000, cols: 100 }]));

  // 三张表各 200,000 格，累计 600,000 > 500,000 拒绝
  const crossSheet = buildGridXlsx([
    { rows: 2_000, cols: 100 },
    { rows: 2_000, cols: 100 },
    { rows: 2_000, cols: 100 },
  ]);
  const { wb, state } = makeFakeWorkbook();
  await assert.rejects(loadGuardedXlsxWorkbook(wb, crossSheet), asLimitError(/单元格总数超过 500000 格/));
  assert.equal(state.loadCalled, false, '跨表累计超限必须在 ExcelJS load 之前拒绝');
  await assert.rejects(assertSafeXlsxArchive(crossSheet), asLimitError(/单元格总数超过 500000 格/));

  // 正常规模：10,000 行 × 40 列 = 400,000 格通过
  await assertSafeXlsxArchive(buildGridXlsx([{ rows: 10_000, cols: 40 }]));

  // 真实 ExcelJS 普通业务表经受保护加载仍可用
  const real = new ExcelJS.Workbook();
  const ws = real.addWorksheet('商品');
  ws.addRow(['商品名称', '规格', '单价']);
  ws.addRow(['测试商品', '30CM', 12.5]);
  const buf = Buffer.from(await real.xlsx.writeBuffer());
  const guarded = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(guarded, buf);
  assert.equal(guarded.getWorksheet('商品')?.getCell('A2').value, '测试商品');
});

test('A-05 原有每表行/列与合并上限仍同时生效', async () => {
  // 单行 257 列仍由每行 XLSX_MAX_COLUMNS 拒绝（优先于总量预算）
  const colsOver = buildGridXlsx([{ rows: 1, cols: 257 }]);
  await assert.rejects(assertSafeXlsxArchive(colsOver), asLimitError(/超过 256 列/));
  // 100,001 行仍由每表 XLSX_MAX_ROWS 拒绝
  const rowsOverXml = `<worksheet xmlns="${NS}"><sheetData>${'<row><c/></row>'.repeat(100_001)}</sheetData></worksheet>`;
  const rowsOver = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8(sheetsXml('<sheet name="S1" sheetId="1"/>')),
    'xl/worksheets/sheet1.xml': strToU8(rowsOverXml),
  }));
  await assert.rejects(assertSafeXlsxArchive(rowsOver), asLimitError(/超过 100000 行/));
});

// ------------------------------------------------------------------ A-06

test('A-06 常量导出：单用户 3 / 单账套 6 / 全局 16，槽位 TTL 5 分钟', () => {
  assert.equal(UPLOAD_MAX_CONCURRENT_PER_USER, 3);
  assert.equal(UPLOAD_MAX_CONCURRENT_PER_TENANT, 6);
  assert.equal(UPLOAD_MAX_CONCURRENT_GLOBAL, 16);
  assert.equal(UPLOAD_CONCURRENCY_SLOT_TTL_MS, 5 * 60 * 1000);
});

test('A-06 单用户并发上限 3：第 4 个被拒（scope=user，中文提示），其他用户不受影响', () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r4a06u';
  const user = 'user-1';
  const held: Array<{ release: () => void }> = [];
  for (let i = 0; i < 3; i++) {
    const r = acquireUploadConcurrencySlot(tenant, user);
    assert.equal(r.allowed, true, `第 ${i + 1} 个槽位应允许`);
    if (r.allowed) held.push(r);
  }
  const fourth = acquireUploadConcurrencySlot(tenant, user);
  assert.equal(fourth.allowed, false);
  if (!fourth.allowed) {
    assert.equal(fourth.scope, 'user');
    assert.match(fourth.error, /当前账号同时进行的上传已达上限（最多 3 个）/);
  }
  // 同账套其他用户仍有槽位（账套已占 3 < 6）
  const otherUser = acquireUploadConcurrencySlot(tenant, 'user-2');
  assert.equal(otherUser.allowed, true);
  if (otherUser.allowed) otherUser.release();
  for (const h of held) h.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-06 单账套并发上限 6：跨用户填满后第 7 个被拒（scope=tenant），其他账套不受影响', () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r4a06t';
  const held: Array<{ release: () => void }> = [];
  for (const user of ['ua', 'ub', 'uc']) {
    for (let i = 0; i < 2; i++) {
      const r = acquireUploadConcurrencySlot(tenant, user);
      assert.equal(r.allowed, true);
      if (r.allowed) held.push(r);
    }
  }
  const seventh = acquireUploadConcurrencySlot(tenant, 'ud');
  assert.equal(seventh.allowed, false);
  if (!seventh.allowed) {
    assert.equal(seventh.scope, 'tenant');
    assert.match(seventh.error, /当前账套同时进行的上传过多（最多 6 个）/);
  }
  const otherTenant = acquireUploadConcurrencySlot('jh_t_r4a06t2', 'ua');
  assert.equal(otherTenant.allowed, true);
  if (otherTenant.allowed) otherTenant.release();
  for (const h of held) h.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-06 全局并发上限 16：跨账套填满后第 17 个被拒（scope=global）', () => {
  resetUploadConcurrencySlotsForTests();
  const held: Array<{ release: () => void }> = [];
  const grab = (tenant: string, user: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const r = acquireUploadConcurrencySlot(tenant, user);
      assert.equal(r.allowed, true, `${tenant}/${user} 第 ${i + 1} 个应允许`);
      if (r.allowed) held.push(r);
    }
  };
  // 6 + 6 + 3 + 1 = 16
  grab('jh_t_ga1', 'u1', 3);
  grab('jh_t_ga1', 'u2', 3);
  grab('jh_t_ga2', 'u1', 3);
  grab('jh_t_ga2', 'u2', 3);
  grab('jh_t_ga3', 'u1', 3);
  grab('jh_t_ga4', 'u1', 1);
  assert.equal(held.length, UPLOAD_MAX_CONCURRENT_GLOBAL);

  const over = acquireUploadConcurrencySlot('jh_t_ga4', 'u2');
  assert.equal(over.allowed, false);
  if (!over.allowed) {
    assert.equal(over.scope, 'global');
    assert.match(over.error, /系统当前上传并发繁忙，请稍后再试/);
  }
  // 释放任意一个后可再占
  held[0].release();
  const again = acquireUploadConcurrencySlot('jh_t_ga4', 'u2');
  assert.equal(again.allowed, true);
  if (again.allowed) again.release();
  for (const h of held) h.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-06 release() 幂等：重复释放不会多归还槽位', () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r4a06i';
  const user = 'user-1';
  const first = acquireUploadConcurrencySlot(tenant, user);
  assert.equal(first.allowed, true);
  if (!first.allowed) return;
  first.release();
  first.release();
  first.release();
  // 若重复释放把计数减成负数/多归还，这里第 4 个会被误放行；正确行为是前 3 个允许、第 4 个拒绝
  const held: Array<{ release: () => void }> = [];
  for (let i = 0; i < 3; i++) {
    const r = acquireUploadConcurrencySlot(tenant, user);
    assert.equal(r.allowed, true, `释放后第 ${i + 1} 个应允许`);
    if (r.allowed) held.push(r);
  }
  const fourth = acquireUploadConcurrencySlot(tenant, user);
  assert.equal(fourth.allowed, false, '重复 release 不得多归还槽位');
  for (const h of held) h.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-06 安全超时：未释放的槽位超过 TTL 后自动清理，TTL 内仍然占用', () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r4a06x';
  const user = 'user-1';
  const base = 1_800_000_000_000;
  const held: Array<{ release: () => void }> = [];
  for (let i = 0; i < 3; i++) {
    const r = acquireUploadConcurrencySlot(tenant, user, base);
    assert.equal(r.allowed, true);
    if (r.allowed) held.push(r);
  }
  // TTL 前 1ms 仍占满
  const stillBusy = acquireUploadConcurrencySlot(tenant, user, base + UPLOAD_CONCURRENCY_SLOT_TTL_MS - 1);
  assert.equal(stillBusy.allowed, false, 'TTL 内槽位应继续占用');
  // 到期后自动清理并可重新占满
  const afterTtl = acquireUploadConcurrencySlot(tenant, user, base + UPLOAD_CONCURRENCY_SLOT_TTL_MS);
  assert.equal(afterTtl.allowed, true, '超过 TTL 的泄漏槽位应被自动清理');
  const second = acquireUploadConcurrencySlot(tenant, user, base + UPLOAD_CONCURRENCY_SLOT_TTL_MS);
  const third = acquireUploadConcurrencySlot(tenant, user, base + UPLOAD_CONCURRENCY_SLOT_TTL_MS);
  assert.equal(second.allowed, true);
  assert.equal(third.allowed, true);
  const fourth = acquireUploadConcurrencySlot(tenant, user, base + UPLOAD_CONCURRENCY_SLOT_TTL_MS);
  assert.equal(fourth.allowed, false, '旧槽位全部清理后应恰好只有新占的 3 个');
  if (afterTtl.allowed) afterTtl.release();
  if (second.allowed) second.release();
  if (third.allowed) third.release();
  // 旧句柄重复 release 不影响新槽位
  for (const h of held) h.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-06 模拟路由生命周期：占槽 → 慢速读体并发第 4 个 429 → 成功/报错 finally 释放后恢复', async () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r4a06f';
  const user = 'user-flow';
  const handle = async (opts: { fail?: boolean; holdMs: number }): Promise<number> => {
    const slot = acquireUploadConcurrencySlot(tenant, user);
    if (!slot.allowed) return 429;
    try {
      await new Promise((resolve) => setTimeout(resolve, opts.holdMs));
      if (opts.fail) throw new Error('校验失败');
      return 201;
    } catch {
      return 400;
    } finally {
      slot.release();
    }
  };
  const p1 = handle({ holdMs: 40 });
  const p2 = handle({ fail: true, holdMs: 40 });
  const p3 = handle({ holdMs: 40 });
  const p4 = await handle({ holdMs: 0 });
  assert.equal(p4, 429, '同一用户第 4 个并发上传应返回 429');
  assert.deepEqual(await Promise.all([p1, p2, p3]), [201, 400, 201]);
  // 成功/异常都已在 finally 释放，后续可再占满 3 个
  assert.deepEqual(await Promise.all([handle({ holdMs: 0 }), handle({ holdMs: 0 }), handle({ holdMs: 0 })]), [201, 201, 201]);
  resetUploadConcurrencySlotsForTests();
});

test('A-06 上传路由：槽位申请在 readFormDataWithLimit 之前、早于 DB 配额租约，超限 429，finally 释放', () => {
  const src = read('src/app/api/uploads/route.ts');
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const acquireIdx = code.indexOf('const uploadSlot = acquireUploadConcurrencySlot(auth.user.tenantSchema, auth.user.userId);');
  const readIdx = code.indexOf('readFormDataWithLimit(req, UPLOAD_ROUTE_MAX_BODY_BYTES');
  const leaseIdx = code.indexOf('const quotaLease = await acquireTenantUploadQuotaLease(auth.user.tenantSchema);');
  assert.ok(acquireIdx > 0, '缺少 acquireUploadConcurrencySlot 调用');
  assert.ok(readIdx > 0, '缺少 readFormDataWithLimit 调用');
  assert.ok(leaseIdx > 0, '缺少 acquireTenantUploadQuotaLease 调用');
  assert.ok(acquireIdx < readIdx, '并发槽位必须在缓冲请求体 readFormDataWithLimit 之前申请');
  assert.ok(readIdx < leaseIdx, 'DB 配额租约不得提前到 readFormDataWithLimit 之前（保持 A-03 原顺序）');
  assert.match(
    code,
    /if\s*\(!uploadSlot\.allowed\)\s*\{\s*return noStoreJson\(\{ error: uploadSlot\.error \}, \{ status: 429 \}\);\s*\}/,
    '超限必须返回 HTTP 429 与中文错误',
  );
  assert.match(code, /finally\s*\{\s*uploadSlot\.release\(\);\s*\}/, '必须在 finally 释放槽位');
  // A-07：读体完成后在读体与配额租约之间 pin() 槽位（详见 tests/v2.2.79-review5-a07.test.ts）
  // A-03 的 DB 配额租约与 finally 释放保持不动
  assert.match(code, /await quotaLease\.release\(\);/);
  // 槽位获取在 try 之前，finally 覆盖整个请求处理（读体、校验、写盘、异常分支）
  const tryIdx = code.indexOf('try {');
  assert.ok(acquireIdx < tryIdx, '槽位应在进入 try 之前申请');
});
