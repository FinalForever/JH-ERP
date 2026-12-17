import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MASKED_MONEY_TEXT, printCellText, printMoneyText } from '../src/lib/print-geometry';

/**
 * v2.1.93 单测（第 1–7、10 项）：桌面打包、进货改单的进货价权限、改单切往来方的软删除闸门、
 * 导入备注脱敏、前端防重入与错误提示、打印/文字分享的金额脱敏
 *
 *  1. `desktop/package.json` 的 `build.files` 缺 `print-sandbox.js`：`npm run build:win` 产物启动即崩。
 *  2. `PUT /api/purchases/[id]` 无 `sensitive.purchasePrice` 时前端回传的单价是空值 → 旧代码把整单单价写成 0。
 *  3. 销售改单**切客户**时原客户欠款要回滚，原客户已软删除时旧代码只检查新客户 → 余额写回已删档案。
 *  4. 进货改单**切供应商**时同理，旧代码只检查新供应商。
 *  5. 商品 Excel 导入（多规格覆盖更新）漏了备注的 `sensitive.customerAddress` 判断。
 *  6. `PurchasesView` 的 Alt+S 绕过按钮 disabled → 重复入库；缺少同步防重锁。
 *  7. `FinanceOrderManager.handleSave` / `uploadFiles` 缺 `catch`：网络失败被静默吞掉。
 * 10. 移动端打印/文字分享把被权限剔除的金额印成 ¥0.00（或不印），要统一成 ***。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
/** 去掉注释，避免注释里引用的旧代码被断言当成实现 */
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 1. 桌面打包清单

