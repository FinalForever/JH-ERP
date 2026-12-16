import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { NextResponse } from 'next/server';
import { withNoStore } from '../src/lib/api-cache';
import {
  MAX_DECIMAL_12_2,
  MAX_DECIMAL_12_4,
  assertDocumentAmountWithinLimit,
  assertLineAmountWithinLimit,
  assertQtyWithinLimit,
  assertUnitRateWithinLimit,
  exceedsDecimalLimit,
} from '../src/lib/order-amount-limits';
import { calculateOrderLineTotals } from '../src/lib/order-units';
import {
  ORDER_DELIVERY_ADDRESS_MAX,
  ORDER_DOC_REMARK_MAX,
  ORDER_ITEM_REMARK_MAX,
  ORDER_SHORT_TEXT_MAX,
  ORDER_TINY_TEXT_MAX,
} from '../src/lib/order-text-limits';
import {
  PRINT_TEMPLATE_FOOTER_HEIGHT_MM,
  PRINT_TEMPLATE_HEIGHT_MM,
  PRINT_TEMPLATE_MARGIN_MM,
  PRINT_TEMPLATE_NAME_MAX,
  PRINT_TEMPLATE_WIDTH_MM,
} from '../src/lib/print-template-limits';
import { printTemplateFieldsSchema } from '../src/lib/print-template-schema';

/**
 * v2.1.93 单测：权限脱敏与缓存（第 1–12 项）
 *
 *  1. 客户「校准欠款」入口只看 `customers.recalcDebt`，后端还要求 `sensitive.customerDebt` → 点进去 403。
 *  2. 收付款单详情的附件上传入口只判了「未作废」，只有 `finance.view` 的只读用户也能看到并触发上传。
 *  3. 消息中心「今日经营」不看 `sales.view` / `analytics.view`；`unpaidAmount` 被服务端剔除时渲染假 ¥0.00。
 *  4. 首页「最近单据」只有 `analytics.view` 时仍出现「全部 ›」且卡片可点 → 跳 `/sales` 403。
 *  5. 手机网页风格进货录入的「本单应付」不走 `<Amount>`，隐藏金额后仍显示真实金额。
 *  6. 对账单导出路由的 4 个错误分支没有 `Cache-Control: no-store`。
 *  7. Web 销售单详情「本单待收」在 `sensitive.unpaidAmount` 缺失时渲染假 ¥0.00。
 *  8. 客户对账单弹窗的期初/期末/口径/表尾欠款列在无 `sensitive.customerDebt` 时渲染假 ¥0.00 且自相矛盾。
 *  9. `qty` / `unitRate` / 行金额 / 单据合计没有 Decimal(12,2)/(12,4) 上限 → PostgreSQL 22003 → 500。
 * 10. 进货/销售单据文本字段没有 `.max()`。
 * 11. 员工/角色保存缺 `catch`、`res.json().catch()` 与防重入。
 * 12. 打印模板导入的范围比新建更严，「自己导出的模板导不回来」。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
/** 去掉注释，避免注释里写的旧代码被断言当成实现 */
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 1. 校准欠款入口

test('v2.1.93 #1 校准欠款入口与后端同口径：customers.recalcDebt + sensitive.customerDebt', () => {
  const view = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(
    view,
    /const canRecalcCustomerDebt = currentUser\.role === 'ADMIN' \|\| \(currentUser\.permissions\?\.\['customers\.recalcDebt'\] === true && currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true\);/,
    '前端不只判校准权限，还要看欠款权限'
  );
  // 紧邻的导出按钮已经是同一个双重口径，两个写操作按钮不能一个宽一个严
  assert.match(
    view,
    /const canExportCustomers = currentUser\.role === 'ADMIN' \|\| \(currentUser\.permissions\?\.\['customers\.export'\] === true && currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true\);/,
    '与导出按钮同口径'
  );
  const route = codeOnly(read('src/app/api/customers/recalc-debt/route.ts'));
  assert.match(route, /requirePermission\(auth\.user, 'customers\.recalcDebt'\)/, '后端要求校准权限');
  assert.match(route, /requirePermission\(auth\.user, 'sensitive\.customerDebt'\)/, '后端同时要求欠款权限');
});

