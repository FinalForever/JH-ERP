import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolvePrintDebt } from '../src/lib/print-debt';

/**
 * v2.1.91 单测（第 63–72 项）：打印欠款快照、批量开票/作废报错、查看流水筛选、移动端停用规格、
 * 仪表盘欠款卡片、结算账户权限、移动端登录清凭据、设置保存兜底、商品清空与勾选导出、附件上传报错
 *
 *  1. 打印「此前欠款 / 累计欠款」用表单重置后的客户余额、退货单与报价单算错、预收款被抹成 0，
 *     抹零与结算账户永远是 `0.00` / 空。
 *  2. 批量开票/作废不看 `res.ok`，失败的静默；失败单还留在勾选集合里。
 *  3. 账户卡「查看流水」只改草稿筛选，流水列表不重查。
 *  4. 多规格商品规格全停用时以 `variantId: null` 加入单据。
 *  5. 无欠款权限时仪表盘仍渲染 ¥0.00 假卡片。
 *  6. 销售员/仓管没有 `finance.view`，开单页拉不到结算账户。
 *  7. 移动端登录：生物识别凭据会在手动改账号后覆盖输入。
 *  8. 保存设置网络异常时 `saving` 永不复位，按钮锁死。
 *  9. 商品「清空」不重置已应用条件与勾选；勾选后导出仍是全部。
 * 10. 详情页保存附件不看 `res.ok`；已作废单据不应再出现上传入口。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 63. 打印欠款快照

test('v2.1.91 打印欠款：已完成销售单反推此前欠款，退货单把欠款减回去', () => {
  const sale = resolvePrintDebt(
    { orderType: 'SALE', status: 'COMPLETED', unpaidAmount: 500, receivableAmount: 1500, discountedAmount: 1500, freightAmount: 0 },
    1500,
  );
  assert.equal(sale.totalDebt, 1500, '实时欠款直接用');
  assert.equal(sale.prevDebt, 1000, '此前欠款 = 累计 - 本单挂账');

  const ret = resolvePrintDebt(
    { orderType: 'RETURN', status: 'COMPLETED', unpaidAmount: 300, receivableAmount: 300, discountedAmount: 300, freightAmount: 0 },
    -200,
  );
  assert.equal(ret.totalDebt, -200);
  assert.equal(ret.prevDebt, 100, '退货单此前欠款 = 累计 + 本单退款');

  // 没有实时欠款时退回本单反推（旧代码一律按正数累加）
  const noLive = resolvePrintDebt({ orderType: 'RETURN', status: 'COMPLETED', unpaidAmount: 300 }, undefined);
  assert.equal(noLive.totalDebt, -300);
  assert.equal(noLive.prevDebt, 0);

  // 预收款客户：负数累计欠款保留，不抹成 0
  const prepay = resolvePrintDebt({ orderType: 'SALE', status: 'COMPLETED', unpaidAmount: 0 }, -500);
  assert.equal(prepay.totalDebt, -500);
  assert.equal(prepay.prevDebt, -500);
});

test('v2.1.91 打印欠款：草稿/报价单不产生欠款，实时欠款原样显示', () => {
  const draft = resolvePrintDebt({ orderType: 'SALE', status: 'DRAFT', unpaidAmount: 800 }, undefined);
  assert.equal(draft.totalDebt, 0);
  assert.equal(draft.prevDebt, 0);

  const quote = resolvePrintDebt({ orderType: 'QUOTE', status: 'COMPLETED', unpaidAmount: 0 }, undefined);
  assert.equal(quote.totalDebt, 0);
  assert.equal(quote.prevDebt, 0);

  // 草稿单也有实时欠款时，展示客户当前欠款（草稿不改变它）
  const draftWithLive = resolvePrintDebt({ orderType: 'SALE', status: 'DRAFT', unpaidAmount: 800 }, 1200);
  assert.equal(draftWithLive.totalDebt, 1200);
  assert.equal(draftWithLive.prevDebt, 1200);
});

test('v2.1.91 打印欠款：抹零按应收-折后-运费还原，结算账户取单据账户名', () => {
  const rounded = resolvePrintDebt(
    { orderType: 'SALE', status: 'COMPLETED', unpaidAmount: 0, receivableAmount: 100, discountedAmount: 100.5, freightAmount: 0, account: { name: '微信钱包' } },
    0,
  );
  assert.equal(rounded.roundingAmount, -0.5, '抹掉 0.5 元');
  assert.equal(rounded.accountName, '微信钱包');

  // 有 explicit roundingAmount 时以字段为准
  const explicit = resolvePrintDebt({ orderType: 'SALE', status: 'COMPLETED', receivableAmount: 100, discountedAmount: 99, roundingAmount: -1.23 }, 0);
  assert.equal(explicit.roundingAmount, -1.23);

  // 运费计入应收，不参与抹零
  const freight = resolvePrintDebt({ orderType: 'SALE', status: 'COMPLETED', receivableAmount: 210, discountedAmount: 200, freightAmount: 10 }, 0);
  assert.equal(freight.roundingAmount, 0);

  assert.equal(resolvePrintDebt({ orderType: 'SALE', status: 'COMPLETED', accountName: '现金' }, 0).accountName, '现金');
  assert.equal(resolvePrintDebt({ orderType: 'SALE', status: 'COMPLETED' }, 0).accountName, '');
});

test('v2.1.91 打印欠款：电脑端与移动端都走同一份 resolvePrintDebt，且保存后冻结接口返回的实时欠款', () => {
  const modal = codeOnly(read('src/components/PrintOrderModal.tsx'));
  assert.match(modal, /const debt = resolvePrintDebt\(order, customerDebt\);/, '电脑端打印走统一口径');
  assert.match(modal, /rounding_amount: fmtMoney\(debt\.roundingAmount\)/);
  assert.match(modal, /account_name: debt\.accountName/);
  assert.match(modal, /previous_debt: prevDebtKnown \? fmtMoney\(debt\.prevDebt\) : '—'/, '欠款字段被脱敏剥离时印 — 不印假 0.00');
  assert.match(modal, /total_debt: totalDebtKnown \? fmtMoney\(debt\.totalDebt\) : '—'/);
  assert.doesNotMatch(modal, /Math\.max\(0, \(customerDebt/, '不再把负数累计欠款抹平');

  const mobile = codeOnly(read('mobile/app/src/lib/documents.ts'));
  assert.match(mobile, /import \{ resolvePrintDebt \} from '\.\.\/\.\.\/\.\.\/\.\.\/src\/lib\/print-debt\.ts';/);
  assert.match(mobile, /const debt = resolvePrintDebt\(order, customerDebt\);/);
  assert.match(mobile, /account_name: debt\.accountName/);

  const editor = codeOnly(read('src/components/modules/SalesOrderEditor.tsx'));
  assert.match(editor, /const \[printCustomerDebt, setPrintCustomerDebt\] = useState<number \| undefined>\(undefined\);/, '冻结实时欠款');
  assert.match(editor, /setPrintCustomerDebt\(Number\.isFinite\(debtNumber\) \? debtNumber : undefined\);/, '取接口返回的本单后欠款');
  assert.match(editor, /customerDebt=\{printCustomerDebt \?\? selectedCustomer\?\.debtBalance\}/, '优先用冻结值');
  const reset = editor.slice(editor.indexOf('const resetForm = useCallback'), editor.indexOf('const handleSave = useCallback'));
  assert.doesNotMatch(reset, /setPrintCustomerDebt/, 'resetForm 不清冻结的打印欠款');
});

test('v2.1.91 保存接口回传客户实时欠款与结算账户名（新建与改单）', () => {
  const post = codeOnly(read('src/app/api/sales/route.ts'));
  assert.match(post, /const freshCustomer = await tx\.customer\.findUnique\(\{/, '新建后重读客户欠款');
  assert.match(post, /const freshAccount = accountId\s*\n\s*\? await tx\.fundAccount\.findUnique\(\{ where: \{ id: accountId \}, select: \{ id: true, name: true \} \}\)/, '回传结算账户');
  assert.match(post, /return \{ \.\.\.order, customer: freshCustomer, account: freshAccount \};/);

  const put = codeOnly(read('src/app/api/sales/[id]/route.ts'));
  assert.match(put, /const freshCustomer = await tx\.customer\.findUnique\(\{/, '改单后重读客户欠款');
  assert.match(put, /return \{ conflict: false as const, order: \{ \.\.\.saved, customer: freshCustomer, account: freshAccount \} \};/);
});

// ================================================================ 64. 批量开票 / 作废

test('v2.1.91 销售列表批量开票与作废：逐条校验 res.ok、汇总失败明细、成功的移出勾选', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  const report = code.slice(code.indexOf('function reportBatchResult('), code.indexOf('async function runBatchInvoice'));
  assert.match(report, /setCheckedIds\(\(previous\) => previous\.filter\(\(id\) => !succeededIds\.includes\(id\)\)\)/, '只移除成功的');
  assert.match(report, /appAlert\(`批量\$\{action\}：成功 \$\{succeededIds\.length\} 张，失败 \$\{failures\.length\} 张/, '汇总成功/失败');

  const bounds: Array<[string, string]> = [
    ['runBatchInvoice', 'async function runBatchVoid'],
    ['runBatchVoid', 'function openExportModal'],
  ];
  for (const [fn, next] of bounds) {
    const body = code.slice(code.indexOf(`async function ${fn}`), code.indexOf(next));
    assert.match(body, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, `${fn} 容忍非 JSON 响应`);
    assert.match(body, /if \(res\.ok\) succeededIds\.push\(id\);/, `${fn} 逐条判断成功`);
    assert.match(body, /else failures\.push\(\{ id, message: \(d as \{ error\?: string \}\)\?\.error \|\| `HTTP \$\{res\.status\}` \}\);/, `${fn} 收集错误信息`);
  }
  // 不再用 Promise.all 一把梭、也不再看都不看结果
  assert.doesNotMatch(code, /await Promise\.all\(\s*\n\s*checkedIds\.map/, '不再忽略每条结果');
});

// ================================================================ 65. 查看流水

test('v2.1.91 资金账户「查看流水」同步已提交筛选并立即重查', () => {
  const code = codeOnly(read('src/components/modules/FinanceView.tsx'));
  const onClick = code.slice(code.indexOf('setFlowAccFilter(acc.id);'), code.indexOf("setSection('flows');"));
  assert.match(onClick, /setSubmittedFlowFilters\(\(prev\) => \(\{ \.\.\.prev, accountId: acc\.id \}\)\);/, '已提交筛选同步账户');
  assert.match(code, /if \(submittedFlowFilters\.accountId\) sp\.set\('accountId', submittedFlowFilters\.accountId\);/, '流水请求按已提交筛选');
});

// ================================================================ 66. 停用规格

test('v2.1.91 移动端选品：多规格商品规格全停用时拦截，不再按无规格加入', () => {
  const code = codeOnly(read('mobile/app/src/components/pickers.tsx'));
  const choose = code.slice(code.indexOf('function choose(product: LineProduct'), code.indexOf('function done('));
  assert.match(choose, /if \(product\.hasMultiSpec\) \{/, '多规格单独处理');
  assert.match(choose, /if \(active\.length > 0\) \{\s*\n\s*setVariantOf\(\{ product, code \}\);\s*\n\s*return;\s*\n\s*\}/, '有可用规格才弹规格表');
  assert.match(choose, /toast\('该商品暂无可用规格'\);\s*\n\s*return;/, '全部停用直接提示并返回');
  assert.match(choose, /done\(product, null, code\);/, '单规格商品照旧加入');
});

// ================================================================ 67. 仪表盘欠款卡片

test('v2.1.91 仪表盘：无 sensitive.customerDebt 时不渲染假欠款卡片', () => {
  const code = codeOnly(read('src/components/modules/DashboardView.tsx'));
  assert.match(code, /totalReceivableDebt\?: number;/, '字段改为可选（接口无权限时不下发）');
  assert.match(code, /data\.totalReceivableDebt !== undefined && data\.totalReceivableDebt !== null \? \(/, '有值才渲染卡片');
  assert.match(code, /欠款客户数：\{data\.debtorCount \?\? 0\} 家/, '不再显示 undefined');
});

// ================================================================ 68. 结算账户权限

test('v2.1.91 结算账户接口：单据权限也能读，但无 finance.view 时不带余额', () => {
  const code = codeOnly(read('src/app/api/finance/accounts/route.ts'));
  assert.match(code, /const ACCOUNT_USAGE_PERMISSIONS = \[/, '单据权限白名单');
  for (const key of ['finance.collect', 'finance.account.manage', 'sales.create', 'sales.edit', 'purchases.create', 'purchases.edit']) {
    assert.ok(code.includes(`'${key}'`), `包含 ${key}`);
  }
  assert.match(code, /const canViewFinance = hasPermission\(auth\.user, 'finance\.view'\);/, '区分是否可看余额');
  assert.match(code, /if \(!canViewFinance\) \{\s*\n\s*const permissionError = requireAnyPermission\(auth\.user, ACCOUNT_USAGE_PERMISSIONS\);/);
  assert.match(code, /select: \{ id: true, name: true, type: true, isDefault: true \},/, '无权限只返回脱敏字段');
  assert.match(code, /return NextResponse\.json\(\{ items: options \}\);/, '脱敏分支不带 totalBalance');

  // 三个前端入口都改走账户接口
  assert.match(codeOnly(read('src/components/modules/SalesOrderEditor.tsx')), /fetch\('\/api\/finance\/accounts\?options=1'(?:, \{ signal \})?\)/);
  assert.match(codeOnly(read('src/components/modules/PurchasesView.tsx')), /fetch\('\/api\/finance\/accounts\?options=1'(?:, \{ signal \})?\)/);
  assert.match(codeOnly(read('mobile/app/src/components/pickers.tsx')), /api\.get<\{ items: AccountOption\[\] \}>\('\/api\/finance\/accounts\?options=1'\)/);
  assert.match(codeOnly(read('src/components/modules/CustomersView.tsx')), /fetch\('\/api\/finance\/accounts\?options=1'(?:, \{ signal: controller\.signal \})?\)/);
});

// ================================================================ 69. 移动端登录

test('v2.1.91 移动端登录：手改账号/用户名/密码即清掉生物识别凭据与二次验证态', () => {
  const code = codeOnly(read('mobile/app/src/pages/Login.tsx'));
  assert.match(code, /onChange=\{\(e\) => \{\s*\n\s*setAccount\(e\.target\.value\);\s*\n\s*setPendingBiometricLogin\(null\);\s*\n\s*setRequireTotp\(false\);\s*\n\s*setTotpCode\(''\);\s*\n\s*\}\}/, '账号输入清凭据与 TOTP');
  assert.match(code, /onChange=\{\(e\) => \{\s*\n\s*setUsername\(e\.target\.value\);\s*\n\s*setPendingBiometricLogin\(null\);\s*\n\s*setRequireTotp\(false\);\s*\n\s*setTotpCode\(''\);\s*\n\s*\}\}/, '用户名输入同样处理');
  assert.match(code, /onChange=\{\(e\) => \{\s*\n\s*setPassword\(e\.target\.value\);\s*\n\s*setPendingBiometricLogin\(null\);\s*\n\s*\}\}/, '密码输入清凭据');
  assert.match(code, /const loginAccount = pendingBiometricLogin\?\.account \|\| account\.trim\(\);/, '仍优先生物识别凭据（未手改时）');
});

// ================================================================ 70. 保存设置

test('v2.1.91 保存设置：网络异常也能复位 saving，按钮不会锁死', () => {
  const code = codeOnly(read('src/components/modules/SettingsView.tsx'));
  const save = code.slice(code.indexOf('async function saveSettings(patch?: Partial<SystemSettings>)'), code.indexOf('async function handleToggle2fa'));
  assert.match(save, /try \{/, '包 try');
  assert.match(save, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '非 JSON 响应兜底');
  // v2.1.93：finally 里同时释放防重入 ref
  assert.match(save, /catch \{\s*\n\s*setMsg\('网络异常，配置保存失败，请重试'\);\s*\n\s*\} finally \{\s*\n\s*savingRef\.current = false;\s*\n\s*setSaving\(false\);\s*\n\s*\}/, 'catch + finally 复位 saving');
  assert.equal((save.match(/setSaving\(false\)/g) || []).length, 1, '只在 finally 里复位一次');
  assert.equal((save.match(/savingRef\.current = false/g) || []).length, 1, '防重入 ref 同样只复位一次');
});

// ================================================================ 71. 商品清空与勾选导出

test('v2.1.91 商品列表：清空同时重置已应用条件、页码与勾选；导出带勾选 ids', () => {
  const code = codeOnly(read('src/components/modules/ProductsView.tsx'));
  const clear = code.slice(code.indexOf('function clearProductSearchDraft()'), code.indexOf('const loadProducts = useCallback'));
  assert.match(clear, /setAppliedSearch\(\{ \.\.\.empty \}\);/, '清空已应用条件');
  assert.match(clear, /setCheckedIds\(\[\]\);/, '清空勾选');
  assert.match(clear, /setPage\(1\);/, '回到第 1 页');
  assert.match(code, /checkedIds\.length > 0 \? `&ids=\$\{encodeURIComponent\(checkedIds\.join\(','\)\)\}` : ''/, '导出链接带勾选 ids');

  const excel = codeOnly(read('src/app/api/export/excel/route.ts'));
  const branch = excel.slice(excel.indexOf("} else if (type === 'products') {"), excel.indexOf("const sheet = workbook.addWorksheet('商品档案列表'"));
  assert.match(branch, /let targetExportIds: string\[\] \| null = idsParam \? idsParam\.split\(','\)/, '解析 ids');
  assert.match(branch, /where\.AND = \[\.\.\.existingAnd, \{ id: \{ in: targetExportIds \} \}\];/, '按勾选过滤导出');
});

// ================================================================ 72. 附件上传

test('v2.1.91 收付款单详情：附件保存失败要提示，已作废单没有上传入口', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  const upload = code.slice(code.indexOf("async function uploadFiles(files"), code.indexOf('function applyFinanceOrderToForm'));
  assert.match(upload, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '容忍非 JSON 响应');
  assert.match(upload, /if \(!res\.ok\) \{\s*\n\s*await appAlert\(d\.error \|\| '保存附件失败'\);\s*\n\s*return;\s*\n\s*\}/, '失败弹错并停止');
  assert.match(code, /const isVoided = detailOrder\.status === 'VOIDED';/, '详情页识别已作废');
  // v2.1.93：只读用户（仅 finance.view）也不该看到上传入口——附件写回是 PATCH 收付款单
  assert.match(code, /\{!isVoided && canMutate && \(detailOrder\.attachments \|\| \[\]\)\.length < 5 && \(/, '已作废/只读隐藏上传入口');
});
