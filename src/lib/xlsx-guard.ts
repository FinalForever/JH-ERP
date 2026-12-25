import zlib from 'node:zlib';
import type ExcelJS from 'exceljs';

/**
 * v2.1.54：XLSX 导入前后的资源上限。
 *
 * .xlsx 是 ZIP 包，20MB 的压缩文件可以解压成数 GB 的 XML（ZIP 炸弹），也可以用一个超大的合并区域
 * （如 A1:XFD1048576）或极远的单元格坐标让 ExcelJS 在 load / 逐行遍历时耗尽 CPU 和内存。
 * 因此在交给 ExcelJS 之前：
 *   1. 只读 ZIP 中央目录（不信任其中声明的大小），拒绝 ZIP64、加密、非 stored/deflate 条目，限制条目数量；
 *   2. 用 Node 原生 zlib 流式解压每个条目，按实际解压字节累计，超过总预算立即中止；
 *   3. 解压 worksheet XML 时顺带扫描行号、列号与合并区域，超过上限立即拒绝。
 * load 完成后再用 assertWorksheetWithinLimits 检查实际行列数。
 */
export const XLSX_MAX_ENTRIES = 2_000;
export const XLSX_MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const XLSX_MAX_ROWS = 100_000;
export const XLSX_MAX_COLUMNS = 256;
export const XLSX_MAX_MERGE_CELLS = 100_000;
export const XLSX_MAX_MERGE_COUNT = 10_000;

export class XlsxLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XlsxLimitError';
  }
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  dataOffset: number;
}

function invalid(detail: string): never {
  throw new XlsxLimitError(`Excel 文件结构异常，已拒绝导入（${detail}）`);
}

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

export function readZipEntries(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) invalid('文件过小');
  const eocd = findEocd(buf);
  if (eocd < 0) invalid('缺少 ZIP 目录');
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === ZIP64_LOCATOR_SIG) invalid('不支持 ZIP64');
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) invalid('不支持 ZIP64');
  if (totalEntries > XLSX_MAX_ENTRIES) throw new XlsxLimitError(`Excel 文件内部条目过多（超过 ${XLSX_MAX_ENTRIES} 个），已拒绝导入`);
  if (cdOffset + cdSize > eocd) invalid('目录越界');

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== CEN_SIG) invalid('目录损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) invalid('不支持 ZIP64');
    if (flags & 0x1) invalid('不支持加密条目');
    if (method !== 0 && method !== 8) invalid('不支持的压缩方式');
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOC_SIG) invalid('条目头损坏');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compressedSize > buf.length) invalid('条目越界');
    entries.push({ name, method, flags, compressedSize, dataOffset });
  }
  return entries;
}

function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** Excel 本身的上限：16384 列（XFD）、1048576 行；超出即是畸形文件。 */
const EXCEL_MAX_COLUMN_INDEX = 16_384;
const EXCEL_MAX_ROW_INDEX = 1_048_576;

/**
 * v2.1.55：属性解析同时支持双引号、单引号以及等号两侧空白（XML 1.0 §3.1 均合法），
 * 例如 r='A1'、ref = "A1:XFD1048576"。属性名区分大小写（与 ExcelJS 一致），允许命名空间前缀的元素名。
 */
const ATTR_RE = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const WATCHED_SHEET_TAGS = new Set([
  'row', 'c', 'mergeCell', 'col', 'dataValidation', 'dimension',
  'hyperlink', 'conditionalFormatting', 'autoFilter', 'selection', 'pane',
]);
const CELL_REF_RE = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/;
const COL_ONLY_RE = /^\$?([A-Z]{1,3})$/;
const ROW_ONLY_RE = /^\$?(\d{1,7})$/;

export function parseXmlAttributes(attrText: string): Map<string, string> {
  const out = new Map<string, string>();
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrText)) !== null) {
    out.set(m[1], m[2] ?? m[3] ?? '');
  }
  return out;
}

