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
/**
 * 第三轮审查 A-02：单个合并区域与区域个数都有上限，但大量「合法单区域」叠加仍可在 ExcelJS load 时
 * 逐格展开成几千万个单元格对象（256 个 A1:A100000…IV1:IV100000 互不重叠合并 = 25,600,000 格）。
 * 这里对整本工作簿累计合并面积再加一道预算：远高于正常业务模板（表头几处合并），远低于 25.6M。
 */
export const XLSX_MAX_TOTAL_MERGE_CELLS = 200_000;
/** v2.2.77（F-NEW-01）：工作簿 definedNames 的条目数、单个名称文本长度与引用面积上限。 */
export const XLSX_MAX_DEFINED_NAMES = 200;
export const XLSX_MAX_DEFINED_NAME_TEXT_CHARS = 16 * 1024;
export const XLSX_MAX_DEFINED_NAME_CELLS = XLSX_MAX_ROWS * XLSX_MAX_COLUMNS;
export const XLSX_MAX_WORKBOOK_XML_BYTES = 8 * 1024 * 1024;
/**
 * 第四轮审查 A-04：工作簿内工作表数量与单个 sheetId 上限。
 * ExcelJS 会为每张工作表创建 Worksheet 对象；海量表项或超大/畸形 sheetId（如 4294967295、0、负数、非整数、
 * 重复 id）会在解析/索引时造成异常开销或语义歧义，因此在 workbook.xml 预检阶段直接拒绝。
 */
export const XLSX_MAX_SHEETS = 256;
export const XLSX_MAX_SHEET_ID = 1024;
/**
 * 第四轮审查 A-05：整本工作簿实际 `<c>` 单元格总量预算（跨工作表累计）。
 * 单表行/列上限仍各自生效，但 10,000 行 × 100 列 = 1,000,000 格或跨表叠加仍可在 ExcelJS load 时耗尽内存；
 * 500,000 格足以覆盖 10,000 行 × 30–40 列的正常业务导入，又远低于百万格攻击样本。
 */
export const XLSX_MAX_TOTAL_CELLS = 500_000;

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
  uncompressedSize: number;
  crc32: number;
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
    const crc32 = buf.readUInt32LE(p + 16);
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
    entries.push({ name, method, flags, compressedSize, uncompressedSize, crc32, dataOffset });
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
interface MergeCellBudget {
  totalCells: number;
}

interface CellCountBudget {
  totalCells: number;
}

