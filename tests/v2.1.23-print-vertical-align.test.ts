import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CspNonceProvider } from '../src/lib/csp-nonce';
import { PrintRenderer } from '../src/components/print/PrintRenderer';
import {
  type PrintElement,
  type PrintTemplateRecord,
  SAMPLE_PRINT_CONTEXT,
  createHalfPaperSalesLayout,
  currentPrintTemplateLayoutError,
  DEFAULT_TABLE_COLUMNS,
  cssFlexJustify,
  cssObjectPosition,
  elementVAlign,
  ensureAllTableColumns,
  isTableRowHeightFixed,
  supportsContentVAlign,
  tableRowHeightsMm,
  tableRowVAlign,
} from '../src/lib/print-template';
import { buildNativePrintLayout, nativeTextBlockTopMm, type NativeTextOp, type NativeImageOp } from '../src/lib/print-native-layout';
import { SAFE_CSP_CSS_PROPERTIES } from '../src/lib/csp-style-sheet';

const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { validateNativeLayout } = require('../desktop/native-print.js') as { validateNativeLayout: (l: unknown) => { pages: Array<{ ops: Array<Record<string, unknown>> }> } };

function template(patch: (els: PrintElement[]) => PrintElement[]): PrintTemplateRecord {
  const layout = createHalfPaperSalesLayout();
  return {
    id: 't', name: 't', docType: 'SALES_ORDER', isDefault: true, paperType: 'HALF', widthMm: 241, heightMm: 139.7,
    marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5, repeatHeader: true, repeatFooter: true, footerHeightMm: 8,
    layoutJson: { ...layout, elements: patch(layout.elements.map((e) => ({ ...e }))) },
  } as PrintTemplateRecord;
}

/** SSR 渲染 PrintRenderer（编辑器预览 / 打印窗口 / 网页打印 / 服务器 PDF 都用它），返回 html 与 class→声明 映射 */
function render(tpl: PrintTemplateRecord) {
  const html = renderToStaticMarkup(
    React.createElement(CspNonceProvider, { nonce: 'abcdefghijklmnopqrstuv' } as React.ComponentProps<typeof CspNonceProvider>, React.createElement(PrintRenderer, { template: tpl, context: SAMPLE_PRINT_CONTEXT, mode: 'hardware_print' })),
  );
  const css = new Map<string, string>();
  for (const m of html.matchAll(/\.(jh-csp-[0-9a-f]+)\{([^}]*)\}/g)) css.set(m[1], m[2]);
  const styleOf = (fragment: string) => {
    const cls = fragment.match(/jh-csp-[0-9a-f]+/g) || [];
    return cls.map((c) => css.get(c) || '').join(';');
  };
  return { html, styleOf };
}

const withRemark = (vAlign?: PrintElement['vAlign']) => template((els) => els.map((e) => (e.id === 'el_remark' ? { ...e, h: 12, vAlign } : e)));
const withTable = (patch: Partial<PrintElement>) => template((els) => els.map((e) => (e.type === 'table' ? { ...e, ...patch } : e)));

test('当前模板不再补齐旧表格字段或标准列，缺少行高时拒绝，customAttrs 仍按当前行为追加', () => {
  const legacy: PrintElement = { id: 'legacy', type: 'table', x: 0, y: 0, w: 100, h: 50, fixedRowsEnabled: true, rowHeightMm: 6, columns: [
    { key: 'amount', label: '金额', widthMm: 20, visible: true, align: 'right' },
  ] };
  assert.equal(isTableRowHeightFixed(legacy), false, '不再从旧 fixedRowsEnabled 推断固定行高');
  assert.throws(() => tableRowHeightsMm(legacy), /缺少有效的 headerRowHeightMm 行高/);
  assert.deepEqual(ensureAllTableColumns(legacy.columns), legacy.columns);
  assert.deepEqual(ensureAllTableColumns(), DEFAULT_TABLE_COLUMNS, '缺失或空列配置沿用当前默认列');
  assert.deepEqual(ensureAllTableColumns(legacy.columns, [{ id: 'lot', name: '批次' }]).at(-1), {
    key: 'custom_lot', label: '批次', widthMm: 20, visible: false, align: 'left',
  });
});

