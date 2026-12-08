export type PrintDocType =
  | 'SALES_ORDER'
  | 'QUOTE'
  | 'PURCHASE_ORDER'
  | 'RECEIPT'
  | 'CUSTOMER_STATEMENT'
  | 'PRODUCT_LABEL';

export type PrintPaperType = 'HALF' | 'A4' | 'FULL' | 'THIRD' | 'RECEIPT_80' | 'CUSTOM';

export type PrintElementType = 'text' | 'image' | 'rect' | 'line_h' | 'line_v' | 'table';

/** v2.1.23：框内内容的垂直对齐（不移动框本身） */
export type PrintVAlign = 'top' | 'middle' | 'bottom';
export const PRINT_VALIGNS: readonly PrintVAlign[] = ['top', 'middle', 'bottom'];
export type TableRowKind = 'header' | 'body' | 'subtotal' | 'total';

export interface TableColumnConfig {
  key: string;
  label: string;
  widthMm: number;
  visible: boolean;
  align: 'left' | 'center' | 'right';
}

export interface PrintElement {
  id: string;
  type: PrintElementType;
  /** 坐标与尺寸严格以毫米 (mm) 为单位存储 */
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  imageUrl?: string;
  fontSize?: number; // pt
  fontFamily?: string;
  bold?: boolean;
  underline?: boolean;
  align?: 'left' | 'center' | 'right';
  /**
   * v2.1.23：框内内容垂直对齐（文字 / 图片元素）。缺省 = 旧行为：文字上对齐、图片垂直居中。
   * 商品明细表按行类型分别设置（headerVAlign / bodyVAlign / subtotalVAlign / totalVAlign，缺省垂直居中）。
   */
  vAlign?: PrintVAlign;
  color?: string;
  borderWidth?: number;
  zIndex?: number;
  /** 商品明细表专属配置 */
  columns?: TableColumnConfig[];
  showPageSubtotal?: boolean;
  showTotalRow?: boolean;
  showUpperTotal?: boolean;
  showSubtotalQty?: boolean;
  showAllBorders?: boolean;
  /** 固定行数：每页固定 fixedRows 行，不足补空行，表格保持设计高度 */
  fixedRowsEnabled?: boolean;
  fixedRows?: number;
  /**
   * 固定行高：每行严格使用 rowHeightMm，文字不换行、不自动撑高。
   * v2.1.14 及更早模板只有合并选项「固定行数和行高」(fixedRowsEnabled)；缺省时按 fixedRowsEnabled 迁移（见 normalizeTableElementFlags）。
   */
  fixedRowHeight?: boolean;
  /**
   * 明细行高（mm）：商品明细行的高度。v2.1.15 及更早为全局「表格行高」，表头/小计/合计也用它；
   * v2.1.16 起只作用于明细行（旧模板的全局行高即迁移为明细行高）。
   */
  rowHeightMm?: number;
  /** v2.1.16 表头行高（mm）；缺省时 = min(明细行高, 8)，见 tableRowHeightsMm */
  headerRowHeightMm?: number;
  /** v2.1.16 本页小计行高（mm）；缺省时 = min(明细行高, 8) */
  subtotalRowHeightMm?: number;
  /** v2.1.16 合计行高（mm）；缺省时 = min(明细行高, 8) */
  totalRowHeightMm?: number;
  /** v2.1.23 表头 / 明细 / 本页小计 / 合计 单元格内容垂直对齐；缺省垂直居中（旧行为） */
  headerVAlign?: PrintVAlign;
  bodyVAlign?: PrintVAlign;
  subtotalVAlign?: PrintVAlign;
  totalVAlign?: PrintVAlign;
}

function asVAlign(v: unknown): PrintVAlign | null {
  return v === 'top' || v === 'middle' || v === 'bottom' ? v : null;
}

/**
 * v2.1.23：元素内容的有效垂直对齐。缺省值保持旧版行为：
 * 文字元素上对齐（旧版文字框为普通块级排版，从框顶开始）；图片在框内垂直居中（object-fit: contain 默认居中）；
 * 其它元素（矩形框、线段）没有内容，返回 top 仅作占位。
 */
export function elementVAlign(el: Pick<PrintElement, 'type' | 'vAlign'> | null | undefined): PrintVAlign {
  const explicit = asVAlign(el?.vAlign);
  if (explicit) return explicit;
  return el?.type === 'image' ? 'middle' : 'top';
}

/** v2.1.23：商品明细表某类行的单元格垂直对齐，缺省垂直居中（旧版表格单元格默认 vertical-align: middle） */
export function tableRowVAlign(
  el: Pick<PrintElement, 'headerVAlign' | 'bodyVAlign' | 'subtotalVAlign' | 'totalVAlign'> | null | undefined,
  kind: TableRowKind,
): PrintVAlign {
  const key = kind === 'header' ? 'headerVAlign' : kind === 'body' ? 'bodyVAlign' : kind === 'subtotal' ? 'subtotalVAlign' : 'totalVAlign';
  return asVAlign(el?.[key]) ?? 'middle';
}

/** 能设置内容垂直对齐的元素（有内容的框）：文字、图片、商品明细表 */
export function supportsContentVAlign(type: PrintElementType): boolean {
  return type === 'text' || type === 'image' || type === 'table';
}

/** CSS 映射：表格单元格 vertical-align / flex justify-content / 图片 object-position */
export function cssVerticalAlign(v: PrintVAlign): 'top' | 'middle' | 'bottom' {
  return v;
}
export function cssFlexJustify(v: PrintVAlign): 'flex-start' | 'center' | 'flex-end' {
  return v === 'top' ? 'flex-start' : v === 'bottom' ? 'flex-end' : 'center';
}
export function cssObjectPosition(v: PrintVAlign): string {
  return v === 'top' ? '50% 0%' : v === 'bottom' ? '50% 100%' : '50% 50%';
}

export interface PrintLayoutJson {
  elements: PrintElement[];
  /** 编辑器固定参考线（mm）：v 为竖线 x 坐标，h 为横线 y 坐标；仅编辑器使用，打印渲染忽略（旧模板没有该字段） */
  guides?: { v?: number[]; h?: number[] };
}

export interface PrintTemplateRecord {
  id: string;
  name: string;
  docType: PrintDocType;
  isDefault: boolean;
  paperType: PrintPaperType;
  widthMm: number;
  heightMm: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  repeatHeader: boolean;
  repeatFooter: boolean;
  footerHeightMm: number;
  layoutJson: PrintLayoutJson;
}

export const DOC_TYPE_LABELS: Record<PrintDocType, string> = {
  SALES_ORDER: '销售单',
  QUOTE: '报价单',
  PURCHASE_ORDER: '进货单',
  RECEIPT: '收款单',
  CUSTOMER_STATEMENT: '客户对账单',
  PRODUCT_LABEL: '商品标签',
};

export const PAPER_PRESETS: Record<
  PrintPaperType,
  { label: string; widthMm: number; heightMm: number; marginTop: number; marginBottom: number; marginLeft: number; marginRight: number }
> = {
  HALF: { label: '二等分 (241×139.7mm)', widthMm: 241, heightMm: 139.7, marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5 },
  FULL: { label: '一等分 (241×279.4mm)', widthMm: 241, heightMm: 279.4, marginTop: 6, marginBottom: 8, marginLeft: 5, marginRight: 5 },
  THIRD: { label: '三等分 (241×93.1mm)', widthMm: 241, heightMm: 93.1, marginTop: 4, marginBottom: 5, marginLeft: 5, marginRight: 5 },
  A4: { label: 'A4 (210×297mm)', widthMm: 210, heightMm: 297, marginTop: 10, marginBottom: 10, marginLeft: 10, marginRight: 10 },
  RECEIPT_80: { label: '80mm 小票', widthMm: 80, heightMm: 200, marginTop: 4, marginBottom: 4, marginLeft: 4, marginRight: 4 },
  CUSTOM: { label: '自定义尺寸', widthMm: 210, heightMm: 140, marginTop: 6, marginBottom: 6, marginLeft: 10, marginRight: 10 },
};

/**
 * 针式连续纸（9.5 英寸宽 × 11 英寸一联）的精确页高：
 * 一等分 = 11in = 279.4mm，二等分 = 5.5in = 139.7mm，三等分 = 11/3 in ≈ 93.13mm（数据库为 1 位小数，取 93.1）。
 * 页高必须精确，否则针式打印机连续打印多页时每页误差会累积，导致后面的单据错位。
 */
export const EXACT_PIN_FEED_HEIGHTS_MM: Partial<Record<PrintPaperType, number>> = {
  FULL: 279.4,
  HALF: 139.7,
  THIRD: 93.1,
};

/** 旧模板曾以 280 / 140 / 93 等近似值保存：读取时按纸张类型校正为精确页高，自定义尺寸不受影响 */
export function exactPaperHeightMm(paperType: string | null | undefined, heightMm: number): number {
  const exact = EXACT_PIN_FEED_HEIGHTS_MM[paperType as PrintPaperType];
  const h = Number(heightMm);
  if (exact && Number.isFinite(h) && Math.abs(h - exact) <= 1.0001) return exact;
  return h;
}

