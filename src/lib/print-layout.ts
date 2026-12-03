export const PRINT_LAYOUT_CSS = `
#erp-print-area {
  display: block !important;
  height: auto !important;
  gap: 0 !important;
}
.erp-print-sheet {
  position: relative !important;
  display: block !important;
  overflow: hidden !important;
  box-shadow: none !important;
  border: none !important;
  margin: 0 !important;
  page-break-after: auto !important;
  break-after: auto !important;
  page-break-inside: avoid !important;
  break-inside: avoid !important;
}
.erp-print-sheet:not(:last-child) {
  page-break-after: always !important;
  break-after: page !important;
}
`;

/** 尺寸转 CSS 毫米字符串（最多 3 位小数，避免 139.70000000000002mm 之类的浮点尾巴） */
export function cssMm(value: number): string {
  return `${Math.round(Number(value) * 1000) / 1000}mm`;
}

/**
 * 每页单据容器的精确毫米尺寸：
 * 序列化快照里的尺寸是计算后的像素值（如 139.7mm → 528px，241mm → 910.866px），
 * 打印 / PDF 时再以毫米强制覆盖，确保每个 .erp-print-sheet 恰好一页，针式连续纸多页打印不累计误差。
 */
export function printSheetSizeCss(widthMm: number, heightMm: number): string {
  const w = cssMm(widthMm);
  const h = cssMm(heightMm);
  return `
.erp-print-sheet {
  width: ${w} !important;
  height: ${h} !important;
  min-height: ${h} !important;
  max-height: ${h} !important;
  transform: none !important;
}
#erp-print-area { transform: none !important; }`;
}

/** 服务器矢量 PDF：@page 精确纸张尺寸 + 零页边距（页内留白由模板自身的页边距处理） */
export function pdfPageCss(widthMm: number, heightMm: number): string {
  return `@page { size: ${cssMm(widthMm)} ${cssMm(heightMm)}; margin: 0; }`;
}