test('print template write validation requires current table row heights and preserves explicit empty-column behavior', () => {
  const layout = createHalfPaperSalesLayout();
  assert.equal(currentPrintTemplateLayoutError(layout), null);
  const table = layout.elements.find((element) => element.type === 'table')!;
  const { headerRowHeightMm: _header, ...missingHeaderHeight } = table;
  assert.match(currentPrintTemplateLayoutError({ ...layout, elements: layout.elements.map((element) => element.id === table.id ? missingHeaderHeight : element) }) || '', /缺少有效的 headerRowHeightMm 行高/);
  assert.match(currentPrintTemplateLayoutError({ elements: [{ id: 'bad', type: 'table', x: 0, y: 0, w: 10, h: 10 }] }) || '', /缺少有效的 headerRowHeightMm 行高/);
  assert.equal(currentPrintTemplateLayoutError({ elements: [{ id: 'bad', type: 'table', x: 0, y: 0, w: 10, h: 10, rowHeightMm: 6, headerRowHeightMm: 6, subtotalRowHeightMm: 6, totalRowHeightMm: 6, columns: [] }] }), null);
  assert.match(read('src/app/api/print-templates/route.ts'), /currentPrintTemplateLayoutError\(item\.layoutJson\)/);
  assert.match(read('src/app/api/print-templates/route.ts'), /currentPrintTemplateLayoutError\(d\.layoutJson\)/);
  assert.match(read('src/app/api/print-templates/[id]/route.ts'), /currentPrintTemplateLayoutError\(tpl\.layoutJson\)/);
  assert.match(read('src/app/api/print-templates/[id]/route.ts'), /currentPrintTemplateLayoutError\(body\.layoutJson\)/);
  assert.match(read('src/app/api/print-templates/import/route.ts'), /currentPrintTemplateLayoutError\(parsed\.data\.layoutJson\)/);
});

test('backward compatible defaults: text top, image middle, table cells middle', () => {
  assert.equal(elementVAlign({ type: 'text' }), 'top');
  assert.equal(elementVAlign({ type: 'image' }), 'middle');
  assert.equal(elementVAlign({ type: 'text', vAlign: 'bottom' }), 'bottom');
  assert.equal(elementVAlign({ type: 'text', vAlign: 'weird' as never }), 'top');
  for (const k of ['header', 'body', 'subtotal', 'total'] as const) assert.equal(tableRowVAlign({}, k), 'middle');
  assert.equal(tableRowVAlign({ totalVAlign: 'bottom' }, 'total'), 'bottom');
  assert.equal(tableRowVAlign({ totalVAlign: 'bottom' }, 'header'), 'middle');
  assert.ok(supportsContentVAlign('text') && supportsContentVAlign('image') && supportsContentVAlign('table'));
  assert.ok(!supportsContentVAlign('rect') && !supportsContentVAlign('line_h'));
  assert.equal(cssFlexJustify('bottom'), 'flex-end');
  assert.equal(cssObjectPosition('top'), '50% 0%');
});

test('HTML renderer: text element vertical align moves the text inside the box, not the box', () => {
  const top = render(withRemark(undefined));
  const topDiv = top.html.match(/<div data-valign="top" class="[^"]+">备注：/)![0];
  assert.doesNotMatch(top.styleOf(topDiv), /display:flex/, '默认上对齐保持旧版块级排版');
  for (const [v, justify] of [['middle', 'center'], ['bottom', 'flex-end']] as const) {
    const r = render(withRemark(v));
    const div = r.html.match(new RegExp(`<div data-valign="${v}" class="[^"]+"><div>备注：`))![0];
    const style = r.styleOf(div);
    assert.match(style, /display:flex/);
    assert.match(style, /flex-direction:column/);
    assert.match(style, new RegExp(`justify-content:${justify}`));
    // 框的位置与尺寸不变
    const topStyle = top.styleOf(topDiv);
    for (const prop of ['top', 'left', 'width', 'height']) {
      assert.equal(style.match(new RegExp(`(?:^|;)${prop}:([^;!]+)`))?.[1], topStyle.match(new RegExp(`(?:^|;)${prop}:([^;!]+)`))?.[1], prop);
    }
  }
});

