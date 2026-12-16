/**
 * v2.1.21：打印排版几何（HTML 打印 PrintRenderer 与 Windows 原生 GDI 打印 print-native-layout 共用）。
 * 页边距映射、元素坐标、字号缩放与商品行单元格文字都只在这里计算一次，两种打印引擎排版一致。
 */
import type { PrintElement, PrintRenderContext, PrintTemplateRecord } from './print-template';
import { fmtMoney } from './types';

export type PrintRenderMode = 'print' | 'hardware_print' | 'image';

/**
 * v2.1.93：金额缺失（被权限剔除为 NaN/undefined）时打印出来的占位文字。
 * 旧行为是 fmtMoney(NaN) → 「0.00」：把「看不到」谎报成「零元」。
 */
export const MASKED_MONEY_TEXT = '***';

/** 金额是否真实下发：undefined / null / '' / NaN 都是「被权限剔除或缺失」，与真的 0 严格区分。 */
export function isKnownAmount(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  return Number.isFinite(Number(value));
}

/** 打印/文字分享用的金额文本：缺失或无权 → `***`，真 0 仍然印 0.00。 */
export function printMoneyText(value: unknown, hidden = false): string {
  return hidden || !isKnownAmount(value) ? MASKED_MONEY_TEXT : fmtMoney(Number(value));
}

/**
 * v2.1.93：小计 / 合计求和。任何一行金额是「被权限剔除或缺失」时结果整项未知 → NaN，
 * 由调用方渲染成 `***`。旧写法 `reduce((s, i) => s + Number(i.amount || 0), 0)` 把
 * 看不见的金额当成 0，把「不知道」印成「¥0.00 本页小计」，对账时会被当成真的零元。
 */
export function sumKnownAmounts(values: ReadonlyArray<unknown>): number {
  let sum = 0;
  for (const value of values) {
    if (!isKnownAmount(value)) return Number.NaN;
    sum += Number(value);
  }
  return Math.round(sum * 100) / 100;
}

export interface PrintPlacement {
  scaleX: number;
  scaleY: number;
  baseLeft: number;
  designMinX: number;
  designMinY: number;
  safeTop: number;
  /** 模板设计坐标 → 纸面坐标（mm） */
  mapRect: (el: Pick<PrintElement, 'x' | 'y' | 'w' | 'h'>) => { x: number; y: number; w: number; h: number };
}

/**
 * 真正生效的页边距坐标映射引擎：
 * 将画布上所有元素的整体外包框 [designMinX, designMaxX] 严格映射到用户设定的
 * 可打印区域 [marginLeft, widthMm - marginRight] 内，并按 marginTop 同步偏移 Y。
 *
 * 视觉预览与物理针打分离：
 * 1. 针式连续纸（241mm）的左右 14mm 为定位孔撕边，用户设置的「左 5 / 右 5」即代表撕边内侧的居中留白：
 *    - 视觉预览（mode="print"）：实际渲染在 [14 + 左, 241 - 14 - 右] 内；
 *    - 物理出纸（mode="hardware_print"）：80 列针打驱动原点已在孔边内侧，映射为 [2 + (左-5), 241 - (42 + (右-5))]。
 * 2. A4 / 80mm 小票 / 自定义纸张：预览与物理出纸均严格使用模板左右边距。
 */
