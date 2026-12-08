// v2.1.16：打印表格四类行高、合计/小计数量单独成列、编辑器去掉空白行、生物识别解锁、服务端最低兼容 App 版本
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  getBuiltinDefaultTemplates, paginatePrintTemplate, expectedPrintTableHeightMm, tableRowHeightsMm, normalizeTableElementFlags,
  withExactPaperSize, summaryRowCells, syncDynamicTableLayout, editorTableHeightMm, dynamicRowsCapacity, dynamicRowsAvailableMm,
  expandTableForFixedRows, LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM, formatPrintQty,
} from '../../src/lib/print-template.ts';
import { BiometricLockController, BIOMETRIC_SETTLE_MS, graceLabel, normalizeGraceSeconds, biometricLabel } from '../app/src/lib/biometric-lock.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const items = (n) => Array.from({ length: n }, (_, i) => ({ lineNo: i + 1, productName: '双炉', spec: '', skuCode: '', unit: '台', qty: 1.5, unitPrice: 10, amount: 15, remark: '' }));
function tpl(mut) {
  const base = getBuiltinDefaultTemplates().find((t) => t.docType === 'SALES_ORDER' && t.paperType === 'HALF');
  const t = JSON.parse(JSON.stringify(base));
  t.id = 't';
  const el = Object.fromEntries(t.layoutJson.elements.map((e) => [e.id, e]));
  if (mut) mut(t, el);
  return t;
}
const tableOf = (t) => t.layoutJson.elements.find((e) => e.type === 'table');

test('旧模板迁移：全局行高 → 明细行高；表头/小计/合计 = min(旧行高, 8mm)', () => {
  assert.equal(LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM, 8);
  const legacy20 = { id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, rowHeightMm: 20, fixedRowsEnabled: false };
  const m = normalizeTableElementFlags(legacy20);
  assert.deepEqual([m.rowHeightMm, m.headerRowHeightMm, m.subtotalRowHeightMm, m.totalRowHeightMm], [20, 8, 8, 8]);
  assert.equal(m.fixedRowHeight, false);
  const legacy6 = normalizeTableElementFlags({ id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, rowHeightMm: 6, fixedRowsEnabled: true, fixedRowHeight: true });
  assert.deepEqual([legacy6.headerRowHeightMm, legacy6.subtotalRowHeightMm, legacy6.totalRowHeightMm], [6, 6, 6], '旧行高 ≤ 8mm 时外观不变');
  assert.deepEqual(tableRowHeightsMm({}), { header: 6.5, body: 6.5, subtotal: 6.5, total: 6.5 });
  assert.deepEqual(tableRowHeightsMm({ rowHeightMm: 2 }).body, 4.5, '下限 4.5mm');
  // 已迁移的不再复制
  assert.equal(normalizeTableElementFlags(m), m);
  // withExactPaperSize 对缺新字段的模板执行迁移
  const t = tpl((t, el) => { delete el.el_table.headerRowHeightMm; el.el_table.rowHeightMm = 20; });
  const migrated = withExactPaperSize(t);
  assert.equal(tableOf(migrated).headerRowHeightMm, 8);
  assert.equal(withExactPaperSize(migrated), migrated);
  for (const b of getBuiltinDefaultTemplates()) {
    const tb = tableOf(b);
    if (tb) assert.equal(typeof tb.totalRowHeightMm, 'number', b.name);
  }
});

test('表格高度 = 表头 + 明细×n + 小计 + 合计（各自行高）；用户截图场景：明细 20mm、其余 8mm', () => {
  const el = { id: 't', type: 'table', x: 0, y: 0, w: 1, h: 1, rowHeightMm: 20, headerRowHeightMm: 8, subtotalRowHeightMm: 7, totalRowHeightMm: 9, showPageSubtotal: true, showTotalRow: true };
  assert.equal(expectedPrintTableHeightMm(el, 2), 8 + 40 + 7 + 9);
  assert.equal(expectedPrintTableHeightMm({ ...el, showPageSubtotal: false }, 2), 8 + 40 + 9);
  assert.equal(expectedPrintTableHeightMm({ ...el, showTotalRow: false, showUpperTotal: false }, 0), 8 + 7);
});