class SheetScanner {
  private carry = '';
  mergeCount = 0;
  private readonly mergeBudget: MergeCellBudget;
  private readonly cellBudget: CellCountBudget;
  constructor(mergeBudget: MergeCellBudget = { totalCells: 0 }, cellBudget: CellCountBudget = { totalCells: 0 }) {
    this.mergeBudget = mergeBudget;
    this.cellBudget = cellBudget;
  }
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
        // 第四轮审查 A-05：整本工作簿实际 <c> 单元格总量预算（跨工作表共享），超限立即拒绝
        this.cellBudget.totalCells += 1;
        if (this.cellBudget.totalCells > XLSX_MAX_TOTAL_CELLS) {
          throw new XlsxLimitError(`Excel 工作簿单元格总数超过 ${XLSX_MAX_TOTAL_CELLS} 格，已拒绝导入`);
        }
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
        const cells = rangeCells(range);
        if (cells > XLSX_MAX_MERGE_CELLS) throw new XlsxLimitError('Excel 中存在过大的合并单元格区域，已拒绝导入');
        this.mergeBudget.totalCells += cells;
        if (this.mergeBudget.totalCells > XLSX_MAX_TOTAL_MERGE_CELLS) {
          throw new XlsxLimitError(`Excel 合并单元格累计面积超过 ${XLSX_MAX_TOTAL_MERGE_CELLS} 格，已拒绝导入`);
        }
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

/**
 * v2.2.77（F-NEW-01）：ExcelJS 4.4.0 先去掉一个前导 '/' 再按 'xl/workbook.xml' 读取工作簿定义，
 * 这里兼容任意前导 '/' 与大小写，确保预检与剥离覆盖所有可能被 ExcelJS 当作工作簿的条目。
 */
export function isWorkbookEntryName(name: string): boolean {
  return name.replace(/^\/+/, '').toLowerCase() === 'xl/workbook.xml';
}

interface XmlTag {
  localName: string;
  closing: boolean;
  selfClosing: boolean;
  /** 标签名之后的原始属性文本（含引号与空白，供属性解析）。 */
  attrText: string;
  start: number;
  end: number;
}

/** 从 '<' 位置读取一个开始/结束标签（引号内的 '>' 不截断），返回本地名（去掉命名空间前缀）。 */
function readXmlTagAt(xml: string, lt: number): XmlTag | null {
  const len = xml.length;
  let p = lt + 1;
  let quote = 0;
  let gt = -1;
  while (p < len) {
    const c = xml.charCodeAt(p);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 /* " */ || c === 39 /* ' */) {
      quote = c;
    } else if (c === 62 /* > */) {
      gt = p;
      break;
    }
    p += 1;
  }
  if (gt < 0) return null;
  let body = xml.slice(lt + 1, gt);
  let closing = false;
  let selfClosing = false;
  if (body.startsWith('/')) {
    closing = true;
    body = body.slice(1);
  } else {
    const trimmed = body.replace(/\s+$/, '');
    if (trimmed.endsWith('/')) {
      selfClosing = true;
      body = trimmed.slice(0, -1);
    }
  }
  const nm = /^([A-Za-z_][\w.:-]*)/.exec(body);
  if (!nm) return null;
  const rawName = nm[1];
  const colon = rawName.indexOf(':');
  const localName = (colon >= 0 ? rawName.slice(colon + 1) : rawName).toLowerCase();
  const attrText = body.slice(nm[0].length);
  return { localName, closing, selfClosing, attrText, start: lt, end: gt + 1 };
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (match, body: string) => {
    switch (body) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: break;
    }
    if (body[0] !== '#') return match;
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

/**
 * 从 definedName 文本（公式）中提取所有单元格/区域引用：
 * 支持带或不带工作表前缀（含单引号包住的名字、3D 引用）、$ 绝对引用、整行/整列范围。
 * 双引号字符串常量内的文本不参与引用解析。
 */
const DEFINED_NAME_RANGE_RE = new RegExp(
  String.raw`(?:(?:'(?:[^']|'')+'|[^'^ \t\r\n!,()+\-*/^&="<>;{}!]+)!)?\s*` +
    String.raw`(\$?[A-Z]{1,3}\$?\d{1,7}(?::\$?[A-Z]{1,3}\$?\d{1,7})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d{1,7}:\$?\d{1,7})`,
  'g',
);

function validateDefinedNameText(rawText: string): void {
  const decoded = decodeXmlEntities(rawText);
  const text = decoded.replace(/"(?:[^"]|"")*"/g, '""');
  DEFINED_NAME_RANGE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DEFINED_NAME_RANGE_RE.exec(text)) !== null) {
    if (m[0].length === 0) {
      DEFINED_NAME_RANGE_RE.lastIndex += 1;
      continue;
    }
    const range = parseCellRange(m[1]);
    if (!range) throw new XlsxLimitError('Excel 定义的名称含无法识别的单元格范围，已拒绝导入');
    const rows = range.r2 - range.r1 + 1;
    const cols = range.c2 - range.c1 + 1;
    if (rows > XLSX_MAX_ROWS || cols > XLSX_MAX_COLUMNS || rows * cols > XLSX_MAX_DEFINED_NAME_CELLS) {
      throw new XlsxLimitError('Excel 定义的名称引用了过大的单元格范围，已拒绝导入');
    }
  }
}

/**
 * 第四轮审查 A-04：校验 <sheet> 元素的 sheetId 与工作表数量（兼容命名空间前缀与大小写；
 * 自闭合 <sheet .../> 同样计数；<sheets> 容器标签不误伤）。任何缺失/非纯正整数/超限/重复一律 fail-closed。
 */
const SHEET_ID_ATTR_RAW_RE = /(?:^|\s)sheetId\s*=/;

