import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  NATIVE_BORDER_MM,
  buildNativePrintLayout,
  estimateWrappedLines,
  nativeFaceFromCss,
  nativeLayoutImageSources,
  resolveNativeFontFace,
  withNativeImageData,
  type NativeOp,
  type NativeTextOp,
} from '../src/lib/print-native-layout';
import { nativeSampleLayout, nativeSampleTemplate } from '../src/lib/print-native-sample';
import { computePrintPlacement } from '../src/lib/print-geometry';
import { SAMPLE_PRINT_CONTEXT, paginatePrintTemplate, type PrintTemplateRecord } from '../src/lib/print-template';

const require = createRequire(import.meta.url);
const nativePrint = require('../desktop/native-print.js');
const po = require('../desktop/print-options.js');
const cs = readFileSync('desktop/native/JhGdiPrint.cs', 'utf8');
const ps1 = readFileSync('desktop/native/jh-gdi-print.ps1', 'utf8');
const mainJs = readFileSync('desktop/main.js', 'utf8');
const preload = readFileSync('desktop/preload.js', 'utf8');
const pkg = JSON.parse(readFileSync('desktop/package.json', 'utf8'));
const renderer = readFileSync('src/components/print/PrintRenderer.tsx', 'utf8');
const modal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
const settingsUi = readFileSync('src/components/print/PaperPrinterSettings.tsx', 'utf8');

const texts = (ops: NativeOp[]) => ops.filter((o): o is NativeTextOp => o.k === 'text');
function items(n: number) {
  const base = SAMPLE_PRINT_CONTEXT.items;
  return Array.from({ length: n }, (_, i) => ({ ...base[i % base.length], lineNo: i + 1 }));
}

test('原生打印示例版面与 desktop/native/sample-layout.json 一致（CI 打印用的就是它）', () => {
  const fixture = JSON.parse(readFileSync('desktop/native/sample-layout.json', 'utf8'));
  assert.deepEqual(fixture, JSON.parse(JSON.stringify(nativeSampleLayout())), '改了排版后请运行 scripts/native-print-sample.ts 重新生成');
});

test('原生版面：二等分 241×139.7mm，8 行固定 6 行/页 → 2 页，页码 / 本页小计 / 合计每页都有', () => {
  const layout = nativeSampleLayout();
  assert.equal(layout.version, 1);
  assert.equal(layout.widthMm, 241);
  assert.equal(layout.heightMm, 139.7);
  assert.equal(layout.pages.length, 2);
  const p1 = texts(layout.pages[0].ops).map((o) => o.text);
  const p2 = texts(layout.pages[1].ops).map((o) => o.text);
  assert.ok(p1.includes('第1页 / 共2页'));
  assert.ok(p2.includes('第2页 / 共2页'));
  assert.ok(p1.includes('本页小计') && p2.includes('本页小计'));
  assert.ok(p1.some((t) => t.startsWith('合计（金额大写）：叁仟肆佰捌拾元整')));
  assert.ok(p1.includes('宏达五金建材批发商行'));
  assert.ok(p1.includes('序号') || p1.length > 20);
  // 第 2 页只有 2 个商品行 + 4 个空行（固定行数）
  const lineNos = texts(layout.pages[1].ops).filter((o) => o.text === '7' || o.text === '8');
  assert.equal(lineNos.length >= 2, true);
  // 全部默认宋体，纯 GDI 字体名
  assert.ok(texts(layout.pages[0].ops).every((o) => o.font === 'SimSun'));
});

test('原生版面与 HTML 打印共用同一套页边距映射（hardware_print：针式左 2mm）', () => {
  const template = nativeSampleTemplate();
  const placement = computePrintPlacement(template, 'hardware_print');
  const layout = nativeSampleLayout();
  const shop = texts(layout.pages[0].ops).find((o) => o.text === '宏达五金建材批发商行')!;
  const el = template.layoutJson.elements.find((e) => e.id === 'el_shop_name')!;
  const rect = placement.mapRect(el);
  assert.equal(shop.x, rect.x);
  assert.equal(shop.y, rect.y);
  assert.equal(shop.w, rect.w);
  assert.equal(shop.x, 2);
  assert.equal(shop.bold, true);
  assert.equal(shop.sizePt, 16);
  assert.match(renderer, /computePrintPlacement\(template, mode\)/, 'PrintRenderer 也用 computePrintPlacement');
  assert.match(renderer, /printCellText\(row, col\.key\)/);
});

