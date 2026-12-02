// v1.51：按「下载的模板」实际填写并导入客户、商品、销售单，验证模板与导入规则一致、填错时整份拒绝
import ExcelJS from 'exceljs';
import { BASE, session, check } from './lib.mjs';

const ACC = process.argv[2];
const PASS = process.env.E2E_TENANT_ADMIN_PASSWORD;
if (!ACC || !PASS) { console.error('用法: E2E_TENANT_ADMIN_PASSWORD=... node e2e-templates.mjs <已存在的主账号标识>'); process.exit(2); }
const u = session();
const login = await u.call('POST', '/api/auth/login', { account: ACC, username: 'admin', password: PASS });
check('登录', login.status === 200, login.status);
const cookie = () => [...u.jar].map(([k, v]) => `${k}=${v}`).join('; ');
const tag = String(Date.now()).slice(-6);

async function template(path) {
  const res = await fetch(`${BASE}${path}?template=1`, { headers: { cookie: cookie() } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  return wb;
}
async function upload(path, wb, extra = {}) {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await wb.xlsx.writeBuffer())]), 't.xlsx');
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { origin: BASE, cookie: cookie() }, body: form });
  return { status: res.status, body: await res.json() };
}
const headerIndex = (ws) => {
  const map = {};
  ws.getRow(1).eachCell((cell, col) => { map[String(cell.value)] = col; });
  return map;
};
const addRow = (ws, values) => {
  const h = headerIndex(ws);
  const row = ws.addRow([]);
  for (const [k, v] of Object.entries(values)) {
    if (!h[k]) throw new Error(`模板缺少列：${k}`);
    row.getCell(h[k]).value = v;
  }
};

// ---------- 客户 ----------
let wb = await template('/api/customers/import');
check('客户模板含填写说明工作表', Boolean(wb.getWorksheet('填写说明')));
let r = await upload('/api/customers/import', wb, { mode: 'skip' });
check('客户模板原样导入：示例行被跳过，不新建客户', r.status === 200 && r.body.created === 0, JSON.stringify(r.body));
wb = await template('/api/customers/import');
let ws = wb.getWorksheet('客户数据');
addRow(ws, { '客户名称（必填）': `模板客户甲${tag}`, 联系电话: '020-8888 6666', 期初欠款: 500.5, 授信额度: 10000 });
addRow(ws, { '客户名称（必填）': `模板客户乙${tag}`, 期初欠款: -300 });
addRow(ws, { '客户名称（必填）': `模板客户丙${tag}`, 授信额度: '一万' });
r = await upload('/api/customers/import', wb, { mode: 'skip' });
check('客户：授信额度填错时整份拒绝并给出行号', r.status === 400 && /第 5 行「授信额度」不是数字/.test(r.body.error), r.body.error);
ws.spliceRows(5, 1);
r = await upload('/api/customers/import', wb, { mode: 'skip' });
check('客户：修正后导入 2 家', r.status === 200 && r.body.created === 2, JSON.stringify(r.body));
const custs = await u.call('GET', `/api/customers?q=${encodeURIComponent('模板客户')}&pageSize=50`);
const jia = (custs.body.items || []).find((c) => c.name === `模板客户甲${tag}`);
const yi = (custs.body.items || []).find((c) => c.name === `模板客户乙${tag}`);
check('客户：期初欠款计入欠款（甲 500.50，乙 -300）', Number(jia?.debtBalance) === 500.5 && Number(yi?.debtBalance) === -300, `${jia?.debtBalance} ${yi?.debtBalance}`);
const preview = await u.call('POST', '/api/customers/recalc-debt?dryRun=1');
const touched = (preview.body.changes || []).filter((c) => c.id === jia?.id || c.id === yi?.id);
check('客户：一键校准预览不会改动导入的期初欠款', preview.status === 200 && touched.length === 0, JSON.stringify(touched));
// 更新模式：空单元格不清空原值
wb = await template('/api/customers/import');
ws = wb.getWorksheet('客户数据');
addRow(ws, { '客户名称（必填）': `模板客户甲${tag}`, 备注: '更新备注' });
r = await upload('/api/customers/import', wb, { mode: 'update' });
const jia2 = (await u.call('GET', `/api/customers?q=${encodeURIComponent(`模板客户甲${tag}`)}&pageSize=5`)).body.items?.[0];
check('客户：更新模式只改填了的列，电话不被清空', r.status === 200 && jia2?.remark === '更新备注' && jia2?.phone === '020-8888 6666', JSON.stringify({ s: r.status, remark: jia2?.remark, phone: jia2?.phone }));

