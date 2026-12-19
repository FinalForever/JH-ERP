/**
 * iOS Build 7 回归：商品编辑表单、分享预览（单据文字 / 图片 / PDF）、吸顶工具条、整单折扣率显示、店铺信息编辑。
 * 直接导入 TypeScript 源文件（Node 内置类型擦除），不依赖构建产物。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createApiClient } from '../app/src/lib/api.ts';
import { ROUTE_PATTERNS, resolveRoute } from '../app/src/lib/router.ts';
import { formatDiscountRate, orderDiscountInfo, orderTextSummary, shareText } from '../app/src/lib/order-summary.ts';
import {
  COMMON_UNITS, REMARK_MAX, buildProductPayload, ean13CheckDigit, emptyProductForm, findProductByBarcode, generateBarcode,
  productFormFromProduct, remarkCounter, validateProductForm,
} from '../app/src/lib/product-form.ts';
import { shopSettingsPatch } from '../app/src/lib/shop-settings.ts';
import { previewScale } from '../app/src/lib/pdf-preview.ts';
import { fitWithin, uploadFilename } from '../app/src/lib/image-upload.ts';
import { isImageReady } from '../app/src/lib/image-ready.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ---------------------------------------------------------------- 整单折扣率

test('整单折扣率：折扣率、整单优惠、抹零按服务器字段计算', () => {
  const info = orderDiscountInfo({ goodsAmount: 132, discountPercent: 90, discountedAmount: 118.8, freightAmount: 0, receivableAmount: 118 });
  assert.deepEqual(info, { rate: 90, discountAmount: 13.2, roundingAmount: 0.8, hasDiscount: true });
  const none = orderDiscountInfo({ goodsAmount: 100, discountPercent: 100, discountedAmount: 100, freightAmount: 10, receivableAmount: 110 });
  assert.deepEqual(none, { rate: 100, discountAmount: 0, roundingAmount: 0, hasDiscount: false });
  // 字符串 Decimal 与缺失 discountedAmount
  assert.equal(orderDiscountInfo({ goodsAmount: '200', discountPercent: '95', receivableAmount: '190' }).discountAmount, 10);
  assert.equal(orderDiscountInfo({ goodsAmount: 50 }).rate, 100);
  assert.equal(formatDiscountRate(100), '100%');
  assert.equal(formatDiscountRate(90), '90%（9 折）');
  assert.equal(formatDiscountRate(95), '95%（9.5 折）');
  assert.equal(formatDiscountRate(88.5), '88.5%');
});

test('销售单详情显示整单折扣率、整单优惠；开单页显示整单优惠', () => {
  const detail = read('../app/src/pages/SalesDetail.tsx');
  assert.match(detail, /k="整单折扣率"/);
  assert.match(detail, /k="整单优惠"/);
  assert.match(detail, /orderDiscountInfo\(order\)/);
  const editor = read('../app/src/pages/SalesEditor.tsx');
  assert.match(editor, /label="整单折扣率%"/);
  assert.match(editor, /label="整单优惠"/);
});

// ---------------------------------------------------------------- 分享

const order = {
  orderNo: 'XSD1', orderDate: '2026-12-03T02:00:00.000Z', customerName: '张三', orderType: 'SALE', totalQty: 3, goodsAmount: 100,
  discountPercent: 90, discountedAmount: 90, freightAmount: 5, receivableAmount: 95, receivedAmount: 50, unpaidAmount: 45, remark: '送货',
  items: [{ productName: '可乐', spec: '330ml', qty: 2, unit: '瓶', unitPrice: 25, amount: 50 }, { productName: '雪碧', qty: 1, unit: '箱', unitPrice: 60, amount: 50, discountPercent: 83.33 }],
};

test('单据文字：抬头、明细、折扣、应收实收与备注，可直接粘贴到微信', () => {
  const text = orderTextSummary(order, { label: '销售单', shopName: '嘉恒五金' });
  const lines = text.split('\n');
  assert.equal(lines[0], '【嘉恒五金】销售单');
  assert.ok(lines.includes('单号：XSD1'));
  assert.ok(lines.includes('日期：2026-12-03'));
  assert.ok(lines.includes('1. 可乐（330ml）'));
  assert.ok(lines.includes('   2瓶 × ¥25.00 = ¥50.00'));
  assert.ok(lines.includes('   1箱 × ¥60.00 × 83.33% = ¥50.00'));
  assert.ok(lines.includes('共 2 种 · 3 件'));
  assert.ok(lines.includes('整单折扣率：90%，整单优惠：¥10.00'));
  assert.ok(lines.includes('运费：¥5.00'));
  assert.ok(lines.includes('应收：¥95.00'));
  assert.ok(lines.includes('实收：¥50.00'));
  assert.ok(lines.includes('未结：¥45.00'));
  assert.equal(lines.at(-1), '备注：送货');
  const purchase = orderTextSummary({ ...order, discountPercent: 100 }, { label: '进货单', partyLabel: '供应商', isPurchase: true });
  assert.ok(purchase.includes('供应商：张三'));
  assert.ok(purchase.includes('应付：¥95.00'));
  assert.ok(!purchase.includes('整单折扣率'));
  const quote = orderTextSummary({ ...order, orderType: 'QUOTE' }, { label: '报价单' });
  assert.ok(!quote.includes('实收'));
});

test('分享文字：优先系统分享，取消不提示；不支持时复制到剪贴板', async () => {
  const shared = [];
  assert.equal(await shareText('t', 'x', { share: async (data) => { shared.push(data); } }), '');
  assert.deepEqual(shared, [{ title: 'x', text: 't' }]);
  assert.equal(await shareText('t', 'x', { share: async () => { const e = new Error('c'); e.name = 'AbortError'; throw e; } }), '');
  const copied = [];
  assert.match(await shareText('abc', 'x', { clipboard: { writeText: async (v) => { copied.push(v); } } }), /已复制/);
  assert.deepEqual(copied, ['abc']);
  assert.match(await shareText('abc', 'x', {}), /手动复制/);
});

test('分享面板：单据/图片/PDF 页签、当前模版与更换模板、点击可放大、分享按钮调用原生分享；打印仍可用', () => {
  const src = read('../app/src/components/DocumentActions.tsx');
  const docs = read('../app/src/lib/documents.ts');
  for (const text of ["label: '单据'", "label: '图片'", "label: 'PDF'", '当前模版：', '更换模板', '点击可放大', 'title="分享"']) assert.ok(src.includes(text), text);
  assert.match(src, /shareDocumentImage\(element, `\$\{baseName\}\.png`\)/);
  assert.match(docs, /renderDocumentExportImage\(element: HTMLElement, filename: string\)[\s\S]*?renderElementToImageExportFile\(element, filename\)/);
  assert.match(docs, /shareFileBlob\(file\.blob, file\.filename, file\.mimeType\)/);
  assert.match(src, /sharePdfBlob\(preview\.pdf/);
  assert.match(src, /renderPdfPreview\(pdf/);
  assert.match(src, /printPdfBlob\(pdf/);
  assert.match(src, /loadTemplates\(api, kind\)/);
  // 图片预览只展示有限页数；分享时重生成 PNG 或分段 ZIP，PDF 预览为同一份服务器 PDF
  assert.match(src, /dataUrl: rendered\.dataUrl, pages: \[rendered\.dataUrl\]/);
  const zoom = read('../app/src/components/ZoomViewer.tsx');
  assert.match(zoom, /touchmove/);
  assert.match(zoom, /createPortal/);
});

test('PDF 预览：pdf.js legacy 构建按需加载、主线程渲染、禁用 eval；渲染倍率受像素上限约束', () => {
  const src = read('../app/src/lib/pdf-preview.ts');
  assert.match(src, /import\('pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs'\)/);
  assert.match(src, /import\('pdfjs-dist\/legacy\/build\/pdf\.mjs'\)/);
  assert.match(src, /isEvalSupported: false/);
  assert.equal(previewScale(683, 1400), 2.05);
  assert.equal(previewScale(2000, 1400), 1);
  const huge = previewScale(595, 1400, 1_000_000, 842);
  assert.ok(595 * 842 * huge * huge <= 1_000_000 + 1);
  const pkg = JSON.parse(read('../package.json'));
  assert.ok(pkg.devDependencies['pdfjs-dist'], 'pdfjs-dist 应在 mobile devDependencies');
});

test('导出前等待受保护图片换成 blob:（原生桥先放 1×1 占位图）', () => {
  const img = (attrs, complete = true) => ({ complete, src: attrs.src, dataset: attrs.dataset || {}, getAttribute: (name) => (name === 'src' ? attrs.src : null) });
  assert.equal(isImageReady(img({ src: 'blob:x' }, false)), false);
  assert.equal(isImageReady(img({ src: 'data:image/gif;base64,R0lG', dataset: { jhMobileImageSource: 'capacitor://localhost/api/uploads/a.png' } })), false);
  assert.equal(isImageReady(img({ src: 'blob:abc', dataset: { jhMobileImageSource: 'capacitor://localhost/api/uploads/a.png' } })), true);
  assert.equal(isImageReady(img({ src: 'data:image/gif;base64,R0lG' })), true);
});

// ---------------------------------------------------------------- 吸顶工具条 / 抽屉层级

test('开单、进货、盘点的「选择商品 / 扫码添加」工具条吸顶：top=顶栏高度（含安全区），不透明背景', () => {
  const css = read('../app/src/styles.css');
  assert.match(css, /\.add-bar\.sticky \{[^}]*position: sticky;[^}]*top: var\(--page-header-h, calc\(var\(--safe-top\) \+ 61px\)\)/);
  assert.match(css, /\.add-bar\.sticky \{[^}]*background: var\(--bg\)/);
  const ui = read('../app/src/components/ui.tsx');
  assert.match(ui, /setProperty\('--page-header-h'/);
  assert.match(ui, /ResizeObserver/);
  assert.match(read('../app/src/components/LineItems.tsx'), /<StickyBar>/);
  assert.match(read('../app/src/pages/Inventory.tsx'), /<StickyBar>/);
  // 抽屉挂到 body，避免被底部操作栏的层叠上下文压在顶栏下面
  assert.match(ui, /createPortal\(\s*<div className="sheet-mask"/);
});

// ---------------------------------------------------------------- 商品表单

test('自动生成条码：店铺前缀 + 随机数 + EAN-13 校验位，且不与已有条码重复', () => {
  assert.equal(ean13CheckDigit('690123456789'), 2);
  let seq = 0;
  const random = () => ((seq++ % 10) / 10);
  const code = generateBarcode('690', [], random);
  assert.match(code, /^690\d{10}$/);
  assert.equal(Number(code[12]), ean13CheckDigit(code.slice(0, 12)));
  seq = 0;
  const again = generateBarcode('690', [code], () => 0.55);
  assert.notEqual(again, code);
  assert.match(generateBarcode(null, [], Math.random), /^690\d{10}$/);
  assert.match(generateBarcode('69a8', [], Math.random), /^698\d{10}$/);
});

test('商品表单校验与提交字段：只提交服务器支持的字段，进货价/初始成本仅管理员，多规格编辑不覆盖规格价格', () => {
  const form = { ...emptyProductForm({ defaultUnit: '个' }), name: ' 可乐 ', barcode: ' 690 ', purchasePrice: 2, retailPrice: 3.5, wholesalePrice: 3, initialStock: 10, supplierName: '华东', brand: '可口可乐', weight: '330g', origin: '杭州', taxCode: '1030', remark: 'x' };
  assert.equal(validateProductForm(form), null);
  assert.equal(validateProductForm({ ...form, name: ' ' }), '请输入商品名称');
  assert.equal(validateProductForm({ ...form, primaryUnit: '' }), '请选择单位');
  assert.match(validateProductForm({ ...form, remark: 'a'.repeat(REMARK_MAX + 1) }), /备注不能超过 200/);
  assert.match(validateProductForm({ ...form, retailPrice: -1 }), /不能为负数/);

  const admin = buildProductPayload(form, { canWritePurchasePrice: true, canWriteCostPrice: true, editing: false, hasMultiSpec: false });
  assert.equal(admin.name, '可乐');
  assert.equal(admin.barcode, '690');
  assert.equal(admin.purchasePrice, 2);
  assert.equal(admin.initialStock, 10);
  assert.equal(admin.initialCost, 2, '初始成本留空按进货价');
  assert.equal(admin.hasMultiSpec, false);
  for (const key of ['supplierName', 'brand', 'weight', 'origin', 'taxCode', 'images', 'remark', 'minStock', 'stockAlertEnabled', 'skuCode', 'category', 'spec']) assert.ok(key in admin, key);
  const allowed = new Set(['name', 'skuCode', 'category', 'images', 'remark', 'supplierName', 'brand', 'weight', 'origin', 'taxCode', 'stockAlertEnabled', 'minStock', 'primaryUnit', 'barcode', 'spec', 'retailPrice', 'wholesalePrice', 'purchasePrice', 'hasMultiSpec', 'initialStock', 'initialCost']);
  for (const key of Object.keys(admin)) assert.ok(allowed.has(key), `未知字段 ${key}`);
  // 服务器 createProductSchema 真实包含这些字段
  const server = read('../../src/app/api/products/route.ts');
  for (const key of allowed) assert.match(server, new RegExp(`\\b${key}: z\\.`), `服务器缺少字段 ${key}`);

  const staff = buildProductPayload(form, { canWritePurchasePrice: false, canWriteCostPrice: false, editing: false, hasMultiSpec: false });
  assert.equal('purchasePrice' in staff, false);
  assert.equal(staff.initialCost, 0);
  const edit = buildProductPayload(form, { canWritePurchasePrice: true, canWriteCostPrice: true, editing: true, hasMultiSpec: false });
  assert.equal('initialStock' in edit, false);
  assert.equal(edit.primaryUnit, '个');
  const multi = buildProductPayload(form, { canWritePurchasePrice: true, canWriteCostPrice: true, editing: true, hasMultiSpec: true });
  for (const key of ['barcode', 'retailPrice', 'purchasePrice', 'primaryUnit', 'spec']) assert.equal(key in multi, false, key);
  assert.equal(remarkCounter(''), '0/200');
  assert.ok(COMMON_UNITS.includes('台'));
});

test('编辑商品回填：Decimal 字符串转数字，图片最多 5 张', () => {
  const form = productFormFromProduct({ name: 'A', primaryUnit: '台', retailPrice: '12.50', minStock: '3', stockAlertEnabled: true, images: ['/api/uploads/1.jpg', 2, '/api/uploads/2.jpg', 'a', 'b', 'c', 'd'], brand: null, taxCode: '1' });
  assert.equal(form.retailPrice, 12.5);
  assert.equal(form.minStock, 3);
  assert.equal(form.images.length, 5);
  assert.equal(form.brand, '');
  assert.equal(form.taxCode, '1');
});

test('扫码录入：条码已被其他商品使用时返回该商品（排除自身，兼容规格条码）', async () => {
  const items = [{ id: 'p1', name: '可乐', barcode: '6901234567892', variants: [] }, { id: 'p2', name: 'T恤', hasMultiSpec: true, variants: [{ id: 'v1', specName: '红/M', barcode: '6900000000018' }] }];
  const calls = [];
  const api = { get: async (path, query) => { calls.push([path, query]); return { items }; } };
  assert.deepEqual(await findProductByBarcode(api, ' 6901234567892 '), { id: 'p1', name: '可乐', specName: undefined });
  assert.deepEqual(calls[0], ['/api/products', { q: '6901234567892', page: 1, pageSize: 20 }]);
  assert.deepEqual(await findProductByBarcode(api, '6900000000018'), { id: 'p2', name: 'T恤', specName: '红/M' });
  assert.equal(await findProductByBarcode(api, '6901234567892', 'p1'), null);
  assert.equal(await findProductByBarcode(api, '1111111111111'), null);
  assert.equal(await findProductByBarcode(api, ''), null);
});

test('商品编辑页：✕/保存顶栏、扫码录入、多规格置灰提示电脑端、价格与库存分组、备注 0/200、更多信息', () => {
  const src = read('../app/src/pages/ProductEditor.tsx');
  for (const text of ['backIcon="close"', '扫码录入', '自动生成', '请在电脑端设置', '价格（¥）', '进货价', '零售价', '批发价', '初始库存', '初始成本', '库存预警', 'remarkCounter', '更多信息', '录入供应商、品牌等信息', '供应商', '品牌', '重量', '产地', '税收分类编码', '条码已存在', '打开该商品']) assert.ok(src.includes(text), text);
  assert.ok(!src.includes('AI批量录入'));
  const uploader = read('../app/src/components/ImageUploader.tsx');
  assert.match(uploader, /type="file" accept="image\/\*"/);
  assert.match(uploader, /api\.upload\(/);
});

test('图片上传：multipart 不手动设置 Content-Type；压缩尺寸与文件名', async () => {
  const calls = [];
  const api = createApiClient({ fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, headers: { get: () => null }, text: async () => JSON.stringify({ files: [{ filename: 'a.jpg', url: '/api/uploads/a.jpg' }] }) }; } });
  const saved = await api.upload(new Blob(['x'], { type: 'image/jpeg' }), 'p.jpg');
  assert.equal(saved.url, '/api/uploads/a.jpg');
  assert.equal(calls[0].url, '/api/uploads');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers, undefined);
  assert.ok(calls[0].init.body instanceof FormData);
  assert.ok(calls[0].init.body.get('file'));
  assert.deepEqual(fitWithin(4032, 3024), { width: 1600, height: 1200 });
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
  assert.equal(uploadFilename('IMG_0001.HEIC', 'image/jpeg'), 'IMG_0001.jpg');
  assert.equal(uploadFilename('logo.png', 'image/png'), 'logo.png');
  assert.equal(uploadFilename('photo.webp', 'image/webp'), 'photo.webp');
});

// ---------------------------------------------------------------- 店铺信息

test('店铺信息：只提交有变化的字段；入口按 settings.edit 门控（不再限管理员）；403 显示权限不足', () => {
  const initial = { shopName: '嘉恒', shopPhone: '1', shopAddress: '', shopLogoUrl: null };
  assert.deepEqual(shopSettingsPatch(initial, { ...initial }), {});
  assert.deepEqual(shopSettingsPatch(initial, { ...initial, shopName: ' 嘉恒二店 ', shopLogoUrl: '/api/uploads/l.png' }), { shopName: '嘉恒二店', shopLogoUrl: '/api/uploads/l.png' });
  const server = read('../../src/app/api/settings/route.ts');
  const validation = read('../../src/lib/settings-validation.ts');
  for (const key of ['shopName', 'shopAddress', 'shopPhone', 'shopLogoUrl']) assert.match(validation, new RegExp(`\\b${key}:\\s*z\\.`));
  // v2.1.91 起 PATCH /api/settings 不再整条路由 requireAdmin()：店铺信息等字段按 settings.edit 校验，
  // 主账号身份与安全类字段仍仅管理员，见 src/lib/settings-patch-permissions.ts。
  assert.match(server, /export async function PATCH[\s\S]*requireAuth\(\)/);
  assert.doesNotMatch(server, /export async function PATCH[\s\S]*requireAdmin\(\)/);
  assert.match(server, /settingsPatchPermissionGap\(Object\.keys\(data\)/);
  assert.match(server, /hasPermission\(auth\.user, 'settings\.edit'\)/);
  assert.match(server, /settingsPatchPermissionMessage\(permissionGap\)[\s\S]{0,80}status: 403/);
  const patchPermissions = read('../../src/lib/settings-patch-permissions.ts');
  assert.match(patchPermissions, /required: 'settings\.edit'/);
  assert.match(patchPermissions, /ADMIN_ONLY_SETTINGS_FIELDS/);
  assert.match(server, /validateSettingsPatch\(body\)/);
  assert.ok(ROUTE_PATTERNS.includes('/settings/shop'));
  assert.equal(resolveRoute('#/settings/shop').pattern, '/settings/shop');
  const page = read('../app/src/pages/ShopEdit.tsx');
  assert.match(page, /api\.patch<[^>]*>\('\/api\/settings', patch\)/);
  assert.match(page, /status === 403/);
  assert.match(page, /权限不足/);
  const mine = read('../app/src/pages/Mine.tsx');
  assert.match(mine, /const canEditShop = can\('settings\.edit'\)/);
  assert.match(mine, /canEditShop \|\| canViewAuditLogs \? \([\s\S]*navigate\('\/settings\/shop'\)/);
});