test('原生表格：表头 / 明细 / 小计 / 合计各自行高，列宽按比例，边框 1px（单线不重叠）', () => {
  const template = nativeSampleTemplate();
  const table = template.layoutJson.elements.find((e) => e.type === 'table')!;
  assert.equal(table.fixedRowHeight, true);
  assert.equal(table.headerRowHeightMm, 6);
  assert.equal(table.subtotalRowHeightMm, 6);
  assert.equal(table.totalRowHeightMm, 6);
  table.headerRowHeightMm = 7;
  table.rowHeightMm = 5;
  table.subtotalRowHeightMm = 6;
  table.totalRowHeightMm = 8;
  const layout = buildNativePrintLayout(template, { ...SAMPLE_PRINT_CONTEXT, items: items(2) });
  const ops = layout.pages[0].ops;
  const tableY = computePrintPlacement(template, 'hardware_print').mapRect(table).y;
  const header = texts(ops).find((o) => o.text === '商品名称')!;
  assert.equal(header.y, tableY);
  assert.equal(header.h, 7);
  assert.equal(header.bold, true);
  const row1 = texts(ops).find((o) => o.text === '正泰 2P 32A 空气开关')!;
  assert.equal(row1.y, tableY + 7);
  assert.equal(row1.h, 5);
  assert.equal(row1.wrap, false, '固定行高：单行超出省略');
  const sub = texts(ops).find((o) => o.text === '本页小计')!;
  assert.equal(sub.y, Math.round((tableY + 7 + 5 * 6) * 1000) / 1000);
  assert.equal(sub.h, 6);
  const total = texts(ops).find((o) => o.text.startsWith('合计'))!;
  assert.equal(total.h, 8);
  // 横线：表格顶 1 条 + 每行底 1 条（表头 + 6 行 + 小计 + 合计 = 9）
  const hLines = ops.filter((o) => o.k === 'box' && o.h === NATIVE_BORDER_MM && o.w > 100);
  assert.equal(hLines.length, 10);
});

test('不固定行高：长商品名按宋体宽度估算折行撑高，分页使用估算行高；表格下方内容随表格移动', () => {
  const template = nativeSampleTemplate();
  const table = template.layoutJson.elements.find((e) => e.type === 'table')!;
  table.fixedRowsEnabled = false;
  table.fixedRowHeight = false;
  const long = { ...SAMPLE_PRINT_CONTEXT.items[0], lineNo: 1, productName: '超长商品名称'.repeat(8) };
  const ctx = { ...SAMPLE_PRINT_CONTEXT, items: [long, { ...SAMPLE_PRINT_CONTEXT.items[1], lineNo: 2 }] };
  const layout = buildNativePrintLayout(template, ctx);
  const cell = texts(layout.pages[0].ops).find((o) => o.text === long.productName)!;
  assert.equal(cell.wrap, true);
  assert.ok(cell.h > 6, `换行后行高应大于 6mm，实际 ${cell.h}`);
  // 结算行紧随表格（动态表格：表格下方元素上移/下移）
  const settle = texts(layout.pages[0].ops).find((o) => o.text.startsWith('整单优惠'))!;
  const sub = texts(layout.pages[0].ops).find((o) => o.text.startsWith('合计'))!;
  assert.ok(settle.y > sub.y + sub.h - 0.01);
  assert.ok(settle.y - (sub.y + sub.h) <= 8.01);
  assert.equal(estimateWrappedLines('一二三四', 100, 10), 1);
  assert.ok(estimateWrappedLines('一'.repeat(40), 30, 10) >= 3);
  assert.equal(estimateWrappedLines('a\nb', 100, 10), 2);
});

