import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { assertPurchasePostingWithinLimit, calculatePurchaseInventoryPosting } from '../src/lib/purchase-inventory';
import { toBaseUnitPrice } from '../src/lib/customer-price';

/**
 * v2.1.98 回归单测：15 项全仓审查清单里的后端 / 核心库 / Web 前端部分
 * （第 1、11、13–15 项的移动端/原生部分见 mobile/tests/v2.1.98-mobile-native-locks.test.mjs）
 *
 *  2. 销售导入：单据总数量与规格/单规格入库后库存的上限校验。
 *  3. 进货开单与改单/作废：afterQty、totalStock、unitBasePrice、weightedCost 落库前上限校验。
 *  4. 销售开单/改单/作废、采购退货/作废与 toBaseUnitPrice 的上限校验。
 *  5. AttachmentUploader 补 uploadingRef / urlsRef。
 *  6. ProductMultiSpecEditor 补 uploadingRef / variantsRef。
 *  7. CustomersView 补 closeCustomerView，关闭与卸载作废客户详情请求。
 *  8. FinanceOrderManager 在开单/返回列表/卸载时作废 detailSeq + detailAbortRef。
 *  9. PurchasesView 补 invalidateOrderDetail，返回列表/切换子标签/卸载统一作废。
 * 10. DesktopIdleLockGate / DesktopIdleLockSettings 补同步 busyRef。
 * 12. PrintTemplateEditor 补 uploadBusyRef / elementsRef。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) || []).length;

// ================================================================ 3. 进货入库上限

test('v2.1.98 #3 assertPurchasePostingWithinLimit 拦截超限的 afterQty / unitBasePrice / weightedCost 并带商品名', () => {
  const ok = calculatePurchaseInventoryPosting({ beforeQty: 10, currentCost: 5, qty: 2, unitRate: 1, unitPrice: 8 });
  assert.doesNotThrow(() => assertPurchasePostingWithinLimit('测试商品', ok));
  assert.throws(
    () => assertPurchasePostingWithinLimit('测试商品', { ...ok, afterQty: 1e10 }),
    /商品“测试商品”.*超出可处理范围/,
  );
  assert.throws(
    () => assertPurchasePostingWithinLimit('测试商品', { ...ok, unitBasePrice: 1e10 }),
    /商品“测试商品”.*折算后的进货单价.*超出可处理范围/,
  );
  assert.throws(
    () => assertPurchasePostingWithinLimit('测试商品', { ...ok, weightedCost: 1e10 }),
    /商品“测试商品”.*移动加权成本.*超出可处理范围/,
  );
  // 换算率小至 0.0001 + 单价接近 12,2 上限：折算后的单位进货价溢出
  const hugeUnitPrice = calculatePurchaseInventoryPosting({ beforeQty: 0, currentCost: 0, qty: 1, unitRate: 0.0001, unitPrice: 9_999_999_999.99 });
  assert.throws(() => assertPurchasePostingWithinLimit('规格甲', hugeUnitPrice), /折算后的进货单价/);
});

test('v2.1.98 #3 进货开单与改单/作废路由在写库前统一校验 afterQty / totalStock / 成本', () => {
  const create = codeOnly(read('src/app/api/purchases/route.ts'));
  assert.equal(count(create, /assertPurchasePostingWithinLimit\(item\.productName, posting\);/g), 2, '开单的单规格与多规格分支都要校验');
  assert.ok(create.indexOf('assertPurchasePostingWithinLimit(item.productName, posting);') < create.indexOf('await tx.productVariant.update'), '多规格分支必须在写库前校验');
  assert.ok(count(create, /exceedsDecimalLimit\(totalStock, MAX_DECIMAL_12_2\)/g) >= 1, '多规格 totalStock 未拦上限');

  const detail = codeOnly(read('src/app/api/purchases/[id]/route.ts'));
  assert.equal(count(detail, /assertPurchasePostingWithinLimit\(item\.productName, posting\);/g), 2, '改单的单规格与多规格分支都要校验');
  assert.ok(count(detail, /exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)/g) >= 4, '改单回滚/新入库与作废的 afterQty 都要拦');
  assert.ok(count(detail, /exceedsDecimalLimit\(totalStock, MAX_DECIMAL_12_2\)/g) >= 5, '改单回滚/恢复/入库与作废的 totalStock 都要拦');
  assert.match(detail, /多规格商品“\$\{item\.productName\}”的规格库存合计超出可处理范围/, '错误要带商品名');
});

// ================================================================ 4. 销售 / 退货上限

test('v2.1.98 #2 销售导入拦单据总数量与规格/单规格入库后库存上限', () => {
  const code = codeOnly(read('src/app/api/sales/import/route.ts'));
  assert.match(code, /const totalQty = round2\(resolvedItems\.reduce\(\(s, x\) => s \+ x\.qty, 0\)\);\s*assertQtyWithinLimit\(totalQty, '销售单总数量'\);/, '缺单据总数量上限');
  assert.match(code, /if \(exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)\) throw new Error\(`规格“\$\{item\.spec \|\| item\.productName\}”入库后库存超出可处理范围/, '多规格 afterQty 未拦');
  assert.match(code, /if \(exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)\) throw new Error\(`商品“\$\{item\.productName\}”入库后库存超出可处理范围/, '单规格 afterQty 未拦');
  assert.ok(code.indexOf('if (exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2))') < code.indexOf('await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQty: afterQty } });'), 'afterQty 必须在写库前拦');
});

test('v2.1.98 #4 销售开单/改单/作废、采购退货与基准成交价都拦写入上限', () => {
  const sales = codeOnly(read('src/app/api/sales/route.ts'));
  assert.equal(count(sales, /if \(exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)\)/g), 2, '销售开单的规格/单规格 afterQty 都要拦');
  assert.match(sales, /if \(exceedsDecimalLimit\(currentQty, MAX_DECIMAL_12_2\)\) throw new Error\(`多规格商品“\$\{lockedProd\.name\}”的规格库存合计/, '多规格汇总库存未拦');
  assert.match(sales, /if \(exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)\)[\s\S]{0,400}await tx\.productVariant\.update\(\{ where: \{ id: item\.variantId \}, data: \{ stockQty: afterQty \} \}\)/, '规格 afterQty 必须在写库前拦');

  const salesDetail = codeOnly(read('src/app/api/sales/[id]/route.ts'));
  assert.ok(count(salesDetail, /if \(exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)\)/g) >= 3, '改单回滚/应用与作废的规格 afterQty 都要拦');
  assert.ok(count(salesDetail, /if \(exceedsDecimalLimit\(after, MAX_DECIMAL_12_2\)\)/g) >= 3, '改单回滚/应用与作废的单规格 after 都要拦');
  assert.ok(count(salesDetail, /if \(exceedsDecimalLimit\((cur|finalQty), MAX_DECIMAL_12_2\)\)/g) >= 2, '作废与改单终态的多规格汇总库存都要拦');

  const retCreate = codeOnly(read('src/app/api/purchases/returns/route.ts'));
  assert.equal(count(retCreate, /exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)/g), 2, '采购退货的规格/单规格 afterQty 都要拦');
  assert.match(retCreate, /if \(exceedsDecimalLimit\(parentQty, MAX_DECIMAL_12_2\)\) throw new Error\(`多规格商品“\$\{line\.source\.productName\}”的规格库存合计/, '采购退货的多规格汇总库存未拦');

  const retVoid = codeOnly(read('src/app/api/purchases/returns/[id]/route.ts'));
  assert.equal(count(retVoid, /exceedsDecimalLimit\(afterQty, MAX_DECIMAL_12_2\)/g), 2, '采购退货作废的规格/单规格 afterQty 都要拦');
  assert.match(retVoid, /if \(exceedsDecimalLimit\(parentQty, MAX_DECIMAL_12_2\)\) throw new Error\(`多规格商品“\$\{item\.productName\}”的规格库存合计/, '采购退货作废的多规格汇总库存未拦');

  assert.equal(toBaseUnitPrice(120, 12), 10, '正常折算不受影响');
  assert.equal(toBaseUnitPrice(100, 1), 100);
  assert.throws(() => toBaseUnitPrice(9_999_999_999.99, 0.0001), /折算后的基准成交价.*超出可处理范围/);
});

// ================================================================ 5. AttachmentUploader

test('v2.1.98 #5 AttachmentUploader 补同步 uploadingRef 与最新 urlsRef', () => {
  const code = codeOnly(read('src/components/AttachmentUploader.tsx'));
  assert.match(code, /const uploadingRef = useRef\(false\);/);
  assert.match(code, /const urlsRef = useRef\(urls\);/);
  assert.match(code, /urlsRef\.current = urls;/);
  const body = sliceBetween(code, 'async function uploadFiles(', 'function handlePaste(');
  const guard = body.indexOf('if (uploadingRef.current) return;');
  const lock = body.indexOf('uploadingRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并同步上锁');
  assert.ok(body.indexOf('urlsRef.current.length + files.length > maxCount') > 0, '额度要按最新列表算');
  assert.match(body, /const next = \[\.\.\.urlsRef\.current, \.\.\.result\.urls\]\.slice\(0, maxCount\);/, '完成时要基于最新列表拼接');
  assert.match(body, /finally \{\s*uploadingRef\.current = false;/s, 'finally 必须复位');
});

// ================================================================ 6. ProductMultiSpecEditor

test('v2.1.98 #6 ProductMultiSpecEditor 补同步 uploadingRef 与最新 variantsRef', () => {
  const code = codeOnly(read('src/components/ProductMultiSpecEditor.tsx'));
  assert.match(code, /const uploadingRef = useRef\(false\);/);
  assert.match(code, /const variantsRef = useRef\(variants\);/);
  assert.match(code, /variantsRef\.current = variants;/);
  const body = sliceBetween(code, 'async function handleUploadSpecImage(', 'const totalStock =');
  const guard = body.indexOf('if (uploadingRef.current) return;');
  const lock = body.indexOf('uploadingRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并上锁');
  assert.match(body, /const current = variantsRef\.current;[\s\S]*?onChangeRef\.current\(current\.map\(\(v, i\) => \(i === resolvedIdx \? \{ \.\.\.v, image: result\.urls\[0\] \} : v\)\)\);/, '要基于最新规格数组按稳定标识回写图片');
  assert.match(body, /finally \{\s*uploadingRef\.current = false;\s*if \(mountedRef\.current\) setUploadingIdx\(null\);/s, 'finally 必须释放');
});

// ================================================================ 7. CustomersView 客户详情

test('v2.1.98 #7 CustomersView 新增 closeCustomerView，关闭与卸载都作废在途详情请求', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  const close = sliceBetween(code, 'function closeCustomerView()', 'async function submitCollect(');
  assert.match(close, /viewSeq\.current \+= 1;/, '必须递增 viewSeq');
  assert.match(close, /viewAbortRef\.current\?\.abort\(\);/, '必须 abort');
  assert.match(close, /viewAbortRef\.current = null;/);
  assert.match(close, /setViewCustomerLoading\(false\);/);
  assert.match(close, /setViewCustomer\(null\);/);
  assert.match(close, /setViewCustomerError\(''\);/);
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', 'const updateColumns');
  assert.match(cleanup, /viewSeq\.current \+= 1;/, '卸载 cleanup 要作废详情序号');
  assert.match(cleanup, /viewAbortRef\.current\?\.abort\(\);/, '卸载 cleanup 要 abort');
  assert.equal(count(code, /onClick=\{closeCustomerView\}/g), 2, '右上角与底部关闭按钮都走 closeCustomerView');
  assert.doesNotMatch(code, /onClick=\{\(\) => \{ setViewCustomer\(null\); setViewCustomerError\(''\); \}\}/, '旧的裸关闭要替换');
});

// ================================================================ 8. FinanceOrderManager

test('v2.1.98 #8 FinanceOrderManager 开单/返回列表/卸载统一作废 detailSeq 与 detailAbortRef', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  const invalidate = sliceBetween(code, 'function invalidateDetail()', 'function openCreateForm()');
  assert.match(invalidate, /detailSeq\.current \+= 1;/);
  assert.match(invalidate, /detailAbortRef\.current\?\.abort\(\);/);
  const create = sliceBetween(code, 'function openCreateForm()', 'async function openDetail(');
  assert.match(create, /function openCreateForm\(\) \{\s*invalidateDetail\(\);/, 'openCreateForm 入口要作废在途详情');
  assert.ok(count(code, /invalidateDetail\(\); setMode\('list'\);/g) >= 2, '两个返回列表入口要作废详情请求');
  // v2.1.99：同一 cleanup 又追加了 listSeq / unpaidSeq / partiesSeq 的中止，detail 的两行顺序不变
  assert.match(code, /useEffect\(\(\) => \(\) => \{\s*detailSeq\.current \+= 1;\s*detailAbortRef\.current\?\.abort\(\);\s*detailAbortRef\.current = null;[\s\S]*?\}, \[\]\);/, '卸载 cleanup 要作废并 abort');
});

// ================================================================ 9. PurchasesView

test('v2.1.98 #9 PurchasesView 新增 invalidateOrderDetail，返回列表/切换子标签/卸载统一调用', () => {
  const code = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  const invalidate = sliceBetween(code, 'const invalidateOrderDetail = useCallback(() => {', '}, []);');
  assert.match(invalidate, /orderDetailSeq\.current \+= 1;/);
  assert.match(invalidate, /orderDetailAbortRef\.current\?\.abort\(\);/);
  assert.match(invalidate, /orderDetailAbortRef\.current = null;/);
  assert.ok(count(code, /onClick=\{\(\) => \{ invalidateOrderDetail\(\); setMode\('list'\); \}\}/g) >= 2, '查看与开单/改单的返回列表入口要调用');
  // v2.2.01：两个供应商入口与采购退货子标签改走 switchSubTab，切标签时作废前一个子页的在途列表并调用 invalidateOrderDetail
  const switchTab = sliceBetween(code, 'const switchSubTab = useCallback((next:', 'const supplierBusyRef');
  assert.match(switchTab, /invalidateOrderDetail\(\);/, '切子标签也要作废单据详情');
  assert.equal(count(code, /onClick=\{\(\) => switchSubTab\('suppliers'\)\}/g), 2, '两个供应商入口要调用');
  assert.equal(count(code, /onClick=\{\(\) => switchSubTab\('returns'\)\}/g), 1, '采购退货子标签要调用');
  assert.match(code, /useEffect\(\(\) => \(\) => \{ invalidateOrderDetail\(\); \}, \[invalidateOrderDetail\]\);/, '卸载 cleanup 要调用');
});

// ================================================================ 10. 桌面闲置锁

test('v2.1.98 #10 DesktopIdleLockGate 的 handleUnlock 补同步 busyRef', () => {
  const code = codeOnly(read('src/components/DesktopIdleLockGate.tsx'));
  assert.match(code, /const busyRef = useRef\(false\);/);
  const body = sliceBetween(code, 'async function handleUnlock(', 'if (!supported || !locked)');
  const guard = body.indexOf('if (busyRef.current) return;');
  const lock = body.indexOf('busyRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并同步上锁');
  assert.ok(lock < body.indexOf('setWorking(true);'), '先上锁再置 state');
  assert.match(body, /finally \{\s*busyRef\.current = false;\s*setWorking\(false\);/s, 'finally 必须复位');
});

test('v2.1.98 #10 DesktopIdleLockSettings 四个写操作共用同步 busyRef，校验早退在上锁前', () => {
  const code = codeOnly(read('src/components/modules/DesktopIdleLockSettings.tsx'));
  assert.match(code, /const busyRef = useRef\(false\);/);
  for (const [fn, end] of [
    ['async function saveSettings()', 'async function handleSetPin('],
    ['async function handleSetPin(', 'async function handleRegisterHello()'],
    ['async function handleRegisterHello()', 'async function handleClearHello('],
    ['async function handleClearHello(', 'if (!loaded || !visible'],
  ] as const) {
    const body = sliceBetween(code, fn, end);
    const guard = body.indexOf('if (busyRef.current) return;');
    const lock = body.indexOf('busyRef.current = true;');
    assert.ok(guard >= 0, `${fn} 缺入口判锁`);
    assert.ok(lock > guard, `${fn} 缺同步上锁`);
    assert.match(body, /finally \{\s*busyRef\.current = false;\s*setBusy\(false\);/s, `${fn} 缺 finally 复位`);
  }
  const setPin = sliceBetween(code, 'async function handleSetPin(', 'async function handleRegisterHello()');
  assert.ok(setPin.indexOf("setError('本机 PIN 必须为 4–12 位数字')") < setPin.indexOf('busyRef.current = true;'), 'PIN 校验早退必须在上锁前');
  const hello = sliceBetween(code, 'async function handleRegisterHello()', 'async function handleClearHello(');
  assert.ok(hello.indexOf("setError('请先输入当前账套登录密码以确认身份')") < hello.indexOf('busyRef.current = true;'), '空密码早退必须在上锁前');
});

// ================================================================ 12. PrintTemplateEditor

test('v2.1.98 #12 PrintTemplateEditor 上传模板图片补 uploadBusyRef 并基于 elementsRef 回写', () => {
  const code = codeOnly(read('src/components/print/PrintTemplateEditor.tsx'));
  assert.match(code, /const uploadBusyRef = useRef\(false\);/);
  assert.match(code, /const elementsRef = useRef\(elements\);/);
  assert.match(code, /elementsRef\.current = elements;/);
  const body = sliceBetween(code, 'async function handleUploadElementImage(', 'const canvasRef =');
  const guard = body.indexOf('if (uploadBusyRef.current) return;');
  const lock = body.indexOf('uploadBusyRef.current = true;');
  assert.ok(guard >= 0 && lock > guard, '入口要判锁并上锁');
  assert.match(body, /commitElements\(elementsRef\.current\.map\(\(item\) => \(item\.id === elId \? \{ \.\.\.item, imageUrl: uploadedUrl \} : item\)\)\);/, '完成时要基于最新画布元素回写');
  assert.match(body, /finally \{\s*uploadBusyRef\.current = false;\s*setUploadingImg\(false\);/s, 'finally 必须复位');
});