/** 表格是否「固定行数」（每页固定行数、补空行、表格保持设计高度） */
export function isTableRowsFixed(el: Pick<PrintElement, 'fixedRowsEnabled' | 'fixedRows'> | null | undefined): boolean {
  return Boolean(el && el.fixedRowsEnabled && Number(el.fixedRows) > 0);
}

/** 表格是否「固定行高」（每行严格 rowHeightMm、不换行）；旧模板缺省时沿用合并选项 fixedRowsEnabled */
export function isTableRowHeightFixed(el: Pick<PrintElement, 'fixedRowsEnabled' | 'fixedRowHeight'> | null | undefined): boolean {
  if (!el) return true;
  return typeof el.fixedRowHeight === 'boolean' ? el.fixedRowHeight : Boolean(el.fixedRowsEnabled);
}

/** 行高下限（mm） */
export const MIN_TABLE_ROW_HEIGHT_MM = 4.5;
/** 明细行高缺省值（mm） */
export const DEFAULT_BODY_ROW_HEIGHT_MM = 6.5;
/**
 * v2.1.16 旧模板迁移：表头/本页小计/合计行高缺省时取 min(旧全局行高, 8mm)。
 * 旧行高 ≤ 8mm（内置模板 6 / 6.5 / 7.5mm）时外观完全不变；为放参考图片调成 20mm 的模板，表头/小计/合计恢复为 8mm 正常高度。
 */
export const LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM = 8;

export interface TableRowHeightsMm {
  header: number;
  body: number;
  subtotal: number;
  total: number;
}

function clampRowHeight(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.max(MIN_TABLE_ROW_HEIGHT_MM, Math.round(n * 100) / 100) : null;
}

/** 表格四类行的行高（mm）：表头 / 明细 / 本页小计 / 合计 */
export function tableRowHeightsMm(
  el: Pick<PrintElement, 'rowHeightMm' | 'headerRowHeightMm' | 'subtotalRowHeightMm' | 'totalRowHeightMm'> | null | undefined
): TableRowHeightsMm {
  const body = clampRowHeight(el?.rowHeightMm) ?? DEFAULT_BODY_ROW_HEIGHT_MM;
  const fallback = Math.min(body, LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM);
  return {
    header: clampRowHeight(el?.headerRowHeightMm) ?? fallback,
    body,
    subtotal: clampRowHeight(el?.subtotalRowHeightMm) ?? fallback,
    total: clampRowHeight(el?.totalRowHeightMm) ?? fallback,
  };
}

function tableNeedsMigration(el: PrintElement | null | undefined): boolean {
  return Boolean(el && el.type === 'table' && (
    typeof el.fixedRowHeight !== 'boolean'
    || el.headerRowHeightMm == null || el.subtotalRowHeightMm == null || el.totalRowHeightMm == null
  ));
}

/**
 * 旧模板迁移：
 * - v2.1.14 的合并选项「固定行数和行高」拆成「固定行数」+「固定行高」两个独立选项；
 * - v2.1.16 全局「表格行高」→ 明细行高，表头/本页小计/合计行高缺省补为 min(旧行高, 8mm)。
 */
export function normalizeTableElementFlags(el: PrintElement): PrintElement {
  if (!tableNeedsMigration(el)) return el;
  const h = tableRowHeightsMm(el);
  return {
    ...el,
    fixedRowHeight: typeof el.fixedRowHeight === 'boolean' ? el.fixedRowHeight : Boolean(el.fixedRowsEnabled),
    headerRowHeightMm: el.headerRowHeightMm == null ? h.header : el.headerRowHeightMm,
    subtotalRowHeightMm: el.subtotalRowHeightMm == null ? h.subtotal : el.subtotalRowHeightMm,
    totalRowHeightMm: el.totalRowHeightMm == null ? h.total : el.totalRowHeightMm,
  };
}

/** 本页小计 / 合计行的单元格布局 */
export interface SummaryRowCell {
  kind: 'label' | 'qty' | 'amount' | 'blank';
  /** 跨越的列数 */
  span: number;
}

/**
 * 本页小计 / 合计行的单元格切分（v2.1.16）：
 * - 金额落在「金额」列下（金额列隐藏时落在最后一列）；
 * - 勾选「打印合计和小计数量」且「数量」列可见时，数量合计单独落在「数量」列下；
 * - 标签（本页小计 / 合计…）合并第一个数值列左侧的所有列，数值列之间、之后的其余列合并为空白格。
 * 数量列隐藏、位于第一列（标签需要至少 1 列）或与金额落在同一列时，退回把数量写在标签文字中（qtyInLabel）。
 */
export function summaryRowCells(cols: Array<Pick<TableColumnConfig, 'key'>>, showQty: boolean): { cells: SummaryRowCell[]; qtyInLabel: boolean; amountInLabel: boolean } {
  const n = cols.length;
  if (n <= 1) return { cells: [{ kind: 'label', span: Math.max(1, n) }], qtyInLabel: showQty, amountInLabel: true };
  let amt = cols.findIndex((c) => c.key === 'amount');
  if (amt < 0) amt = n - 1;
  if (amt === 0) amt = 1;
  let qty = showQty ? cols.findIndex((c) => c.key === 'qty') : -1;
  let qtyInLabel = false;
  if (showQty && (qty <= 0 || qty === amt)) {
    qty = -1;
    qtyInLabel = true;
  }
  const first = qty >= 0 ? Math.min(qty, amt) : amt;
  const cells: SummaryRowCell[] = [{ kind: 'label', span: first }];
  for (let i = first; i < n; i++) {
    if (i === amt) cells.push({ kind: 'amount', span: 1 });
    else if (i === qty) cells.push({ kind: 'qty', span: 1 });
    else {
      const last = cells[cells.length - 1];
      if (last.kind === 'blank') last.span += 1;
      else cells.push({ kind: 'blank', span: 1 });
    }
  }
  return { cells, qtyInLabel, amountInLabel: false };
}

/** 数量合计的显示文本（最多 2 位小数，去掉多余的 0） */
export function formatPrintQty(v: number): string {
  const n = Math.round((Number(v) || 0) * 100) / 100;
  return String(n);
}

/**
 * 读取模板时统一归一化：针式纸精确页高 + 表格「固定行数 / 固定行高」旧合并选项迁移。
 * 未变化时返回原对象。
 */
export function withExactPaperSize<T extends { paperType?: string | null; heightMm: number }>(tpl: T): T {
  const heightMm = exactPaperHeightMm(tpl.paperType, Number(tpl.heightMm));
  let next: T = heightMm === Number(tpl.heightMm) ? tpl : { ...tpl, heightMm };
  const layout = (tpl as { layoutJson?: PrintLayoutJson | null }).layoutJson;
  const elements = layout && Array.isArray(layout.elements) ? layout.elements : null;
  if (elements && elements.some((el) => tableNeedsMigration(el))) {
    next = { ...next, layoutJson: { ...layout, elements: elements.map((el) => normalizeTableElementFlags(el)) } };
  }
  return next;
}

export const DEFAULT_TABLE_COLUMNS: TableColumnConfig[] = [
  { key: 'lineNo', label: '序号', widthMm: 12, visible: true, align: 'center' },
  { key: 'image', label: '图片', widthMm: 14, visible: false, align: 'center' },
  { key: 'productName', label: '商品名称', widthMm: 62, visible: true, align: 'left' },
  { key: 'spec', label: '规格', widthMm: 26, visible: true, align: 'left' },
  { key: 'barcode', label: '条形码', widthMm: 26, visible: false, align: 'left' },
  { key: 'brand', label: '品牌', widthMm: 18, visible: false, align: 'left' },
  { key: 'category', label: '商品类别', widthMm: 20, visible: false, align: 'left' },
  { key: 'supplierName', label: '供应商', widthMm: 22, visible: false, align: 'left' },
  { key: 'weight', label: '重量', widthMm: 14, visible: false, align: 'center' },
  { key: 'origin', label: '产地', widthMm: 18, visible: false, align: 'left' },
  { key: 'taxCode', label: '税收分类编码', widthMm: 24, visible: false, align: 'left' },
  { key: 'unit', label: '单位', widthMm: 14, visible: true, align: 'center' },
  { key: 'qty', label: '数量', widthMm: 18, visible: true, align: 'right' },
  { key: 'unitPrice', label: '单价', widthMm: 20, visible: true, align: 'right' },
  { key: 'discountPercent', label: '折扣%', widthMm: 14, visible: false, align: 'right' },
  { key: 'amount', label: '金额', widthMm: 24, visible: true, align: 'right' },
  { key: 'remark', label: '备注', widthMm: 29, visible: true, align: 'left' },
];