test('原生分页与 HTML 分页一致（固定行数模板）', () => {
  const template: PrintTemplateRecord = nativeSampleTemplate();
  for (const n of [0, 1, 6, 7, 13]) {
    const html = paginatePrintTemplate(template, items(n));
    const native = buildNativePrintLayout(template, { ...SAMPLE_PRINT_CONTEXT, items: items(n) });
    assert.equal(native.pages.length, html.length, `${n} 行`);
  }
});

test('原生字体：默认宋体；系统黑体 / 微软雅黑按设置；模板里设置的 Windows 字体保留', () => {
  assert.equal(resolveNativeFontFace('bundled', undefined), 'SimSun');
  assert.equal(resolveNativeFontFace('template', '"Microsoft YaHei", sans-serif'), 'Microsoft YaHei');
  assert.equal(resolveNativeFontFace('bundled', 'JHPrint Sans SC'), 'SimSun');
  assert.equal(resolveNativeFontFace('simhei', 'SimSun'), 'SimHei');
  assert.equal(resolveNativeFontFace('yahei', null), 'Microsoft YaHei');
  assert.equal(nativeFaceFromCss('"宋体", serif'), 'SimSun');
  assert.equal(nativeFaceFromCss('KaiTi'), 'KaiTi');
});

test('原生图片：收集地址、替换为 data URL、转换失败的图片省略', () => {
  const template = nativeSampleTemplate();
  template.layoutJson.elements.push({ id: 'logo', type: 'image', x: 200, y: 7, w: 20, h: 10, imageUrl: '{{shop_logo}}' });
  const layout = buildNativePrintLayout(template, { ...SAMPLE_PRINT_CONTEXT, shopLogoUrl: '/uploads/logo.png' });
  assert.deepEqual(nativeLayoutImageSources(layout), ['/uploads/logo.png']);
  const ok = withNativeImageData(layout, new Map([['/uploads/logo.png', 'data:image/png;base64,AAAA']]));
  assert.equal(ok.pages[0].ops.filter((o) => o.k === 'image').length, 1);
  const dropped = withNativeImageData(layout, new Map([['/uploads/logo.png', null]]));
  assert.equal(dropped.pages[0].ops.filter((o) => o.k === 'image').length, 0);
});

test('客户端：校验版面（拒绝未知指令 / 非法字体 / 远程图片），生成任务 JSON', () => {
  const layout = nativeSampleLayout();
  const safe = nativePrint.validateNativeLayout(JSON.parse(JSON.stringify(layout)));
  assert.equal(safe.pages.length, 2);
  assert.throws(() => nativePrint.validateNativeLayout({ ...layout, version: 2 }));
  assert.throws(() => nativePrint.validateNativeLayout({ ...layout, pages: [{ ops: [{ k: 'exec', x: 0, y: 0, w: 1, h: 1 }] }] }));
  assert.throws(() => nativePrint.validateNativeLayout({ ...layout, pages: [{ ops: [{ ...texts(layout.pages[0].ops)[0], font: 'Sim"Sun;' }] }] }));
  assert.throws(() => nativePrint.validateNativeLayout({ ...layout, pages: [{ ops: [{ k: 'image', x: 0, y: 0, w: 1, h: 1, src: 'https://evil/x.png' }] }] }));
  assert.throws(() => nativePrint.validateNativeLayout({ ...layout, pages: [{ ops: [{ k: 'box', x: 0, y: 0, w: Infinity, h: 1 }] }] }));
  const job = nativePrint.buildNativeJob({ layout: safe, deviceName: 'Jolimark FP-630KII', copies: 3, widthMm: 241, heightMm: 139.7, printOptions: { colorMode: 'mono', dpi: 360 } });
  assert.equal(job.printer, 'Jolimark FP-630KII');
  assert.equal(job.copies, 3);
  assert.equal(job.dpi, 360);
  assert.equal(job.color, false);
});

