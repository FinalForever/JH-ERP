/**
 * v2.1.18：App「设置 → 显示设置 → 开单界面样式」必须真正作用到开单 / 改单 / 进货路由。
 * 把 App 的真实路由组件（mobile/app/src/App.tsx 里 /sales/new、/sales/:id/edit、/purchases/new 用的页面）
 * 用 esbuild 打包（React 统一指向根目录同一份），注入 AppContext，用 react-test-renderer 渲染并断言：
 * 经典 → 没有 .cl-card；紧凑 → 出现紧凑明细卡（data-line-style="compact"）；页面已挂载时切换偏好立即生效。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const appSrc = path.join(root, 'mobile/app/src');

type Node = { type: string; props: Record<string, any>; children: Array<Node | string> | null };
type TestInstance = { type: unknown; props: Record<string, any>; children: Array<TestInstance | string>; parent: TestInstance | null; findAll: (pred: (n: TestInstance) => boolean) => TestInstance[] };
type Renderer = { root: { findAllByProps: (props: Record<string, unknown>) => TestInstance[]; findAll: (pred: (n: TestInstance) => boolean) => TestInstance[] }; toJSON: () => Node | Node[] | null; unmount: () => void };
type Mod = {
  React: typeof import('react');
  TR: { act: (cb: () => unknown) => Promise<void> | void; create: (el: unknown) => Renderer };
  AppContext: import('react').Context<unknown>;
  SalesEditorPage: () => unknown;
  PurchaseEditorPage: () => unknown;
  SettingsPage: () => unknown;
  writeOrderEntryStyle: (v: 'classic' | 'compact') => boolean;
  readOrderEntryStyle: () => 'classic' | 'compact';
  resolveRoute: (hash: string) => unknown;
};

const memory = new Map<string, string>();
const g = globalThis as any;
g.IS_REACT_ACT_ENVIRONMENT = true;
// 打包后的 React act() 找不到 require('timers') 会退回 MessageChannel，其端口不关闭会让测试进程无法退出；用 setImmediate 版替代
g.MessageChannel = class {
  port1: { onmessage: ((e: { data: unknown }) => void) | null; close(): void } = { onmessage: null, close() {} };
  port2 = { postMessage: (data: unknown) => { setImmediate(() => this.port1.onmessage?.({ data })); }, close() {} };
};
g.localStorage = { getItem: (k: string) => (memory.has(k) ? memory.get(k)! : null), setItem: (k: string, v: string) => memory.set(k, String(v)), removeItem: (k: string) => memory.delete(k) };
if (!g.window) {
  g.window = Object.assign(g, { location: { origin: 'https://test.local' }, addEventListener() {}, removeEventListener() {}, scrollTo() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
}
if (!g.document) g.document = { addEventListener() {}, removeEventListener() {}, body: {}, documentElement: { style: {} }, createElement: () => ({ style: {} }) };

let modPromise: Promise<Mod> | null = null;
async function load(): Promise<Mod> {
  if (modPromise) return modPromise;
  modPromise = (async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jh-order-style-'));
    const entry = path.join(dir, 'entry.tsx');
    writeFileSync(entry, [
      `export * as React from 'react';`,
      `export { default as TR } from 'react-test-renderer';`,
      `export { AppContext } from ${JSON.stringify(path.join(appSrc, 'lib/app-context.tsx'))};`,
      `export { SalesEditorPage } from ${JSON.stringify(path.join(appSrc, 'pages/SalesEditor.tsx'))};`,
      `export { PurchaseEditorPage } from ${JSON.stringify(path.join(appSrc, 'pages/Purchases.tsx'))};`,
      `export { SettingsPage } from ${JSON.stringify(path.join(appSrc, 'pages/Mine.tsx'))};`,
      `export { writeOrderEntryStyle } from ${JSON.stringify(path.join(appSrc, 'lib/app-prefs.ts'))};`,
      `export { readOrderEntryStyle } from ${JSON.stringify(path.join(appSrc, 'lib/app-prefs.ts'))};`,
      `export { resolveRoute } from ${JSON.stringify(path.join(appSrc, 'lib/router.ts'))};`,
    ].join('\n'));
    const out = path.join(dir, 'bundle.mjs');
    // esbuild 在独立子进程中打包（其常驻服务进程会让测试进程无法退出）
    const script = path.join(dir, 'build.mjs');
    writeFileSync(script, `import { createRequire } from 'node:module';
import path from 'node:path';
const [entry, out, root, appSrc] = process.argv.slice(2);
const require = createRequire(path.join(root, 'mobile/package.json'));
const esbuild = require('esbuild');
const nm = (p) => path.join(root, 'node_modules', p);
await esbuild.build({
  entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"development"' },
  alias: { react: nm('react'), 'react-dom': nm('react-dom'), 'react-test-renderer': nm('react-test-renderer'), 'next/image': path.join(appSrc, 'shims/next-image.tsx'), '@': path.join(root, 'src') },
  nodePaths: [path.join(root, 'mobile/node_modules'), path.join(root, 'node_modules')],
  loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
  plugins: [{ name: 'stub-browser-only', setup(build) {
    build.onResolve({ filter: /^(pdfjs-dist|html-to-image|@capacitor\\/)/ }, (args) => ({ path: args.path, namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = new Proxy({}, { get: (_t, k) => (k === "__esModule" ? false : () => undefined) });', loader: 'js' }));
  } }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
await esbuild.stop?.();
`);
    const built = spawnSync(process.execPath, [script, entry, out, root, appSrc], { encoding: 'utf8' });
    assert.equal(built.status, 0, `esbuild 打包失败：${built.stderr}`);
    return (await import(pathToFileURL(out).href)) as Mod;
  })();
  return modPromise;
}

const order = {
  id: 'o1', orderNo: 'XSD1', orderType: 'SALE', status: 'COMPLETED', orderDate: '2026-12-04T00:00:00.000Z', customerId: 'c1', customerName: '张三',
  discountPercent: 100, freightAmount: 0, receivedAmount: 6, remark: '', accountId: null, customer: { id: 'c1', name: '张三' },
  items: [{ id: 'i1', lineNo: 1, productId: 'p1', productName: '可口可乐 330ml', spec: '330ml', barcode: '690', unit: '瓶', unitRate: 1, qty: 2, unitPrice: 3, discountPercent: 100, amount: 6, remark: null, product: { id: 'p1', name: '可口可乐 330ml', primaryUnit: '瓶', multiUnits: [], stockQty: 10, variants: [] } }],
};

const SCAN_CODE = '6901234567892';
const scanProduct = { id: 'p9', name: '扫码测试商品', spec: '500g', barcode: SCAN_CODE, primaryUnit: '袋', multiUnits: [], retailPrice: 12, wholesalePrice: 9.5, purchasePrice: 8, stockQty: 5, hasMultiSpec: false, images: [], variants: [], customerPrice: null };

function ctx(mod: Mod, hash: string) {
  const api = {
    get: async (url: string, query?: Record<string, unknown>) => (url.startsWith('/api/sales/') ? { order }
      : (url.startsWith('/api/products') && query?.q === SCAN_CODE ? { items: [scanProduct] } : { items: [], total: 0, totalPages: 1 })),
    post: async () => ({}), put: async () => ({}), patch: async () => ({}), del: async () => ({}), delete: async () => ({}), request: async () => ({}),
  };
  return {
    api, route: mod.resolveRoute(hash), user: { id: 'u1', username: 'admin', name: '管理员', role: 'ADMIN' },
    settings: { enableMultiUnit: true, enableLineDiscount: true }, booting: false, bootError: '',
    navigate() {}, back() {}, toast() {}, refreshSession: async () => {}, setSession() {}, logout: async () => {},
    can: () => true, hideAmounts: false, setHideAmounts() {},
  };
}

function walk(node: Node | Node[] | string | null, visit: (n: Node) => void) {
  if (!node || typeof node === 'string') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  visit(node);
  (node.children || []).forEach((c) => walk(c as Node, visit));
}
function inspect(r: Renderer) {
  let compact = 0; let classic = 0; let addRow = 0;
  walk(r.toJSON(), (n) => {
    const cls = String(n.props?.className || '');
    if (n.props?.['data-line-style'] === 'compact') compact += 1;
    else if (cls.split(' ').includes('line-item')) classic += 1;
    if (cls.split(' ').includes('cl-add') || cls.split(' ').includes('we-add')) addRow += 1; // v2.1.20 紧凑=网页同款整页，添加行为 .we-add
  });
  return { compact, classic, addRow };
}

async function render(mod: Mod, Page: () => unknown, hash: string) {
  const { React, TR, AppContext } = mod;
  let r!: Renderer;
  await TR.act(async () => {
    r = TR.create(React.createElement(AppContext.Provider, { value: ctx(mod, hash) }, React.createElement(Page as any)));
  });
  await TR.act(async () => { await new Promise((res) => setTimeout(res, 20)); });
  return r;
}

function settingOption(r: Renderer, label: string): TestInstance {
  const option = r.root.findAllByProps({ role: 'radio' }).find((item) => item.children.includes(label));
  assert.ok(option, `设置页应显示「${label}」选项`);
  assert.equal(typeof option.props.onClick, 'function', `「${label}」选项应有真实点击处理器`);
  return option;
}

test('v2.1.18 开单界面样式：改单路由（/sales/:id/edit）经典 vs 紧凑', async () => {
  const mod = await load();
  mod.writeOrderEntryStyle('classic');
  const classic = await render(mod, mod.SalesEditorPage, '#/sales/o1/edit');
  assert.deepEqual(inspect(classic), { compact: 0, classic: 1, addRow: 0 });
  classic.unmount();

  mod.writeOrderEntryStyle('compact');
  assert.equal(memory.get('jh.mobile.pref.orderEntryStyle'), 'compact');
  const compact = await render(mod, mod.SalesEditorPage, '#/sales/o1/edit');
  assert.deepEqual(inspect(compact), { compact: 1, classic: 0, addRow: 1 });
  compact.unmount();
});

test('v2.1.18 开单界面样式：已打开的开单页在设置里切换后立即生效（不需重进页面）', async () => {
  const mod = await load();
  mod.writeOrderEntryStyle('classic');
  const r = await render(mod, mod.SalesEditorPage, '#/sales/o1/edit');
  assert.equal(inspect(r).compact, 0);
  await mod.TR.act(async () => { mod.writeOrderEntryStyle('compact'); });
  assert.equal(inspect(r).compact, 1);
  await mod.TR.act(async () => { mod.writeOrderEntryStyle('classic'); });
  assert.deepEqual(inspect(r), { compact: 0, classic: 1, addRow: 0 });
  r.unmount();
});

test('真实设置页点击经典/紧凑后开单样式生效（销售、改单、进货及存储静默拒绝）', async () => {
  const mod = await load();
  const saved = g.localStorage;
  const routes = [
    [mod.SalesEditorPage, '#/sales/new'],
    [mod.SalesEditorPage, '#/sales/o1/edit'],
    [mod.PurchaseEditorPage, '#/purchases/new'],
  ] as const;
  try {
    mod.writeOrderEntryStyle('classic');
    const compactSettings = await render(mod, mod.SettingsPage, '#/settings');
    assert.equal(settingOption(compactSettings, '经典').props['aria-checked'], true);
    await mod.TR.act(async () => { settingOption(compactSettings, '紧凑(网页同款)').props.onClick(); });
    assert.equal(mod.readOrderEntryStyle(), 'compact');
    assert.equal(settingOption(compactSettings, '紧凑(网页同款)').props['aria-checked'], true);
    compactSettings.unmount();
    assert.equal(mod.readOrderEntryStyle(), 'compact', '离开设置页后样式偏好仍应保留');

    for (const [Page, hash] of routes) {
      const r = await render(mod, Page, hash);
      const shown = inspect(r);
      assert.equal(shown.classic, 0, `${hash} 不应残留经典明细卡`);
      if (hash === '#/sales/o1/edit') assert.equal(shown.compact, 1, `${hash} 应采用紧凑商品卡`);
      else assert.equal(shown.addRow, 1, `${hash} 空单应显示紧凑样式的添加行`);
      r.unmount();
    }

    const classicSettings = await render(mod, mod.SettingsPage, '#/settings');
    await mod.TR.act(async () => { settingOption(classicSettings, '经典').props.onClick(); });
    assert.equal(mod.readOrderEntryStyle(), 'classic');
    assert.equal(settingOption(classicSettings, '经典').props['aria-checked'], true);
    classicSettings.unmount();
    for (const [Page, hash] of routes) {
      const r = await render(mod, Page, hash);
      assert.equal(inspect(r).compact, 0, `${hash} 选经典后不应显示紧凑明细卡`);
      assert.equal(inspect(r).addRow, 0, `${hash} 选经典后不应显示紧凑添加行`);
      r.unmount();
    }

    // WebView setItem 静默无效：真实设置按钮仍须更新内存状态并作用到后续开单页。
    g.localStorage = { getItem: () => 'classic', setItem: () => undefined };
    mod.writeOrderEntryStyle('classic');
    const silentSettings = await render(mod, mod.SettingsPage, '#/settings');
    await mod.TR.act(async () => { settingOption(silentSettings, '紧凑(网页同款)').props.onClick(); });
    assert.equal(mod.readOrderEntryStyle(), 'compact');
    assert.equal(settingOption(silentSettings, '紧凑(网页同款)').props['aria-checked'], true);
    silentSettings.unmount();
    const afterSilentWrite = await render(mod, mod.SalesEditorPage, '#/sales/new');
    assert.equal(inspect(afterSilentWrite).addRow, 1, '存储静默拒绝后，真实设置选择仍应作用到新开单');
    afterSilentWrite.unmount();
  } finally {
    g.localStorage = saved;
    mod.writeOrderEntryStyle('classic');
  }
});

test('v2.1.18 开单界面样式：新开单（/sales/new）与进货（/purchases/new）也按偏好显示；存储不可用时本次运行仍生效', async () => {
  const mod = await load();
  mod.writeOrderEntryStyle('compact');
  for (const [Page, hash] of [[mod.SalesEditorPage, '#/sales/new'], [mod.PurchaseEditorPage, '#/purchases/new']] as const) {
    const r = await render(mod, Page, hash);
    assert.equal(inspect(r).addRow, 1, `${hash} 紧凑样式应显示「+ 添加一行商品」`);
    r.unmount();
  }
  mod.writeOrderEntryStyle('classic');
  const r = await render(mod, mod.SalesEditorPage, '#/sales/new');
  assert.equal(inspect(r).addRow, 0);
  r.unmount();

  // 模拟 WebView 存储失败：写入抛错时仍在本次运行生效，并返回 false 供设置页提示
  const saved = g.localStorage;
  g.localStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  try {
    assert.equal(mod.writeOrderEntryStyle('compact'), false);
    const r2 = await render(mod, mod.SalesEditorPage, '#/sales/o1/edit');
    assert.equal(inspect(r2).compact, 1);
    r2.unmount();
    g.localStorage = { getItem: () => 'classic', setItem: () => undefined };
    assert.equal(mod.writeOrderEntryStyle('compact'), false);
    const r3 = await render(mod, mod.SalesEditorPage, '#/sales/new');
    assert.equal(inspect(r3).addRow, 1, '存储静默拒绝时新开单仍应显示紧凑样式的添加行按钮');
    r3.unmount();
  } finally {
    g.localStorage = saved;
    mod.writeOrderEntryStyle('classic');
  }
});

function textOf(r: Renderer): string {
  const parts: string[] = [];
  const visit = (node: unknown) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { parts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const n = node as Node;
    if (n.props?.placeholder) parts.push(String(n.props.placeholder));
    (n.children || []).forEach(visit);
  };
  visit(r.toJSON());
  return parts.join('|');
}
function count(r: Renderer, pred: (n: Node) => boolean): number {
  let c = 0; walk(r.toJSON(), (n) => { if (pred(n)) c += 1; }); return c;
}

test('v2.1.20 紧凑 = 整页网页同款：空行就绪、行内搜索、网页同款头部/结算/底栏文案；经典不变', async () => {
  const mod = await load();
  mod.writeOrderEntryStyle('compact');
  try {
    const r = await render(mod, mod.SalesEditorPage, '#/sales/new');
    assert.equal(count(r, (n) => n.props?.['data-entry-layout'] === 'web'), 1, '紧凑新开单应渲染网页同款整页明细');
    assert.equal(count(r, (n) => n.props?.['data-blank-row'] !== undefined), 1, '新开单一开始就应有一个空行（网页同款）');
    assert.equal(count(r, (n) => n.type === 'input' && n.props?.role === 'combobox' && n.props?.['data-we-name'] !== undefined), 1, '空行商品名称框可直接输入搜索');
    const t = textOf(r);
    for (const word of ['销售单', '销售退货单', '报价单', '客户', '业务员', '单据日期', '规格', '单位', '数量', '单价', '金额', '折扣%', '备注', '+ 添加一行商品',
      '整单折扣', '折后金额', '运费', '本单应收', '本次实收', '连续开单', '清空', '挂单', '存并打印', '保存', '搜索商品名称 / 拼音 / 条码...', '请输入单据备注（如账期约定、装车要求等）']) {
      assert.ok(t.includes(word), `紧凑开单页应包含网页同款文案「${word}」`);
    }
    assert.ok(!t.includes('选择商品') && !t.includes('扫码添加'), '紧凑页不再显示经典的大按钮');
    r.unmount();

    const p = await render(mod, mod.PurchaseEditorPage, '#/purchases/new');
    const pt = textOf(p);
    for (const word of ['新增进货入库单', '供应商', '进货价', '本单应付', '本次实付', '填入全额', '确认入库', '留空即 0（全额挂应付账款）']) assert.ok(pt.includes(word), `进货紧凑页应包含「${word}」`);
    assert.equal(count(p, (n) => n.props?.['data-blank-row'] !== undefined), 1);
    p.unmount();
  } finally {
    mod.writeOrderEntryStyle('classic');
  }
  const c = await render(mod, mod.SalesEditorPage, '#/sales/new');
  assert.equal(count(c, (n) => n.props?.['data-entry-layout'] === 'web'), 0, '经典（默认）不受影响');
  assert.ok(textOf(c).includes('选择商品'));
  c.unmount();
});


test('v2.1.22 紧凑开单：每行商品搜索框内有加大的扫码按钮（不显示「第 N 行扫码」文字），无顶部大扫码按钮；扫码填入本行', async () => {
  const mod = await load();
  const ok = async () => ({ ok: true });
  if (typeof g.document.querySelector !== 'function') g.document.querySelector = () => null; // place() 选中后聚焦数量框
  g.erpMobile = { isMobile: true, platform: 'ios', scanBarcode: async () => ({ ok: true, text: SCAN_CODE }), shareFile: ok, printPdf: ok };
  mod.writeOrderEntryStyle('compact');
  try {
    for (const [Page, hash] of [[mod.SalesEditorPage, '#/sales/new'], [mod.PurchaseEditorPage, '#/purchases/new']] as const) {
      const r = await render(mod, Page, hash);
      const rowScans = r.root.findAll((n) => typeof n.type === 'string' && n.type === 'button' && String(n.props.className || '').split(' ').includes('we-scan'));
      const nameInputs = r.root.findAll((n) => n.type === 'input' && n.props['data-we-name'] !== undefined);
      assert.ok(nameInputs.length >= 1);
      assert.equal(rowScans.length, nameInputs.length, `${hash}：每行商品搜索框都应有扫码按钮`);
      rowScans.forEach((btn, i) => {
        assert.equal(btn.props['aria-label'], `第 ${i + 1} 行扫码`, '行号只作无障碍标签');
        assert.equal(btn.props.title, `第 ${i + 1} 行扫码`);
        // 按钮在搜索框容器（.we-name-box）内部
        let host = btn.parent;
        while (host && typeof host.type !== 'string') host = host.parent;
        assert.ok(String(host?.props.className || '').includes('we-name-box'), '扫码按钮应位于商品搜索框内右侧');
        const svg = btn.findAll((n) => n.type === 'svg');
        assert.equal(svg.length, 1);
        assert.ok(Number(svg[0].props.width) >= 26, '扫码图标应加大到 ≥26px');
      });
      const t = textOf(r);
      assert.ok(!/第 ?\d+ ?行扫码/.test(t), `${hash}：不应显示可见的「第 N 行扫码」文字`);
      assert.ok(!t.includes('扫码添加商品'), `${hash}：顶部大「扫码添加商品」按钮已移除`);
      assert.equal(count(r, (n) => String(n.props?.className || '').includes('we-scan-main')), 0);

      // 点第 1 行的扫码 → 本行填入扫到的商品
      await TRact(mod, async () => { await rowScans[0].props.onClick(); });
      await TRact(mod, async () => { await new Promise((res) => setTimeout(res, 30)); });
      const first = r.root.findAll((n) => n.type === 'input' && n.props['data-we-name'] !== undefined)[0];
      assert.equal(first.props.value, '扫码测试商品', `${hash}：扫码后本行应填入商品`);
      r.unmount();
    }
  } finally {
    delete g.erpMobile;
    mod.writeOrderEntryStyle('classic');
  }
});

async function TRact(mod: Mod, fn: () => Promise<void>) { await mod.TR.act(fn); }

test('v2.1.22 样式：每行扫码按钮点击区 ≥44px、图标 26px、主题色；搜索框不与按钮重叠；无顶部大按钮样式', () => {
  const css = readFileSync(path.join(root, 'mobile/app/src/styles.css'), 'utf8');
  const rule = css.match(/\.we-scan \{([^}]*)\}/)?.[1] || '';
  assert.match(rule, /width: 46px/);
  assert.match(rule, /height: 44px/);
  assert.match(rule, /min-width: 44px/);
  assert.match(rule, /flex: none/, '按钮不被压缩，输入框 flex:1 占剩余宽度，占位文字不会压到按钮上');
  assert.match(rule, /color: #00a3b5/);
  assert.match(css, /\.we-scan svg \{[^}]*width: 26px; height: 26px/);
  assert.match(css, /\.we-scan span \{ display: none; \}/, '即使渲染了文字也不可见');
  assert.doesNotMatch(css, /we-scan-main/);
});
