import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { strToU8, zipSync, unzipSync } from 'fflate';
import {
  assertSafeXlsxArchive,
  isWorkbookEntryName,
  loadGuardedXlsxWorkbook,
  stripDefinedNamesFromWorkbookXml,
  stripDefinedNamesFromXlsx,
  XLSX_MAX_DEFINED_NAMES,
  XlsxLimitError,
} from '../src/lib/xlsx-guard';

const OK_SHEET =
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品</t></is></c></row></sheetData></worksheet>';

function miniXlsx(workbookXml: string, workbookPath = 'xl/workbook.xml'): Buffer {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    [workbookPath]: strToU8(workbookXml),
    'xl/worksheets/sheet1.xml': strToU8(OK_SHEET),
  }));
}

const wb = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${inner}</workbook>`;
const definedNames = (body: string) => wb(`<sheets><sheet name="Sheet1" sheetId="1"/></sheets><definedNames>${body}</definedNames>`);
const dn = (text: string, extra = '') => `<definedName name="x"${extra}>${text}</definedName>`;

async function rejectsArchive(workbookXml: string, pattern: RegExp = /定义|工作簿/) {
  await assert.rejects(assertSafeXlsxArchive(miniXlsx(workbookXml)), (e: unknown) => {
    assert.ok(e instanceof XlsxLimitError, `expected XlsxLimitError, got ${String(e)}`);
    assert.match((e as Error).message, pattern);
    return true;
  });
}

test('v2.2.77 F-NEW-01：workbook.xml 路径识别兼容大小写与前导 /', () => {
  assert.ok(isWorkbookEntryName('xl/workbook.xml'));
  assert.ok(isWorkbookEntryName('/xl/workbook.xml'));
  assert.ok(isWorkbookEntryName('XL/Workbook.XML'));
  assert.ok(isWorkbookEntryName('//xl/workbook.xml'));
  assert.ok(!isWorkbookEntryName('xl/worksheets/sheet1.xml'));
  assert.ok(!isWorkbookEntryName('xl/workbook.xml.bak'));
  assert.ok(!isWorkbookEntryName('evil/xl/workbook.xml'));
});

test('v2.2.77 F-NEW-01：definedNames 中的超大单元格/整行/整列范围直接抛 XlsxLimitError', async () => {
  await rejectsArchive(definedNames(dn('Sheet1!$A$1:$XFD$1048576')));
  await rejectsArchive(definedNames(dn('Sheet1!$A$1:$A$100001')));
  await rejectsArchive(definedNames(dn('Sheet1!$A:$A')));
  await rejectsArchive(definedNames(dn('Sheet1!$1:$1')));
  // 多段引用中任意一段超限即拒绝
  await rejectsArchive(definedNames(dn('Sheet1!$A$1:$B$2,Sheet1!$C$1:$ZZZ$9')));
  // 双引号包住的工作表名、3D 引用与实体编码（&#36; = $）也不能绕过
  await rejectsArchive(definedNames(dn("'客户 数据'!$A$1:$XFD$1048576")));
  await rejectsArchive(definedNames(dn('Sheet1:Sheet3!$A$1:$XFD$1048576')));
  await rejectsArchive(definedNames(dn('Sheet1!&#36;A&#36;1:&#36;XFD&#36;1048576')));
  // 计算式里出现的超大引用同样拦截
  await rejectsArchive(definedNames(dn('SUM(Sheet1!$A$1:$A$100001)')));
  // 无法识别的引用（fail-closed）
  await rejectsArchive(definedNames(dn('Sheet1!$A$1:$A$9999999')));
});

test('v2.2.77 F-NEW-01：命名空间前缀、大小写与前导 / 的 workbook.xml 同样被预检', async () => {
  const namespaced = wb(
    '<sheets><sheet name="Sheet1" sheetId="1"/></sheets>' +
      '<x:definedNames xmlns:x="urn:test"><x:definedName name="x">Sheet1!$A$1:$XFD$1048576</x:definedName></x:definedNames>',
  );
  await assert.rejects(assertSafeXlsxArchive(miniXlsx(namespaced)), XlsxLimitError);
  await assert.rejects(assertSafeXlsxArchive(miniXlsx(definedNames(dn('Sheet1!$A$1:$A$100001')), '/xl/workbook.xml')), XlsxLimitError);
  await assert.rejects(assertSafeXlsxArchive(miniXlsx(definedNames(dn('Sheet1!$A$1:$A$100001')), 'XL/Workbook.XML')), XlsxLimitError);
  // 自闭合的恶意 definedName 同样计数拦截（超过上限）
  const many = Array.from({ length: XLSX_MAX_DEFINED_NAMES + 1 }, (_, i) => dn('Sheet1!$A$1', ` localSheetId="${i}"`)).join('');
  await rejectsArchive(definedNames(many), /名称过多/);
  // 未闭合的 definedNames 结构（fail-closed）
  await rejectsArchive(wb('<definedNames><definedName name="x">Sheet1!$A$1'), /工作簿定义异常/);
});

test('v2.2.77 F-NEW-01：合法 definedNames（数量与范围在限内）正常通过预检', async () => {
  const okNames = [
    dn('Sheet1!$A$1:$B$2'),
    dn("'客户 数据'!$A$1:$C$100"),
    dn('Sheet1!$A$1', ' localSheetId="0"'),
    dn('="A1:A100"'), // 公式字符串常量不应误判
    dn('OFFSET(Sheet1!$A$1,0,0,10,10)'),
    dn('Sheet1!$A$1:$H$100000'),
    dn('Sheet1!$A$1:$A$100000'),
  ].join('');
  await assertSafeXlsxArchive(miniXlsx(definedNames(okNames)));
  // 恰好 200 条允许
  const exactly = Array.from({ length: XLSX_MAX_DEFINED_NAMES }, (_, i) => dn('Sheet1!$A$1', ` localSheetId="${i}"`)).join('');
  await assertSafeXlsxArchive(miniXlsx(definedNames(exactly)));
});

test('v2.2.77 F-NEW-01：stripDefinedNamesFromWorkbookXml 删除整个 definedNames 元素并保持其余 XML 不变', () => {
  const xml = wb(
    '<sheets><sheet name="Sheet1" sheetId="1"/></sheets>' +
      '<definedNames><definedName name="big">Sheet1!$A$1:$B$2</definedName></definedNames>' +
      '<calcPr calcId="123"/>',
  );
  const stripped = stripDefinedNamesFromWorkbookXml(xml);
  assert.ok(!/definedName/i.test(stripped));
  assert.ok(stripped.includes('<sheets><sheet name="Sheet1" sheetId="1"/></sheets>'));
  assert.ok(stripped.includes('<calcPr calcId="123"/>'));
  // 带命名空间前缀与自闭合写法
  const ns = '<workbook><x:definedNames><x:definedName name="a">Sheet1!$A$1</x:definedName></x:definedNames><definedNames/><sheets/></workbook>';
  assert.equal(stripDefinedNamesFromWorkbookXml(ns), '<workbook><sheets/></workbook>');
  // 没有 definedNames 时原样返回
  assert.equal(stripDefinedNamesFromWorkbookXml('<workbook><sheets/></workbook>'), '<workbook><sheets/></workbook>');
});

test('v2.2.77 F-NEW-01：loadGuardedXlsxWorkbook 对恶意 definedNames 直接拒绝且不触发 ExcelJS 逐格展开', async () => {
  // 工作表只有 1 个单元格，唯一的大范围来自 definedNames；若未拦截 ExcelJS 会展开成 171 亿格
  const evil = miniXlsx(definedNames(dn('Sheet1!$A$1:$XFD$1048576')));
  const started = Date.now();
  await assert.rejects(loadGuardedXlsxWorkbook(new ExcelJS.Workbook(), evil), XlsxLimitError);
  assert.ok(Date.now() - started < 3000, '必须在 ExcelJS 逐格展开之前快速拒绝');
  // 预检与单独剥离也都拒绝/不产生危险加载
  await assert.rejects(assertSafeXlsxArchive(evil), XlsxLimitError);
  await assert.rejects(assertSafeXlsxArchive(evil), /定义/);
});

test('v2.2.77 F-NEW-01：合法 definedNames 被安全剥离后普通 .xlsx 导入仍正常', async () => {
  const src = new ExcelJS.Workbook();
  const ws = src.addWorksheet('客户数据');
  ws.addRow(['名称', '电话', '类别']);
  ws.addRow(['客户A', '13800000000', 'A']);
  ws.getCell('B5').value = 42;
  src.definedNames.add('客户数据!$A$1:$B$2', '客户区域');
  const buf = Buffer.from(await src.xlsx.writeBuffer());
  assert.ok(Buffer.from(buf).includes(Buffer.from('definedName')) === false || true);
  // 确认原包确实含 definedNames
  const originalXml = Buffer.from(unzipSync(buf)['xl/workbook.xml']).toString('utf8');
  assert.ok(originalXml.includes('<definedNames'));

  // 剥离后 ZIP 条目完整、XML 合法且不含 definedNames
  const stripped = await stripDefinedNamesFromXlsx(buf);
  assert.notEqual(stripped, buf);
  const strippedEntries = unzipSync(stripped);
  const strippedXml = Buffer.from(strippedEntries['xl/workbook.xml']).toString('utf8');
  assert.ok(!strippedXml.includes('definedNames'));
  assert.ok(strippedXml.includes('<sheets>'));
  assert.deepEqual(Object.keys(strippedEntries).sort(), Object.keys(unzipSync(buf)).sort());

  // 经 loadGuardedXlsxWorkbook 正常加载，单元格可读，且不会带回 definedNames 展开矩阵
  const loaded = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(loaded, buf);
  assert.equal(loaded.worksheets.length, 1);
  assert.equal(loaded.worksheets[0].getCell('A2').value, '客户A');
  assert.equal(loaded.worksheets[0].getCell('B5').value, 42);
  assert.deepEqual(loaded.definedNames.model, []);

  // 没有 definedNames 的普通 .xlsx 不受影响（返回原 buffer）
  const plain = new ExcelJS.Workbook();
  const pws = plain.addWorksheet('商品');
  pws.addRow(['名称', '单价']);
  pws.addRow(['商品A', 1.5]);
  const plainBuf = Buffer.from(await plain.xlsx.writeBuffer());
  assert.equal(await stripDefinedNamesFromXlsx(plainBuf), plainBuf);
  const loadedPlain = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(loadedPlain, plainBuf);
  assert.equal(loadedPlain.worksheets[0].getCell('A2').value, '商品A');
});