function parseAndCheckSheetId(attrText: string, attrs: Map<string, string>, seenSheetIds: Set<number>): void {
  const raw = attrs.get('sheetId');
  if (raw === undefined) {
    // 属性存在但未加引号/引号不配对（如 sheetId=1）同样视为非法
    if (SHEET_ID_ATTR_RAW_RE.test(attrText)) {
      throw new XlsxLimitError('Excel 工作表 sheetId 缺失或非法，已拒绝导入');
    }
    throw new XlsxLimitError('Excel 工作表缺少 sheetId，已拒绝导入');
  }
  const text = raw.trim();
  // 只接受纯正整数写法（拒绝 0、负数、小数、科学计数法、前导 0、非数字与超长数字串）
  if (!/^[1-9]\d{0,11}$/.test(text)) {
    throw new XlsxLimitError('Excel 工作表 sheetId 缺失或非法，已拒绝导入');
  }
  const sheetId = Number(text);
  if (!Number.isSafeInteger(sheetId) || sheetId > XLSX_MAX_SHEET_ID) {
    throw new XlsxLimitError(`Excel 工作表 sheetId 超过上限 ${XLSX_MAX_SHEET_ID}，已拒绝导入`);
  }
  if (seenSheetIds.has(sheetId)) {
    throw new XlsxLimitError(`Excel 工作簿内存在重复的 sheetId（${sheetId}），已拒绝导入`);
  }
  seenSheetIds.add(sheetId);
}

/**
 * 流式校验 xl/workbook.xml：统计 <sheet> 工作表数量与 sheetId（A-04），并统计 <definedName> 条目（含命名空间前缀）
 * 逐个校验引用范围；未闭合或结构异常一律 fail-closed。
 */
function scanWorkbookXml(xml: string): void {
  const len = xml.length;
  let i = 0;
  let openDefinedNames = 0;
  let inDefinedName = false;
  let textParts: string[] = [];
  let textLen = 0;
  let definedNameCount = 0;
  let sheetCount = 0;
  const seenSheetIds = new Set<number>();

  const appendText = (fragment: string) => {
    if (!inDefinedName || !fragment) return;
    textLen += fragment.length;
    if (textLen > XLSX_MAX_DEFINED_NAME_TEXT_CHARS) {
      throw new XlsxLimitError('Excel 定义的名称内容过长，已拒绝导入');
    }
    textParts.push(fragment);
  };

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      appendText(xml.slice(i));
      break;
    }
    if (lt > i) appendText(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
      appendText(xml.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
      i = end + 1;
      continue;
    }
    const tag = readXmlTagAt(xml, lt);
    if (!tag) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
    if (tag.localName === 'sheet' && !tag.closing) {
      sheetCount += 1;
      if (sheetCount > XLSX_MAX_SHEETS) {
        throw new XlsxLimitError(`Excel 工作表数量超过 ${XLSX_MAX_SHEETS} 个，已拒绝导入`);
      }
      const sheetAttrs = parseXmlAttributes(tag.attrText);
      parseAndCheckSheetId(tag.attrText, sheetAttrs, seenSheetIds);
    } else if (tag.localName === 'definednames') {
      if (tag.closing) {
        if (openDefinedNames <= 0) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
        openDefinedNames -= 1;
      } else if (!tag.selfClosing) {
        openDefinedNames += 1;
      }
    } else if (tag.localName === 'definedname') {
      if (tag.closing) {
        if (!inDefinedName) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
        inDefinedName = false;
        const rawText = textParts.join('');
        textParts = [];
        textLen = 0;
        validateDefinedNameText(rawText);
      } else {
        definedNameCount += 1;
        if (definedNameCount > XLSX_MAX_DEFINED_NAMES) {
          throw new XlsxLimitError(`Excel 定义的名称过多（超过 ${XLSX_MAX_DEFINED_NAMES} 个），已拒绝导入`);
        }
        if (inDefinedName) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
        if (!tag.selfClosing) {
          inDefinedName = true;
          textParts = [];
          textLen = 0;
        }
      }
    }
    i = tag.end;
  }
  if (inDefinedName || openDefinedNames > 0) throw new XlsxLimitError('Excel 工作簿定义异常，已拒绝导入');
}