// ---------- 商品 ----------
wb = await template('/api/products/import');
r = await upload('/api/products/import', wb, { mode: 'skip' });
check('商品模板原样导入：示例行被跳过', r.status === 200 && r.body.created === 0, JSON.stringify(r.body));
wb = await template('/api/products/import');
ws = wb.getWorksheet('商品导入模板');
const single = `模板单品${tag}`;
const multi = `模板多规格${tag}`;
addRow(ws, { '商品名称（必填）': single, '编号/货号（型号）': `SKU${tag}`, 主单位: '个', 辅单位: '盒', 换算率: 12, 辅单位2: '箱', 换算率2: 144, 默认销售单位: '盒', 默认进货单位: '箱', '条形码（主单位）': `69${tag}001`, '条形码（辅单位）': `69${tag}002`, '条形码（辅单位2）': `69${tag}003`, '进货价（主单位）': 2, '批发价（主单位）': 3, '零售价（主单位）': 4, '批发价（辅单位）': 33, 当前库存: 1000, 当前成本: 2, 预警下限: 50 });
for (const [spec, bc] of [['大', '011'], ['小', '021']]) {
  addRow(ws, { '商品名称（必填）': multi, 多规格名称: '尺寸', 规格值: spec, 主单位: '只', 辅单位: '套', 换算率: 6, 辅单位2: '箱', 换算率2: 24, 默认销售单位: '套', '条形码（主单位）': `68${tag}${bc}`, '批发价（主单位）': 10, 当前库存: 48 });
}
addRow(ws, { '商品名称（必填）': `模板错行${tag}`, 主单位: '个', 辅单位: '箱' });
r = await upload('/api/products/import', wb, { mode: 'skip' });
check('商品：辅单位缺换算率时整份拒绝并给出行号', r.status === 400 && /第 8 行填了辅单位「箱」但没有填换算率/.test(r.body.error), r.body.error);
ws.spliceRows(8, 1);
r = await upload('/api/products/import', wb, { mode: 'skip' });
check('商品：修正后导入单品 1 个 + 多规格 1 个（2 个规格）', r.status === 200 && r.body.created === 2 && r.body.createdVariants === 2, JSON.stringify(r.body));
const prods = await u.call('GET', `/api/products?q=${encodeURIComponent('模板')}&pageSize=50`);
const ps = (prods.body.items || []).find((p) => p.name === single);
const pm = (prods.body.items || []).find((p) => p.name === multi);
check('商品：单品 2 个辅单位、默认单位、货号、预警下限都写入', ps?.multiUnits?.length === 2 && ps.multiUnits[1].unit === '箱' && ps.multiUnits[1].rate === 144 && ps.defaultSalesUnit === '盒' && ps.defaultPurchaseUnit === '箱' && ps.skuCode === `SKU${tag}` && Number(ps.minStock) === 50, JSON.stringify({ mu: ps?.multiUnits, ds: ps?.defaultSalesUnit, dp: ps?.defaultPurchaseUnit, sku: ps?.skuCode, min: ps?.minStock }));
const pmDetail = pm ? (await u.call('GET', `/api/products/${pm.id}`)).body.product : null;
check('商品：多规格的规格辅单位为 2 个、默认销售单位 套', pmDetail?.variants?.length === 2 && pmDetail.variants.every((v) => v.subPrices?.length === 2) && pmDetail.defaultSalesUnit === '套', JSON.stringify({ v: pmDetail?.variants?.map((v) => v.subPrices?.length), ds: pmDetail?.defaultSalesUnit }));