// ================================================================ 2. 收付款单附件上传

test('v2.1.93 #2 收付款单附件：只读用户没有上传入口，且 uploadFiles 不会先上传文件再 403', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(
    code,
    /\{!isVoided && canMutate && \(detailOrder\.attachments \|\| \[\]\)\.length < 5 && \(/,
    '上传入口同时要求 canMutate'
  );
  const upload = code.slice(code.indexOf('async function uploadFiles(files'), code.indexOf('function applyFinanceOrderToForm'));
  const guardIndex = upload.indexOf("if (target === 'detail' && !canMutate)");
  const firstUploadIndex = upload.indexOf('uploadFilesToServer');
  assert.ok(guardIndex >= 0, 'uploadFiles 对 detail 目标要有权限早退');
  assert.ok(upload.includes('await appAlert('), '早退要给出提示，不是静默什么都不做');
  assert.ok(firstUploadIndex > guardIndex, '早退必须在上传文件（会产生孤儿文件）之前');
});

// ================================================================ 3 & 4 & 5. 移动端（详见 mobile/tests/v2.1.93-*.test.mjs 的同一批断言）

// ================================================================ 6. 对账单导出的错误分支禁缓存

test('v2.1.93 #6 对账单导出：4 个错误分支都带 no-store，withNoStore 真的改写响应头', () => {
  const route = codeOnly(read('src/app/api/finance/reconciliation/export/route.ts'));
  assert.match(route, /import \{ withNoStore \} from '@\/lib\/api-cache';/, '复用仓库统一的禁缓存工具');
  assert.match(route, /if \(auth\.error\) return withNoStore\(auth\.error\);/, '未登录分支');
  assert.match(route, /if \(permissionError0\) return withNoStore\(permissionError0\);/, '导出权限分支');
  assert.match(route, /if \(sensitivePermissionError\) return withNoStore\(sensitivePermissionError\);/, '欠款权限分支');
  assert.match(route, /if \(!dataRes\.ok\) return withNoStore\(dataRes\);/, '内层对账接口的失败响应');
  assert.doesNotMatch(route, /return (auth\.error|permissionError0|sensitivePermissionError|dataRes);/, '不能再有裸返回');

  const response = new NextResponse(JSON.stringify({ error: '无权限' }), { status: 403 });
  assert.equal(withNoStore(response).headers.get('Cache-Control'), 'private, no-store, max-age=0');
});

// ================================================================ 7. Web 销售单详情「本单待收」

test('v2.1.93 #7 销售单详情「本单待收」按 sensitive.unpaidAmount 门控，缺失时 *** 而不是 ¥0.00', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderDetailView.tsx'));
  assert.match(code, /const canSeeUnpaidAmount = hasUserPermission\(currentUser, 'sensitive\.unpaidAmount'\);/, '前端同口径');
  assert.match(
    code,
    /本单待收：<b className="font-mono text-red-600">\{canSeeUnpaidAmount && order\.unpaidAmount != null \? `¥\$\{fmtMoney\(order\.unpaidAmount\)\}` : '\*\*\*'\}<\/b>/,
    '无权限/字段缺失显示 ***'
  );
  assert.doesNotMatch(code, /本单待收：<b[^>]*>¥\{fmtMoney\(order\.unpaidAmount\)\}/, '不再直接格式化（undefined → 0.00）');
});

// ================================================================ 8. 客户对账单的欠款字段

