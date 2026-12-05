'use client';
import { CspStyled } from '@/lib/csp-nonce';


import React, { forwardRef, useLayoutEffect, useRef, useState } from 'react';
import Image from 'next/image';
import {
  PrintElement,
  PrintRenderContext,
  type TableColumnConfig,
  PrintTemplateRecord,
  ensureAllTableColumns,
  computeDynamicFooterLayout,
  formatPrintQty,
  isTableRowHeightFixed,
  isTableRowsFixed,
  normalizeTableElementFlags,
  paginatePrintTemplate,
  resolveVariables,
  summaryRowCells,
  tableRowHeightsMm,
  tableShowsTotalRow,
  withExactPaperSize,
} from '@/lib/print-template';
import { fmtMoney, toChineseMoney } from '@/lib/types';

type RenderCol = TableColumnConfig & { renderWidthPct: number };
type RenderRow = PrintRenderContext['items'][number];

/** 商品行单元格样式：固定行高时不换行（超出省略），不固定行高时自动换行撑高 */
function bodyCellStyle(cellBorder: string, align: TableColumnConfig['align'], fixedRowHeight: boolean): React.CSSProperties {
  return fixedRowHeight
    ? { border: cellBorder, padding: '0 0.8mm', textAlign: align, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    : { border: cellBorder, padding: '0.4mm 0.8mm', textAlign: align, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-all' };
}

function renderBodyCells(row: RenderRow, visibleCols: RenderCol[], cellBorder: string, rowH: number, fixedRowHeight: boolean) {
  return visibleCols.map((col) => {
    if (col.key === 'image') {
      return (
        <CspStyled as="td"
          key={col.key}
          cssStyle={{
            border: cellBorder,
            padding: '0.3mm',
            textAlign: 'center',
            verticalAlign: 'middle',
          }}
        >
          {row.imageUrl ? (
            <CspStyled as={Image}
              src={row.imageUrl}
              alt=""
              width={1}
              height={1}
              unoptimized
              cssStyle={{
                width: 'auto',
                height: 'auto',
                maxHeight: `${Math.max(4, rowH - 1)}mm`,
                maxWidth: '100%',
                objectFit: 'contain',
                display: 'inline-block',
                verticalAlign: 'middle',
              }}
            />
          ) : null}
        </CspStyled>
      );
    }

    let val: string | number = '';
    if (col.key === 'lineNo') val = row.lineNo;
    else if (col.key === 'productName') val = row.productName;
    else if (col.key === 'spec') val = row.spec;
    else if (col.key === 'skuCode') val = row.skuCode;
    else if (col.key === 'barcode') val = row.barcode || '';
    else if (col.key === 'brand') val = row.brand || '';
    else if (col.key === 'category') val = row.category || '';
    else if (col.key === 'supplierName') val = row.supplierName || '';
    else if (col.key === 'weight') val = row.weight || '';
    else if (col.key === 'origin') val = row.origin || '';
    else if (col.key === 'taxCode') val = row.taxCode || '';
    else if (col.key === 'unit') val = row.unit;
    else if (col.key === 'qty') val = row.qty;
    else if (col.key === 'unitPrice') val = fmtMoney(row.unitPrice);
    else if (col.key === 'discountPercent') val = `${row.discountPercent ?? 100}%`;
    else if (col.key === 'amount') val = fmtMoney(row.amount);
    else if (col.key === 'remark') val = row.remark;
    else if (col.key.startsWith('custom_')) val = row.customAttrs?.[col.key.slice(7)] || '';

    return (
      <CspStyled as="td"
        key={col.key}
        cssStyle={bodyCellStyle(cellBorder, col.align, fixedRowHeight)}
      >
        {val}
      </CspStyled>
    );
  });
}

interface PrintRendererProps {
  template: PrintTemplateRecord;
  context: PrintRenderContext;
  showTractorHoles?: boolean;
  scale?: number;
  /** print: 严格按针打硬件边距输出；image: 微信导图专用，自动左右对称居中且隐藏定位孔 */
  mode?: 'print' | 'hardware_print' | 'image';
  /** v2.1.19：打印字体覆盖（null = 模板字体） */
  fontFamilyOverride?: string | null;
  /** v2.1.19：字体加粗（针式打印笔画更饱满） */
  boldOverride?: boolean;
}

export const PrintRenderer = forwardRef<HTMLDivElement, PrintRendererProps>(
  function PrintRenderer({ template: rawTemplate, context, showTractorHoles = false, scale = 1, mode = 'print', fontFamilyOverride = null, boldOverride = false }, ref) {
    // 针式连续纸按精确页高渲染（旧模板的 140 / 280 / 93 校正为 139.7 / 279.4 / 93.1），避免多页连续打印累计错位
    const template = withExactPaperSize(rawTemplate);
    const rawTableEl = (template.layoutJson?.elements || []).find((e) => e.type === 'table') || null;
    const masterTableEl = rawTableEl ? normalizeTableElementFlags(rawTableEl) : null;
    // 不固定行高：文字可换行撑高，先在隐藏测量表里量出每行实际高度，再按实测高度分页
    const measureRowHeights = Boolean(masterTableEl && !isTableRowHeightFixed(masterTableEl) && context.items.length > 0);
    const rowMeasureRef = useRef<HTMLTableSectionElement | null>(null);
    const [measuredRowHeightsMm, setMeasuredRowHeightsMm] = useState<number[] | null>(null);
    const sheets = paginatePrintTemplate(template, context.items, {
      measuredRowHeightsMm: measureRowHeights ? measuredRowHeightsMm || undefined : undefined,
    });
    useLayoutEffect(() => {
      if (!measureRowHeights) return;
      const body = rowMeasureRef.current;
      if (!body) return;
      // 祖先可能有 CSS transform 缩放：用 getBoundingClientRect 与布局宽度之比还原为未缩放的 CSS 像素
      const table = body.parentElement as HTMLElement | null;
      const box = table?.getBoundingClientRect();
      const ratio = table && box && table.offsetWidth > 0 && box.width > 0 ? box.width / table.offsetWidth : 1;
      const next = Array.from(body.rows).map((row) => Math.round((row.getBoundingClientRect().height / ratio) * 25.4 / 96 * 1000) / 1000);
      setMeasuredRowHeightsMm((previous) => {
        if (previous && previous.length === next.length && previous.every((v, i) => Math.abs(v - next[i]) < 0.01)) return previous;
        return next;
      });
    }, [measureRowHeights, context.items, rawTemplate]);
    const totalOrderAmount = context.items.reduce((s, i) => s + Number(i.amount || 0), 0);
    const totalOrderQty = context.items.reduce((s, i) => s + Number(i.qty || 0), 0);
    const tableMeasureRefs = useRef<Map<number, HTMLDivElement>>(new Map());
    const [measuredTableHeights, setMeasuredTableHeights] = useState<Record<number, number>>({});
    useLayoutEffect(() => {
      const next: Record<number, number> = {};
      for (const sheet of sheets) {
        const node = tableMeasureRefs.current.get(sheet.pageNo);
        if (node && node.offsetHeight > 0) {
          next[sheet.pageNo] = Math.round((node.offsetHeight * 25.4 / 96) * 100) / 100;
        }
      }
      setMeasuredTableHeights((previous) => {
        const keys = Object.keys(next);
        if (keys.length === Object.keys(previous).length
          && keys.every((key) => Math.abs((previous[Number(key)] || 0) - next[Number(key)]) < 0.01)) return previous;
        return next;
      });
    }, [sheets, template.widthMm, template.heightMm, scale]);

    // =========================================================================
    // 真正生效的页边距坐标映射引擎：
    // 将画布上所有元素的整体外包框 [designMinX, designMaxX] 严格映射到用户设定的
    // 可打印区域 [marginLeft, widthMm - marginRight] 内，并按 marginTop 同步偏移 Y。
    // 这样在 80 列针式打印机（如映美 630K，物理最大可打宽 ~203mm）上调大右边距/调小左边距时，
    // 整张单据会整体左移并按比例收窄进可打印区，彻底杜绝右侧“单据编号/备注/签收人”被切！
    // =========================================================================
    const allEls = template.layoutJson?.elements || [];
    const isImageMode = mode === 'image';
    const isHardwarePrint = mode === 'hardware_print';
    const isNeedlePaper = template.paperType === 'HALF' || template.paperType === 'FULL' || template.paperType === 'THIRD';

    const rawLeft = Math.max(0, Number(template.marginLeft) || 0);
    const rawRight = Math.max(0, Number(template.marginRight) || 0);
    const safeTop = isImageMode ? 8 : Math.max(0, Number(template.marginTop) || 0);
    const safeBottom = isImageMode ? 8 : Math.max(0, Number(template.marginBottom) || 0);

    // 视觉预览与物理针打分离，彻底兼顾「预览居中美观」与「80列针打居中不切边」：
    // 1. 针式连续纸（241mm）的左右 14mm 为定位孔撕边，用户设置的「左 5 / 右 5」即代表撕边内侧的居中留白：
    //    - 视觉预览（mode="print"）：实际渲染在 [14 + 左, 241 - 14 - 右] 内，画面自然居中，绝不偏左别扭！
    //    - 物理出纸（mode="hardware_print"）：80列针打驱动原点已在孔边内侧，自动映射为 [2 + (左-5), 241 - (42 + (右-5))]
    //      （即默认左5/右5 -> 物理左2/右42，有效打印宽197mm，居中不切边；微调左/右仍按 1mm 精准偏移！）。
    // 2. A4 / 80mm 小票 / 自定义纸张：预览与物理出纸均严格使用 rawLeft / rawRight，互不干扰。
    let safeLeft = isImageMode ? 10 : rawLeft;
    let safeRight = isImageMode ? 10 : rawRight;
    if (!isImageMode && isNeedlePaper) {
      if (isHardwarePrint) {
        // 物理针打输出：以 左 5 / 右 5 为居中基准（等效物理 左 2 / 右 42），微调按 1mm 线性生效
        safeLeft = Math.max(0, 2 + (rawLeft - 5));
        safeRight = Math.max(0, 42 + (rawRight - 5));
      } else {
        // 视觉预览：以两侧 14mm 定位孔内侧为基准展示，左 5 / 右 5 自然居中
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
    const baseLeft = isImageMode
      ? Math.max(safeLeft, (template.widthMm - renderedSpanX) / 2)
      : safeLeft;

    function mapRect(el: PrintElement) {
      return {
        x: Math.round((baseLeft + (el.x - designMinX) * scaleX) * 100) / 100,
        y: Math.round(Math.max(0, safeTop + (el.y - designMinY) * scaleY) * 100) / 100,
        w: Math.round(el.w * scaleX * 100) / 100,
        h: el.h,
      };
    }

    function renderElement(el: PrintElement, vars: Record<string, string>, yOffsetMm = 0) {
      const rect = mapRect(el);
      const baseStyle: React.CSSProperties = {
        position: 'absolute',
        left: `${rect.x}mm`,
        top: `${rect.y + yOffsetMm}mm`,
        width: `${rect.w}mm`,
        height: `${rect.h}mm`,
        boxSizing: 'border-box',
        zIndex: el.zIndex ?? (el.type === 'table' ? 10 : 20),
      };

      if (el.type === 'rect') {
        return <CspStyled as="div" key={el.id} cssStyle={{ ...baseStyle, border: `${el.borderWidth || 1}px solid ${el.color || '#000000'}` }} />;
      }
      if (el.type === 'line_h') {
        return <CspStyled as="div" key={el.id} cssStyle={{ ...baseStyle, borderTop: `${el.borderWidth || 1}px solid ${el.color || '#000000'}`, height: '1px' }} />;
      }
      if (el.type === 'line_v') {
        return <CspStyled as="div" key={el.id} cssStyle={{ ...baseStyle, borderLeft: `${el.borderWidth || 1}px solid ${el.color || '#000000'}`, width: '1px' }} />;
      }
      if (el.type === 'image') {
        let src = el.imageUrl || '';
        if (src === '{{shop_logo}}') src = context.shopLogoUrl || '';
        if (src === '{{shop_stamp}}') src = context.shopStampUrl || '';
        if (!src) return null;
        return (
          <CspStyled as={Image}
            key={el.id}
            src={src}
            alt=""
            width={Math.max(1, Math.round(rect.w * 96 / 25.4))}
            height={Math.max(1, Math.round(rect.h * 96 / 25.4))}
            unoptimized
            cssStyle={{ ...baseStyle, objectFit: 'contain', opacity: 1 }}
          />
        );
      }
      if (el.type === 'text') {
        const text = resolveVariables(el.text || '', vars);
        const scaledFontPt = Math.max(7, Math.round((el.fontSize || 9) * Math.min(1, scaleX + 0.04) * 10) / 10);
        return (
          <CspStyled as="div"
            key={el.id}
            cssStyle={{
              ...baseStyle,
              fontSize: `${scaledFontPt}pt`,
              fontFamily: fontFamilyOverride || el.fontFamily || '"Microsoft YaHei", "PingFang SC", sans-serif',
              fontWeight: el.bold || boldOverride ? 700 : 400,
              textDecoration: el.underline ? 'underline' : 'none',
              textAlign: el.align || 'left',
              color: el.color || '#000000',
              lineHeight: 1.3,
              whiteSpace: 'pre-wrap',
              overflow: 'hidden',
            }}
          >
            {text}
          </CspStyled>
        );
      }
      return null;
    }

    return (
      <>
        <CspStyled as="div"
          ref={ref}
          id="erp-print-area"
          className="inline-flex flex-col gap-4 bg-white"
          cssStyle={scale !== 1 ? { transform: `scale(${scale})`, transformOrigin: 'top center' } : undefined}
        >
          {sheets.map((sheet) => {
            const pageVars: Record<string, string> = {
              ...context.variables,
              page_no: String(sheet.pageNo),
              page_total: String(sheet.totalPages),
            };
            const tableEl = sheet.tableElement;
            const visibleColsRaw = ensureAllTableColumns(tableEl?.columns).filter((c) => c.visible);
            const tableRect = tableEl ? mapRect(tableEl) : null;
            // 动态表格：先用行数×行高推算的高度定位，测量到真实 DOM 高度后再以实测为准
            const dynamicFooterOffsets: Record<string, number> = tableEl && !isTableRowsFixed(tableEl)
              ? computeDynamicFooterLayout(
                  template,
                  tableEl,
                  sheet.footerElements,
                  measuredTableHeights[sheet.pageNo] ?? sheet.expectedTableHeightMm
                ).offsets
              : {};
            const totalColW = visibleColsRaw.reduce((s, c) => s + (c.widthMm || 15), 0) || 1;
            const visibleCols = visibleColsRaw.map((c) => ({
              ...c,
              renderWidthPct: ((c.widthMm || 15) / totalColW) * 100,
            }));

            const cellBorder = tableEl?.showAllBorders === false ? 'none' : '1px solid #000';
            // v2.1.16：表头 / 明细 / 本页小计 / 合计 四类行各自的行高
            const rowHeights = tableRowHeightsMm(tableEl);
            const rowH = rowHeights.body;
            const fixedRowHeight = isTableRowHeightFixed(tableEl);
            const showTotalRow = tableShowsTotalRow(tableEl);

            return (
              <CspStyled as="div"
                key={sheet.pageNo}
                className={`erp-print-sheet relative bg-white text-black overflow-hidden ${isImageMode ? '' : 'shadow-sm border border-slate-300'}`}
                cssStyle={{
                  position: 'relative',
                  display: 'block',
                  overflow: 'hidden',
                  backgroundColor: '#ffffff',
                  color: '#000000',
                  width: `${template.widthMm}mm`,
                  height: `${template.heightMm}mm`,
                }}
              >
                {showTractorHoles && !isImageMode && (template.paperType === 'HALF' || template.paperType === 'FULL' || template.paperType === 'THIRD') && (
                  <>
                    <CspStyled as="div"
                      className="tractor-holes-deco pointer-events-none absolute top-0 bottom-0 left-0 border-r border-dashed border-slate-300 flex flex-col justify-between items-center py-3"
                      cssStyle={{ width: '14mm' }}
                    >
                      {Array.from({ length: template.paperType === 'FULL' ? 20 : template.paperType === 'THIRD' ? 7 : 10 }).map((_, i) => (
                        <span key={i} className="w-3 h-3 rounded-full bg-slate-200 border border-slate-300" />
                      ))}
                    </CspStyled>
                    <CspStyled as="div"
                      className="tractor-holes-deco pointer-events-none absolute top-0 bottom-0 right-0 border-l border-dashed border-slate-300 flex flex-col justify-between items-center py-3"
                      cssStyle={{ width: '14mm' }}
                    >
                      {Array.from({ length: template.paperType === 'FULL' ? 20 : template.paperType === 'THIRD' ? 7 : 10 }).map((_, i) => (
                        <span key={i} className="w-3 h-3 rounded-full bg-slate-200 border border-slate-300" />
                      ))}
                    </CspStyled>
                  </>
                )}

                {sheet.headerElements.map((el) => renderElement(el, pageVars))}

                {tableEl && tableRect && (
                  <CspStyled as="div"
                    ref={(node: HTMLDivElement | null) => {
                      if (node) tableMeasureRefs.current.set(sheet.pageNo, node);
                      else tableMeasureRefs.current.delete(sheet.pageNo);
                    }}
                    cssStyle={{
                      position: 'absolute',
                      left: `${tableRect.x}mm`,
                      top: `${tableRect.y}mm`,
                      width: `${tableRect.w}mm`,
                      zIndex: tableEl.zIndex ?? 10,
                      lineHeight: 1.2,
                      fontSize: `${Math.max(7, Math.round((tableEl.fontSize || 8.5) * Math.min(1, scaleX + 0.04) * 10) / 10)}pt`,
                      fontFamily: fontFamilyOverride || tableEl.fontFamily || '"Microsoft YaHei", "PingFang SC", sans-serif',
                      ...(boldOverride ? { fontWeight: 700 } : {}),
                    }}
                  >
                    <CspStyled as="table" cssStyle={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                      <thead>
                        <CspStyled as="tr" cssStyle={{ height: `${rowHeights.header}mm` }}>
                          {visibleCols.map((col) => (
                            <CspStyled as="th"
                              key={col.key}
                              cssStyle={{
                                width: `${col.renderWidthPct}%`,
                                border: cellBorder,
                                borderBottom: '1px solid #000',
                                padding: '0 0.8mm',
                                textAlign: col.align,
                                fontWeight: 600,
                              }}
                            >
                              {col.label}
                            </CspStyled>
                          ))}
                        </CspStyled>
                      </thead>
                      <tbody>
                        {sheet.items.map((row) => (
                          <CspStyled as="tr" key={row.lineNo} cssStyle={{ height: `${rowH}mm` }}>
                            {renderBodyCells(row, visibleCols, cellBorder, rowH, fixedRowHeight)}
                          </CspStyled>
                        ))}

                        {Array.from({ length: sheet.emptyPadCount }).map((_, padIdx) => (
                          <CspStyled as="tr" key={`pad_${padIdx}`} cssStyle={{ height: `${rowH}mm` }}>
                            {visibleCols.map((col) => (
                              <CspStyled as="td" key={col.key} cssStyle={{ border: cellBorder, padding: '0.4mm 0.8mm' }}>
                                &nbsp;
                              </CspStyled>
                            ))}
                          </CspStyled>
                        ))}

                        {(() => {
                          // v2.1.16：金额落在「金额」列下；勾选「打印合计和小计数量」时数量合计单独落在「数量」列下，标签合并左侧各列
                          const layout = summaryRowCells(visibleCols, Boolean(tableEl.showSubtotalQty));
                          const renderSummaryCells = (label: string, qtyText: string, amountText: string, labelSuffix: string) =>
                            layout.cells.map((cell, ci) => {
                              if (cell.kind === 'label') {
                                return (
                                  <CspStyled as="td" key={`l${ci}`} colSpan={cell.span}
                                    cssStyle={{ border: cellBorder, padding: '0 1.2mm', textAlign: 'left', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}
                                  >
                                    {label}{layout.qtyInLabel ? labelSuffix : ''}{layout.amountInLabel ? `  ${amountText}` : ''}
                                  </CspStyled>
                                );
                              }
                              if (cell.kind === 'qty' || cell.kind === 'amount') {
                                const align = visibleCols[layout.cells.slice(0, ci).reduce((sum, c) => sum + c.span, 0)]?.align || 'right';
                                return (
                                  <CspStyled as="td" key={`${cell.kind}${ci}`} data-summary-cell={cell.kind}
                                    cssStyle={{ border: cellBorder, padding: '0 0.8mm', textAlign: cell.kind === 'amount' ? 'right' : align, whiteSpace: 'nowrap' }}
                                  >
                                    {cell.kind === 'qty' ? qtyText : amountText}
                                  </CspStyled>
                                );
                              }
                              return <CspStyled as="td" key={`b${ci}`} colSpan={cell.span} cssStyle={{ border: cellBorder, padding: '0 0.8mm' }} />;
                            });
                          const pageQty = formatPrintQty(sheet.pageQtySubtotal);
                          const orderQty = formatPrintQty(totalOrderQty);
                          return (
                            <>
                              {tableEl.showPageSubtotal && (
                                <CspStyled as="tr" data-summary-row="subtotal" cssStyle={{ height: `${rowHeights.subtotal}mm`, fontWeight: 600 }}>
                                  {renderSummaryCells('本页小计', pageQty, `¥${fmtMoney(sheet.pageSubtotal)}`, `（数量：${pageQty}）`)}
                                </CspStyled>
                              )}

                              {showTotalRow && (
                                <CspStyled as="tr" data-summary-row="total" cssStyle={{ height: `${rowHeights.total}mm`, fontWeight: 700 }}>
                                  {renderSummaryCells(
                                    tableEl.showUpperTotal
                                      ? `合计（金额大写）：${pageVars.amount_upper || toChineseMoney(totalOrderAmount)}`
                                      : '合计',
                                    orderQty,
                                    `¥${pageVars.receivable_amount || fmtMoney(totalOrderAmount)}`,
                                    `（总数量：${orderQty}）`
                                  )}
                                </CspStyled>
                              )}
                            </>
                          );
                        })()}
                      </tbody>
                    </CspStyled>
                  </CspStyled>
                )}

                {sheet.footerElements.map((el) => renderElement(el, pageVars, dynamicFooterOffsets[el.id] ?? 0))}
              </CspStyled>
            );
          })}
        </CspStyled>
        {measureRowHeights && masterTableEl && (() => {
          // 隐藏测量表：与正式表格相同的列宽、字号与换行规则，用于测出每个商品行的实际高度（不在打印/导出内容中）
          const cols = ensureAllTableColumns(masterTableEl.columns).filter((c) => c.visible);
          const totalW = cols.reduce((sum, c) => sum + (c.widthMm || 15), 0) || 1;
          const measureCols = cols.map((c) => ({ ...c, renderWidthPct: ((c.widthMm || 15) / totalW) * 100 }));
          const rect = mapRect(masterTableEl);
          const border = masterTableEl.showAllBorders === false ? 'none' : '1px solid #000';
          const rowH = tableRowHeightsMm(masterTableEl).body;
          return (
            <CspStyled as="div"
              aria-hidden="true"
              data-print-measure="rows"
              cssStyle={{
                position: 'fixed',
                left: '-10000px',
                top: 0,
                opacity: 0,
                pointerEvents: 'none',
                width: `${rect.w}mm`,
                lineHeight: 1.2,
                fontSize: `${Math.max(7, Math.round((masterTableEl.fontSize || 8.5) * Math.min(1, scaleX + 0.04) * 10) / 10)}pt`,
                fontFamily: fontFamilyOverride || masterTableEl.fontFamily || '"Microsoft YaHei", "PingFang SC", sans-serif',
                      ...(boldOverride ? { fontWeight: 700 } : {}),
              }}
            >
              <CspStyled as="table" cssStyle={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                <colgroup>
                  {measureCols.map((c) => <CspStyled as="col" key={c.key} cssStyle={{ width: `${c.renderWidthPct}%` }} />)}
                </colgroup>
                <tbody ref={rowMeasureRef}>
                  {context.items.map((row, i) => (
                    <CspStyled as="tr" key={`${row.lineNo}_${i}`} cssStyle={{ height: `${rowH}mm` }}>
                      {renderBodyCells(row, measureCols, border, rowH, false)}
                    </CspStyled>
                  ))}
                </tbody>
              </CspStyled>
            </CspStyled>
          );
        })()}
      </>
    );
  }
);
