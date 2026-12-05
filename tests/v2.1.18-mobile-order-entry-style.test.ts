/**
 * v2.1.18：App「设置 → 显示设置 → 开单界面样式」必须真正作用到开单 / 改单 / 进货路由。
 * 把 App 的真实路由组件（mobile/app/src/App.tsx 里 /sales/new、/sales/:id/edit、/purchases/new 用的页面）
 * 用 esbuild 打包（React 统一指向根目录同一份），注入 AppContext，用 react-test-renderer 渲染并断言：
 * 经典 → 没有 .cl-card；紧凑 → 出现紧凑明细卡（data-line-style="compact"）；页面已挂载时切换偏好立即生效。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const appSrc = path.join(root, 'mobile/app/src');

type Node = { type: string; props: Record<string, any>; children: Array<Node | string> | null };
type Renderer = { toJSON: () => Node | Node[] | null; unmount: () => void };
type Mod = {
  React: typeof import('react');
  TR: { act: (cb: () => unknown) => Promise<void> | void; create: (el: unknown) => Renderer };
  AppContext: import('react').Context<unknown>;
  SalesEditorPage: () => unknown;
  PurchaseEditorPage: () => unknown;
  writeOrderEntryStyle: (v: 'classic' | 'compact') => boolean;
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
  g.window = Object.assign(g, { addEventListener() {}, removeEventListener() {}, scrollTo() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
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
      `export { writeOrderEntryStyle } from ${JSON.stringify(path.join(appSrc, 'lib/app-prefs.ts'))};`,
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

function ctx(mod: Mod, hash: string) {
  const api = {
    get: async (url: string) => (url.startsWith('/api/sales/') ? { order } : { items: [], total: 0, totalPages: 1 }),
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
    if (cls.split(' ').includes('cl-add')) addRow += 1;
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