test('v2.1.93 #8 客户对账单：期初/期末/口径/表尾欠款列统一按 sensitive.customerDebt 门控', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(
    code,
    /const stmtDebtText = \(value: number \| null \| undefined\) =>\s*\n\s*canSeeCustomerDebt && value !== null && value !== undefined && Number\.isFinite\(Number\(value\)\) \? `¥\$\{fmtMoney\(value\)\}` : '—';/,
    '欠款金额统一走 stmtDebtText（无权限 → —）'
  );
  // 期初 / 期末两张卡片
  assert.match(code, /期初欠款<\/div><div className="font-mono font-bold text-sm">\{stmtDebtText\(stmtSummary\.openingDebt\)\}/);
  assert.match(code, /期末欠款<\/div><div className="font-mono font-bold text-sm text-red-600">\{stmtDebtText\(stmtSummary\.closingDebt\)\}/);
  // 结算口径公式
  assert.match(code, /结算口径：期初 \{stmtDebtText\(stmtSummary\.openingDebt\)\}/);
  assert.match(code, /＝ 期末 \{stmtDebtText\(stmtSummary\.closingDebt\)\}/);
  assert.match(code, /\{!canSeeCustomerDebt && \(\s*\n\s*<span className="block text-slate-500">欠款余额字段/, '无权限时给出说明而不是假公式');
  assert.match(code, /\{canSeeCustomerDebt && Math\.abs\(stmtSummary\.currentDebtBalance - stmtSummary\.closingDebt\) > 0\.005 && \(/, '累计欠款提示也要门控');
  // 表尾（欠款增减 / 期末结余）与每行结余
  assert.match(code, /\{canSeeCustomerDebt \? fmtMoney\(stmtSummary\.periodDebt\) : '—'\}/, '表尾欠款增减');
  assert.match(code, /\{canSeeCustomerDebt \? `¥\$\{fmtMoney\(entry\.cumulativeDebt\)\}` : '—'\}/, '每行结余');
  assert.doesNotMatch(code, />\{fmtMoney\(stmtSummary\.periodDebt\)\}</, '表尾欠款增减不再可能印出 0.00');
});

// ================================================================ 9. 金额/数量上限

test('v2.1.93 #9 Decimal 上限常量与 prisma 列定义一致', () => {
  assert.equal(MAX_DECIMAL_12_2, 9_999_999_999.99, 'Decimal(12,2)');
  assert.equal(MAX_DECIMAL_12_4, 99_999_999.9999, 'Decimal(12,4)');
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /qty\s+Decimal\s+@db\.Decimal\(12, 2\)/);
  assert.match(schema, /unitRate\s+Decimal @default\(1\) @map\("unit_rate"\) @db\.Decimal\(12, 4\)/);
  assert.match(schema, /amount\s+Decimal @db\.Decimal\(12, 2\)/);
});

test('v2.1.93 #9 上限判定与断言函数', () => {
  assert.equal(exceedsDecimalLimit(MAX_DECIMAL_12_2, MAX_DECIMAL_12_2), false, '正好等于上限可以落库');
  assert.equal(exceedsDecimalLimit(MAX_DECIMAL_12_2 + 0.01, MAX_DECIMAL_12_2), true);
  assert.equal(exceedsDecimalLimit(Number.POSITIVE_INFINITY, MAX_DECIMAL_12_2), true, 'Infinity 也算超');
  assert.equal(exceedsDecimalLimit(Number.NaN, MAX_DECIMAL_12_2), true, 'NaN 也算超');
  assert.doesNotThrow(() => assertLineAmountWithinLimit(MAX_DECIMAL_12_2, 3));
  assert.throws(() => assertLineAmountWithinLimit(1e10, 3), /第 3 行金额超出可处理范围/);
  assert.throws(() => assertDocumentAmountWithinLimit(1e10, '应收金额'), /应收金额超出可处理范围/);
  assert.throws(() => assertQtyWithinLimit(1e10), /数量超出可处理范围/);
  assert.throws(() => assertUnitRateWithinLimit(1e8), /单位换算率超出可处理范围/);
  assert.doesNotThrow(() => assertUnitRateWithinLimit(MAX_DECIMAL_12_4));
});

test('v2.1.93 #9 行金额计算：数量/换算率/金额超限当场抛中文提示，不再等 PostgreSQL 22003', () => {
  // 合法的大单仍然能算（上限不是「随手收紧」）
  const huge = calculateOrderLineTotals({ qty: 9_999_999, unitRate: 1, unitPrice: 999, discountPercent: 100 });
  assert.equal(huge.amount, 9_989_999_001);
  assert.doesNotThrow(() => calculateOrderLineTotals({ qty: MAX_DECIMAL_12_2, unitRate: 1, unitPrice: 1 }));

  assert.throws(() => calculateOrderLineTotals({ qty: 1e10, unitRate: 1, unitPrice: 1 }), /数量超出可处理范围/);
  assert.throws(() => calculateOrderLineTotals({ qty: 1, unitRate: 1e8, unitPrice: 1 }), /单位换算率超出可处理范围/);
  assert.throws(
    () => calculateOrderLineTotals({ qty: 9_999, unitRate: 1, unitPrice: 9_999_999_999.99, discountPercent: 100 }),
    /第 1 行金额超出可处理范围/
  );
  assert.throws(
    () => calculateOrderLineTotals({ qty: 3, unitRate: 1, unitPrice: MAX_DECIMAL_12_2, lineNo: 4 }),
    /第 4 行金额超出可处理范围/,
    '提示里要给出真实行号'
  );
  // 数量 × 换算率也要装得进库存数量列
  assert.throws(
    () => calculateOrderLineTotals({ qty: 5_000_000_000, unitRate: 2, unitPrice: 0.01 }),
    /数量 × 单位换算率超出可处理范围/
  );
});

test('v2.1.93 #9 六个写接口都把 qty / unitRate / rate 补上 finite + 上限', () => {
  const files: Array<[string, RegExp, RegExp]> = [
    ['src/app/api/sales/route.ts', /qty: z\.number\(\)\.finite\(\)\.positive\('数量必须大于 0'\)\.max\(MAX_DECIMAL_12_2/, /unitRate: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_4/],
    ['src/app/api/sales/[id]/route.ts', /qty: z\.number\(\)\.finite\(\)\.positive\('数量必须大于 0'\)\.max\(MAX_DECIMAL_12_2/, /unitRate: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_4/],
    ['src/app/api/purchases/route.ts', /qty: z\.number\(\)\.finite\(\)\.positive\('数量必须大于 0'\)\.max\(MAX_DECIMAL_12_2/, /unitRate: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_4/],
    ['src/app/api/purchases/[id]/route.ts', /qty: z\.number\(\)\.finite\(\)\.positive\('数量必须大于 0'\)\.max\(MAX_DECIMAL_12_2/, /unitRate: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_4/],
  ];
  for (const [file, qtyPattern, ratePattern] of files) {
    const source = codeOnly(read(file));
    assert.match(source, qtyPattern, `${file} 的 qty 有上限`);
    assert.match(source, ratePattern, `${file} 的 unitRate 有上限`);
    assert.match(source, /assertDocumentAmountWithinLimit\(/, `${file} 校验单据级合计`);
  }

  const returns = codeOnly(read('src/app/api/purchases/returns/route.ts'));
  assert.match(returns, /qty: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_2, '退货数量超出可处理范围'\)/, '采购退货数量上限');
  assert.match(returns, /assertDocumentAmountWithinLimit\(total, '退货金额合计'\)/, '采购退货合计上限');

  const products = codeOnly(read('src/app/api/products/route.ts'));
  const ratePattern = /rate: z\.number\(\)\.finite\(\)\.positive\(\)\.max\(MAX_DECIMAL_12_4, '辅助单位换算率超出可处理范围'\),/g;
  assert.equal((products.match(ratePattern) || []).length, 2, 'multiUnits.rate 与 variants.subPrices.rate 都有上限');

  const productPatch = codeOnly(read('src/app/api/products/[id]/route.ts'));
  assert.match(productPatch, /record\.rate !== undefined && !\(typeof record\.rate === 'number' && Number\.isFinite\(record\.rate\) && record\.rate > 0 && record\.rate <= MAX_DECIMAL_12_4\)/, '改商品时的辅助单位换算率也校验');
});

test('v2.1.93 #9 进货建单/改单的行金额在写库前就拦（不再 22003 → 500）', () => {
  for (const file of ['src/app/api/purchases/route.ts', 'src/app/api/purchases/[id]/route.ts']) {
    const source = codeOnly(read(file));
    // v2.1.93 补齐（第 2 项）：改单侧先按权限解析出 unitPrice（无权时沿用原单），再算行金额并断言
    assert.match(source, /const amount = round2\(row\.qty \* (?:row\.)?unitPrice\);\s*\n\s*assertLineAmountWithinLimit\(amount, idx \+ 1\);/, `${file} 先算行金额再断言`);
    assert.match(source, /assertDocumentAmountWithinLimit\(payableAmount, '进货单应付金额'\);/, `${file} 单据应付合计上限`);
  }
});

test('v2.1.93 #9 销售建单/改单的应收合计在写库前就拦', () => {
  for (const file of ['src/app/api/sales/route.ts', 'src/app/api/sales/[id]/route.ts']) {
    const source = codeOnly(read(file));
    assert.match(source, /assertDocumentAmountWithinLimit\(goodsAmount, '商品金额合计'\);/, `${file} 商品金额合计`);
    assert.match(source, /assertDocumentAmountWithinLimit\(rawReceivable, '应收金额'\);/, `${file} 应收金额`);
  }
  // 行金额由 calculateOrderLineTotals 统一断言，且带上真实行号
  assert.match(codeOnly(read('src/app/api/sales/route.ts')), /calculateOrderLineTotals\(\{ qty: row\.qty, unitRate: row\.unitRate, unitPrice: row\.unitPrice, discountPercent: row\.discountPercent, lineNo: idx \+ 1 \}\)/);
  assert.match(codeOnly(read('src/app/api/sales/[id]/route.ts')), /discountPercent: disc, lineNo: idx \+ 1 \}\)/);
});

// ================================================================ 10. 文本字段长度上限

test('v2.1.93 #10 单据文本字段上限：主表备注与销售单对齐 1000，明细 500，地址 300，短文本 100/50', () => {
  assert.equal(ORDER_ITEM_REMARK_MAX, 500);
  assert.equal(ORDER_DOC_REMARK_MAX, 1000);
  assert.equal(ORDER_DELIVERY_ADDRESS_MAX, 300);
  assert.equal(ORDER_SHORT_TEXT_MAX, 100);
  assert.equal(ORDER_TINY_TEXT_MAX, 50);

  const sales = codeOnly(read('src/app/api/sales/route.ts'));
  assert.match(sales, /remark: z\.string\(\)\.max\(ORDER_ITEM_REMARK_MAX, `明细备注不能超过 \$\{ORDER_ITEM_REMARK_MAX\} 个字符`\)\.optional\(\)\.nullable\(\),/, '销售明细备注 500');
  assert.match(sales, /remark: z\.string\(\)\.max\(ORDER_DOC_REMARK_MAX, `备注不能超过 \$\{ORDER_DOC_REMARK_MAX\} 个字符`\)\.optional\(\)\.nullable\(\),/, '销售主表备注 1000');
  assert.match(sales, /deliveryAddress: z\.string\(\)\.max\(ORDER_DELIVERY_ADDRESS_MAX/, '收货地址 300');
  assert.match(sales, /deliveryCompany: z\.string\(\)\.max\(ORDER_SHORT_TEXT_MAX/, '物流公司 100');
  assert.match(sales, /trackingNo: z\.string\(\)\.max\(ORDER_SHORT_TEXT_MAX/, '运单号 100');
  assert.match(sales, /receiverName: z\.string\(\)\.max\(ORDER_TINY_TEXT_MAX/, '收货人 50');
  assert.match(sales, /receiverPhone: z\.string\(\)\.max\(ORDER_TINY_TEXT_MAX/, '收货电话 50');
  assert.match(sales, /unit: z\.string\(\)\.max\(ORDER_TINY_TEXT_MAX/, '单位 50');

  for (const file of ['src/app/api/sales/route.ts', 'src/app/api/sales/[id]/route.ts', 'src/app/api/purchases/route.ts', 'src/app/api/purchases/[id]/route.ts']) {
    const source = codeOnly(read(file));
    assert.match(source, /spec: z\.string\(\)\.max\(ORDER_SHORT_TEXT_MAX/, `${file} 规格 100`);
    assert.match(source, /skuCode: z\.string\(\)\.max\(ORDER_SHORT_TEXT_MAX/, `${file} 货号 100`);
  }
  for (const file of ['src/app/api/purchases/route.ts', 'src/app/api/purchases/[id]/route.ts']) {
    const source = codeOnly(read(file));
    assert.match(source, /remark: z\.string\(\)\.max\(ORDER_DOC_REMARK_MAX/, `${file} 主表备注与销售单对齐`);
    assert.match(source, /remark: z\.string\(\)\.max\(ORDER_ITEM_REMARK_MAX/, `${file} 明细备注 500`);
  }
  // 条码只有销售明细有；改单侧同样要拦
  assert.match(codeOnly(read('src/app/api/sales/[id]/route.ts')), /barcode: z\.string\(\)\.max\(ORDER_SHORT_TEXT_MAX/, '销售改单条码 100');
});

// ================================================================ 11. 员工 / 角色保存

test('v2.1.93 #11 员工与角色保存：防重入 + 容忍非 JSON 响应 + catch 弹提示', () => {
  const code = codeOnly(read('src/components/modules/RolePermissionsManager.tsx'));
  const saveUser = code.slice(code.indexOf('async function handleSaveUser'), code.indexOf('async function toggleUserActive'));
  // v2.1.95：防重入改为同步 ref（state 要等下一次渲染才生效，同一 tick 的第二次提交拦不住）
  assert.match(saveUser, /if \(savingRef\.current\) return;/, '员工保存防重入');
  assert.equal((saveUser.match(/const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/g) || []).length, 2, '创建与改档两处都容忍非 JSON');
  assert.match(saveUser, /\} catch \(err\) \{\s*\n\s*appAlert\(`保存用户失败：\$\{err instanceof Error && err\.message \? err\.message : '请检查服务器连接'\}`\);\s*\n\s*\} finally \{/, '员工保存补 catch');
  assert.doesNotMatch(saveUser, /const d = await res\.json\(\);/);

  const saveRole = code.slice(code.indexOf('async function handleSaveRole'), code.indexOf('async function handleDeleteRole'));
  assert.match(saveRole, /if \(!editingRole\) return;\s*\n\s*if \(savingRef\.current\) return;/, '角色保存防重入');
  assert.match(saveRole, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '角色保存容忍非 JSON');
  assert.match(saveRole, /\} catch \(err\) \{\s*\n\s*appAlert\(`保存角色失败：/, '角色保存补 catch');
});

// ================================================================ 12. 打印模板范围

test('v2.1.93 #12 打印模板范围：新建与导入共用一套常量，导出的模板必能导回来', () => {
  assert.equal(PRINT_TEMPLATE_NAME_MAX, 80);
  assert.deepEqual({ ...PRINT_TEMPLATE_WIDTH_MM }, { min: 20, max: 600 });
  assert.deepEqual({ ...PRINT_TEMPLATE_HEIGHT_MM }, { min: 20, max: 1000 });
  assert.deepEqual({ ...PRINT_TEMPLATE_MARGIN_MM }, { min: 0, max: 150 });
  assert.deepEqual({ ...PRINT_TEMPLATE_FOOTER_HEIGHT_MM }, { min: 0, max: 150 });

  // 导入路由与新建路由必须是同一个 schema（同一份范围）
  for (const file of ['src/app/api/print-templates/route.ts', 'src/app/api/print-templates/import/route.ts']) {
    const source = codeOnly(read(file));
    assert.match(source, /printTemplateFieldsSchema\.extend\(/, `${file} 复用共享 schema`);
    assert.doesNotMatch(source, /max\(60\)/, `${file} 不再有更严的模板名上限`);
    assert.doesNotMatch(source, /min\(30\)/, `${file} 不再有更严的宽度下限`);
    assert.doesNotMatch(source, /max\(50\)\b/, `${file} 不再有更严的边距上限`);
  }
  const importRoute = codeOnly(read('src/app/api/print-templates/import/route.ts'));
  assert.match(importRoute, /finalName = candidate\.slice\(0, PRINT_TEMPLATE_NAME_MAX\);/, '同名后缀截断也用同一上限');

  const exportedMax = {
    name: '长'.repeat(PRINT_TEMPLATE_NAME_MAX),
    docType: 'SALES_ORDER',
    paperType: 'CUSTOM',
    widthMm: PRINT_TEMPLATE_WIDTH_MM.max,
    heightMm: PRINT_TEMPLATE_HEIGHT_MM.max,
    marginTop: PRINT_TEMPLATE_MARGIN_MM.max,
    marginBottom: PRINT_TEMPLATE_MARGIN_MM.max,
    marginLeft: PRINT_TEMPLATE_MARGIN_MM.max,
    marginRight: PRINT_TEMPLATE_MARGIN_MM.max,
    footerHeightMm: PRINT_TEMPLATE_FOOTER_HEIGHT_MM.max,
  };
  const atLimit = printTemplateFieldsSchema.safeParse(exportedMax);
  assert.equal(atLimit.success, true, '导出允许的极值必须能导回来');
  if (atLimit.success) {
    assert.equal(atLimit.data.widthMm, 600);
    assert.equal(atLimit.data.heightMm, 1000);
    assert.equal(atLimit.data.footerHeightMm, 150);
    assert.equal(atLimit.data.name.length, 80);
  }

  // 边界外仍然拒绝（校验没有被放宽成不校验）
  assert.equal(printTemplateFieldsSchema.safeParse({ ...exportedMax, widthMm: 601 }).success, false);
  assert.equal(printTemplateFieldsSchema.safeParse({ ...exportedMax, heightMm: 19 }).success, false);
  assert.equal(printTemplateFieldsSchema.safeParse({ ...exportedMax, marginTop: -1 }).success, false);
  assert.equal(printTemplateFieldsSchema.safeParse({ ...exportedMax, footerHeightMm: 151 }).success, false);
  assert.equal(printTemplateFieldsSchema.safeParse({ ...exportedMax, name: '名'.repeat(81) }).success, false);

  // PATCH 路由也引用同一套范围（不再写裸数字）
  const patch = codeOnly(read('src/app/api/print-templates/[id]/route.ts'));
  assert.match(patch, /toSafeNum\(body\.widthMm, PRINT_TEMPLATE_WIDTH_MM\.min, PRINT_TEMPLATE_WIDTH_MM\.max\)/);
  assert.match(patch, /toSafeNum\(body\.footerHeightMm, PRINT_TEMPLATE_FOOTER_HEIGHT_MM\.min, PRINT_TEMPLATE_FOOTER_HEIGHT_MM\.max\)/);
});