interface CellRange { c1: number; r1: number; c2: number; r2: number }

/**
 * 解析 A1 / $A$1 / A1:B2 / A:A / 1:1 形式的引用；无法解析或超过 Excel 自身上限一律返回 null（调用方拒绝）。
 */
export function parseCellRange(ref: string): CellRange | null {
  const text = ref.trim();
  if (!text || text.length > 40) return null;
  const parts = text.split(':');
  if (parts.length > 2) return null;
  const parsePoint = (p: string): { c: number | null; r: number | null } | null => {
    let m = CELL_REF_RE.exec(p);
    if (m) return { c: columnIndex(m[1]), r: Number(m[2]) };
    m = COL_ONLY_RE.exec(p);
    if (m) return { c: columnIndex(m[1]), r: null };
    m = ROW_ONLY_RE.exec(p);
    if (m) return { c: null, r: Number(m[1]) };
    return null;
  };
  const a = parsePoint(parts[0]);
  const b = parts.length === 2 ? parsePoint(parts[1]) : a;
  if (!a || !b) return null;
  // 整列 A:A / 整行 1:1 只能成对出现，且单点引用必须同时有行列
  if ((a.c === null) !== (b.c === null) || (a.r === null) !== (b.r === null)) return null;
  if (parts.length === 1 && (a.c === null || a.r === null)) return null;
  const c1 = a.c ?? 1, c2 = b.c ?? EXCEL_MAX_COLUMN_INDEX;
  const r1 = a.r ?? 1, r2 = b.r ?? EXCEL_MAX_ROW_INDEX;
  for (const c of [c1, c2]) if (c < 1 || c > EXCEL_MAX_COLUMN_INDEX) return null;
  for (const r of [r1, r2]) if (r < 1 || r > EXCEL_MAX_ROW_INDEX) return null;
  return { c1: Math.min(c1, c2), r1: Math.min(r1, r2), c2: Math.max(c1, c2), r2: Math.max(r1, r2) };
}

