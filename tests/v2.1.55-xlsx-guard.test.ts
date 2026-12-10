import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { strToU8, zipSync } from 'fflate';
import {
  assertSafeXlsxArchive,
  isWorksheetEntryName,
  loadGuardedXlsxWorkbook,
  parseCellRange,
  parseXmlAttributes,
  XLSX_IMPORT_LOAD_OPTIONS,
  XLSX_MAX_COLUMNS,
  XLSX_MAX_ROWS,
  XlsxLimitError,
} from '../src/lib/xlsx-guard';

function zipWithSheet(sheetXml: string, level: 0 | 9 = 9, name = 'xl/worksheets/sheet1.xml'): Buffer {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8('<workbook/>'),
    [name]: [strToU8(sheetXml), { level }],
  }));
}
const sheet = (body: string) => `<worksheet>${body}</worksheet>`;
const okRow = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';

async function rejects(xml: string, pattern: RegExp = /./) {
  await assert.rejects(assertSafeXlsxArchive(zipWithSheet(xml)), (e: unknown) => e instanceof XlsxLimitError && pattern.test((e as Error).message));
}

test('v2.1.55 属性解析：单引号、双引号、等号两侧空白、命名空间前缀', () => {
  const a = parseXmlAttributes(` r='A1' t = "s"  ref\n=\t'B2:C3' x:y="1"`);
  assert.equal(a.get('r'), 'A1');
  assert.equal(a.get('t'), 's');
  assert.equal(a.get('ref'), 'B2:C3');
  assert.equal(a.get('x:y'), '1');
  // 单引号值里的双引号、双引号值里的单引号都不会截断
  const b = parseXmlAttributes(` a='x"y' b="p'q" r="C3"`);
  assert.equal(b.get('a'), 'x"y');
  assert.equal(b.get('b'), "p'q");
  assert.equal(b.get('r'), 'C3');
});

test('v2.1.55 引用解析：合法引用通过，畸形或越界引用返回 null（fail-closed）', () => {
  assert.deepEqual(parseCellRange('A1'), { c1: 1, r1: 1, c2: 1, r2: 1 });
  assert.deepEqual(parseCellRange('$B$2:$C$4'), { c1: 2, r1: 2, c2: 3, r2: 4 });
  assert.deepEqual(parseCellRange('C3:A1'), { c1: 1, r1: 1, c2: 3, r2: 3 });
  assert.deepEqual(parseCellRange('A:A'), { c1: 1, r1: 1, c2: 1, r2: 1_048_576 });
  assert.deepEqual(parseCellRange('2:3'), { c1: 1, r1: 2, c2: 16_384, r2: 3 });
  for (const bad of ['', 'A', '1', 'a1', 'A1:B', 'A1:B2:C3', 'XFE1', 'A1048577', 'A0', '&#88;FD1', 'A 1', 'AAAA1', 'R1C1']) {
    assert.equal(parseCellRange(bad), null, bad);
  }
});

test('v2.1.55 XLSX：单引号/混合引号/空白写法的超大合并区域不能绕过', async () => {
  const merges = [
    `<mergeCell ref='A1:XFD1048576'/>`,
    `<mergeCell ref = "A1:XFD1048576"/>`,
    `<mergeCell ref\n=\n'A1:XFD1048576' />`,
    `<x:mergeCell ref='A1:ZZ90000'/>`,
    `<mergeCell foo='a>b' ref='A1:XFD1048576'/>`,
    `<mergeCell foo="it's" ref='A1:XFD1048576'/>`,
  ];
  for (const m of merges) {
    await rejects(sheet(`${okRow}<mergeCells count="1">${m}</mergeCells>`));
  }
});

test('v2.1.55 XLSX：单引号/空白写法的远行号与宽列坐标同样拒绝', async () => {
  await rejects(sheet(`<sheetData><row r='${XLSX_MAX_ROWS + 1}'><c r='A1'><v>1</v></c></row></sheetData>`), /行/);
  await rejects(sheet(`<sheetData><row r="1"><c r = 'XFD1'><v>1</v></c></row></sheetData>`), /列/);
  await rejects(sheet(`<sheetData><row r="1"><c t='n' r='A${XLSX_MAX_ROWS + 1}'><v>1</v></c></row></sheetData>`), /行/);
  await rejects(sheet(`<sheetData><row r="1"><x:c r="IW1"><v>1</v></x:c></row></sheetData>`), /列/);
});

test('v2.1.55 XLSX：无法解析的引用、未加引号的关键属性一律拒绝', async () => {
  await rejects(sheet(`${okRow}<mergeCells><mergeCell ref='A1:&#88;FD1048576'/></mergeCells>`), /无法识别/);
  await rejects(sheet(`${okRow}<mergeCells><mergeCell ref=A1:XFD1048576/></mergeCells>`), /无法识别/);
  await rejects(sheet(`${okRow}<mergeCells><mergeCell/></mergeCells>`), /无法识别/);
  await rejects(sheet(`<sheetData><row r="1"><c r=XFD1><v>1</v></c></row></sheetData>`), /无法识别/);
  await rejects(sheet(`<sheetData><row r="1"><c r="xfd1"><v>1</v></c></row></sheetData>`), /无法识别/);
  await rejects(sheet(`<sheetData><row r="abc"><c><v>1</v></c></row></sheetData>`), /无法识别/);
  await rejects(sheet(`<dimension ref='A1:QQQQ9'/>${okRow}`), /无法识别/);
  await rejects(sheet(`<sheetData><row r="1" spans='1:99999'><c r="A1"/></row></sheetData>`), /无法识别/);
  await rejects(sheet(`<cols><col min='1' max='2000000000' width="9"/></cols>${okRow}`), /无法识别/);
  await rejects(sheet(`${okRow}<dataValidations><dataValidation type="list" sqref='A1:ZZZZ9'/></dataValidations>`), /无法识别/);
  await rejects(sheet(`${okRow}<hyperlinks><hyperlink ref = 'A1:B' /></hyperlinks>`), /无法识别/);
});