test('v2.1.93 #1 桌面打包清单覆盖 main.js 的每一个本地 require（print-sandbox.js 不再缺失）', () => {
  const pkg = JSON.parse(read('desktop/package.json')) as { build: { files: string[] } };
  const files = pkg.build.files;
  assert.ok(files.includes('print-sandbox.js'), 'build.files 必须包含 print-sandbox.js');
  assert.ok(files.includes('main.js') && files.includes('preload.js'), '入口文件仍在清单里');

  // 反过来查：只要 main.js require 了本地模块，该文件就必须在打包清单里，
  // 否则「开发能跑、装完就崩」的下一个模块还会再犯。
  const main = codeOnly(read('desktop/main.js'));
  const required = [...main.matchAll(/require\('\.\/([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(required.length >= 7, `main.js 的本地 require 数量异常：${required.join(',')}`);
  for (const name of required) {
    const file = name.endsWith('.js') ? name : `${name}.js`;
    assert.ok(existsSync(path.join('desktop', file)), `desktop/${file} 不存在`);
    assert.ok(files.includes(file), `build.files 缺少 desktop/${file}`);
  }
  // 这些模块是运行期直接 require 的（不是懒加载），必须进 files
  for (const name of ['print-sandbox.js', 'print-options.js', 'native-print.js', 'trusted-sender.js', 'navigation.js', 'idle-lock.js', 'zip-transfer.js', 'printer-profiles.js']) {
    assert.ok(files.includes(name), `build.files 缺少 ${name}`);
  }
});

// ================================================================ 2. 进货改单的进货价权限

test('v2.1.93 #2 进货改单：无 sensitive.purchasePrice 时按行沿用原单价，新增行直接拒绝', () => {
  const route = codeOnly(read('src/app/api/purchases/[id]/route.ts'));
  assert.match(
    route,
    /const canWritePurchaseUnitPrice = hasPermission\(auth\.user, 'sensitive\.purchasePrice'\);/,
    '后端自己判进货价权限，不靠前端'
  );
  assert.match(route, /const purchaseLineKey = \(row: \{ productId: string; variantId\?: string \| null; unit\?: string \| null; unitRate\?: unknown \}\) =>/, '行身份（商品+规格+单位+换算率）');
  // v2.1.93（第三批）：同 key 多行原单价不同时必须按行一一对应，Map<string, number[]> 整列保存
  assert.match(route, /const existingUnitPricesByLine = new Map<string, number\[\]>\(\);/, '先收集原单每行单价（整列）');
  assert.match(
    route,
    /if \(!canWritePurchaseUnitPrice && !existingUnitPricesByLine\.has\(purchaseLineKey\(row\)\)\) \{\s*\n\s*throw new Error\(`第 \$\{idx \+ 1\} 行没有可沿用的进货单价/,
    '无权时新增行/改单位没有原价可沿用 → 400 拒绝，不能写成 0'
  );
  assert.match(
    route,
    /const unitPrice = canWritePurchaseUnitPrice \? round2\(row\.unitPrice\) : round2\(takeExistingUnitPrice\(row, idx\)\);/,
    '落库单价：有权用请求值，无权按行取回原单值'
  );
  // 写库字段用的是算好的 unitPrice（不是原始的 row.unitPrice）
  assert.match(route, /(?:qty: round2\(row\.qty\)|qty),\s*\n\s*unitPrice,\s*\n\s*amount,/, 'itemsData 使用沿用后的 unitPrice');
  assert.doesNotMatch(route, /unitPrice: round2\(row\.unitPrice\),/, '旧写法（直接落地请求单价）已移除');
});

test('v2.1.93 #2 前端：编辑进货单入口要「查看进货价」，单价字段判空', () => {
  const view = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  assert.match(view, /const canEditPurchaseOrder = canEditPurchase && canSeePurchasePrice;/, '入口同时要求 purchases.edit 与 sensitive.purchasePrice');
  assert.equal((view.match(/canEditPurchaseOrder &&/g) || []).length, 2, '「修改」按钮与详情页编辑入口都换成新门控');
  assert.doesNotMatch(view, /\{!isVoided && canEditPurchase && \(/, '旧的三处门控不残留');
  assert.match(view, /if \(!canSeePurchasePrice\) \{\s*\n\s*appAlert\('没有「查看进货价」权限，不能修改进货单；请联系管理员授予权限'\);/, 'openEditOrder 自身也拦（快捷键/直接调用）');
  assert.equal((view.match(/unitPrice: String\(it\.unitPrice \?\? ''\)/g) || []).length, 2, '两处 String(it.unitPrice) 都判空');
  assert.doesNotMatch(view, /unitPrice: String\(it\.unitPrice\)/, '不再把 undefined 变成 "undefined"');
});

// ================================================================ 3 & 4. 改单切往来方

test('v2.1.93 #3 销售改单切客户：锁后读原客户 isActive，回滚欠款写回已删档案要拦', () => {
  const source = codeOnly(read('src/app/api/sales/[id]/route.ts'));
  const put = source.slice(source.indexOf('export async function PUT'));
  const lock = put.indexOf('await lockCustomers(tx, [oldOrder.customerId, newCustomerId]);');
  const readOld = put.indexOf('const oldCust = newCustomerId === oldOrder.customerId');
  const gate = put.indexOf("editPartyBalanceBlockReason(\n          'customer',\n          oldCust,");
  assert.ok(lock >= 0, '客户行锁仍在');
  assert.ok(readOld > lock, '原客户 isActive 必须在锁后重读');
  assert.ok(gate > readOld, '闸门在原客户读取之后');
  assert.match(put, /if \(newCustomerId !== oldOrder\.customerId\) \{[\s\S]{0,900}?editPartyBalanceBlockReason\(\s*\n\s*'customer',\s*\n\s*oldCust,/, '闸门在「切换客户」分支里');
  assert.match(put, /const switchRollbackDebt = postsOldLedgerForSwitch \? round2\(Number\(oldOrder\.unpaidAmount\)\) : 0;/, '只有已生效单据才有台账要回滚');
  assert.match(put, /round2\(oldOrder\.orderType === 'RETURN' \? switchRollbackDebt : -switchRollbackDebt\)/, '退货单回滚方向相反');
  assert.match(put, /const oldCustomerBlockReason = editPartyBalanceBlockReason\(/, '与未切换时的 v2.1.91 闸门同名同口径');
});

test('v2.1.93 #4 进货改单切供应商：锁后读原供应商 isActive，未付应付冲回已删档案要拦', () => {
  const source = codeOnly(read('src/app/api/purchases/[id]/route.ts'));
  const put = source.slice(source.indexOf('export async function PUT'));
  const lock = put.indexOf('await lockSuppliers(tx, [existing.supplierId, d.supplierId]);');
  const readOld = put.indexOf('const oldSup = existing.supplierId === d.supplierId');
  const gate = put.indexOf("editPartyBalanceBlockReason('supplier', oldSup, round2(-oldUnpaidForSwitch))");
  assert.ok(lock >= 0 && readOld > lock, '原供应商 isActive 必须在 lockSuppliers 之后读');
  assert.ok(gate > readOld, '闸门在原供应商读取之后');
  assert.match(put, /const oldUnpaidForSwitch = round2\(Number\(existing\.unpaidAmount\)\);/, '按原单未付金额判定净变动');
  assert.match(put, /if \(oldSupplierBlockReason\) throw new Error\(oldSupplierBlockReason\);/, '拦截时抛出统一文案');
});

// ================================================================ 5. 导入备注脱敏

test('v2.1.93 #5 商品导入：多规格覆盖更新 remark 也要 sensitive.customerAddress（与单规格对齐）', () => {
  const route = codeOnly(read('src/app/api/products/import/route.ts'));
  const single = route.match(/\.\.\.\(hasValue\(row, 'remark'\) && hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \{ remark \} : \{\}\),/);
  const multi = route.match(/\.\.\.\(rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'remark'\)\) && hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \{ remark: first\.remark \} : \{\}\),/);
  assert.ok(single, '单规格分支已有权限判断');
  assert.ok(multi, '多规格分支补上同一个权限判断');
  assert.doesNotMatch(route, /\.\.\.\(rows\.some\(\(x\) => hasValue\(ws\.getRow\(x\.rowNo\), 'remark'\)\) \? \{ remark: first\.remark \} : \{\}\),/, '旧的漏判写法已移除');
});

// ================================================================ 6. 进货保存防重入

test('v2.1.93 #6 进货录入 Alt+S 防重入：同步 savingRef 守住 handleSavePurchase', () => {
  const view = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  assert.match(view, /const savingRef = useRef\(false\);/, 'ref 锁而不是 state（state 在同一帧里还没更新）');
  const save = view.slice(view.indexOf('const handleSavePurchase = useCallback'), view.indexOf('useEffect(() => {\n    if (mode !== \'create\' && mode !== \'edit\') return;'));
  assert.match(save, /if \(savingRef\.current\) return;/, '入口判锁');
  assert.ok(save.indexOf('if (savingRef.current) return;') < save.indexOf('setSaving(true);'), '判锁在任何 await 之前');
  assert.match(save, /savingRef\.current = true;\s*\n\s*setSaving\(true\);/, '开始保存时上锁');
  assert.match(save, /finally \{\s*\n\s*savingRef\.current = false;\s*\n\s*setSaving\(false\);/, 'finally 复位');
  // Alt+S 仍然直接调用 handleSavePurchase（靠 ref 拦，不靠按钮 disabled）
  assert.match(view, /if \(e\.altKey && e\.key\.toLowerCase\(\) === 's'\) \{\s*\n\s*e\.preventDefault\(\);\s*\n\s*handleSavePurchase\(\);/, '快捷键入口不变');
});

// ================================================================ 7. 收付款保存与附件上传的错误提示

test('v2.1.93 #7 收付款单：handleSave 防重入 + catch 弹提示，uploadFiles 不再静默失败', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(code, /const savingRef = useRef\(false\);/, '同步防重锁');
  const save = code.slice(code.indexOf('const handleSave = useCallback'), code.indexOf('// 快捷键 Alt+S 保存 / Alt+D 保存并打印'));
  assert.match(save, /if \(savingRef\.current\) return;/, '入口判锁（Alt+S / Alt+D 都会走到这里）');
  assert.match(save, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '容忍非 JSON 响应');
  assert.match(save, /\} catch \(err\) \{[\s\S]{0,200}?setFormError\(err instanceof Error && err\.message \? `保存失败：\$\{err\.message\}` : '保存失败，请检查服务器连接'\);/, '补 catch（旧代码只有 finally）');
  assert.match(save, /finally \{\s*\n\s*savingRef\.current = false;\s*\n\s*setSaving\(false\);/, 'finally 复位');

  const upload = code.slice(code.indexOf('async function uploadFiles(files'), code.indexOf('function applyFinanceOrderToForm'));
  assert.match(upload, /\} catch \(err\) \{[\s\S]{0,200}?await appAlert\(err instanceof Error && err\.message \? `上传附件失败：\$\{err\.message\}` : '上传附件失败，请检查服务器连接'\);/, '上传失败要弹提示');
  assert.match(upload, /finally \{\s*\n\s*(?:uploadBusyRef\.current = false;\s*\n\s*)?setUploading\(false\);/, 'finally 仍在');
});

// ================================================================ 10. 金额脱敏：打印与文字分享

test('v2.1.93 #10 打印单元格：单价/金额缺失（NaN）印 ***，不再印 0.00', () => {
  const row = { lineNo: 1, productName: '螺丝', spec: '', skuCode: '', unit: '个', qty: 2, unitPrice: Number.NaN, amount: Number.NaN, remark: '' };
  assert.equal(printCellText(row, 'unitPrice'), MASKED_MONEY_TEXT);
  assert.equal(printCellText(row, 'amount'), MASKED_MONEY_TEXT);
  assert.equal(printCellText({ ...row, unitPrice: 0, amount: 0 }, 'unitPrice'), '0.00', '真的 0 照常印 0.00');
  assert.equal(printCellText({ ...row, unitPrice: 12.5, amount: 25 }, 'amount'), '25.00', '有值时格式不变');
  assert.equal(MASKED_MONEY_TEXT, '***');
});

test('v2.1.93 #10 printMoneyText：缺失与无权都是 ***，真 0 仍是 0.00', () => {
  assert.equal(printMoneyText(undefined), '***');
  assert.equal(printMoneyText(null), '***');
  assert.equal(printMoneyText(''), '***');
  assert.equal(printMoneyText(Number.NaN), '***');
  assert.equal(printMoneyText(0), '0.00');
  assert.equal(printMoneyText(1234.5), '1,234.50');
  assert.equal(printMoneyText(100, true), '***', '无权时印 ***，即使值已经在手');
});
