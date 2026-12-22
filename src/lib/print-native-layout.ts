/**
 * v2.1.21：Windows 原生（GDI）打印排版导出。
 *
 * 背景：Chromium/PDFium 在 Windows 打印时把文字作为「填充的字形轮廓」（无 hinting）送给驱动，
 * 系统宋体极细的横笔在 180/360dpi 针式打印上会整段丢失；其它软件（如 Office、管家婆）通过 GDI
 * ExtTextOut 输出文字，由驱动 / GDI 按打印机 dpi 带 hinting 光栅化 TrueType，因此宋体同样清晰。
 *
 * 这里把打印模板 + 单据数据（与 HTML 打印同一套分页、页边距映射、行高、页码逻辑）展开成
 * 「纸面毫米坐标的绘制指令」JSON，由 Windows 客户端 desktop/native/JhGdiPrint.cs 在打印机 DC 上
 * 用 GDI（CreateFontW + ExtTextOutW，NONANTIALIASED_QUALITY，纯黑）逐页绘制。不截图 HTML。
 */
import {
  type PrintElement,
  type PrintRenderContext,
  type PrintTemplateRecord,
  computeDynamicFooterLayout,
  elementVAlign,
  ensureAllTableColumns,
  type PrintVAlign,
  tableRowVAlign,
  formatPrintQty,
  isTableRowHeightFixed,
  isTableRowsFixed,
  paginatePrintTemplate,
  resolveVariables,
  summaryRowCells,
  tableRowHeightsMm,
  tableShowsTotalRow,
} from './print-template';
import { MASKED_MONEY_TEXT, computePrintPlacement, printCellText, printMoneyText, scaledPrintFontPt, sumKnownAmounts, type PrintRenderMode } from './print-geometry';
import { type PrintFontKey } from './print-layout';
import { sumRounded2 } from './print-amounts.mjs';
import { toChineseMoney } from './types';

export const NATIVE_PRINT_LAYOUT_VERSION = 1;
/** HTML 打印里 1px 边框 = 1/96 英寸 */
export const NATIVE_BORDER_MM = Math.round((25.4 / 96) * 1000) / 1000;
/** 原生打印默认字体：宋体（GDI 按打印机 dpi 带 hinting 光栅化，针式清晰） */
export const NATIVE_DEFAULT_FONT = 'SimSun';

export type NativeAlign = 'left' | 'center' | 'right';

export interface NativeTextOp {
  k: 'text';
  x: number; y: number; w: number; h: number;
  text: string;
  font: string;
  sizePt: number;
  bold: boolean;
  underline: boolean;
  align: NativeAlign;
  /** v2.1.23 起支持 bottom（v2.1.21/22 客户端只认 top / middle，收到 bottom 会校验失败并自动改用 Chromium 打印） */
  valign: PrintVAlign;
  /** v2.1.23：上 / 下对齐时距框边的垂直内边距（mm），对应 HTML 单元格的上下 padding；缺省 0 */
  padY?: number;
  /** true：按宽度自动换行（并识别 \n）；false：单行，超出以「…」截断 */
  wrap: boolean;
  /** 行高倍数（相对字号） */
  lineHeight: number;
  /** 左右内边距（mm） */
  padX: number;
}
/** 实心黑色矩形（表格边框、线条、矩形框的四条边） */
export interface NativeBoxOp { k: 'box'; x: number; y: number; w: number; h: number }
/** 图片（等比缩放居中放入框内）；src 由网页在发送前转成 data:image/png|jpeg;base64 */
export interface NativeImageOp {
  k: 'image'; x: number; y: number; w: number; h: number; src: string;
  /** v2.1.23：图片在框内的垂直位置（缺省 middle，旧客户端忽略该字段 = 居中） */
  valign?: PrintVAlign;
}
export type NativeOp = NativeTextOp | NativeBoxOp | NativeImageOp;

export interface NativePrintPage { pageNo: number; ops: NativeOp[] }
export interface NativePrintLayout {
  version: number;
  widthMm: number;
  heightMm: number;
  pages: NativePrintPage[];
}