export function computePrintPlacement(template: PrintTemplateRecord, mode: PrintRenderMode): PrintPlacement {
  const allEls = template.layoutJson?.elements || [];
  const isImageMode = mode === 'image';
  const isHardwarePrint = mode === 'hardware_print';
  const isNeedlePaper = template.paperType === 'HALF' || template.paperType === 'FULL' || template.paperType === 'THIRD';

  const rawLeft = Math.max(0, Number(template.marginLeft) || 0);
  const rawRight = Math.max(0, Number(template.marginRight) || 0);
  const safeTop = isImageMode ? 8 : Math.max(0, Number(template.marginTop) || 0);
  const safeBottom = isImageMode ? 8 : Math.max(0, Number(template.marginBottom) || 0);

  let safeLeft = isImageMode ? 10 : rawLeft;
  let safeRight = isImageMode ? 10 : rawRight;
  if (!isImageMode && isNeedlePaper) {
    if (isHardwarePrint) {
      safeLeft = Math.max(0, 2 + (rawLeft - 5));
      safeRight = Math.max(0, 42 + (rawRight - 5));
    } else {
      safeLeft = 14 + rawLeft;
      safeRight = 14 + rawRight;
    }
  }

  const printableW = Math.max(40, template.widthMm - safeLeft - safeRight);
  const printableH = Math.max(40, template.heightMm - safeTop - safeBottom);

  const designMinX = allEls.length > 0 ? Math.min(...allEls.map((e) => e.x)) : safeLeft;
  const designMaxX = allEls.length > 0 ? Math.max(...allEls.map((e) => e.x + e.w)) : template.widthMm - safeRight;
  const designMinY = allEls.length > 0 ? Math.min(...allEls.map((e) => e.y)) : safeTop;
  const designMaxY = allEls.length > 0 ? Math.max(...allEls.map((e) => e.y + e.h)) : template.heightMm - safeBottom;
  const designSpanX = Math.max(1, designMaxX - designMinX);
  const designSpanY = Math.max(1, designMaxY - designMinY);

  const scaleX = designSpanX > printableW ? printableW / designSpanX : 1;
  const scaleY = designSpanY > printableH ? Math.max(0.85, printableH / designSpanY) : 1;
  const renderedSpanX = designSpanX * scaleX;
  const baseLeft = isImageMode ? Math.max(safeLeft, (template.widthMm - renderedSpanX) / 2) : safeLeft;

  return {
    scaleX,
    scaleY,
    baseLeft,
    designMinX,
    designMinY,
    safeTop,
    mapRect(el) {
      return {
        x: Math.round((baseLeft + (el.x - designMinX) * scaleX) * 100) / 100,
        y: Math.round(Math.max(0, safeTop + (el.y - designMinY) * scaleY) * 100) / 100,
        w: Math.round(el.w * scaleX * 100) / 100,
        h: el.h,
      };
    },
  };
}

/** 横向压缩时字号同步缩小（最小 7pt），与 HTML 打印一致 */
export function scaledPrintFontPt(fontSize: number | undefined, fallback: number, scaleX: number): number {
  return Math.max(7, Math.round((fontSize || fallback) * Math.min(1, scaleX + 0.04) * 10) / 10);
}

/** 商品明细行某列显示的文字（图片列返回空串） */
export function printCellText(row: PrintRenderContext['items'][number], key: string): string | number {  if (key === 'lineNo') return row.lineNo;
  if (key === 'productName') return row.productName;
  if (key === 'spec') return row.spec;
  if (key === 'skuCode') return row.skuCode;
  if (key === 'barcode') return row.barcode || '';
  if (key === 'brand') return row.brand || '';
  if (key === 'category') return row.category || '';
  if (key === 'supplierName') return row.supplierName || '';
  if (key === 'weight') return row.weight || '';
  if (key === 'origin') return row.origin || '';
  if (key === 'taxCode') return row.taxCode || '';
  if (key === 'unit') return row.unit;
  if (key === 'qty') return row.qty;
  // v2.1.93：金额判空走 isKnownAmount——`Number(null)` 是 0，旧写法会把脱敏后的 null 印成「0.00」。
  // v2.1.93：金额判空走 isKnownAmount——`Number(null)` 是 0，旧写法会把脱敏后的 null 印成「0.00」。
  if (key === 'unitPrice') return printMoneyText(row.unitPrice);
  if (key === 'discountPercent') return `${row.discountPercent ?? 100}%`;
  if (key === 'amount') return printMoneyText(row.amount);
  if (key === 'remark') return row.remark;
  if (key.startsWith('custom_')) return row.customAttrs?.[key.slice(7)] || '';
  return '';
}