function findXmlCloseTagEnd(xml: string, from: number, localName: string): number {
  let i = from;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) return -1;
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) return -1;
      i = e + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) return -1;
      i = e + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const e = xml.indexOf('>', lt + 2);
      if (e < 0) return -1;
      i = e + 1;
      continue;
    }
    const tag = readXmlTagAt(xml, lt);
    if (!tag) return -1;
    if (tag.localName === localName && tag.closing) return tag.end;
    i = tag.end;
  }
  return -1;
}

/**
 * v2.2.77（F-NEW-01）：删除 workbook.xml 中的 <definedNames>…</definedNames>（含带命名空间前缀的写法）
 * 以及零散的 <definedName> 元素，其余 XML 原样保留（删除整个元素后 XML 仍合法）。
 */
export function stripDefinedNamesFromWorkbookXml(xml: string): string {
  let out = '';
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      out += xml.slice(i);
      break;
    }
    out += xml.slice(i, lt);
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) {
        out += xml.slice(lt);
        break;
      }
      out += xml.slice(lt, e + 3);
      i = e + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) {
        out += xml.slice(lt);
        break;
      }
      out += xml.slice(lt, e + 3);
      i = e + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const e = xml.indexOf('>', lt + 2);
      if (e < 0) {
        out += xml.slice(lt);
        break;
      }
      out += xml.slice(lt, e + 1);
      i = e + 1;
      continue;
    }
    const tag = readXmlTagAt(xml, lt);
    if (!tag) {
      out += xml.slice(lt);
      break;
    }
    if (!tag.closing && (tag.localName === 'definednames' || tag.localName === 'definedname')) {
      if (tag.selfClosing) {
        i = tag.end;
        continue;
      }
      const closeEnd = findXmlCloseTagEnd(xml, tag.end, tag.localName);
      if (closeEnd < 0) {
        i = len;
        break;
      }
      i = closeEnd;
      continue;
    }
    out += xml.slice(tag.start, tag.end);
    i = tag.end;
  }
  return out;
}

interface ZipRebuildEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressed: Buffer;
  uncompressedSize: number;
}

const ZIP_UTF8_FLAG = 0x0800;
const ZIP_DOS_DATE_1980 = 0x0021;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function inflateEntryToBuffer(buf: Buffer, entry: ZipEntry, budget: { remaining: number }): Promise<Buffer> {
  const data = buf.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === 0) {
    budget.remaining -= data.length;
    if (budget.remaining < 0) {
      throw new XlsxLimitError(`Excel 文件解压后超过 ${Math.floor(XLSX_MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MB，已拒绝导入`);
    }
    return Buffer.from(data);
  }
  const inflater = zlib.createInflateRaw({ chunkSize: 64 * 1024 });
  inflater.end(data);
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of inflater) {
      const piece = chunk as Buffer;
      budget.remaining -= piece.length;
      if (budget.remaining < 0) {
        throw new XlsxLimitError(`Excel 文件解压后超过 ${Math.floor(XLSX_MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MB，已拒绝导入`);
      }
      chunks.push(Buffer.from(piece));
    }
  } catch (error) {
    inflater.destroy();
    if (error instanceof XlsxLimitError) throw error;
    invalid('压缩数据损坏');
  }
  return Buffer.concat(chunks);
}