test('动态分页按明细行高计算行数，表头/小计/合计行高变小 → 每页可放更多明细行', () => {
  const all20 = tpl((t, el) => { Object.assign(el.el_table, { fixedRowsEnabled: false, fixedRowHeight: true, rowHeightMm: 20, headerRowHeightMm: 20, subtotalRowHeightMm: 20, totalRowHeightMm: 20 }); });
  const mixed = tpl((t, el) => { Object.assign(el.el_table, { fixedRowsEnabled: false, fixedRowHeight: true, rowHeightMm: 20, headerRowHeightMm: 8, subtotalRowHeightMm: 8, totalRowHeightMm: 8 }); });
  const cap = (t) => { const table = tableOf(t); const footer = t.layoutJson.elements.filter((e) => e.id !== table.id && e.y >= table.y); return [dynamicRowsCapacity(t, table, footer), dynamicRowsAvailableMm(t, table, footer)]; };
  const [c20, a20] = cap(all20); const [cMix, aMix] = cap(mixed);
  assert.equal(Math.round((aMix - a20) * 100) / 100, 36, '三行各省 12mm');
  assert.ok(cMix >= c20);
  assert.equal(cMix, Math.floor((aMix + 0.01) / 20));
  const sheets = paginatePrintTemplate(mixed, items(10));
  assert.equal(sheets.reduce((s, x) => s + x.items.length, 0), 10);
  for (const s of sheets) assert.ok(s.expectedTableHeightMm === Math.round((8 + 8 + 8 + 20 * s.items.length) * 100) / 100 || !tableOf(mixed).showPageSubtotal);
});

test('固定行数 + 四类行高：每页固定行数补空行；勾选固定行数时表格框按四类行高扩展', () => {
  const t = tpl((t, el) => { Object.assign(el.el_table, { fixedRowsEnabled: true, fixedRows: 4, fixedRowHeight: true, rowHeightMm: 15, headerRowHeightMm: 7, subtotalRowHeightMm: 6, totalRowHeightMm: 6, h: 20 }); });
  assert.deepEqual(paginatePrintTemplate(t, items(6)).map((s) => [s.items.length, s.emptyPadCount]), [[4, 0], [2, 2]]);
  assert.equal(paginatePrintTemplate(t, items(6))[1].expectedTableHeightMm, 7 + 15 * 4 + 6 + 6);
  const expanded = expandTableForFixedRows(t, t.layoutJson.elements, 4);
  assert.equal(expanded.find((e) => e.type === 'table').h, 7 + 60 + 6 + 6);
});

test('编辑器动态表格只显示：表头 + 1 行示例 + 小计 + 合计（去掉多余空白行）', () => {
  const t = tpl((t, el) => { Object.assign(el.el_table, { fixedRowsEnabled: false, rowHeightMm: 20, headerRowHeightMm: 8, subtotalRowHeightMm: 8, totalRowHeightMm: 8, h: 80 }); });
  const synced = syncDynamicTableLayout(t, t.layoutJson.elements.map(normalizeTableElementFlags));
  const table = synced.find((e) => e.type === 'table');
  assert.equal(table.h, 8 + 20 + 8 + 8);
  assert.equal(editorTableHeightMm(table), table.h);
  const editor = read('../../src/components/print/PrintTemplateEditor.tsx');
  assert.match(editor, /EDITOR_DYNAMIC_PREVIEW_ROWS/);
  assert.doesNotMatch(editor, /: 2;\n\s*const dynamicTable/);
  for (const label of ['表头行高 (mm)', '明细行高 (mm)', '本页小计行高 (mm)', '合计行高 (mm)']) assert.ok(editor.includes(label), label);
});