function rangeCells(r: CellRange): number {
  return (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
}

function malformed(detail: string): never {
  throw new XlsxLimitError(`Excel 工作表含无法识别的${detail}，已拒绝导入`);
}

/**
 * worksheet XML 流式扫描器：按文档顺序识别起始标签并解析其属性（单/双引号、等号两侧空白均可），
 * 检查行号、列号、每行单元格数、合并区域、列宽定义与数据验证范围。无法解析的引用一律拒绝（fail-closed）。
 */
class SheetScanner {
  private carry = '';
  mergeCount = 0;
  private rowCount = 0;
  private currentRow = 0;
  private cellsInRow = 0;
  private lastCol = 0;
  /** 未闭合起始标签允许的最大长度；超长视为畸形，避免无限累积 carry。 */
  private static readonly MAX_TAG = 64 * 1024;

  push(chunk: Buffer, final: boolean) {
    const text = this.carry + chunk.toString('latin1');
    this.carry = '';
    const len = text.length;
    let i = 0;
    while (i < len) {
      const lt = text.indexOf('<', i);
      if (lt < 0) return;
      if (lt + 1 >= len) {
        if (!final) this.carry = text.slice(lt);
        return;
      }
      const next = text.charCodeAt(lt + 1);
      // 注释 <!-- ... -->
      if (next === 33 /* ! */ && text.startsWith('<!--', lt)) {
        const end = text.indexOf('-->', lt + 4);
        if (end < 0) {
          if (!final) {
            if (len - lt > SheetScanner.MAX_TAG) malformed('超长注释');
            this.carry = text.slice(lt);
          }
          return;
        }
        i = end + 3;
        continue;
      }
      // CDATA <![CDATA[ ... ]]>
      if (next === 33 /* ! */ && text.startsWith('<![CDATA[', lt)) {
        const end = text.indexOf(']]>', lt + 9);
        if (end < 0) {
          if (!final) {
            if (len - lt > SheetScanner.MAX_TAG) malformed('超长 CDATA');
            this.carry = text.slice(lt);
          }
          return;
        }
        i = end + 3;
        continue;
      }
      // 处理指令 <? ... ?>、声明 <! ... > 或结束标签 </ ... >
      if (next === 63 /* ? */ || next === 33 /* ! */ || next === 47 /* / */) {
        const end = text.indexOf('>', lt + 2);
        if (end < 0) {
          if (!final) {
            if (len - lt > SheetScanner.MAX_TAG) malformed('超长标签');
            this.carry = text.slice(lt);
          }
          return;
        }
        i = end + 1;
        continue;
      }
      // 起始标签：线性扫描标签名与属性，杜绝正则回溯；引号外再次遇到 '<' 直接判畸形 XML
      let p = lt + 1;
      let colonPos = -1;
      while (p < len) {
        const c = text.charCodeAt(p);
        if (c === 58 /* : */) {
          if (colonPos < 0) colonPos = p;
          p += 1;
        } else if (
          (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) || c === 95 /* _ */ || c === 45 /* - */ || c === 46 /* . */
        ) {
          p += 1;
        } else {
          break;
        }
      }
      const nameEnd = p;
      let quote = 0;
      let tagEnd = -1;
      while (p < len) {
        const c = text.charCodeAt(p);
        if (quote !== 0) {
          if (c === quote) quote = 0;
        } else if (c === 34 /* " */ || c === 39 /* ' */) {
          quote = c;
        } else if (c === 62 /* > */) {
          tagEnd = p;
          break;
        } else if (c === 60 /* < */) {
          malformed('未闭合标签');
        }
        p += 1;
      }
      if (tagEnd < 0) {
        if (!final) {
          if (len - lt > SheetScanner.MAX_TAG) malformed('超长标签');
          this.carry = text.slice(lt);
        }
        return;
      }
      const localName = colonPos >= 0 ? text.slice(colonPos + 1, nameEnd) : text.slice(lt + 1, nameEnd);
      if (WATCHED_SHEET_TAGS.has(localName)) {
        const boundary = text.charCodeAt(nameEnd);
        if (boundary === 62 /* > */ || boundary === 47 /* / */ || boundary <= 32) {
          this.onTag(localName, text.slice(nameEnd, tagEnd));
        }
      }
      i = tagEnd + 1;
    }
  }

  private onTag(name: string, attrText: string) {
    // 未加引号或引号不配对的属性（例如 r=A1）不是合法 XML；按 fail-closed 拒绝关键属性缺引号的情况
    const attrs = parseXmlAttributes(attrText);
    const rawHas = (attr: string) => new RegExp(`(?:^|\\s)${attr}\\s*=`).test(attrText);
    switch (name) {
      case 'row': {
        this.rowCount += 1;
        if (this.rowCount > XLSX_MAX_ROWS) throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_ROWS} 行（含空白格式行），请删除多余行后再导入`);
        const r = attrs.get('r');
        if (r === undefined && rawHas('r')) malformed('行号');
        if (r !== undefined) {
          if (!/^\s*\d{1,7}\s*$/.test(r)) malformed('行号');
          this.currentRow = Number(r);
        } else {
          this.currentRow += 1;
        }
        this.checkRow(this.currentRow);
        const spans = attrs.get('spans');
        if (spans === undefined && rawHas('spans')) malformed('行跨度');
        if (spans !== undefined) {
          for (const token of spans.trim().split(/\s+/)) {
            const sm = /^(\d{1,5}):(\d{1,5})$/.exec(token);
            if (!sm || Number(sm[1]) < 1 || Number(sm[2]) > EXCEL_MAX_COLUMN_INDEX || Number(sm[1]) > Number(sm[2])) malformed('行跨度');
          }
        }
        this.cellsInRow = 0;
        this.lastCol = 0;
        return;
      }
      case 'c': {
        this.cellsInRow += 1;
        if (this.cellsInRow > XLSX_MAX_COLUMNS) throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_COLUMNS} 列，请删除多余列后再导入`);
        const r = attrs.get('r');
        if (r === undefined && rawHas('r')) malformed('单元格坐标');
        if (r === undefined) {
          this.lastCol += 1;
          this.checkColumn(this.lastCol);
          return;
        }
        const cm = CELL_REF_RE.exec(r.trim());
        if (!cm) malformed('单元格坐标');
        const col = columnIndex(cm[1]);
        this.checkColumn(col);
        this.checkRow(Number(cm[2]));
        this.lastCol = col;
        return;
      }
      case 'mergeCell': {
        this.mergeCount += 1;
        if (this.mergeCount > XLSX_MAX_MERGE_COUNT) throw new XlsxLimitError(`Excel 合并单元格区域过多（超过 ${XLSX_MAX_MERGE_COUNT} 个），已拒绝导入`);
        const ref = attrs.get('ref');
        if (ref === undefined) malformed('合并区域');
        const range = parseCellRange(ref);
        if (!range) malformed('合并区域');
        this.checkColumn(range.c2);
        this.checkRow(range.r2);
        if (rangeCells(range) > XLSX_MAX_MERGE_CELLS) throw new XlsxLimitError('Excel 中存在过大的合并单元格区域，已拒绝导入');
        return;
      }
      case 'col': {
        // ExcelJS 会为 min..max 之间每一列创建对象；超出 Excel 列上限（16384）即拒绝
        const min = attrs.get('min');
        const max = attrs.get('max');
        if ((min === undefined && rawHas('min')) || (max === undefined && rawHas('max'))) malformed('列定义');
        const lo = min === undefined ? 0 : Number(min.trim());
        const hi = max === undefined ? 0 : Number(max.trim());
        if (![lo, hi].every((n) => Number.isInteger(n) && n >= 0 && n <= EXCEL_MAX_COLUMN_INDEX) || (hi && lo > hi)) malformed('列定义');
        return;
      }
      case 'dataValidation':
      case 'conditionalFormatting':
      case 'selection': {
        // 导入加载时已忽略数据验证/条件格式节点（ExcelJS 会逐格展开数据验证范围）；这里只要求引用可解析（fail-closed）
        const sqref = attrs.get('sqref');
        if (sqref === undefined) {
          if (rawHas('sqref')) malformed('引用范围');
          return;
        }
        const tokens = sqref.trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 1000) malformed('引用范围');
        for (const token of tokens) {
          if (!parseCellRange(token)) malformed('引用范围');
        }
        return;
      }
      case 'dimension':
      case 'hyperlink':
      case 'autoFilter':
      case 'pane': {
        const key = name === 'pane' ? 'topLeftCell' : 'ref';
        const ref = attrs.get(key);
        if (ref === undefined) {
          if (rawHas(key)) malformed('引用范围');
          return;
        }
        if (!parseCellRange(ref)) malformed('引用范围');
        return;
      }
    }
  }

  private checkRow(row: number) {
    if (!Number.isInteger(row) || row < 1) malformed('行号');
    if (row > XLSX_MAX_ROWS) throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_ROWS} 行（含空白格式行），请删除多余行后再导入`);
  }

  private checkColumn(col: number) {
    if (!Number.isInteger(col) || col < 1) malformed('列号');
    if (col > XLSX_MAX_COLUMNS) throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_COLUMNS} 列，请删除多余列后再导入`);
  }
}