test('HTML renderer: table header / body / subtotal / total cells use their own vertical-align', () => {
  const def = render(withTable({}));
  const th = def.html.match(/<th class="[^"]+">序号/)![0];
  assert.match(def.styleOf(th), /vertical-align:middle/);
  const r = render(withTable({ headerVAlign: 'top', bodyVAlign: 'bottom', subtotalVAlign: 'top', totalVAlign: 'bottom', showPageSubtotal: true, showTotalRow: true }));
  assert.match(r.styleOf(r.html.match(/<th class="[^"]+">序号/)![0]), /vertical-align:top/);
  const tbody = r.html.slice(r.html.indexOf('<tbody>'));
  const firstBodyTd = tbody.match(/<td class="[^"]+">/)![0];
  assert.match(r.styleOf(firstBodyTd), /vertical-align:bottom/);
  const subtotalRow = r.html.match(/<tr data-summary-row="subtotal"[^>]*>(<td[^>]*>)/)!;
  assert.match(r.styleOf(subtotalRow[1]), /vertical-align:top/);
  const totalRow = r.html.match(/<tr data-summary-row="total"[^>]*>(<td[^>]*>)/)!;
  assert.match(r.styleOf(totalRow[1]), /vertical-align:bottom/);
});

test('HTML print / server PDF snapshot keeps the vertical-align declarations (CSS allowlist)', () => {
  for (const prop of ['vertical-align', 'display', 'flex-direction', 'justify-content', 'object-position']) {
    assert.ok(SAFE_CSP_CSS_PROPERTIES.includes(prop), prop);
  }
  const printLayout = read('src/lib/print-layout.ts');
  assert.doesNotMatch(printLayout, /vertical-align|justify-content/, '打印覆盖样式不得重置垂直对齐');
});

test('image element: object-position follows vAlign (editor canvas + renderer + native)', () => {
  const renderer = read('src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /objectPosition: cssObjectPosition\(elementVAlign\(el\)\)/);
  const editor = read('src/components/print/PrintTemplateEditor.tsx');
  assert.equal((editor.match(/objectPosition: cssObjectPosition\(elementVAlign\(el\)\)/g) || []).length, 3);
  const tpl = template((els) => [...els, { id: 'img1', type: 'image', x: 150, y: 90, w: 30, h: 20, imageUrl: 'data:image/png;base64,AAAA', vAlign: 'bottom' }]);
  const img = buildNativePrintLayout(tpl, SAMPLE_PRINT_CONTEXT).pages[0].ops.find((o) => o.k === 'image') as NativeImageOp;
  assert.equal(img.valign, 'bottom');
  const tplMid = template((els) => [...els, { id: 'img1', type: 'image', x: 150, y: 90, w: 30, h: 20, imageUrl: 'data:image/png;base64,AAAA' }]);
  const imgMid = buildNativePrintLayout(tplMid, SAMPLE_PRINT_CONTEXT).pages[0].ops.find((o) => o.k === 'image') as NativeImageOp;
  assert.equal(imgMid.valign, undefined, '缺省居中不写字段，旧客户端兼容');
});

test('native GDI layout: text valign + y offset computed from text block height', () => {
  const layout = buildNativePrintLayout(withRemark('bottom'), SAMPLE_PRINT_CONTEXT);
  const op = layout.pages[0].ops.find((o) => o.k === 'text' && o.text.startsWith('备注：')) as NativeTextOp;
  assert.equal(op.valign, 'bottom');
  const lineMm = (op.sizePt * op.lineHeight * 25.4) / 72;
  assert.ok(Math.abs(nativeTextBlockTopMm(op, 1) - (op.y + op.h - lineMm)) < 1e-9, '下对齐：文字块底边贴框底');
  assert.ok(Math.abs(nativeTextBlockTopMm({ ...op, valign: 'middle' }, 2) - (op.y + (op.h - 2 * lineMm) / 2)) < 1e-9);
  assert.equal(nativeTextBlockTopMm({ ...op, valign: 'top' }, 3), op.y);
  const def = buildNativePrintLayout(withRemark(undefined), SAMPLE_PRINT_CONTEXT).pages[0].ops.find((o) => o.k === 'text' && o.text.startsWith('备注：')) as NativeTextOp;
  assert.equal(def.valign, 'top');
  assert.equal(def.y, op.y, '框位置不变');
});

test('native GDI layout: table rows carry their own valign; non-fixed body rows add 0.4mm padY for top/bottom', () => {
  const tpl = withTable({ headerVAlign: 'top', bodyVAlign: 'bottom', subtotalVAlign: 'middle', totalVAlign: 'top', fixedRowHeight: false, fixedRowsEnabled: false, showPageSubtotal: true, showTotalRow: true });
  const ops = buildNativePrintLayout(tpl, SAMPLE_PRINT_CONTEXT).pages[0].ops.filter((o): o is NativeTextOp => o.k === 'text');
  assert.equal(ops.find((o) => o.text === '商品名称')?.valign, 'top');
  const body = ops.find((o) => o.text === SAMPLE_PRINT_CONTEXT.items[0].productName)!;
  assert.equal(body.valign, 'bottom');
  assert.equal(body.padY, 0.4);
  assert.equal(ops.find((o) => o.text.startsWith('本页小计'))?.valign, 'middle');
  assert.equal(ops.find((o) => o.text.startsWith('合计'))?.valign, 'top');
  const def = buildNativePrintLayout(withTable({}), SAMPLE_PRINT_CONTEXT).pages[0].ops.filter((o): o is NativeTextOp => o.k === 'text');
  assert.ok(def.filter((o) => ['商品名称', SAMPLE_PRINT_CONTEXT.items[0].productName].includes(o.text)).every((o) => o.valign === 'middle' && o.padY === undefined));
});

test('Windows client validator accepts top/middle/bottom + padY, image valign; rejects unknown values', () => {
  const base = { version: 1, widthMm: 241, heightMm: 139.7 };
  const text = { k: 'text', x: 1, y: 1, w: 50, h: 10, text: '测试', font: 'SimSun', sizePt: 9, bold: false, underline: false, align: 'left', wrap: true, lineHeight: 1.3, padX: 0 };
  const ok = validateNativeLayout({ ...base, pages: [{ ops: [{ ...text, valign: 'bottom', padY: 0.4 }, { k: 'image', x: 1, y: 1, w: 5, h: 5, src: 'data:image/png;base64,AAAA', valign: 'top' }] }] });
  assert.equal(ok.pages[0].ops[0].valign, 'bottom');
  assert.equal(ok.pages[0].ops[0].padY, 0.4);
  assert.equal(ok.pages[0].ops[1].valign, 'top');
  const legacy = validateNativeLayout({ ...base, pages: [{ ops: [{ ...text, valign: 'top' }, { k: 'image', x: 1, y: 1, w: 5, h: 5, src: 'data:image/png;base64,AAAA' }] }] });
  assert.equal(legacy.pages[0].ops[0].padY, 0);
  assert.equal(legacy.pages[0].ops[1].valign, 'middle');
  assert.throws(() => validateNativeLayout({ ...base, pages: [{ ops: [{ ...text, valign: 'baseline' }] }] }));
});

test('JhGdiPrint.cs computes the y offset from the text block height for top / middle / bottom, and positions images', () => {
  const cs = read('desktop/native/JhGdiPrint.cs');
  assert.match(cs, /padY = Num\(op, "padY", 0\)/);
  assert.match(cs, /valign == "bottom" \? clip\.bottom - padYpx - blockH/);
  assert.match(cs, /valign == "middle" \? clip\.top \+ \(clip\.bottom - clip\.top - blockH\) \/ 2/);
  assert.match(cs, /int dy = valign == "top" \? 0 : valign == "bottom" \? bh - dh : \(bh - dh\) \/ 2;/);
  assert.doesNotMatch(cs, /\$"/, 'C# 5（PowerShell 5.1 Add-Type）不支持字符串插值');
});

test('editor: three content vertical-align toolbar buttons + per-row table settings, persisted in template JSON', () => {
  const editor = read('src/components/print/PrintTemplateEditor.tsx');
  for (const v of ['top', 'middle', 'bottom']) assert.match(editor, new RegExp(`\\['${v}', (ArrowUpToLine|FoldVertical|ArrowDownToLine), '内容`));
  assert.match(editor, /data-content-valign=\{v\}/);
  assert.match(editor, /const applyContentVAlign = useCallback/);
  assert.match(editor, /headerVAlign: vAlign, bodyVAlign: vAlign, subtotalVAlign: vAlign, totalVAlign: vAlign/);
  assert.match(editor, /return \{ \.\.\.el, vAlign \};/);
  assert.match(editor, /data-row-valign/);
  assert.match(editor, /元素顶对齐（移动元素框/, '原有排列按钮说明改为「移动元素框」以区分');
  // 编辑器画布同样按垂直对齐显示
  assert.match(editor, /justifyContent: cssFlexJustify\(elementVAlign\(el\)\)/);
  assert.match(editor, /verticalAlign: tableRowVAlign\(el, 'header'\)/);
  assert.match(editor, /verticalAlign: tableRowVAlign\(el, 'body'\)/);
  // 模板 JSON 字段
  const types = read('src/lib/print-template.ts');
  assert.match(types, /vAlign\?: PrintVAlign;/);
  for (const k of ['headerVAlign', 'bodyVAlign', 'subtotalVAlign', 'totalVAlign']) assert.match(types, new RegExp(`${k}\\?: PrintVAlign;`));
});