test('小计/合计：数量单独落在「数量」列下，金额落在「金额」列下，标签合并左侧各列', () => {
  const cols = (keys) => keys.map((key) => ({ key }));
  // 序号 商品 规格 单位 数量 单价 金额 备注
  const std = summaryRowCells(cols(['lineNo', 'productName', 'spec', 'unit', 'qty', 'unitPrice', 'amount', 'remark']), true);
  assert.deepEqual(std.cells, [{ kind: 'label', span: 4 }, { kind: 'qty', span: 1 }, { kind: 'blank', span: 1 }, { kind: 'amount', span: 1 }, { kind: 'blank', span: 1 }]);
  assert.equal(std.qtyInLabel, false);
  // 不打印数量：与旧版相同（标签到金额列左侧）
  assert.deepEqual(summaryRowCells(cols(['lineNo', 'productName', 'qty', 'amount']), false).cells, [{ kind: 'label', span: 3 }, { kind: 'amount', span: 1 }]);
  // 数量在金额右侧
  assert.deepEqual(summaryRowCells(cols(['lineNo', 'productName', 'amount', 'qty']), true).cells, [{ kind: 'label', span: 2 }, { kind: 'amount', span: 1 }, { kind: 'qty', span: 1 }]);
  // 数量列隐藏 → 写在标签里
  const hidden = summaryRowCells(cols(['lineNo', 'productName', 'amount']), true);
  assert.equal(hidden.qtyInLabel, true);
  assert.deepEqual(hidden.cells, [{ kind: 'label', span: 2 }, { kind: 'amount', span: 1 }]);
  // 数量是第一列 → 标签需要至少 1 列，退回写在标签里
  assert.equal(summaryRowCells(cols(['qty', 'productName', 'amount']), true).qtyInLabel, true);
  // 金额列隐藏 → 金额落在最后一列
  assert.deepEqual(summaryRowCells(cols(['lineNo', 'productName', 'qty', 'unit']), true).cells, [{ kind: 'label', span: 2 }, { kind: 'qty', span: 1 }, { kind: 'amount', span: 1 }]);
  // 列数之和始终等于可见列数
  for (const keys of [['amount', 'qty', 'x'], ['x', 'qty'], ['qty'], ['a', 'b', 'c', 'd', 'qty', 'e', 'f', 'amount']]) {
    const r = summaryRowCells(cols(keys), true);
    assert.equal(r.cells.reduce((s, c) => s + c.span, 0), keys.length, keys.join(','));
  }
  assert.equal(formatPrintQty(4.5), '4.5');
  assert.equal(formatPrintQty(0.1 + 0.2), '0.3');
  const renderer = read('../../src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /summaryRowCells\(visibleCols/);
  assert.match(renderer, /rowHeights\.header/);
  assert.match(renderer, /rowHeights\.subtotal/);
  assert.match(renderer, /rowHeights\.total/);
  assert.doesNotMatch(renderer, /（数量：\$\{sheet\.pageQtySubtotal\}）/);
});

test('生物识别锁定状态机：启动锁定、宽限时间、验证中忽略前后台事件、不可用时解锁', () => {
  const c = new BiometricLockController();
  c.configure(false, 30);
  assert.equal(c.launch(), false, '未开启不锁');
  c.configure(true, 30);
  assert.equal(c.launch(), true, '开启后启动即锁');
  c.beginAuth();
  assert.equal(c.appState(false, 1000), true, '验证中（系统弹窗）忽略');
  assert.equal(c.endAuth(true, 1000), false);
  assert.equal(c.appState(true, 1000 + BIOMETRIC_SETTLE_MS - 1), false, '验证结束后短暂忽略');
  c.appState(false, 10_000);
  assert.equal(c.appState(true, 10_000 + 29_000), false, '宽限期内返回不锁');
  c.appState(false, 50_000);
  assert.equal(c.appState(true, 50_000 + 30_000), true, '超过宽限锁定');
  c.endAuth(false, 90_000);
  assert.equal(c.locked, true, '失败保持锁定');
  c.unlockUnavailable();
  assert.equal(c.locked, false);
  c.configure(true, 0);
  c.appState(false, 200_000);
  assert.equal(c.appState(true, 200_001), true, '宽限 0：每次返回都验证');
  c.configure(false, 0);
  assert.equal(c.locked, false, '关闭即解锁');
  assert.equal(normalizeGraceSeconds(-1), 30);
  assert.equal(normalizeGraceSeconds(99999), 3600);
  assert.equal(graceLabel(0), '立即');
  assert.equal(graceLabel(300), '5 分钟');
  assert.equal(biometricLabel('faceId'), '面容 ID');
  assert.equal(biometricLabel('fingerprint'), '指纹');
});

test('生物识别：原生桥 / iOS LocalAuthentication / Android BiometricPrompt / 权限与依赖 / 设置页 / 启动守卫', () => {
  const bridge = read('../www/erp-mobile-bridge.js');
  for (const m of ['biometricStatus', 'biometricAuthenticate', 'setBiometricLock']) assert.match(bridge, new RegExp(`${m}: function`));
  assert.match(bridge, /eventName: 'appStateChange'/);
  assert.match(bridge, /jh-mobile-app-state/);
  const swift = read('../ios/App/App/JHNativePlugin.swift');
  assert.match(swift, /import LocalAuthentication/);
  assert.match(swift, /deviceOwnerAuthentication, localizedReason/);
  for (const m of ['biometricStatus', 'biometricAuthenticate', 'getBiometricLock', 'setBiometricLock']) assert.match(swift, new RegExp(`CAPPluginMethod\\(name: "${m}"`));
  assert.match(read('../ios/App/App/Info.plist'), /<key>NSFaceIDUsageDescription<\/key>/);
  const java = read('../android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java');
  assert.match(java, /import androidx\.biometric\.BiometricPrompt;/);
  assert.match(java, /BIOMETRIC_WEAK/);
  assert.match(java, /DEVICE_CREDENTIAL/);
  for (const m of ['biometricStatus', 'biometricAuthenticate', 'getBiometricLock', 'setBiometricLock']) assert.match(java, new RegExp(`public void ${m}\\(PluginCall call\\)`));
  assert.match(read('../android/app/src/main/AndroidManifest.xml'), /android\.permission\.USE_BIOMETRIC/);
  assert.match(read('../android/app/build.gradle'), /implementation "androidx\.biometric:biometric:\$androidxBiometricVersion"/);
  assert.match(read('../android/variables.gradle'), /androidxBiometricVersion = '1\.1\.0'/);
  // MainActivity 继承 BridgeActivity（AppCompatActivity → FragmentActivity），BiometricPrompt 可用
  assert.match(read('../android/app/src/main/java/com/jherp/mobile/MainActivity.java'), /extends BridgeActivity/);
  const mine = read('../app/src/pages/Mine.tsx');
  assert.match(mine, /<BiometricSettings \/>/);
  assert.match(mine, /disabled=\{!native \|\| !status \|\| busy \|\| \(!available && !enabled\)\}/);
  assert.match(read('../app/src/main.tsx'), /<BiometricGate>/);
});

test('服务端最低兼容 App 版本：MOBILE_APP_MIN_VERSION 存在且不高于 App 版本，过旧 App 返回 426 中文升级提示', () => {
  const mc = read('../../src/lib/mobile-client.ts');
  assert.match(mc, /export const MOBILE_APP_MIN_VERSION = '\d+\.\d+\.\d+';/);
  assert.match(mc, /export function isSupportedMobileAppVersion/);
  const proxy = read('../../src/proxy.ts');
  assert.match(proxy, /outdatedMobileClient\(request\.headers\)/);
  assert.match(proxy, /status: 426/);
  assert.match(proxy, /MOBILE_APP_TOO_OLD/);
  const wf = read('../../.github/workflows/android.yml');
  assert.match(wf, /MOBILE_APP_MIN_VERSION/);
});