async function inflateEntry(
  buf: Buffer,
  entry: ZipEntry,
  budget: { remaining: number },
  onChunk: ((chunk: Buffer, final: boolean) => void) | null,
): Promise<void> {
  const data = buf.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  const consume = (chunk: Buffer) => {
    budget.remaining -= chunk.length;
    if (budget.remaining < 0) {
      throw new XlsxLimitError(`Excel 文件解压后超过 ${Math.floor(XLSX_MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MB，已拒绝导入`);
    }
    onChunk?.(chunk, false);
  };
  if (entry.method === 0) {
    consume(data);
    onChunk?.(Buffer.alloc(0), true);
    return;
  }
  const inflater = zlib.createInflateRaw({ chunkSize: 64 * 1024 });
  inflater.end(data);
  try {
    for await (const chunk of inflater) consume(chunk as Buffer);
  } catch (error) {
    inflater.destroy();
    if (error instanceof XlsxLimitError) throw error;
    invalid('压缩数据损坏');
  }
  onChunk?.(Buffer.alloc(0), true);
}

/**
 * ExcelJS 4.4 用未锚定的 /xl\/worksheets\/sheet(\d+)[.]xml/ 识别工作表（并先去掉开头的 '/'），
 * 所以 "a/xl/worksheets/sheet1.xml"、"xl/worksheets/sheet1.xml.bak" 也会被当作工作表解析。扫描范围必须至少覆盖它。
 */