function buildZip(entries: ZipRebuildEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const flags = entry.flags & ZIP_UTF8_FLAG;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOC_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(ZIP_DOS_DATE_1980, 12);
    local.writeUInt32LE(entry.crc32, 14);
    local.writeUInt32LE(entry.compressed.length, 18);
    local.writeUInt32LE(entry.uncompressedSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, entry.compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CEN_SIG, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(ZIP_DOS_DATE_1980, 14);
    central.writeUInt32LE(entry.crc32, 16);
    central.writeUInt32LE(entry.compressed.length, 20);
    central.writeUInt32LE(entry.uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + entry.compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * v2.2.77（F-NEW-01）：把 xl/workbook.xml 中的 definedNames 剥离后重建 ZIP 交给 ExcelJS（其余条目压缩字节原样保留，
 * 必须重新计算 workbook.xml 的 CRC/长度并重排中央目录）。没有 definedNames 时返回原 buffer。
 */
export async function stripDefinedNamesFromXlsx(buf: Buffer): Promise<Buffer> {
  const entries = readZipEntries(buf);
  const budget = { remaining: XLSX_MAX_UNCOMPRESSED_BYTES };
  const rebuilt: ZipRebuildEntry[] = [];
  let changed = false;
  for (const entry of entries) {
    if (!entry.name.endsWith('/') && isWorkbookEntryName(entry.name)) {
      const content = await inflateEntryToBuffer(buf, entry, budget);
      const xml = content.toString('utf8');
      const stripped = stripDefinedNamesFromWorkbookXml(xml);
      if (stripped !== xml) {
        changed = true;
        const next = Buffer.from(stripped, 'utf8');
        const compressed = entry.method === 8 ? zlib.deflateRawSync(next) : next;
        rebuilt.push({
          name: entry.name,
          method: entry.method,
          flags: entry.flags,
          crc32: crc32(next),
          compressed,
          uncompressedSize: next.length,
        });
        continue;
      }
    }
    rebuilt.push({
      name: entry.name,
      method: entry.method,
      flags: entry.flags,
      crc32: entry.crc32,
      compressed: buf.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize),
      uncompressedSize: entry.uncompressedSize,
    });
  }
  return changed ? buildZip(rebuilt) : buf;
}

/** 在交给 ExcelJS 之前检查 .xlsx 压缩包（解压总量、条目数、工作表行列与合并区域、工作簿 definedNames）。 */
export async function assertSafeXlsxArchive(buf: Buffer): Promise<void> {
  const entries = readZipEntries(buf);
  const budget = { remaining: XLSX_MAX_UNCOMPRESSED_BYTES };
  // A-02：合并面积预算按整本工作簿累计（跨工作表共享），堵住多张表各自「刚好合规」的叠加。
  const mergeBudget: MergeCellBudget = { totalCells: 0 };
  // A-05：整本工作簿实际 <c> 单元格总量预算（跨工作表共享）。
  const cellBudget: CellCountBudget = { totalCells: 0 };
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const isSheet = isWorksheetEntryName(entry.name);
    const isWorkbook = isWorkbookEntryName(entry.name);
    const scanner = isSheet ? new SheetScanner(mergeBudget, cellBudget) : null;
    const workbookChunks: Buffer[] | null = isWorkbook ? [] : null;
    let workbookBytes = 0;
    await inflateEntry(buf, entry, budget, scanner || workbookChunks ? (chunk, final) => {
      scanner?.push(chunk, final);
      if (workbookChunks && chunk.length > 0) {
        workbookBytes += chunk.length;
        if (workbookBytes > XLSX_MAX_WORKBOOK_XML_BYTES) {
          throw new XlsxLimitError('Excel 工作簿定义内容过大，已拒绝导入');
        }
        workbookChunks.push(Buffer.from(chunk));
      }
    } : null);
    if (workbookChunks) {
      scanWorkbookXml(Buffer.concat(workbookChunks).toString('utf8'));
    }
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

/** 先 assertSafeXlsxArchive，剥离 definedNames 后以受限选项加载；ExcelJS 的数量超限错误统一转成 XlsxLimitError（400）。 */
export async function loadGuardedXlsxWorkbook(workbook: ExcelJS.Workbook, buffer: Buffer): Promise<void> {
  await assertSafeXlsxArchive(buffer);
  // v2.2.77（F-NEW-01）：ExcelJS 4.4.0 会把 definedNames 的每个单元格范围逐格展开（DefinedNames.model 写入 → CellMatrix），
  // 必须剥离后再 load，保证不触发该路径。
  const safeBuffer = await stripDefinedNamesFromXlsx(buffer);
  try {
    await workbook.xlsx.load(safeBuffer as unknown as ArrayBuffer, XLSX_IMPORT_LOAD_OPTIONS as never);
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
