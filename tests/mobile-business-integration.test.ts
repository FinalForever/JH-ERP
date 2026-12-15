import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(path, 'utf8');

test('mobile business scan buttons route through established barcode/search handlers', () => {
  const sales = source('src/components/modules/SalesOrderEditor.tsx');
  const stock = source('src/components/modules/InventoryView.tsx');
  const purchase = source('src/components/modules/PurchasesView.tsx');
  const products = source('src/components/modules/ProductsView.tsx');
  const productEditor = source('src/components/modules/ProductEditor.tsx');
  assert.match(sales, /MobileScanButton[\s\S]*?resolveScannedBarcode\(idx, code\)/);
  assert.match(stock, /MobileScanButton[\s\S]*?setProductSearch\(code\)/);
  assert.match(purchase, /MobileScanButton[\s\S]*?searchProductsForRow\(idx, code\)/);
  assert.match(products, /<MobileScanButton[\s\S]*?onScan=\{applyScannedProductCode\}/);
  assert.match(productEditor, /<MobileScanButton compact label="扫描条码填入" onScan=\{\(code\) => updateCell\(r\.key, u\.slot, 'barcode', code\)\} \/>/);
});

test('mobile PDF export shares server-generated PDF; order print marks printed only after bridge success', () => {
  const pdf = source('src/lib/export-pdf.ts');
  const print = source('src/components/PrintOrderModal.tsx');
  assert.match(pdf, /fetch\('\/api\/export\/pdf'/);
  assert.match(pdf, /bridge\.sharePdf/);
  assert.match(print, /mobileBridge\.printPdf/);
  // v2.1.92：markPrinted 改为返回是否保存成功（失败时提示「已打印标记保存失败」），仍在 bridge 成功后才调用
  assert.match(print, /if \(result\.ok\) \{ const marked = await markPrinted\(\)/);
});

test('mobile bridge captures server token field names and renewed system-init response header', () => {
  const bridge = source('mobile/www/erp-mobile-bridge.js');
  const proxy = source('src/proxy.ts');
  assert.match(bridge, /data\.mobileElevatedToken/);
  assert.match(bridge, /data\.mobileSystemInitToken/);
  assert.match(bridge, /response\.headers\.get\('X-JH-System-Init-Token'\)/);
  assert.match(proxy, /trustedMobilePreflightClient\(request\.headers\)/);
  assert.match(proxy, /if \(!mobileTrusted && !isMutationOriginAllowed/);
  assert.match(proxy, /Access-Control-Expose-Headers', 'X-JH-System-Init-Token, Content-Disposition'/);
});

test('App 内置移动端界面由 mobile/app 独立构建，服务器渲染仍要求请求级 CSP nonce', () => {
  const build = source('mobile/scripts/build-mobile-ui.mjs');
  const viteConfig = source('mobile/app/vite.config.ts');
  const main = source('mobile/app/src/main.tsx');
  const serverProvider = source('src/lib/csp-nonce.tsx');
  assert.match(build, /vite\.js'\), 'build'/);
  assert.match(viteConfig, /outDir: path\.join\(mobileDir, 'www\/erp'\)/);
  assert.match(main, /<CspNonceProvider nonce=\{localNonce\(\)\}>/);
  assert.ok(serverProvider.includes("if (!/^[A-Za-z0-9+/]{16,128}={0,2}$/.test(nonce))"));
});