export function isWorksheetEntryName(name: string): boolean {
  return /xl\/worksheets\/sheet\d+[.]xml/.test(name) || /^\/?xl\/worksheets\/[^/]+\.xml$/i.test(name);
}

/** 在交给 ExcelJS 之前检查 .xlsx 压缩包（解压总量、条目数、工作表行列与合并区域）。 */
export async function assertSafeXlsxArchive(buf: Buffer): Promise<void> {
  const entries = readZipEntries(buf);
  const budget = { remaining: XLSX_MAX_UNCOMPRESSED_BYTES };
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const isSheet = isWorksheetEntryName(entry.name);
    const scanner = isSheet ? new SheetScanner() : null;
    await inflateEntry(buf, entry, budget, scanner ? (chunk, final) => scanner.push(chunk, final) : null);
  }
}

/**
 * v2.1.55：交给 ExcelJS 的读取选项。导入只读取单元格值，忽略数据验证、条件格式、超链接、批注/图片、表格与扩展节点，
 * 避免 ExcelJS 逐格展开 sqref 等范围；maxRows/maxCols 让 ExcelJS 在解析时按元素数量再兜底一次。
 */
export const XLSX_IMPORT_LOAD_OPTIONS = {
  ignoreNodes: ['dataValidations', 'conditionalFormatting', 'hyperlinks', 'extLst', 'drawing', 'picture', 'tableParts', 'autoFilter', 'rowBreaks'],
  maxRows: XLSX_MAX_ROWS,
  maxCols: XLSX_MAX_COLUMNS,
};

/** 先 assertSafeXlsxArchive，再以受限选项加载；ExcelJS 的数量超限错误统一转成 XlsxLimitError（400）。 */
export async function loadGuardedXlsxWorkbook(workbook: ExcelJS.Workbook, buffer: Buffer): Promise<void> {
  await assertSafeXlsxArchive(buffer);
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer, XLSX_IMPORT_LOAD_OPTIONS as never);
  } catch (error) {
    if (error instanceof Error && /^Max \w+ count \(\d+\) exceeded$/.test(error.message)) {
      throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_ROWS} 行或 ${XLSX_MAX_COLUMNS} 列，请删除多余行列后再导入`);
    }
    throw error;
  }
}

/** ExcelJS load 之后、逐行遍历之前再检查一次实际行列数。 */
export function assertWorksheetWithinLimits(ws: ExcelJS.Worksheet): void {
  if ((ws.rowCount || 0) > XLSX_MAX_ROWS) {
    throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_ROWS} 行（含空白格式行），请删除多余行后再导入`);
  }
  if ((ws.columnCount || 0) > XLSX_MAX_COLUMNS) {
    throw new XlsxLimitError(`Excel 表格超过 ${XLSX_MAX_COLUMNS} 列，请删除多余列后再导入`);
  }
}