test('v2.1.55 XLSX：没有 r 属性的行和单元格按顺序计数，数量超限拒绝', async () => {
  const cells = Array.from({ length: XLSX_MAX_COLUMNS + 1 }, () => '<c><v>1</v></c>').join('');
  await rejects(sheet(`<sheetData><row>${cells}</row></sheetData>`), /列/);
  const rows = '<row/>'.repeat(XLSX_MAX_ROWS + 1);
  await rejects(sheet(`<sheetData>${rows}</sheetData>`), /行/);
});

test('v2.1.55 XLSX：跨解压块边界、标签被截断时也不漏检（单引号）', async () => {
  for (const pad of [0, 1, 7, 33, 65535, 65536, 65537]) {
    const filler = `<row r="1"><c r="A1" t="inlineStr"><is><t>${'x'.repeat(pad)}</t></is></c></row>`;
    await rejects(sheet(`<sheetData>${filler}</sheetData><mergeCells><mergeCell ref='A1:XFD1048576'/></mergeCells>`));
  }
  // 超长内联文本不会被误判为超长标签
  const longText = `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${'中'.repeat(70_000)}</t></is></c></row></sheetData>`;
  await assertSafeXlsxArchive(zipWithSheet(sheet(longText)));
});

test('v2.1.55 XLSX：ExcelJS 识别为工作表的非常规路径也会被扫描', async () => {
  assert.ok(isWorksheetEntryName('xl/worksheets/sheet1.xml'));
  assert.ok(isWorksheetEntryName('/xl/worksheets/sheet2.xml'));
  assert.ok(isWorksheetEntryName('evil/xl/worksheets/sheet3.xml'));
  assert.ok(isWorksheetEntryName('xl/worksheets/sheet4.xml.bak'));
  assert.ok(!isWorksheetEntryName('xl/drawings/drawing1.xml'));
  const bad = sheet(`${okRow}<mergeCells><mergeCell ref='A1:XFD1048576'/></mergeCells>`);
  await assert.rejects(assertSafeXlsxArchive(zipWithSheet(bad, 9, 'evil/xl/worksheets/sheet1.xml')), XlsxLimitError);
  await assert.rejects(assertSafeXlsxArchive(zipWithSheet(bad, 9, 'xl/worksheets/sheet1.xml.bak')), XlsxLimitError);
});

test('v2.1.55 XLSX：合法的单引号文件、整列条件格式/数据验证仍可导入，受限加载忽略验证节点', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('客户数据');
  ws.addRow(['名称', '电话', '类别']);
  for (let i = 0; i < 30; i++) ws.addRow([`客户${i}`, `1380000${i}`, 'A']);
  ws.mergeCells('A1:B1');
  (ws as unknown as { dataValidations: { add(a: string, v: ExcelJS.DataValidation): void } }).dataValidations.add('C2:C1048576', {
    type: 'list', allowBlank: true, formulae: ['"A,B"'],
  });
  ws.addConditionalFormatting({ ref: 'A:A', rules: [{ type: 'expression', priority: 1, formulae: ['TRUE'], style: {} }] });
  ws.getCell('B5').value = { text: 'x', hyperlink: 'https://example.com' };
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const started = Date.now();
  const loaded = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(loaded, buf);
  assert.ok(Date.now() - started < 5000, '整列数据验证不应被逐格展开');
  const sheetLoaded = loaded.worksheets[0];
  assert.equal(sheetLoaded.getCell('A3').value, '客户1');
  assert.equal(sheetLoaded.rowCount, 31);
  assert.ok(XLSX_IMPORT_LOAD_OPTIONS.ignoreNodes.includes('dataValidations'));
  // 单引号属性写法的正常小表能通过扫描
  await assertSafeXlsxArchive(zipWithSheet(sheet(`<dimension ref='A1:B2'/><cols><col min='1' max='16384' width='9'/></cols><sheetData><row r='1' spans='1:2'><c r='A1' t='n'><v>1</v></c><c r = "B1"><v>2</v></c></row></sheetData><mergeCells><mergeCell ref='A2:B2'/></mergeCells>`)));
});

test('v2.1.55 XLSX：ExcelJS 元素数量超限也转换为 XlsxLimitError', async () => {
  // 构造“r 与元素数量不一致”的工作表：扫描器按元素计数先拒绝；即使扫描器未拦截，加载选项也有 maxRows/maxCols 兜底
  assert.equal(XLSX_IMPORT_LOAD_OPTIONS.maxRows, XLSX_MAX_ROWS);
  assert.equal(XLSX_IMPORT_LOAD_OPTIONS.maxCols, XLSX_MAX_COLUMNS);
  const cells = Array.from({ length: XLSX_MAX_COLUMNS + 1 }, (_, i) => `<c><v>${i}</v></c>`).join('');
  const wide = zipWithSheet(sheet(`<sheetData><row r="1">${cells}</row></sheetData>`));
  await assert.rejects(loadGuardedXlsxWorkbook(new ExcelJS.Workbook(), wide), XlsxLimitError);
  // 直接验证 ExcelJS 第二道防线（绕过扫描器）：元素数量超限会抛出可识别的错误
  await assert.rejects(new ExcelJS.Workbook().xlsx.load(wide as never, XLSX_IMPORT_LOAD_OPTIONS as never), /^Error: Max column count \(256\) exceeded$|Max column count \(256\) exceeded/);
});