export function createHalfPaperSalesLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 18, y: 7, w: 115, h: 8.5, text: '{{shop_name}}', fontSize: 16, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_shop_addr', type: 'text', x: 18, y: 15.5, w: 120, h: 4.5, text: '店铺地址：{{shop_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_shop_phone', type: 'text', x: 18, y: 20, w: 100, h: 4.5, text: '店铺电话：{{shop_phone}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_title', type: 'text', x: 160, y: 9, w: 63, h: 8, text: '【销售单】', fontSize: 13, bold: true, align: 'right', zIndex: 20 },
      { id: 'el_order_no', type: 'text', x: 150, y: 18, w: 73, h: 4.5, text: '单据编号：{{order_no}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_cust_name', type: 'text', x: 18, y: 25.5, w: 74, h: 5, text: '客户名称：{{customer_name}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_cust_phone', type: 'text', x: 94, y: 25.5, w: 62, h: 5, text: '客户电话：{{receiver_phone}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_order_date', type: 'text', x: 158, y: 25.5, w: 65, h: 5, text: '单据日期：{{order_date}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_cust_addr', type: 'text', x: 18, y: 30.5, w: 138, h: 5, text: '收货地址：{{delivery_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_salesman', type: 'text', x: 158, y: 30.5, w: 65, h: 5, text: '业务员：{{salesperson_name}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      {
        id: 'el_table',
        type: 'table',
        x: 18,
        y: 36.5,
        w: 205,
        h: 54,
        fontSize: 8.5,
        rowHeightMm: 6,
        headerRowHeightMm: 6,
        subtotalRowHeightMm: 6,
        totalRowHeightMm: 6,
        fixedRowsEnabled: true,
        fixedRowHeight: true,
        fixedRows: 6,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        zIndex: 10,
        columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
      },
      { id: 'el_settle_1', type: 'text', x: 18, y: 94, w: 205, h: 5.5, text: '整单优惠:{{discount_amount}}  本单应收:{{receivable_amount}}  本单实收:{{received_amount}}  本单欠款:{{unpaid_amount}}  累计欠款:{{total_debt}}', fontSize: 8.5, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_remark', type: 'text', x: 18, y: 101, w: 138, h: 5.5, text: '备注：{{order_remark}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_sign', type: 'text', x: 158, y: 101, w: 65, h: 5.5, text: '签收人：______________', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_page', type: 'text', x: 18, y: 124, w: 205, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8, align: 'center', zIndex: 20 },
    ],
  };
}

export function createA4SalesLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 12, y: 12, w: 186, h: 10, text: '{{shop_name}}', fontSize: 18, bold: true, align: 'center' },
      { id: 'el_sub', type: 'text', x: 12, y: 22, w: 186, h: 6, text: '地址：{{shop_address}}   电话：{{shop_phone}}', fontSize: 9, align: 'center' },
      { id: 'el_title', type: 'text', x: 12, y: 29, w: 186, h: 8, text: '销 售 送 货 单', fontSize: 14, bold: true, align: 'center' },
      { id: 'el_cust', type: 'text', x: 12, y: 39, w: 92, h: 6, text: '客户名称：{{customer_name}}', fontSize: 9.5, align: 'left' },
      { id: 'el_no', type: 'text', x: 108, y: 39, w: 90, h: 6, text: '单据编号：{{order_no}}', fontSize: 9.5, align: 'right' },
      { id: 'el_addr', type: 'text', x: 12, y: 45, w: 110, h: 6, text: '收货地址：{{delivery_address}}   电话：{{receiver_phone}}', fontSize: 9.5, align: 'left' },
      { id: 'el_date', type: 'text', x: 128, y: 45, w: 70, h: 6, text: '单据日期：{{order_date}}', fontSize: 9.5, align: 'right' },
      {
        id: 'el_table',
        type: 'table',
        x: 12,
        y: 53,
        w: 186,
        h: 185,
        fontSize: 9,
        rowHeightMm: 7.5,
        headerRowHeightMm: 7.5,
        subtotalRowHeightMm: 7.5,
        totalRowHeightMm: 7.5,
        fixedRowsEnabled: false,
        fixedRowHeight: false,
        fixedRows: 12,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        columns: [
          { key: 'lineNo', label: '序号', widthMm: 12, visible: true, align: 'center' },
          { key: 'productName', label: '商品名称', widthMm: 54, visible: true, align: 'left' },
          { key: 'spec', label: '规格', widthMm: 24, visible: true, align: 'left' },
          { key: 'unit', label: '单位', widthMm: 14, visible: true, align: 'center' },
          { key: 'qty', label: '数量', widthMm: 16, visible: true, align: 'right' },
          { key: 'unitPrice', label: '单价', widthMm: 20, visible: true, align: 'right' },
          { key: 'amount', label: '金额', widthMm: 24, visible: true, align: 'right' },
          { key: 'remark', label: '备注', widthMm: 22, visible: true, align: 'left' },
        ],
      },
      { id: 'el_settle', type: 'text', x: 12, y: 244, w: 186, h: 6, text: '本单应收：¥{{receivable_amount}}   本单实收：¥{{received_amount}}   本单欠款：¥{{unpaid_amount}}   累计欠款：¥{{total_debt}}', fontSize: 9.5, bold: true, align: 'left' },
      { id: 'el_upper', type: 'text', x: 12, y: 251, w: 186, h: 6, text: '合计金额（大写）：{{amount_upper}}', fontSize: 9.5, align: 'left' },
      { id: 'el_remark', type: 'text', x: 12, y: 258, w: 186, h: 6, text: '单据备注：{{order_remark}}', fontSize: 9, align: 'left' },
      { id: 'el_sign', type: 'text', x: 12, y: 268, w: 186, h: 6, text: '制单人：{{creator_name}}      业务员：{{salesperson_name}}      客户签收：__________________', fontSize: 9.5, align: 'left' },
      { id: 'el_stamp', type: 'image', x: 156, y: 242, w: 32, h: 32, imageUrl: '{{shop_stamp}}' },
      { id: 'el_page', type: 'text', x: 12, y: 280, w: 186, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8.5, align: 'center' },
    ],
  };
}


export function createHalfPaperQuoteLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 18, y: 7, w: 115, h: 8.5, text: '{{shop_name}}', fontSize: 16, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_shop_addr', type: 'text', x: 18, y: 15.5, w: 120, h: 4.5, text: '店铺地址：{{shop_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_shop_phone', type: 'text', x: 18, y: 20, w: 100, h: 4.5, text: '联系电话：{{shop_phone}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_title', type: 'text', x: 160, y: 9, w: 63, h: 8, text: '【报价单】', fontSize: 13, bold: true, align: 'right', zIndex: 20 },
      { id: 'el_order_no', type: 'text', x: 150, y: 18, w: 73, h: 4.5, text: '报价单号：{{order_no}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_cust_name', type: 'text', x: 18, y: 25.5, w: 74, h: 5, text: '客户名称：{{customer_name}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_cust_phone', type: 'text', x: 94, y: 25.5, w: 62, h: 5, text: '联系电话：{{receiver_phone}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_order_date', type: 'text', x: 158, y: 25.5, w: 65, h: 5, text: '报价日期：{{order_date}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_cust_addr', type: 'text', x: 18, y: 30.5, w: 138, h: 5, text: '客户地址：{{delivery_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_salesman', type: 'text', x: 158, y: 30.5, w: 65, h: 5, text: '报价员：{{salesperson_name}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      {
        id: 'el_table',
        type: 'table',
        x: 18,
        y: 36.5,
        w: 205,
        h: 54,
        fontSize: 8.5,
        rowHeightMm: 6,
        headerRowHeightMm: 6,
        subtotalRowHeightMm: 6,
        totalRowHeightMm: 6,
        fixedRowsEnabled: true,
        fixedRowHeight: true,
        fixedRows: 6,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        zIndex: 10,
        columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
      },
      { id: 'el_settle_1', type: 'text', x: 18, y: 94, w: 205, h: 5.5, text: '报价合计：¥{{receivable_amount}}   整单优惠：¥{{discount_amount}}   金额大写：{{amount_upper}}', fontSize: 8.5, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_remark', type: 'text', x: 18, y: 101, w: 138, h: 5.5, text: '报价备注：{{order_remark}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_sign', type: 'text', x: 158, y: 101, w: 65, h: 5.5, text: '制单人：{{creator_name}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_page', type: 'text', x: 18, y: 124, w: 205, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8, align: 'center', zIndex: 20 },
    ],
  };
}

export function createA4QuoteLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 12, y: 12, w: 186, h: 10, text: '{{shop_name}}', fontSize: 18, bold: true, align: 'center' },
      { id: 'el_sub', type: 'text', x: 12, y: 22, w: 186, h: 6, text: '地址：{{shop_address}}   电话：{{shop_phone}}', fontSize: 9, align: 'center' },
      { id: 'el_title', type: 'text', x: 12, y: 29, w: 186, h: 8, text: '商 品 报 价 单', fontSize: 14, bold: true, align: 'center' },
      { id: 'el_cust', type: 'text', x: 12, y: 39, w: 92, h: 6, text: '客户名称：{{customer_name}}', fontSize: 9.5, align: 'left' },
      { id: 'el_no', type: 'text', x: 108, y: 39, w: 90, h: 6, text: '报价单号：{{order_no}}', fontSize: 9.5, align: 'right' },
      { id: 'el_addr', type: 'text', x: 12, y: 45, w: 110, h: 6, text: '客户地址：{{delivery_address}}   电话：{{receiver_phone}}', fontSize: 9.5, align: 'left' },
      { id: 'el_date', type: 'text', x: 128, y: 45, w: 70, h: 6, text: '报价日期：{{order_date}}', fontSize: 9.5, align: 'right' },
      {
        id: 'el_table',
        type: 'table',
        x: 12,
        y: 53,
        w: 186,
        h: 185,
        fontSize: 9,
        rowHeightMm: 7.5,
        headerRowHeightMm: 7.5,
        subtotalRowHeightMm: 7.5,
        totalRowHeightMm: 7.5,
        fixedRowsEnabled: false,
        fixedRowHeight: false,
        fixedRows: 12,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
      },
      { id: 'el_settle', type: 'text', x: 12, y: 244, w: 186, h: 6, text: '报价总额：¥{{receivable_amount}}   整单优惠：¥{{discount_amount}}', fontSize: 9.5, bold: true, align: 'left' },
      { id: 'el_upper', type: 'text', x: 12, y: 251, w: 186, h: 6, text: '报价金额（大写）：{{amount_upper}}', fontSize: 9.5, align: 'left' },
      { id: 'el_remark', type: 'text', x: 12, y: 258, w: 186, h: 6, text: '报价说明：{{order_remark}}', fontSize: 9, align: 'left' },
      { id: 'el_sign', type: 'text', x: 12, y: 268, w: 186, h: 6, text: '报价人：{{creator_name}}      业务员：{{salesperson_name}}      客户确认：__________________', fontSize: 9.5, align: 'left' },
      { id: 'el_page', type: 'text', x: 12, y: 280, w: 186, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8.5, align: 'center' },
    ],
  };
}

export function createHalfPaperPurchaseLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 18, y: 7, w: 115, h: 8.5, text: '{{shop_name}}', fontSize: 16, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_shop_addr', type: 'text', x: 18, y: 15.5, w: 120, h: 4.5, text: '店铺地址：{{shop_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_shop_phone', type: 'text', x: 18, y: 20, w: 100, h: 4.5, text: '联系电话：{{shop_phone}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_title', type: 'text', x: 155, y: 9, w: 68, h: 8, text: '【进货入库单】', fontSize: 13, bold: true, align: 'right', zIndex: 20 },
      { id: 'el_order_no', type: 'text', x: 150, y: 18, w: 73, h: 4.5, text: '入库单号：{{order_no}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_supplier', type: 'text', x: 18, y: 26, w: 110, h: 5, text: '供应商：{{customer_name}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_order_date', type: 'text', x: 158, y: 26, w: 65, h: 5, text: '入库日期：{{order_date}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      {
        id: 'el_table',
        type: 'table',
        x: 18,
        y: 33,
        w: 205,
        h: 56,
        fontSize: 8.5,
        rowHeightMm: 6,
        headerRowHeightMm: 6,
        subtotalRowHeightMm: 6,
        totalRowHeightMm: 6,
        fixedRowsEnabled: true,
        fixedRowHeight: true,
        fixedRows: 6,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        zIndex: 10,
        columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
      },
      { id: 'el_settle_1', type: 'text', x: 18, y: 93, w: 205, h: 5.5, text: '本单应付：¥{{receivable_amount}}   本次实付：¥{{received_amount}}   本单应付欠款：¥{{unpaid_amount}}', fontSize: 8.5, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_remark', type: 'text', x: 18, y: 100, w: 125, h: 5.5, text: '入库备注：{{order_remark}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_sign', type: 'text', x: 145, y: 100, w: 78, h: 5.5, text: '制单：{{creator_name}}  验收：__________', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_page', type: 'text', x: 18, y: 124, w: 205, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8, align: 'center', zIndex: 20 },
    ],
  };
}

export function createHalfPaperReceiptLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 18, y: 8, w: 115, h: 8.5, text: '{{shop_name}}', fontSize: 16, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_shop_phone', type: 'text', x: 18, y: 17, w: 120, h: 4.5, text: '电话：{{shop_phone}}   地址：{{shop_address}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_title', type: 'text', x: 160, y: 9, w: 63, h: 8, text: '【收款单】', fontSize: 14, bold: true, align: 'right', zIndex: 20 },
      { id: 'el_order_no', type: 'text', x: 150, y: 18, w: 73, h: 4.5, text: '收款单号：{{order_no}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_line_1', type: 'line_h', x: 18, y: 24, w: 205, h: 1, zIndex: 15 },
      { id: 'el_cust_name', type: 'text', x: 18, y: 28, w: 105, h: 6, text: '付款单位/客户：{{customer_name}}', fontSize: 9.5, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_order_date', type: 'text', x: 145, y: 28, w: 78, h: 6, text: '收款日期：{{order_date}}', fontSize: 9.5, align: 'right', zIndex: 20 },
      { id: 'el_account', type: 'text', x: 18, y: 36, w: 105, h: 6, text: '收款账户：{{account_name}}', fontSize: 9.5, align: 'left', zIndex: 20 },
      { id: 'el_salesman', type: 'text', x: 145, y: 36, w: 78, h: 6, text: '经办人：{{creator_name}}', fontSize: 9.5, align: 'right', zIndex: 20 },
      { id: 'el_box', type: 'rect', x: 18, y: 46, w: 205, h: 30, zIndex: 10 },
      { id: 'el_amt_num', type: 'text', x: 24, y: 51, w: 193, h: 7, text: '本次实收金额：¥{{received_amount}}      整单优惠：¥{{discount_amount}}      合计核销：¥{{receivable_amount}}', fontSize: 10, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_amt_upper', type: 'text', x: 24, y: 60, w: 193, h: 6, text: '实收金额（大写）：{{amount_upper}}', fontSize: 9.5, align: 'left', zIndex: 20 },
      { id: 'el_debt', type: 'text', x: 24, y: 68, w: 193, h: 5.5, text: '收款后累计欠款余额：¥{{total_debt}}', fontSize: 9, align: 'left', zIndex: 20 },
      { id: 'el_remark', type: 'text', x: 18, y: 82, w: 205, h: 6, text: '收款摘要/备注：{{order_remark}}', fontSize: 9, align: 'left', zIndex: 20 },
      { id: 'el_sign_l', type: 'text', x: 18, y: 98, w: 95, h: 6, text: '收款单位经办人：{{creator_name}}', fontSize: 9, align: 'left', zIndex: 20 },
      { id: 'el_sign_r', type: 'text', x: 130, y: 98, w: 93, h: 6, text: '交款人签字：________________', fontSize: 9, align: 'right', zIndex: 20 },
      { id: 'el_page', type: 'text', x: 18, y: 124, w: 205, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8, align: 'center', zIndex: 20 },
    ],
  };
}

export function createA4CustomerStatementLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 12, y: 12, w: 186, h: 10, text: '{{shop_name}}', fontSize: 18, bold: true, align: 'center' },
      { id: 'el_sub', type: 'text', x: 12, y: 22, w: 186, h: 6, text: '地址：{{shop_address}}   电话：{{shop_phone}}', fontSize: 9, align: 'center' },
      { id: 'el_title', type: 'text', x: 12, y: 29, w: 186, h: 8, text: '客 户 对 账 单', fontSize: 14, bold: true, align: 'center' },
      { id: 'el_cust', type: 'text', x: 12, y: 39, w: 95, h: 6, text: '对账客户：{{customer_name}}', fontSize: 9.5, bold: true, align: 'left' },
      { id: 'el_no', type: 'text', x: 110, y: 39, w: 88, h: 6, text: '对账单号：{{order_no}}', fontSize: 9.5, align: 'right' },
      { id: 'el_phone', type: 'text', x: 12, y: 45, w: 105, h: 6, text: '联系电话：{{receiver_phone}}', fontSize: 9.5, align: 'left' },
      { id: 'el_date', type: 'text', x: 125, y: 45, w: 73, h: 6, text: '对账日期：{{order_date}}', fontSize: 9.5, align: 'right' },
      {
        id: 'el_table',
        type: 'table',
        x: 12,
        y: 53,
        w: 186,
        h: 185,
        fontSize: 9,
        rowHeightMm: 7.5,
        headerRowHeightMm: 7.5,
        subtotalRowHeightMm: 7.5,
        totalRowHeightMm: 7.5,
        fixedRowsEnabled: false,
        fixedRowHeight: false,
        fixedRows: 12,
        showPageSubtotal: true,
        showTotalRow: true,
        showUpperTotal: true,
        showSubtotalQty: false,
        showAllBorders: true,
        columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
      },
      { id: 'el_settle', type: 'text', x: 12, y: 244, w: 186, h: 6, text: '本期应收：¥{{receivable_amount}}   本期已收：¥{{received_amount}}   当前累计欠款：¥{{total_debt}}', fontSize: 9.5, bold: true, align: 'left' },
      { id: 'el_remark', type: 'text', x: 12, y: 252, w: 186, h: 6, text: '对账说明：{{order_remark}}', fontSize: 9, align: 'left' },
      { id: 'el_sign', type: 'text', x: 12, y: 266, w: 186, h: 6, text: '制表人：{{creator_name}}      客户核对签章：__________________', fontSize: 9.5, align: 'left' },
      { id: 'el_page', type: 'text', x: 12, y: 280, w: 186, h: 5, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 8.5, align: 'center' },
    ],
  };
}

