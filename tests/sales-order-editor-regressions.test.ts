import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(
  join(process.cwd(), 'src/components/modules/SalesOrderEditor.tsx'),
  'utf8'
);

test('销售单保存入口使用同步锁，并在请求完成后释放以支持失败重试', () => {
  assert.match(source, /const savingLock = useRef\(false\)/);
  assert.match(source, /if \(savingLock\.current\) return;/);
  assert.match(source, /savingLock\.current = true;\s*setSaving\(true\)/);
  assert.match(source, /finally \{\s*savingLock\.current = false;\s*setSaving\(false\);/);
});

test('仅新建单据保存成功且选择继续开单时清空收货人、电话和地址', () => {
  const successBranch = source.slice(source.indexOf("if (!editingOrder) {", source.indexOf('setToast({\n          type: \'ok\'')));
  assert.match(successBranch, /if \(continueAfterSave\)/);
  assert.match(successBranch, /setReceiverName\(''\)/);
  assert.match(successBranch, /setReceiverPhone\(''\)/);
  assert.match(successBranch, /setDeliveryAddress\(''\)/);
  assert.ok(source.indexOf("if (!res.ok)") < source.indexOf("setReceiverName('')"));
});

test('手机端新增行会被展开显示且其商品输入可交互，桌面表格仍保持原有断点布局', () => {
  assert.match(source, /const \[mobileVisibleRows, setMobileVisibleRows\] = useState\(\(\) => editingOrder\?\.items\.length \? rows\.length : 1\)/);
  assert.match(source, /idx >= mobileVisibleRows && !row\.productName\.trim\(\)/);
  assert.match(source, /addBlankRowBelowFocusedRow\(Math\.min\(mobileVisibleRows - 1, rows\.length - 1\)\)/);
  assert.match(source, /onFocusCapture=\{\(\) => setFocusedRowKey\(row\.rowKey\)\}/);
  assert.match(source, /placeholder="搜索商品名称 \/ 拼音 \/ 条码\.\.\."/);
  // v2.0：Tailwind 4 把 v3 的 rounded 改名为 rounded-sm（圆角大小不变）
  assert.match(source, /className="hidden md:block border border-slate-200 rounded-sm overflow-x-auto"/);
  assert.match(source, /className="md:hidden space-y-2\.5"/);
});