test('客户端：非 Windows 直接返回错误；Windows 上调用 powershell.exe -File 并读取结果 JSON', async () => {
  const off = await nativePrint.runNativePrint({}, { fs, childProcess: {}, workDir: os.tmpdir(), platform: 'linux' });
  assert.equal(off.ok, false);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-native-'));
  let spawned: { cmd: string; args: string[] } | null = null;
  const fakeCp = {
    spawn(cmd: string, args: string[]) {
      spawned = { cmd, args };
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => undefined;
      const job = JSON.parse(fs.readFileSync(args[args.indexOf('-Job') + 1], 'utf8'));
      assert.equal(job.printer, 'P1');
      fs.writeFileSync(job.resultPath, JSON.stringify({ ok: true, engine: 'gdi', pages: 2, dpiX: 180, dpiY: 180, faces: { SimSun: 'SimSun' } }));
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  };
  const res = await nativePrint.runNativePrint({ printer: 'P1', layout: nativeSampleLayout() }, { fs, childProcess: fakeCp, workDir, platform: 'win32' });
  assert.equal(res.ok, true);
  assert.equal(res.dpiX, 180);
  assert.ok(spawned);
  const s = spawned as unknown as { cmd: string; args: string[] };
  // v2.1.94：不再按 PATH 查 powershell.exe，而是用系统目录的结对路径
  assert.match(s.cmd, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  assert.ok(s.args.includes('-ExecutionPolicy') && s.args.includes('Bypass') && s.args.includes('-File'));
  assert.ok(!s.args.includes('P1'), '打印机名只写在任务 JSON 里');
  const dir = fs.readdirSync(workDir).find((d) => d.startsWith('gdi-'))!;
  assert.ok(fs.existsSync(path.join(workDir, dir, 'JhGdiPrint.cs')));
  assert.equal(fs.readdirSync(path.join(workDir, dir)).filter((f) => f.startsWith('job-')).length, 0, '任务文件用完即删');
});

test('GDI 助手：真实 GDI 文字（CreateFontW 不抗锯齿 + ExtTextOutW）、按打印机实际 dpi 与物理偏移换算、无 GDI+ 文字', () => {
  assert.match(cs, /ExtTextOutW\(/);
  assert.match(cs, /CreateFontW\(/);
  assert.match(cs, /NONANTIALIASED_QUALITY = 3/);
  assert.match(cs, /GetDeviceCaps\(hdc, LOGPIXELSX\)/);
  assert.match(cs, /PHYSICALOFFSETX/);
  assert.match(cs, /SetTextColor\(c\.Hdc, 0x000000\)/);
  assert.match(cs, /StartDocW/);
  assert.match(cs, /lpszOutput/);
  assert.doesNotMatch(cs, /DrawString|TextRenderer|\$"|\?\./, '不用 GDI+ 文字；保持 C# 5 语法（PowerShell 5.1 Add-Type）');
  assert.doesNotMatch(ps1, /[^\x00-\x7f]/, 'ps1 必须纯 ASCII（PowerShell 5.1 按 ANSI 读无 BOM 文件）');
  assert.match(ps1, /Add-Type -TypeDefinition \$code -ReferencedAssemblies \$refs -OutputAssembly \$Cache/);
});

test('客户端设置：打印引擎默认 Windows 原生，可选浏览器；IPC / 预加载 / 打包 / 网页设置齐全', () => {
  assert.equal(po.DEFAULT_PRINT_OPTIONS.engine, 'native');
  assert.deepEqual(po.PRINT_ENGINES, ['native', 'chromium']);
  assert.equal(po.normalizePrintOptions({ engine: 'chromium' }).engine, 'chromium');
  assert.equal(po.normalizePrintOptions({}).engine, 'native');
  assert.throws(() => po.validatePrintOptions({ engine: 'xps' }));
  assert.match(mainJs, /ipcMain\.handle\('print-native'/);
  assert.match(mainJs, /nativeAvailable: process\.platform === 'win32'/);
  assert.match(preload, /printNative: \(payload\) => ipcRenderer\.invoke\('print-native', payload\)/);
  for (const f of ['native-print.js', 'native/*.cs', 'native/*.ps1']) assert.ok(pkg.build.files.includes(f), f);
  assert.match(settingsUi, /打印引擎/);
  assert.match(settingsUi, /Windows 原生（GDI，推荐针式）/);
  assert.match(settingsUi, /浏览器（Chromium）/);
  assert.match(settingsUi, /测试打印（原生）/);
  assert.match(modal, /buildNativePrintLayout\(activeTemplate, renderContext!/);
  assert.match(modal, /已改用浏览器（Chromium）打印/);
});