export function createProductLabelLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 4, y: 3, w: 72, h: 5.5, text: '{{shop_name}} · 商品标签', fontSize: 9.5, bold: true, align: 'center', zIndex: 20 },
      { id: 'el_line', type: 'line_h', x: 4, y: 9.5, w: 72, h: 1, zIndex: 15 },
      {
        id: 'el_table',
        type: 'table',
        x: 4,
        y: 12,
        w: 72,
        h: 28,
        fontSize: 8,
        rowHeightMm: 6.5,
        headerRowHeightMm: 6.5,
        subtotalRowHeightMm: 6.5,
        totalRowHeightMm: 6.5,
        fixedRowsEnabled: true,
        fixedRowHeight: true,
        fixedRows: 2,
        showPageSubtotal: false,
        showTotalRow: false,
        showUpperTotal: false,
        showSubtotalQty: false,
        showAllBorders: true,
        zIndex: 10,
        columns: [
          { key: 'productName', label: '商品名称', widthMm: 30, visible: true, align: 'left' },
          { key: 'spec', label: '规格', widthMm: 16, visible: true, align: 'left' },
          { key: 'unit', label: '单位', widthMm: 10, visible: true, align: 'center' },
          { key: 'unitPrice', label: '单价', widthMm: 16, visible: true, align: 'right' },
        ],
      },
      { id: 'el_phone', type: 'text', x: 4, y: 42, w: 72, h: 4.5, text: '服务热线：{{shop_phone}}', fontSize: 7.5, align: 'center', zIndex: 20 },
    ],
  };
}

export function createDefaultLayoutForDocType(docType: PrintDocType): PrintLayoutJson {
  switch (docType) {
    case 'QUOTE':
      return createHalfPaperQuoteLayout();
    case 'PURCHASE_ORDER':
      return createHalfPaperPurchaseLayout();
    case 'RECEIPT':
      return createHalfPaperReceiptLayout();
    case 'CUSTOMER_STATEMENT':
      return createA4CustomerStatementLayout();
    case 'PRODUCT_LABEL':
      return createProductLabelLayout();
    case 'SALES_ORDER':
    default:
      return createHalfPaperSalesLayout();
  }
}

export interface BuiltinTemplateSeed {
  name: string;
  docType: PrintDocType;
  isDefault: boolean;
  paperType: PrintPaperType;
  widthMm: number;
  heightMm: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  repeatHeader: boolean;
  repeatFooter: boolean;
  footerHeightMm: number;
  layoutJson: object;
}

/**
 * 全系统 6 类单据内置默认打印模板（确保每类单据开箱即有专属默认模板，且标题与文案绝不串用）
 */
export function getBuiltinDefaultTemplates(): BuiltinTemplateSeed[] {
  return [
    {
      name: '二等分（默认）',
      docType: 'SALES_ORDER',
      isDefault: true,
      paperType: 'HALF',
      widthMm: 241,
      heightMm: 139.7,
      marginTop: 5,
      marginBottom: 6,
      marginLeft: 5,
      marginRight: 5,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 8,
      layoutJson: createHalfPaperSalesLayout() as unknown as object,
    },
    {
      name: 'A4 标准送货单',
      docType: 'SALES_ORDER',
      isDefault: false,
      paperType: 'A4',
      widthMm: 210,
      heightMm: 297,
      marginTop: 10,
      marginBottom: 10,
      marginLeft: 10,
      marginRight: 10,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 10,
      layoutJson: createA4SalesLayout() as unknown as object,
    },
    {
      name: '报价单·二等分（默认）',
      docType: 'QUOTE',
      isDefault: true,
      paperType: 'HALF',
      widthMm: 241,
      heightMm: 139.7,
      marginTop: 5,
      marginBottom: 6,
      marginLeft: 5,
      marginRight: 5,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 8,
      layoutJson: createHalfPaperQuoteLayout() as unknown as object,
    },
    {
      name: '报价单·A4 标准',
      docType: 'QUOTE',
      isDefault: false,
      paperType: 'A4',
      widthMm: 210,
      heightMm: 297,
      marginTop: 10,
      marginBottom: 10,
      marginLeft: 10,
      marginRight: 10,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 10,
      layoutJson: createA4QuoteLayout() as unknown as object,
    },
    {
      name: '进货入库单·二等分（默认）',
      docType: 'PURCHASE_ORDER',
      isDefault: true,
      paperType: 'HALF',
      widthMm: 241,
      heightMm: 139.7,
      marginTop: 5,
      marginBottom: 6,
      marginLeft: 5,
      marginRight: 5,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 8,
      layoutJson: createHalfPaperPurchaseLayout() as unknown as object,
    },
    {
      name: '收款单·二等分（默认）',
      docType: 'RECEIPT',
      isDefault: true,
      paperType: 'HALF',
      widthMm: 241,
      heightMm: 139.7,
      marginTop: 5,
      marginBottom: 6,
      marginLeft: 5,
      marginRight: 5,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 8,
      layoutJson: createHalfPaperReceiptLayout() as unknown as object,
    },
    {
      name: '客户对账单·A4（默认）',
      docType: 'CUSTOMER_STATEMENT',
      isDefault: true,
      paperType: 'A4',
      widthMm: 210,
      heightMm: 297,
      marginTop: 10,
      marginBottom: 10,
      marginLeft: 10,
      marginRight: 10,
      repeatHeader: true,
      repeatFooter: true,
      footerHeightMm: 10,
      layoutJson: createA4CustomerStatementLayout() as unknown as object,
    },
    {
      name: '商品标签·80×50mm（默认）',
      docType: 'PRODUCT_LABEL',
      isDefault: true,
      paperType: 'CUSTOM',
      widthMm: 80,
      heightMm: 50,
      marginTop: 3,
      marginBottom: 3,
      marginLeft: 3,
      marginRight: 3,
      repeatHeader: true,
      repeatFooter: false,
      footerHeightMm: 0,
      layoutJson: createProductLabelLayout() as unknown as object,
    },
  ];
}

/** 将现有二等分布局按纵向比例压缩到三等分连续纸；横向毫米坐标、字体和列宽保持不变。 */
function scaleHalfPaperLayoutToThird(layout: PrintLayoutJson): PrintLayoutJson {
  const scale = PAPER_PRESETS.THIRD.heightMm / PAPER_PRESETS.HALF.heightMm;
  const mm = (value: number) => Math.round(value * scale * 1000) / 1000;
  return {
    ...layout,
    elements: layout.elements.map((el) => ({
      ...el,
      y: mm(el.y),
      h: mm(el.h),
      ...(el.type === 'table' ? {
        rowHeightMm: el.rowHeightMm === undefined ? undefined : mm(el.rowHeightMm),
        headerRowHeightMm: el.headerRowHeightMm === undefined ? undefined : mm(el.headerRowHeightMm),
        subtotalRowHeightMm: el.subtotalRowHeightMm === undefined ? undefined : mm(el.subtotalRowHeightMm),
        totalRowHeightMm: el.totalRowHeightMm === undefined ? undefined : mm(el.totalRowHeightMm),
      } : {}),
    })),
  };
}