export interface NativeLayoutOptions {
  /** 默认 hardware_print（针式物理边距补偿，与客户端 HTML 打印相同） */
  mode?: PrintRenderMode;
  /** 打印窗口里的「打印字体」选择 */
  printFont?: PrintFontKey | null;
  /** 打印窗口里的「加粗」 */
  bold?: boolean;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Windows 上已安装、可直接交给 CreateFontW 的字体（CSS 字体栈取第一个能识别的） */
const KNOWN_WINDOWS_FACES: Array<[RegExp, string]> = [
  [/^(simsun|宋体|nsimsun|新宋体)$/i, 'SimSun'],
  [/^(simhei|黑体)$/i, 'SimHei'],
  [/^(microsoft yahei|微软雅黑)$/i, 'Microsoft YaHei'],
  [/^(kaiti|楷体|楷体_gb2312)$/i, 'KaiTi'],
  [/^(fangsong|仿宋|仿宋_gb2312)$/i, 'FangSong'],
  [/^(dengxian|等线)$/i, 'DengXian'],
  [/^(arial)$/i, 'Arial'],
  [/^(times new roman)$/i, 'Times New Roman'],
];

const NON_NATIVE_CSS_FAMILIES = new Set([
  'jhprint sans sc',
  'sans-serif',
  'serif',
  'monospace',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'cursive',
  'fantasy',
  '-apple-system',
  'blinkmacsystemfont',
  'pingfang sc',
  'noto sans cjk sc',
  'noto sans sc',
  'noto serif cjk sc',
  'noto serif sc',
  'songti sc',
  'heiti sc',
]);
const SAFE_NATIVE_FONT_RE = /^[\p{L}\p{N} _.\-&()]{1,64}$/u;

export function nativeFaceFromCss(family: string | null | undefined): string | null {
  if (!family) return null;
  for (const part of family.split(',')) {
    const name = part.replace(/["']/g, '').trim();
    if (!name) continue;
    for (const [re, face] of KNOWN_WINDOWS_FACES) if (re.test(name)) return face;
    // v2.2.66：放开白名单，允许合法的本机 Windows 字体或针打硬件字库名直接透传给 CreateFontW
    if (NON_NATIVE_CSS_FAMILIES.has(name.toLowerCase())) continue;
    if (SAFE_NATIVE_FONT_RE.test(name)) return name;
  }
  return null;
}

/**
 * 原生打印字体：
 * - 内置清晰字体 / 模板字体：用模板元素自己设置的 Windows 字体，未设置时用宋体（内置字体只用于浏览器 / Chromium 路径）；
 * - 系统宋体 / 黑体 / 微软雅黑：对应 Windows 字体。
 */
export function resolveNativeFontFace(printFont: PrintFontKey | null | undefined, elementFamily: string | null | undefined): string {
  if (printFont === 'simsun') return 'SimSun';
  if (printFont === 'simhei') return 'SimHei';
  if (printFont === 'yahei') return 'Microsoft YaHei';
  return nativeFaceFromCss(elementFamily) || NATIVE_DEFAULT_FONT;
}

/** 估算文字宽度（em）：CJK / 全角 = 1em，其余 = 0.5em（宋体半角字符恰为 0.5em） */
export function estimateTextWidthEm(text: string): number {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) || 0;
    w += c >= 0x2e80 || (c >= 0xff00 && c <= 0xffef) ? 1 : 0.5;
  }
  return w;
}

/** 按宽度贪心折行（与 JhGdiPrint.cs 的 WrapLines 规则一致：逐字符，识别 \n） */
export function estimateWrappedLines(text: string, widthMm: number, fontPt: number): number {
  const emMm = (fontPt * 25.4) / 72;
  const maxEm = Math.max(0.5, widthMm / emMm);
  let lines = 0;
  for (const para of String(text).split('\n')) {
    let cur = 0;
    lines += 1;
    for (const ch of para) {
      const w = estimateTextWidthEm(ch);
      if (cur > 0 && cur + w > maxEm + 1e-6) { lines += 1; cur = 0; }
      cur += w;
    }
  }
  return Math.max(1, lines);
}

function outlineBoxes(x: number, y: number, w: number, h: number, t: number): NativeBoxOp[] {
  return [
    { k: 'box', x: r3(x), y: r3(y), w: r3(w), h: r3(t) },
    { k: 'box', x: r3(x), y: r3(y + h - t), w: r3(w), h: r3(t) },
    { k: 'box', x: r3(x), y: r3(y), w: r3(t), h: r3(h) },
    { k: 'box', x: r3(x + w - t), y: r3(y), w: r3(t), h: r3(h) },
  ];
}

/**
 * 把模板 + 单据展开成原生打印指令。分页、行高、页码、本页小计 / 合计与 HTML 打印共用 print-template.ts 的逻辑；
 * 不固定行高时 HTML 用浏览器实测行高，这里按同样的折行规则估算行高（宋体半角 0.5em / 全角 1em）。
 */
export function buildNativePrintLayout(
  rawTemplate: PrintTemplateRecord,
  context: PrintRenderContext,
  options: NativeLayoutOptions = {},
): NativePrintLayout {
  const template = rawTemplate;
  const mode = options.mode || 'hardware_print';
  const bold = Boolean(options.bold);
  const placement = computePrintPlacement(template, mode);
  const { scaleX, mapRect } = placement;

  const rawTableEl = (template.layoutJson?.elements || []).find((e) => e.type === 'table') || null;
  const masterTable = rawTableEl;
  const tableFontPt = masterTable ? scaledPrintFontPt(masterTable.fontSize, 8.5, scaleX) : 8.5;
  const tableFace = resolveNativeFontFace(options.printFont, masterTable?.fontFamily);

  // 不固定行高：估算每个商品行的实际高度（文字换行撑高），交给共用的分页逻辑
  let measured: number[] | undefined;
  if (masterTable && !isTableRowHeightFixed(masterTable) && context.items.length > 0) {
    const cols = ensureAllTableColumns(masterTable.columns).filter((c) => c.visible);
    const totalW = cols.reduce((s, c) => s + (c.widthMm || 15), 0) || 1;
    const tableW = mapRect(masterTable).w;
    const rowH = tableRowHeightsMm(masterTable).body;
    const lineMm = (tableFontPt * 25.4 / 72) * 1.2;
    measured = context.items.map((row) => {
      let maxLines = 1;
      for (const col of cols) {
        if (col.key === 'image') continue;
        const cw = ((col.widthMm || 15) / totalW) * tableW - 1.6;
        maxLines = Math.max(maxLines, estimateWrappedLines(String(printCellText(row, col.key)), cw, tableFontPt));
      }
      return r3(Math.max(rowH, maxLines * lineMm + 0.8 + NATIVE_BORDER_MM));
    });
  }

  const sheets = paginatePrintTemplate(template, context.items, { measuredRowHeightsMm: measured });
  // v2.1.93：任何一行金额被权限剔除时合计未知（NaN），打印层渲染 `***`，不印假的 ¥0.00
  const totalOrderAmount = sumKnownAmounts(context.items.map((item) => item.amount));
  const totalOrderQty = sumRounded2(context.items.map((i) => i.qty || 0));
  const itemIndex = new Map(context.items.map((it, i) => [it, i]));

  function elementOps(el: PrintElement, vars: Record<string, string>, yOffsetMm: number): NativeOp[] {
    const rect = mapRect(el);
    const x = rect.x;
    const y = rect.y + yOffsetMm;
    const bwMm = Math.max(1, Number(el.borderWidth) || 1) * 25.4 / 96;
    if (el.type === 'rect') return outlineBoxes(x, y, rect.w, rect.h, bwMm);
    if (el.type === 'line_h') return [{ k: 'box', x: r3(x), y: r3(y), w: r3(rect.w), h: r3(bwMm) }];
    if (el.type === 'line_v') return [{ k: 'box', x: r3(x), y: r3(y), w: r3(bwMm), h: r3(rect.h) }];
    if (el.type === 'image') {
      let src = el.imageUrl || '';
      if (src === '{{shop_logo}}') src = context.shopLogoUrl || '';
      if (src === '{{shop_stamp}}') src = context.shopStampUrl || '';
      if (!src) return [];
      const valign = elementVAlign(el);
      return [{ k: 'image', x: r3(x), y: r3(y), w: r3(rect.w), h: r3(rect.h), src, ...(valign !== 'middle' ? { valign } : {}) }];
    }
    if (el.type === 'text') {
      return [{
        k: 'text', x: r3(x), y: r3(y), w: r3(rect.w), h: r3(rect.h),
        text: resolveVariables(el.text || '', vars),
        font: resolveNativeFontFace(options.printFont, el.fontFamily),
        sizePt: scaledPrintFontPt(el.fontSize, 9, scaleX),
        bold: Boolean(el.bold || bold),
        underline: Boolean(el.underline),
        align: el.align || 'left',
        valign: elementVAlign(el), wrap: true, lineHeight: 1.3, padX: 0,
      }];
    }
    return [];
  }

  const pages: NativePrintPage[] = sheets.map((sheet) => {
    const ops: NativeOp[] = [];
    const vars: Record<string, string> = { ...context.variables, page_no: String(sheet.pageNo), page_total: String(sheet.totalPages) };
    for (const el of sheet.headerElements) ops.push(...elementOps(el, vars, 0));

    const tableEl = sheet.tableElement;
    let footerOffsets: Record<string, number> = {};
    if (tableEl) {
      const rect = mapRect(tableEl);
      const cols = ensureAllTableColumns(tableEl.columns).filter((c) => c.visible);
      const totalColW = cols.reduce((s, c) => s + (c.widthMm || 15), 0) || 1;
      const colW = cols.map((c) => ((c.widthMm || 15) / totalColW) * rect.w);
      const colX: number[] = [];
      cols.reduce((acc, _c, i) => { colX.push(rect.x + acc); return acc + colW[i]; }, 0);
      const heights = tableRowHeightsMm(tableEl);
      const fixedRowHeight = isTableRowHeightFixed(tableEl);
      const borders = tableEl.showAllBorders !== false;
      const t = NATIVE_BORDER_MM;
      let cy = rect.y;
      const baseText = { font: tableFace, sizePt: tableFontPt, underline: false, lineHeight: 1.2 };

      /**
       * 一行：cells 为 [起始列, 跨列数, 文字, 对齐, 内边距, 加粗, 可换行]；纵线按单元格边界画。
       * v2.1.23：valign = 该类行的单元格垂直对齐；padY = HTML 单元格上下 padding（不固定行高的明细行 0.4mm）
       */
      const pushRow = (h: number, cells: Array<{ start: number; span: number; text: string; align: NativeAlign; padX: number; bold: boolean; wrap: boolean; image?: string }>, forceBottom = false, valign: PrintVAlign = 'middle', padY = 0) => {
        for (const c of cells) {
          const x = colX[c.start];
          const w = colW.slice(c.start, c.start + c.span).reduce((a, b) => a + b, 0);
          if (c.image) {
            const pad = 0.3;
            const ih = Math.min(Math.max(4, h - 1), h - 2 * pad);
            const iy = valign === 'top' ? cy + pad : valign === 'bottom' ? cy + h - pad - ih : cy + (h - ih) / 2;
            ops.push({ k: 'image', x: r3(x + pad), y: r3(iy), w: r3(w - 2 * pad), h: r3(ih), src: c.image, ...(valign !== 'middle' ? { valign } : {}) });
          } else if (c.text !== '') {
            ops.push({ k: 'text', x: r3(x), y: r3(cy), w: r3(w), h: r3(h), text: c.text, align: c.align, padX: c.padX, bold: c.bold || bold, wrap: c.wrap, valign, ...(padY > 0 && valign !== 'middle' ? { padY } : {}), ...baseText });
          }
          if (borders) ops.push({ k: 'box', x: r3(x), y: r3(cy), w: r3(t), h: r3(h) });
        }
        if (borders) {
          ops.push({ k: 'box', x: r3(rect.x + rect.w - t), y: r3(cy), w: r3(t), h: r3(h) });
          // 边框合并（border-collapse）：只有第一行画上边线，之后每行只画下边线
          if (cy === rect.y) ops.push({ k: 'box', x: r3(rect.x), y: r3(cy), w: r3(rect.w), h: r3(t) });
        }
        cy += h;
        if (borders || forceBottom) ops.push({ k: 'box', x: r3(rect.x), y: r3(cy - t), w: r3(rect.w), h: r3(t) });
      };

      // 表头（底边始终画线，与 HTML 的 borderBottom 一致）
      pushRow(heights.header, cols.map((c, i) => ({ start: i, span: 1, text: c.label, align: c.align, padX: 0.8, bold: true, wrap: false })), true, tableRowVAlign(tableEl, 'header'));
      // 商品行
      for (const row of sheet.items) {
        const idx = itemIndex.get(row);
        const h = fixedRowHeight ? heights.body : (measured && idx !== undefined ? measured[idx] : heights.body);
        pushRow(h, cols.map((c, i) => c.key === 'image'
          ? { start: i, span: 1, text: '', align: c.align, padX: 0, bold: false, wrap: false, image: row.imageUrl || undefined }
          : { start: i, span: 1, text: String(printCellText(row, c.key) ?? ''), align: c.align, padX: 0.8, bold: false, wrap: !fixedRowHeight }),
        false, tableRowVAlign(tableEl, 'body'), fixedRowHeight ? 0 : 0.4);
      }
      // 补空行
      for (let i = 0; i < sheet.emptyPadCount; i += 1) {
        pushRow(heights.body, cols.map((c, ci) => ({ start: ci, span: 1, text: '', align: c.align, padX: 0.8, bold: false, wrap: false })));
      }
      // 本页小计 / 合计（与 HTML 相同的 summaryRowCells 合并规则）
      const layout = summaryRowCells(cols, Boolean(tableEl.showSubtotalQty));
      const summaryCells = (label: string, qtyText: string, amountText: string, suffix: string, isBold: boolean) => {
        let start = 0;
        return layout.cells.map((cell) => {
          const s = start;
          start += cell.span;
          if (cell.kind === 'label') {
            return { start: s, span: cell.span, text: `${label}${layout.qtyInLabel ? suffix : ''}${layout.amountInLabel ? `  ${amountText}` : ''}`, align: 'left' as NativeAlign, padX: 1.2, bold: isBold, wrap: false };
          }
          if (cell.kind === 'qty' || cell.kind === 'amount') {
            const align: NativeAlign = cell.kind === 'amount' ? 'right' : (cols[s]?.align || 'right');
            return { start: s, span: cell.span, text: cell.kind === 'qty' ? qtyText : amountText, align, padX: 0.8, bold: isBold, wrap: false };
          }
          return { start: s, span: cell.span, text: '', align: 'left' as NativeAlign, padX: 0.8, bold: false, wrap: false };
        });
      };
      if (tableEl.showPageSubtotal) {
        const q = formatPrintQty(sheet.pageQtySubtotal);
        pushRow(heights.subtotal, summaryCells('本页小计', q, `¥${printMoneyText(sheet.pageSubtotal)}`, `（数量：${q}）`, true), false, tableRowVAlign(tableEl, 'subtotal'));
      }
      if (tableShowsTotalRow(tableEl)) {
        const q = formatPrintQty(totalOrderQty);
        pushRow(heights.total, summaryCells(
          tableEl.showUpperTotal
            ? `合计（金额大写）：${vars.amount_upper || (Number.isFinite(totalOrderAmount) ? toChineseMoney(totalOrderAmount) : printMoneyText(totalOrderAmount))}`
            : '合计',
          q,
          vars.receivable_amount === MASKED_MONEY_TEXT
            ? MASKED_MONEY_TEXT
            : `¥${vars.receivable_amount || printMoneyText(totalOrderAmount)}`,
          `（总数量：${q}）`, true,
        ), false, tableRowVAlign(tableEl, 'total'));
      }
      const tableHeight = r2(cy - rect.y);
      if (!isTableRowsFixed(tableEl)) {
        footerOffsets = computeDynamicFooterLayout(template, tableEl, sheet.footerElements, tableHeight).offsets;
      }
    }
    for (const el of sheet.footerElements) ops.push(...elementOps(el, vars, footerOffsets[el.id] ?? 0));
    return { pageNo: sheet.pageNo, ops };
  });

  return { version: NATIVE_PRINT_LAYOUT_VERSION, widthMm: template.widthMm, heightMm: template.heightMm, pages };
}

/** 收集版面里需要网页先转成 data: URL 的图片地址 */
export function nativeLayoutImageSources(layout: NativePrintLayout): string[] {
  const set = new Set<string>();
  for (const p of layout.pages) for (const op of p.ops) if (op.k === 'image' && !op.src.startsWith('data:')) set.add(op.src);
  return Array.from(set);
}

/** 用转换好的 data: URL 替换图片地址；转换失败（null）的图片直接去掉 */
export function withNativeImageData(layout: NativePrintLayout, dataUrls: Map<string, string | null>): NativePrintLayout {
  return {
    ...layout,
    pages: layout.pages.map((p) => ({
      ...p,
      ops: p.ops.flatMap((op) => {
        if (op.k !== 'image' || op.src.startsWith('data:')) return [op];
        const data = dataUrls.get(op.src);
        return data ? [{ ...op, src: data }] : [];
      }),
    })),
  };
}

/**
 * v2.1.23：原生文字块的 y 起点（mm），与 desktop/native/JhGdiPrint.cs DrawText 的计算一致：
 * 块高 = 行数 × 字号 × 行高倍数；middle 居中，bottom 贴底（留 padY），top 贴顶（留 padY）。
 */
export function nativeTextBlockTopMm(op: Pick<NativeTextOp, 'y' | 'h' | 'sizePt' | 'lineHeight' | 'valign' | 'padY'>, lines: number): number {
  const lineMm = (op.sizePt * op.lineHeight * 25.4) / 72;
  const blockH = lineMm * Math.max(1, lines);
  const padY = op.padY || 0;
  if (op.valign === 'middle') return op.y + (op.h - blockH) / 2;
  if (op.valign === 'bottom') return op.y + op.h - padY - blockH;
  return op.y + padY;
}