// ---------- 销售单 ----------
wb = await template('/api/sales/import');
r = await upload('/api/sales/import', wb);
check('销售模板原样导入：示例单被跳过（无有效单据）', r.status === 400 && /未解析到任何有效销售单/.test(r.body.error), r.body.error);
const fill = (rows) => {
  const w = wb.getWorksheet('销售单');
  for (const row of rows) addRow(w, row);
};
wb = await template('/api/sales/import');
const no1 = `TPL${tag}01`;
fill([
  { 单据编号: no1, 单据日期: '2026/11/2', 客户名称: `模板客户甲${tag}`, 商品名称: single, 条形码: `69${tag}001`, 单位: '盒', 数量: 2, 单价: 33, 金额: 66, 应收金额: 106, 实收金额: 0 },
  { 单据编号: no1, 商品名称: single, 单位: '', 数量: 10, 单价: 4, 金额: 40 },
]);
fill([{ 单据编号: `TPL${tag}02`, 单据日期: '2026-11-02', 客户名称: `模板客户甲${tag}`, 商品名称: single, 单位: '件', 数量: 1, 单价: 4, 金额: 4 }]);
r = await upload('/api/sales/import', wb, { applyLedger: '1' });
check('销售：单位不在商品档案里时整份拒绝', r.status === 400 && /单位「件」不在商品档案里/.test(r.body.error), r.body.error);
wb.getWorksheet('销售单').spliceRows(7, 1);
fill([{ 单据编号: `TPL${tag}03`, 单据日期: '2026-13-45', 客户名称: `模板客户甲${tag}`, 商品名称: single, 数量: 1, 单价: 4, 金额: 4 }]);
r = await upload('/api/sales/import', wb, { applyLedger: '1' });
check('销售：日期无法识别时整份拒绝并返回准确错误提示', r.status === 400 && /日期「2026-13-45」无效或超过允许的未来日期范围/.test(r.body.error), r.body.error);
wb.getWorksheet('销售单').spliceRows(7, 1);
fill([{ 单据编号: `TPL${tag}05`, 单据日期: '', 客户名称: `模板客户甲${tag}`, 商品名称: single, 数量: 1, 单价: 4, 金额: 4 }]);
r = await upload('/api/sales/import', wb, { applyLedger: '1' });
check('销售：日期留空时整份拒绝并返回准确错误提示', r.status === 400 && /日期「（留空）」无效或超过允许的未来日期范围/.test(r.body.error), r.body.error);
wb.getWorksheet('销售单').spliceRows(7, 1);
fill([{ 单据编号: `TPL${tag}04`, 单据日期: '2026-11-02', 客户名称: '零售客户', 商品名称: single, 数量: 1, 单价: 4, 金额: 4, 实收金额: 0 }]);
r = await upload('/api/sales/import', wb, { applyLedger: '1' });
check('销售：零售客户挂账时整份拒绝', r.status === 400 && /默认零售客户，必须全额收款/.test(r.body.error), r.body.error);
wb.getWorksheet('销售单').spliceRows(7, 1);
const stockBefore = Number((await u.call('GET', `/api/products/${ps.id}`)).body.product.stockQty);
r = await upload('/api/sales/import', wb, { applyLedger: '1' });
check('销售：修正后导入 1 张单 2 行', r.status === 200 && r.body.created === 1 && r.body.createdItems === 2, JSON.stringify(r.body));
const stockAfter = Number((await u.call('GET', `/api/products/${ps.id}`)).body.product.stockQty);
check('销售：按「盒 = 12 个」换算扣库存 2×12 + 10 = 34', stockBefore - stockAfter === 34, `${stockBefore} → ${stockAfter}`);
const list = await u.call('GET', `/api/sales?q=${no1}&pageSize=5`);
const ord = (list.body.items || []).find((o) => o.orderNo === no1);
const detail = ord ? (await u.call('GET', `/api/sales/${ord.id}`)).body.order : null;
const boxLine = detail?.items?.find((it) => it.unit === '盒');
const pcsLine = detail?.items?.find((it) => it.unit === '个');
check('销售：明细单位/换算率正确（盒×12，留空=主单位 个）', Number(boxLine?.unitRate) === 12 && Number(pcsLine?.unitRate) === 1, JSON.stringify(detail?.items?.map((i) => [i.unit, i.unitRate])));
check('销售：日期 2026/11/2 识别为 2026-11-02', String(detail?.orderDate || '').startsWith('2026-11-02'), detail?.orderDate);
const jia3 = (await u.call('GET', `/api/customers?q=${encodeURIComponent(`模板客户甲${tag}`)}&pageSize=5`)).body.items?.[0];
check('销售：挂账 106 计入客户欠款（500.50 + 106 = 606.50）', Number(jia3?.debtBalance) === 606.5, jia3?.debtBalance);