/** 客户对账单的三等分紧凑版：预留 7 行明细及余额、备注、签章和页码区域。 */
function createThirdPaperCustomerStatementLayout(): PrintLayoutJson {
  return {
    elements: [
      { id: 'el_shop_name', type: 'text', x: 18, y: 4, w: 135, h: 6, text: '{{shop_name}}', fontSize: 13, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_title', type: 'text', x: 155, y: 4, w: 68, h: 6, text: '【客户对账单】', fontSize: 11, bold: true, align: 'right', zIndex: 20 },
      { id: 'el_cust', type: 'text', x: 18, y: 12, w: 110, h: 4.5, text: '对账客户：{{customer_name}}', fontSize: 8.5, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_no', type: 'text', x: 130, y: 12, w: 93, h: 4.5, text: '对账单号：{{order_no}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      { id: 'el_date', type: 'text', x: 18, y: 17, w: 100, h: 4.5, text: '对账日期：{{order_date}}', fontSize: 8.5, align: 'left', zIndex: 20 },
      { id: 'el_phone', type: 'text', x: 120, y: 17, w: 103, h: 4.5, text: '联系电话：{{receiver_phone}}', fontSize: 8.5, align: 'right', zIndex: 20 },
      {
        id: 'el_table', type: 'table', x: 18, y: 23, w: 205, h: 45,
        fontSize: 8, rowHeightMm: 4.3, headerRowHeightMm: 4, subtotalRowHeightMm: 4, totalRowHeightMm: 4,
        fixedRowsEnabled: true, fixedRowHeight: true, fixedRows: 6,
        showPageSubtotal: true, showTotalRow: true, showUpperTotal: true, showSubtotalQty: false, showAllBorders: true, zIndex: 10,
        columns: DEFAULT_TABLE_COLUMNS.map((column) => ({ ...column })),
      },
      { id: 'el_settle', type: 'text', x: 18, y: 70, w: 205, h: 5, text: '本期应收：¥{{receivable_amount}}   本期已收：¥{{received_amount}}   当前累计欠款：¥{{total_debt}}', fontSize: 8, bold: true, align: 'left', zIndex: 20 },
      { id: 'el_remark', type: 'text', x: 18, y: 77, w: 132, h: 5, text: '对账说明：{{order_remark}}', fontSize: 8, align: 'left', zIndex: 20 },
      { id: 'el_sign', type: 'text', x: 152, y: 77, w: 71, h: 5, text: '客户核对：__________', fontSize: 8, align: 'right', zIndex: 20 },
      { id: 'el_page', type: 'text', x: 18, y: 87, w: 205, h: 4, text: '第{{page_no}}页 / 共{{page_total}}页', fontSize: 7.5, align: 'center', zIndex: 20 },
    ],
  };
}

/** 商品标签使用三等分连续纸作载体时，将原 80×50mm 标签居中放置。 */
function createThirdPaperProductLabelLayout(): PrintLayoutJson {
  const source = createProductLabelLayout();
  const offsetX = (PAPER_PRESETS.THIRD.widthMm - 80) / 2;
  const offsetY = (PAPER_PRESETS.THIRD.heightMm - 50) / 2;
  return {
    ...source,
    elements: source.elements.map((el) => ({ ...el, x: el.x + offsetX, y: el.y + offsetY })),
  };
}

/** 每个现有单据类型一份三等分模板；自动补齐时不设为默认，也不覆盖自定义模板。 */
export function getBuiltinThirdTemplates(): BuiltinTemplateSeed[] {
  const shared = {
    paperType: 'THIRD' as const,
    widthMm: PAPER_PRESETS.THIRD.widthMm,
    heightMm: EXACT_PIN_FEED_HEIGHTS_MM.THIRD!,
    marginTop: PAPER_PRESETS.THIRD.marginTop,
    marginBottom: PAPER_PRESETS.THIRD.marginBottom,
    marginLeft: PAPER_PRESETS.THIRD.marginLeft,
    marginRight: PAPER_PRESETS.THIRD.marginRight,
    repeatHeader: true,
    repeatFooter: true,
    footerHeightMm: 5,
  };
  return [
    { ...shared, name: '销售单·三等分', docType: 'SALES_ORDER', isDefault: false, layoutJson: scaleHalfPaperLayoutToThird(createHalfPaperSalesLayout()) },
    { ...shared, name: '报价单·三等分', docType: 'QUOTE', isDefault: false, layoutJson: scaleHalfPaperLayoutToThird(createHalfPaperQuoteLayout()) },
    { ...shared, name: '进货单·三等分', docType: 'PURCHASE_ORDER', isDefault: false, layoutJson: scaleHalfPaperLayoutToThird(createHalfPaperPurchaseLayout()) },
    { ...shared, name: '收款单·三等分', docType: 'RECEIPT', isDefault: false, layoutJson: scaleHalfPaperLayoutToThird(createHalfPaperReceiptLayout()) },
    { ...shared, name: '客户对账单·三等分', docType: 'CUSTOMER_STATEMENT', isDefault: false, layoutJson: createThirdPaperCustomerStatementLayout() },
    { ...shared, name: '商品标签·三等分', docType: 'PRODUCT_LABEL', isDefault: false, layoutJson: createThirdPaperProductLabelLayout() },
  ];
}

export interface PrintRenderContext {
  variables: Record<string, string>;
  items: Array<{
    lineNo: number;
    productName: string;
    spec: string;
    skuCode: string;
    barcode?: string;
    brand?: string;
    category?: string;
    supplierName?: string;
    weight?: string;
    origin?: string;
    taxCode?: string;
    imageUrl?: string;
    customAttrs?: Record<string, string>;
    unit: string;
    qty: number;
    unitPrice: number;
    discountPercent?: number;
    amount: number;
    remark: string;
  }>;
  shopLogoUrl?: string | null;
  shopStampUrl?: string | null;
}

export function resolveVariables(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key: string) => vars[key] ?? '');
}

export interface PaginatedSheet {
  pageNo: number;
  totalPages: number;
  items: PrintRenderContext['items'];
  emptyPadCount: number;
  pageSubtotal: number;
  pageQtySubtotal: number;
  headerElements: PrintElement[];
  tableElement: PrintElement | null;
  footerElements: PrintElement[];
  /** 按行数与行高推算的表格高度（mm），渲染器测量到实际高度前用于定位表格下方元素 */
  expectedTableHeightMm: number;
}

export function calculateDynamicPrintFooterOffsetMm(
  fixedRowsEnabled: boolean,
  configuredTableHeightMm: number,
  measuredTableHeightMm: number | null | undefined
): number {
  if (fixedRowsEnabled || measuredTableHeightMm == null || !Number.isFinite(measuredTableHeightMm)) return 0;
  return Math.round((measuredTableHeightMm - configuredTableHeightMm) * 100) / 100;
}

export function shouldMoveDynamicPrintFooterElement(element: PrintElement, fixedRowsEnabled: boolean): boolean {
  if (fixedRowsEnabled) return false;
  return !/\{\{page_(?:no|total)\}\}/.test(element.text || '');
}

/** 非固定行数（动态表格）模式下，表格下方随动元素与上方内容之间保留的最大间距（mm） */
export const DYNAMIC_ATTACH_GAP_MM = 8;
/** 动态分页的浮点舍入容差（mm）：可用高度恰好等于 n 行时仍放下 n 行 */
const DYNAMIC_FIT_EPSILON_MM = 0.01;
const PAGE_NUMBER_RE = /\{\{page_(?:no|total)\}\}/;

/** 页码/页数元素，以及位于页脚分隔线以下（页脚区）的元素：固定在页面底部，不随表格移动 */
export function isFixedPrintFooterElement(
  element: PrintElement,
  template: Pick<PrintTemplateRecord, 'heightMm' | 'footerHeightMm'>
): boolean {
  if (PAGE_NUMBER_RE.test(element.text || '')) return true;
  const footerH = Number(template.footerHeightMm) || 0;
  return footerH > 0 && element.y >= Number(template.heightMm) - footerH - 0.01;
}

/** 表格是否显示「合计」行 */
export function tableShowsTotalRow(tableEl: Pick<PrintElement, 'showTotalRow' | 'showUpperTotal'> | null | undefined): boolean {
  return Boolean(tableEl && tableEl.showTotalRow !== false && (tableEl.showUpperTotal || tableEl.showTotalRow));
}

/** 表格实际高度（mm）：表头行高 + 商品行（含补空行）× 明细行高 + 本页小计行高 + 合计行高 */
export function expectedPrintTableHeightMm(tableEl: PrintElement, bodyRows: number): number {
  const h = tableRowHeightsMm(tableEl);
  const total = h.header
    + h.body * Math.max(0, bodyRows)
    + (tableEl.showPageSubtotal ? h.subtotal : 0)
    + (tableShowsTotalRow(tableEl) ? h.total : 0);
  return Math.round(total * 100) / 100;
}

export interface DynamicFooterLayout {
  /** 每个表格下方元素的纵向偏移（mm，可为负：表格比设计框矮时上移紧贴） */
  offsets: Record<string, number>;
  /** 表格与随动元素的最低底边（设计坐标 mm） */
  contentBottomMm: number;
}

/**
 * 动态表格（不勾选「固定行数」）的表格下方元素排版：
 * - 页码 / 页脚区（页脚分隔线以下）元素固定在页面底部不动；
 * - 其余表格下方元素（结算、备注、签收人等）按从上到下的顺序紧随表格流动：随表格实际高度上下移动，
 *   与上方内容的间距保持设计值，但超过 DYNAMIC_ATTACH_GAP_MM 的空白压缩为该值（避免备注/签收被「钉」在页面底部）。
 */
export function computeDynamicFooterLayout(
  template: Pick<PrintTemplateRecord, 'heightMm' | 'footerHeightMm'>,
  tableEl: PrintElement,
  footerElements: PrintElement[],
  tableHeightMm: number
): DynamicFooterLayout {
  const offsets: Record<string, number> = {};
  const tableOrigBottom = tableEl.y + tableEl.h;
  const tableNewBottom = tableEl.y + tableHeightMm;
  const placed: Array<{ origBottom: number; newBottom: number }> = [{ origBottom: tableOrigBottom, newBottom: tableNewBottom }];
  let contentBottomMm = tableNewBottom;
  const moving = footerElements
    .filter((e) => e.id !== tableEl.id && !isFixedPrintFooterElement(e, template))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  for (const el of moving) {
    let newY: number;
    if (el.y < tableOrigBottom - 0.01) {
      // 与表格设计框重叠的元素（如压在表格末端的印章）：随表格底边平移
      newY = el.y + (tableNewBottom - tableOrigBottom);
    } else {
      // 紧随上方内容：原间距不超过 DYNAMIC_ATTACH_GAP_MM 时保持原间距，更大的空白压缩为该值（内容整体向上贴紧表格）
      newY = -Infinity;
      for (const p of placed) {
        if (p.origBottom > el.y + 0.5) continue;
        newY = Math.max(newY, p.newBottom + Math.min(Math.max(0, el.y - p.origBottom), DYNAMIC_ATTACH_GAP_MM));
      }
    }
    offsets[el.id] = Math.round((newY - el.y) * 100) / 100;
    placed.push({ origBottom: el.y + el.h, newBottom: newY + el.h });
    contentBottomMm = Math.max(contentBottomMm, newY + el.h);
  }
  return { offsets, contentBottomMm: Math.round(contentBottomMm * 100) / 100 };
}

/** 动态表格下方内容可用的最低底边（设计坐标 mm）：固定页码/页脚元素之上，且不超出纸张可打印区域 */
export function dynamicContentLimitMm(
  template: PrintTemplateRecord,
  tableEl: PrintElement,
  footerElements: PrintElement[]
): number {
  const all = template.layoutJson?.elements || [];
  const designMinY = all.length > 0 ? Math.min(...all.map((e) => e.y)) : 0;
  const marginTop = Math.max(0, Number(template.marginTop) || 0);
  const marginBottom = Math.max(0, Number(template.marginBottom) || 0);
  let limit = designMinY + (Number(template.heightMm) - marginTop - marginBottom);
  const moving = footerElements.filter((e) => !isFixedPrintFooterElement(e, template));
  const designBlockBottom = Math.max(tableEl.y + tableEl.h, ...moving.map((e) => e.y + e.h));
  for (const el of footerElements) {
    if (!isFixedPrintFooterElement(el, template)) continue;
    // 只有位于随动内容下方的固定元素（页码、页脚）才构成下边界
    if (el.y >= designBlockBottom - 0.5) limit = Math.min(limit, el.y - 1);
  }
  return limit;
}

/** 动态表格下方内容在表格为 0 行时的最低底边（mm）；表格每增加 1mm，下方随动内容整体下移 1mm（线性） */
function dynamicBaseContentBottomMm(
  template: PrintTemplateRecord,
  tableEl: PrintElement,
  footerElements: PrintElement[]
): number {
  return computeDynamicFooterLayout(template, tableEl, footerElements, expectedPrintTableHeightMm(tableEl, 0)).contentBottomMm;
}

/** 动态表格中商品行可用的总高度（mm）：纸张可用底边 − 表头/小计/合计与表格下方随动内容 */
export function dynamicRowsAvailableMm(
  template: PrintTemplateRecord,
  tableEl: PrintElement,
  footerElements: PrintElement[]
): number {
  const limit = dynamicContentLimitMm(template, tableEl, footerElements);
  return Math.round((limit - dynamicBaseContentBottomMm(template, tableEl, footerElements)) * 1000) / 1000;
}

/** 动态表格每页最多可放的商品行数（固定行高：可用高度 ÷ 行高，向下取整；至少 1 行） */
export function dynamicRowsCapacity(
  template: PrintTemplateRecord,
  tableEl: PrintElement,
  footerElements: PrintElement[]
): number {
  const rowH = tableRowHeightsMm(tableEl).body;
  const available = dynamicRowsAvailableMm(template, tableEl, footerElements);
  return Math.max(1, Math.floor((available + DYNAMIC_FIT_EPSILON_MM) / rowH));
}

/** 动态表格分页（等高行）：非末页尽量排满，末页需容纳表格下方的结算/备注/签收等内容；不会产生空白末页 */
export function splitDynamicRows(total: number, nonLastCapacity: number, lastCapacity: number): number[] {
  if (total <= 0) return [0];
  const nonLast = Math.max(1, Math.floor(nonLastCapacity));
  const last = Math.max(1, Math.floor(lastCapacity));
  const sizes: number[] = [];
  let remaining = total;
  while (remaining > last) {
    const take = Math.min(nonLast, remaining - 1);
    sizes.push(take);
    remaining -= take;
  }
  sizes.push(remaining);
  return sizes;
}

/**
 * 按每行实际高度分页（不固定行高时行高由渲染器实测）：
 * 非末页在可用高度内尽量排满（至少 1 行，并为末页至少留 1 行），末页需在可用高度内容纳剩余全部行。
 * 行高全部相同时与 splitDynamicRows(total, floor(nonLast/行高), floor(last/行高)) 结果一致。
 */
export function splitDynamicRowsByHeight(rowHeightsMm: number[], nonLastAvailableMm: number, lastAvailableMm: number): number[] {
  const n = rowHeightsMm.length;
  if (n === 0) return [0];
  const sizes: number[] = [];
  let i = 0;
  while (i < n) {
    let rest = 0;
    for (let j = i; j < n; j++) rest += rowHeightsMm[j];
    if (rest <= lastAvailableMm + DYNAMIC_FIT_EPSILON_MM || n - i === 1) {
      sizes.push(n - i);
      break;
    }
    let take = 0;
    let used = 0;
    while (i + take < n - 1 && used + rowHeightsMm[i + take] <= nonLastAvailableMm + DYNAMIC_FIT_EPSILON_MM) {
      used += rowHeightsMm[i + take];
      take += 1;
    }
    take = Math.max(1, take);
    sizes.push(take);
    i += take;
  }
  return sizes;
}

export interface PaginateOptions {
  /**
   * 不固定行高时，渲染器实测的每个商品行高度（mm，按 items 下标）；缺省或固定行高时按 rowHeightMm 计算。
   */
  measuredRowHeightsMm?: Array<number | null | undefined>;
}

/** 每个商品行用于分页的高度（mm）：固定行高 = 行高；否则取实测值（不小于行高） */
export function dynamicRowHeightsMm(tableEl: PrintElement, count: number, measured?: Array<number | null | undefined>): number[] {
  const rowH = tableRowHeightsMm(tableEl).body;
  const fixedHeight = isTableRowHeightFixed(tableEl);
  return Array.from({ length: count }, (_, i) => {
    const m = measured?.[i];
    // 未换行的行实测值只比行高多出边框/舍入（< 0.1mm），按行高计，保证与固定行高的整除结果一致
    return !fixedHeight && typeof m === 'number' && Number.isFinite(m) && m > rowH + 0.1 ? Math.round(m * 1000) / 1000 : rowH;
  });
}

/**
 * 精确毫米级自动分页引擎
 * - 勾选「固定行数」：每页固定行数，不足补空行，表格保持设计高度（原行为不变）；
 * - 不勾选：表格随商品行数伸缩，表格下方内容紧随表格，排满才分页：
 *   · 同时勾选「固定行高」：每页行数 = 可用高度 ÷ 行高；
 *   · 不固定行高：文字可换行撑高，按渲染器实测的每行高度累计分页（options.measuredRowHeightsMm）。
 */
export function paginatePrintTemplate(
  template: PrintTemplateRecord,
  items: PrintRenderContext['items'],
  options: PaginateOptions = {}
): PaginatedSheet[] {
  const elements = (template.layoutJson?.elements || []).map((el) => normalizeTableElementFlags(el));
  const tableEl = elements.find((e) => e.type === 'table') || null;

  if (!tableEl) {
    return [
      {
        pageNo: 1,
        totalPages: 1,
        items,
        emptyPadCount: 0,
        pageSubtotal: items.reduce((s, i) => s + i.amount, 0),
        pageQtySubtotal: items.reduce((s, i) => s + i.qty, 0),
        headerElements: elements,
        tableElement: null,
        footerElements: [],
        expectedTableHeightMm: 0,
      },
    ];
  }

  const headerElements = elements.filter((e) => e.id !== tableEl.id && e.y < tableEl.y);
  const footerElements = elements.filter((e) => e.id !== tableEl.id && e.y >= tableEl.y);
  const pageFooterOnly = footerElements.filter((e) => PAGE_NUMBER_RE.test(e.text || ''));
  const nonLastFooter = template.repeatFooter ? footerElements : pageFooterOnly;
  const fixedMode = isTableRowsFixed(tableEl);

  const chunks: Array<PrintRenderContext['items']> = [];
  let rowsPerPage = 0;
  const rowHeights = fixedMode ? [] : dynamicRowHeightsMm(tableEl, items.length, options.measuredRowHeightsMm);
  if (fixedMode) {
    rowsPerPage = Math.max(1, Math.floor(Number(tableEl.fixedRows)));
    if (items.length === 0) chunks.push([]);
    for (let i = 0; i < items.length; i += rowsPerPage) chunks.push(items.slice(i, i + rowsPerPage));
  } else {
    // 固定行高：每页行数 = 可用高度 ÷ 行高（精确整除）；不固定行高：按实测行高累计排版
    const lastAvail = dynamicRowsAvailableMm(template, tableEl, footerElements);
    const nonLastAvail = dynamicRowsAvailableMm(template, tableEl, nonLastFooter);
    let cursor = 0;
    for (const size of splitDynamicRowsByHeight(rowHeights, nonLastAvail, lastAvail)) {
      chunks.push(items.slice(cursor, cursor + size));
      cursor += size;
    }
  }

  const totalPages = chunks.length;
  const chunkStarts: number[] = [];
  chunks.reduce((start, chunk) => { chunkStarts.push(start); return start + chunk.length; }, 0);
  return chunks.map((chunk, idx) => {
    const pageNo = idx + 1;
    const isFirst = pageNo === 1;
    const isLast = pageNo === totalPages;
    const emptyPadCount = fixedMode && chunk.length < rowsPerPage ? rowsPerPage - chunk.length : 0;

    return {
      pageNo,
      totalPages,
      items: chunk,
      emptyPadCount,
      pageSubtotal: Math.round(chunk.reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100,
      pageQtySubtotal: Math.round(chunk.reduce((s, r) => s + Number(r.qty || 0), 0) * 100) / 100,
      headerElements: isFirst || template.repeatHeader ? headerElements : [],
      tableElement: tableEl,
      footerElements: isLast ? footerElements : nonLastFooter,
      expectedTableHeightMm: fixedMode
        ? expectedPrintTableHeightMm(tableEl, chunk.length + emptyPadCount)
        : Math.round((expectedPrintTableHeightMm(tableEl, 0)
          + rowHeights.slice(chunkStarts[idx], chunkStarts[idx] + chunk.length).reduce((a, b) => a + b, 0)) * 100) / 100,
    };
  });
}

export const SAMPLE_PRINT_CONTEXT: PrintRenderContext = {
  variables: {
    shop_name: '宏达五金建材批发商行',
    shop_address: '广州市白云区五金批发市场A区18号',
    shop_phone: '13800138000',
    shop_bank: '中国工商银行广州白云支行',
    shop_bank_account: '6222 0236 0201 8888 999',
    customer_name: '顺发建材贸易行',
    customer_tax_no: '91440101MA59ABCD12',
    delivery_address: '佛山市南海区大沥建材城B栋102',
    receiver_phone: '13922223333',
    receiver_name: '陈经理',
    customer_remark: '月结老客户',
    order_no: 'XSD202611220001',
    order_date: '2026-11-22',
    salesperson_name: '张老板',
    creator_name: '张老板',
    discount_percent: '100%',
    discount_amount: '0.00',
    discounted_amount: '3,300.00',
    freight_amount: '180.00',
    rounding_amount: '0.00',
    receivable_amount: '3,480.00',
    account_name: '微信收款',
    received_amount: '1,000.00',
    unpaid_amount: '2,480.00',
    previous_debt: '0.00',
    total_debt: '2,480.00',
    amount_upper: '叁仟肆佰捌拾元整',
    order_remark: '余款月底结清，请核对数量签收',
  },
  items: [
    { lineNo: 1, productName: '正泰 2P 32A 空气开关', spec: '2P / 32A', skuCode: 'ZT-DZ47', barcode: '6901001000011', brand: '正泰', category: '低压电器', supplierName: '正泰华南总代', weight: '0.25kg', origin: '浙江温州', taxCode: '109040101', unit: '个', qty: 50, unitPrice: 27, discountPercent: 100, amount: 1350, remark: '' },
    { lineNo: 2, productName: '国标 BV2.5平方纯铜电线 100米/卷', spec: '红色/2.5平方', skuCode: 'DX-BV25', barcode: '6901001000035', brand: '珠江电缆', category: '电线电缆', supplierName: '珠江线缆厂', weight: '3.2kg', origin: '广东广州', taxCode: '109040201', unit: '卷', qty: 10, unitPrice: 195, discountPercent: 95, amount: 1852.5, remark: '整卷' },
  ],
};

/**
 * 兼容旧版已保存模板：自动补齐新增的标准列（如“折扣%”），保留用户原有的列顺序与显隐状态
 */
export function ensureAllTableColumns(
  cols?: TableColumnConfig[],
  customAttrs?: Array<{ id: string; name: string; enabled?: boolean }>
): TableColumnConfig[] {
  const existing = cols && cols.length > 0 ? cols : DEFAULT_TABLE_COLUMNS;
  const existingKeys = new Set(existing.map((c) => c.key));
  const merged = existing.map((c) => ({ ...c }));
  for (const defCol of DEFAULT_TABLE_COLUMNS) {
    if (!existingKeys.has(defCol.key)) {
      const amtIdx = merged.findIndex((c) => c.key === 'amount');
      if (defCol.key === 'discountPercent' && amtIdx >= 0) {
        merged.splice(amtIdx, 0, { ...defCol });
      } else {
        merged.push({ ...defCol });
      }
      existingKeys.add(defCol.key);
    }
  }
  if (customAttrs && customAttrs.length > 0) {
    for (const attr of customAttrs) {
      if (attr.enabled === false) continue;
      const k = `custom_${attr.id}`;
      if (!existingKeys.has(k)) {
        merged.push({ key: k, label: attr.name, widthMm: 20, visible: false, align: 'left' });
        existingKeys.add(k);
      }
    }
  }
  return merged;
}

/** 模板编辑器中动态表格预览的商品行数：仅 1 行示例（v2.1.16 去掉多余的空白行；v2.1.15 为 1 行示例 + 1 行空白） */
export const EDITOR_DYNAMIC_PREVIEW_ROWS = 1;

/** 编辑器中表格元素应显示的高度（mm）：动态表格 = 表头 + 1 行示例 + 本页小计 + 合计（与 1 行单据的实际渲染一致）；固定行数保持设计高度 */
export function editorTableHeightMm(tableEl: PrintElement): number {
  if (isTableRowsFixed(tableEl)) return tableEl.h;
  return expectedPrintTableHeightMm(tableEl, EDITOR_DYNAMIC_PREVIEW_ROWS);
}

/**
 * 模板编辑器「所见即所打」排版（不勾选「固定行数」时）：
 * 表格框收缩为实际渲染高度（表头 + 示例行 + 本页小计 + 合计），
 * 表格下方的结算 / 备注 / 签收人等随动内容按与打印相同的动态贴附规则（computeDynamicFooterLayout）紧随表格；
 * 页码与页脚区元素不动。固定行数或没有表格时原样返回。结果是不动点：再次调用不再变化。
 */
export function syncDynamicTableLayout(
  template: Pick<PrintTemplateRecord, 'heightMm' | 'footerHeightMm'>,
  elements: PrintElement[]
): PrintElement[] {
  const tableIdx = elements.findIndex((e) => e.type === 'table');
  if (tableIdx < 0) return elements;
  const original = normalizeTableElementFlags(elements[tableIdx]);
  if (isTableRowsFixed(original)) return elements;
  let current = elements;
  for (let pass = 0; pass < 6; pass++) {
    const tableEl = current[tableIdx];
    const targetH = editorTableHeightMm(tableEl);
    const footer = current.filter((e) => e.id !== tableEl.id && e.y >= tableEl.y);
    const { offsets } = computeDynamicFooterLayout(template, tableEl, footer, targetH);
    const tableChanged = Math.abs(tableEl.h - targetH) > 0.005;
    const moved = Object.entries(offsets).some(([, d]) => Math.abs(d) > 0.005);
    if (!tableChanged && !moved) break;
    current = current.map((e) => {
      if (e.id === tableEl.id) return { ...e, h: targetH };
      const d = offsets[e.id];
      return d ? { ...e, y: Math.round(Math.max(0, e.y + d) * 100) / 100 } : e;
    });
  }
  return current;
}

/**
 * 切换为「固定行数」时：表格框恢复为容纳每页行数所需高度（表头 + n 行 + 小计 + 合计），
 * 表格下方元素整体下移相同距离，避免与表格重叠。
 */
export function expandTableForFixedRows(
  template: Pick<PrintTemplateRecord, 'heightMm' | 'footerHeightMm'>,
  elements: PrintElement[],
  fixedRows: number
): PrintElement[] {
  const tableEl = elements.find((e) => e.type === 'table');
  if (!tableEl) return elements;
  const targetH = expectedPrintTableHeightMm(tableEl, Math.max(1, Math.floor(fixedRows)));
  const delta = Math.round((targetH - tableEl.h) * 100) / 100;
  if (delta <= 0.005) return elements;
  const bottom = tableEl.y + tableEl.h;
  return elements.map((e) => {
    if (e.id === tableEl.id) return { ...e, h: targetH };
    if (e.y >= bottom - 0.01 && !isFixedPrintFooterElement(e, template)) {
      return { ...e, y: Math.round(Math.min(Number(template.heightMm) - e.h, e.y + delta) * 100) / 100 };
    }
    return e;
  });
}
