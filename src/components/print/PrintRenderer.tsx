'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { sumDecimal4 } from '@/lib/money';


import React, { forwardRef, memo, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import {
  PrintElement,
  PrintRenderContext,
  type TableColumnConfig,
  PrintTemplateRecord,
  ensureAllTableColumns,
  computeDynamicFooterLayout,
  cssFlexJustify,
  cssObjectPosition,
  elementVAlign,
  formatPrintQty,
  type PrintVAlign,
  tableRowVAlign,
  isTableRowHeightFixed,
  isTableRowsFixed,
  paginatePrintTemplate,
  resolveVariables,
  summaryRowCells,
  tableRowHeightsMm,
  tableShowsTotalRow,
} from '@/lib/print-template';
import { fmtMoney, toChineseMoney } from '@/lib/types';
import { MASKED_MONEY_TEXT, computePrintPlacement, printCellText, printMoneyText, scaledPrintFontPt, sumKnownAmounts } from '@/lib/print-geometry';
import { resolveTemplateFontFamily, type PrintStrokeKey } from '@/lib/print-layout';

type RenderCol = TableColumnConfig & { renderWidthPct: number };
type RenderRow = PrintRenderContext['items'][number];

/** 商品行单元格样式：固定行高时不换行（超出省略），不固定行高时自动换行撑高 */
function bodyCellStyle(cellBorder: string, align: TableColumnConfig['align'], fixedRowHeight: boolean, vAlign: PrintVAlign = 'middle'): React.CSSProperties {
  return fixedRowHeight
    ? { border: cellBorder, padding: '0 0.8mm', textAlign: align, verticalAlign: vAlign, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    : { border: cellBorder, padding: '0.4mm 0.8mm', textAlign: align, verticalAlign: vAlign, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-all' };
}

function renderBodyCells(row: RenderRow, visibleCols: RenderCol[], cellBorder: string, rowH: number, fixedRowHeight: boolean, vAlign: PrintVAlign = 'middle', includeImages = true) {
  return visibleCols.map((col) => {
    if (col.key === 'image') {
      return (
        <CspStyled as="td"
          key={col.key}
          cssStyle={{
            border: cellBorder,
            padding: '0.3mm',
            textAlign: 'center',
            verticalAlign: vAlign,
          }}
        >
          {row.imageUrl && includeImages ? (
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
                verticalAlign: vAlign,
              }}
            />
          ) : null}
        </CspStyled>
      );
    }

    const val = printCellText(row, col.key);

    return (
      <CspStyled as="td"
        key={col.key}
        cssStyle={bodyCellStyle(cellBorder, col.align, fixedRowHeight, vAlign)}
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
  /** v2.1.21：笔画补强（写到 #erp-print-area[data-print-stroke]，由打印文档里的 PRINT_STROKE_CSS 生效） */
  strokeKey?: PrintStrokeKey | null;
}

export const PrintRenderer = memo(forwardRef<HTMLDivElement, PrintRendererProps>(
  function PrintRenderer({ template: rawTemplate, context, showTractorHoles = false, scale = 1, mode = 'print', fontFamilyOverride = null, boldOverride = false, strokeKey = null }, ref) {
    // 使用模板当前保存的纸型尺寸与完整表格字段，不在渲染时迁移旧持久化格式。
    const template = rawTemplate;
    const rawTableEl = (template.layoutJson?.elements || []).find((e) => e.type === 'table') || null;
    const masterTableEl = rawTableEl;
    // 不固定行高：文字可换行撑高，先在隐藏测量表里量出每行实际高度，再按实测高度分页
    const measureRowHeights = Boolean(masterTableEl && !isTableRowHeightFixed(masterTableEl) && context.items.length > 0);
    const measureTableHeights = Boolean(masterTableEl && !isTableRowsFixed(masterTableEl));
    const rowMeasureRef = useRef<HTMLTableSectionElement | null>(null);
    const [measuredRowHeightsMm, setMeasuredRowHeightsMm] = useState<number[] | null>(null);
    const [rowMeasurementReady, setRowMeasurementReady] = useState(!measureRowHeights);
    const sheets = useMemo(
      () => paginatePrintTemplate(template, context.items, {
        measuredRowHeightsMm: measureRowHeights ? measuredRowHeightsMm || undefined : undefined,
      }),
      [template, context.items, measureRowHeights, measuredRowHeightsMm]
    );
    const sheetsSignature = sheets.map((sheet) => sheet.pageNo).join(',');
    // v2.1.93：任何一行金额被权限剔除时合计未知（NaN），下面统一渲染 `***`
    const totalOrderAmount = sumKnownAmounts(context.items.map((item) => item.amount));
    // v2.1.93：明细金额被权限剔除（NaN）时，小计/合计不能印成 ¥0.00，统一给 ***
    const maskedSum = (value: number) => (Number.isFinite(value) ? `¥${fmtMoney(value)}` : MASKED_MONEY_TEXT);
    // v2.1.94：脱敏文本不能前置 ¥（旧代码在 `receivable_amount` 为空、合计又是 NaN 时印成 `¥***`）
    const yuanText = (text: string) => (text === MASKED_MONEY_TEXT ? MASKED_MONEY_TEXT : `¥${text}`);
    const totalOrderQty = sumDecimal4(context.items.map((i) => i.qty));
    const tableMeasureRefs = useRef<Map<number, HTMLDivElement>>(new Map());
    const [measuredTableHeights, setMeasuredTableHeights] = useState<Record<number, number>>({});
    // CspStyled 把样式 class 在 passive effect 中注册，且样式表稍后经 microtask 更新；
    // 故布局 effect 会读到无样式的默认行高。待样式/字体/图片布局稳定后再测，并在尺寸变化时重测。
    useEffect(() => {
      if (!measureRowHeights && !measureTableHeights) {
        setRowMeasurementReady(true);
        return;
      }
      setRowMeasurementReady(false);
      let cancelled = false;
      let frame = 0;
      let queued = false;
      const schedule = () => {
        if (queued || cancelled) return;
        queued = true;
        setRowMeasurementReady(false);
        frame = window.requestAnimationFrame(() => {
          queued = false;
          if (cancelled) return;
          const body = rowMeasureRef.current;
          if (measureRowHeights && body) {
            const table = body.parentElement as HTMLElement | null;
            const box = table?.getBoundingClientRect();
            const ratio = table && box && table.offsetWidth > 0 && box.width > 0 ? box.width / table.offsetWidth : 1;
            const next = Array.from(body.rows).map((row) => Math.round((row.getBoundingClientRect().height / ratio) * 25.4 / 96 * 1000) / 1000);
            setMeasuredRowHeightsMm((previous) => previous && previous.length === next.length && previous.every((v, i) => Math.abs(v - next[i]) < 0.01) ? previous : next);
          }
          if (measureTableHeights) {
            const next: Record<number, number> = {};
            const pageNos = sheetsSignature ? sheetsSignature.split(',').map(Number) : [];
            for (const pageNo of pageNos) {
              const node = tableMeasureRefs.current.get(pageNo);
              if (node && node.offsetHeight > 0) next[pageNo] = Math.round((node.offsetHeight * 25.4 / 96) * 100) / 100;
            }
            setMeasuredTableHeights((previous) => {
              const keys = Object.keys(next);
              return keys.length === Object.keys(previous).length && keys.every((key) => Math.abs((previous[Number(key)] || 0) - next[Number(key)]) < 0.01) ? previous : next;
            });
          }
          setRowMeasurementReady(true);
        });
      };
      const fontsReady = typeof document !== 'undefined' && document.fonts?.ready ? document.fonts.ready : Promise.resolve();
      void fontsReady.then(() => {
        if (cancelled) return;
        // CSP 注册发生在 passive effects，先让队列及一次浏览器样式/布局提交完成。
        schedule();
      });
      const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
      if (rowMeasureRef.current) observer?.observe(rowMeasureRef.current);
      for (const node of tableMeasureRefs.current.values()) observer?.observe(node);
      const root = tableMeasureRefs.current.values().next().value?.closest('#erp-print-area') as HTMLElement | undefined;
      root?.querySelectorAll('img').forEach((image) => {
        if (!image.complete) image.addEventListener('load', schedule, { once: true });
      });
      // font ready 后一定做首次测量；后续图片加载/尺寸变化由事件及 ResizeObserver 触发。
      return () => {
        cancelled = true;
        if (frame) window.cancelAnimationFrame(frame);
        observer?.disconnect();
        root?.querySelectorAll('img').forEach((image) => image.removeEventListener('load', schedule));
      };
    }, [measureRowHeights, measureTableHeights, context.items, rawTemplate, sheetsSignature, template.widthMm, template.heightMm, scale, fontFamilyOverride, boldOverride]);

    // =========================================================================
    // 真正生效的页边距坐标映射引擎：
    // 将画布上所有元素的整体外包框 [designMinX, designMaxX] 严格映射到用户设定的
    // 可打印区域 [marginLeft, widthMm - marginRight] 内，并按 marginTop 同步偏移 Y。
    // 这样在 80 列针式打印机（如映美 630K，物理最大可打宽 ~203mm）上调大右边距/调小左边距时，
    // 整张单据会整体左移并按比例收窄进可打印区，彻底杜绝右侧“单据编号/备注/签收人”被切！
    // =========================================================================
    // 页边距坐标映射（与 Windows 原生 GDI 打印共用，见 src/lib/print-geometry.ts）
    const isImageMode = mode === 'image';
    const { scaleX, mapRect } = computePrintPlacement(template, mode);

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
            cssStyle={{ ...baseStyle, objectFit: 'contain', objectPosition: cssObjectPosition(elementVAlign(el)), opacity: 1 }}
          />
        );
      }
      if (el.type === 'text') {
        const text = resolveVariables(el.text || '', vars);
        const scaledFontPt = scaledPrintFontPt(el.fontSize, 9, scaleX);
        // v2.1.23：框内垂直对齐。上对齐保持旧版块级排版；垂直居中 / 下对齐用纵向 flex（框不动，只移动文字）
        const vAlign = elementVAlign(el);
        return (
          <CspStyled as="div"
            key={el.id}
            data-valign={vAlign}
            cssStyle={{
              ...(vAlign === 'top' ? {} : { display: 'flex', flexDirection: 'column', justifyContent: cssFlexJustify(vAlign) }),
              ...baseStyle,
              fontSize: `${scaledFontPt}pt`,
              fontFamily: fontFamilyOverride || resolveTemplateFontFamily(el.fontFamily) || '"Microsoft YaHei", "PingFang SC", sans-serif',
              fontWeight: el.bold || boldOverride ? 700 : 400,
              textDecoration: el.underline ? 'underline' : 'none',
              textAlign: el.align || 'left',
              color: el.color || '#000000',
              lineHeight: 1.3,
              whiteSpace: 'pre-wrap',
              overflow: 'hidden',
            }}
          >
            {vAlign === 'top' ? text : <div>{text}</div>}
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
          data-print-measurement-ready={rowMeasurementReady ? 'true' : 'false'}
          data-print-stroke={strokeKey && strokeKey !== 'off' ? strokeKey : undefined}
          className={`inline-flex flex-col ${isImageMode ? 'gap-1.5 bg-slate-200' : 'gap-4 bg-white'}`}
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
                      fontSize: `${scaledPrintFontPt(tableEl.fontSize, 8.5, scaleX)}pt`,
                      fontFamily: fontFamilyOverride || resolveTemplateFontFamily(tableEl.fontFamily) || '"Microsoft YaHei", "PingFang SC", sans-serif',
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
                                verticalAlign: tableRowVAlign(tableEl, 'header'),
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
                            {renderBodyCells(row, visibleCols, cellBorder, rowH, fixedRowHeight, tableRowVAlign(tableEl, 'body'))}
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
                          const renderSummaryCells = (label: string, qtyText: string, amountText: string, labelSuffix: string, vAlign: PrintVAlign) =>
                            layout.cells.map((cell, ci) => {
                              if (cell.kind === 'label') {
                                return (
                                  <CspStyled as="td" key={`l${ci}`} colSpan={cell.span}
                                    cssStyle={{ border: cellBorder, padding: '0 1.2mm', textAlign: 'left', verticalAlign: vAlign, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}
                                  >
                                    {label}{layout.qtyInLabel ? labelSuffix : ''}{layout.amountInLabel ? `  ${amountText}` : ''}
                                  </CspStyled>
                                );
                              }
                              if (cell.kind === 'qty' || cell.kind === 'amount') {
                                const align = visibleCols[layout.cells.slice(0, ci).reduce((sum, c) => sum + c.span, 0)]?.align || 'right';
                                return (
                                  <CspStyled as="td" key={`${cell.kind}${ci}`} data-summary-cell={cell.kind}
                                    cssStyle={{ border: cellBorder, padding: '0 0.8mm', textAlign: cell.kind === 'amount' ? 'right' : align, verticalAlign: vAlign, whiteSpace: 'nowrap' }}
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
                                  {renderSummaryCells('本页小计', pageQty, maskedSum(sheet.pageSubtotal), `（数量：${pageQty}）`, tableRowVAlign(tableEl, 'subtotal'))}
                                </CspStyled>
                              )}

                              {showTotalRow && (
                                <CspStyled as="tr" data-summary-row="total" cssStyle={{ height: `${rowHeights.total}mm`, fontWeight: 700 }}>
                                  {renderSummaryCells(
                                    tableEl.showUpperTotal
                                      ? `合计（金额大写）：${pageVars.amount_upper || (Number.isFinite(totalOrderAmount) ? toChineseMoney(totalOrderAmount) : MASKED_MONEY_TEXT)}`
                                      : '合计',
                                    orderQty,
                                    yuanText(pageVars.receivable_amount || printMoneyText(totalOrderAmount)),
                                    `（总数量：${orderQty}）`,
                                    tableRowVAlign(tableEl, 'total')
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
                fontSize: `${scaledPrintFontPt(masterTableEl.fontSize, 8.5, scaleX)}pt`,
                fontFamily: fontFamilyOverride || resolveTemplateFontFamily(masterTableEl.fontFamily) || '"Microsoft YaHei", "PingFang SC", sans-serif',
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
                      {/* 行高受商品图单元格的下限约束；常规行高下测量文本即可，避免隐藏表重复解码图片。极矮自定义行仍保留图片以保证测量一致。 */}
                      {renderBodyCells(row, measureCols, border, rowH, false, 'middle', rowH < 5)}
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
));
