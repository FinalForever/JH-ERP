import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeRowMenuPosition, ROW_MORE_MENU_WIDTH_PX } from '../src/components/RowMoreMenu';

const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8');

test('customer list 操作 column: 查看 收款 对账 更多 text links, narrower sticky column', () => {
  const view = read('src/components/modules/CustomersView.tsx');
  const ops = view.slice(view.indexOf('data-customer-ops'), view.indexOf('data-customer-ops') + 900);
  for (const label of ['>查看<', '>收款<', '>对账<']) assert.ok(ops.includes(label), label);
  assert.match(ops, /<RowMoreMenu items=\{moreMenuItems\(c\)\}/);
  for (const old of ['收款核销</', '欠款对账单</', '> 编辑', '> 删除']) assert.ok(!ops.includes(old), `旧按钮 ${old} 已移入更多或改名`);
  assert.match(view, /<th className="py-2 px-2 w-\[168px\] text-right" data-op-col>操作<\/th>/);
  assert.doesNotMatch(view, /w-\[336px\]/);
  assert.match(view, /className="erp-list-table/, '仍是 sticky 右侧操作列');
  // 手机网页卡片同样四个链接
  const card = view.slice(view.indexOf('data-customer-card-ops') - 120, view.indexOf('data-customer-card-ops') + 700);
  assert.match(card, /grid-cols-4/);
  for (const label of ['>查看<', '>收款<', '>对账<', 'RowMoreMenu']) assert.ok(card.includes(label), label);
});

test('更多 menu: 修改 删除 停用/启用; default customers cannot be deleted or disabled', () => {
  const view = read('src/components/modules/CustomersView.tsx');
  const menu = view.slice(view.indexOf('function moreMenuItems'), view.indexOf('function moreMenuItems') + 900);
  assert.match(menu, /label: '修改'/);
  // v2.1.92：删除/停用按钮加了进行中态与权限门控（清单 9.16/9.17 防重），系统默认客户仍禁用
  assert.match(menu, /label: deletingCustomerId === c\.id \? '删除中\.\.\.' : '删除', danger: true, disabled: isSystemDefault/);
  assert.match(menu, /label: togglingCustomerId === c\.id \? '处理中\.\.\.' : c\.isEnabled === false \? '启用' : '停用', disabled: isSystemDefault/);
  assert.match(menu, /const isSystemDefault = Boolean\(c\.isDefaultWalkIn \|\| c\.isDefaultWholesale\)/);
  assert.match(view, /JSON\.stringify\(\{ isEnabled: enabling \}\)/);
  assert.match(view, /已停用/);
  assert.match(view, /隐藏停用客户/);
  assert.match(view, /appliedFilters\.hideDisabled \? \{\} : \{ includeDisabled: '1' \}/);
});

test('RowMoreMenu renders in a body portal with fixed positioning and closes on outside click / Escape, follows scroll', () => {
  const src = read('src/components/RowMoreMenu.tsx');
  assert.match(src, /createPortal\(/);
  assert.match(src, /document\.body/);
  assert.match(src, /position: 'fixed'/);
  assert.match(src, /addEventListener\('pointerdown', onPointerDown, true\)/);
  assert.match(src, /event\.key === 'Escape'/);
  assert.match(src, /addEventListener\('scroll', follow, true\)/);
  assert.match(src, /setOpen\(false\);\s*return;\s*\}\s*place\(\);/);
  assert.match(src, /role="menu"/);
  assert.match(src, /role="menuitem"/);
});

test('menu position: below and right-aligned to the button, flips up near the bottom, clamped to the viewport', () => {
  const vp = { width: 1280, height: 800 };
  const menu = { width: ROW_MORE_MENU_WIDTH_PX, height: 104 };
  const below = computeRowMenuPosition({ top: 100, bottom: 120, left: 1200, right: 1230 }, menu, vp);
  assert.deepEqual(below, { top: 122, left: 1230 - ROW_MORE_MENU_WIDTH_PX, placement: 'bottom' });
  const flipped = computeRowMenuPosition({ top: 760, bottom: 780, left: 1200, right: 1230 }, menu, vp);
  assert.equal(flipped.placement, 'top');
  assert.equal(flipped.top, 760 - 104 - 2);
  const edge = computeRowMenuPosition({ top: 100, bottom: 120, left: 1270, right: 1290 }, menu, vp);
  assert.equal(edge.left, 1280 - ROW_MORE_MENU_WIDTH_PX - 6);
});

test('schema: customers.is_enabled default true (db push); is_active stays the soft-delete flag', () => {
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /isEnabled\s+Boolean\s+@default\(true\) @map\("is_enabled"\)/);
});

test('API: list excludes disabled customers unless includeDisabled=1; PATCH guards defaults against both disable flags', () => {
  const list = read('src/app/api/customers/route.ts');
  assert.match(list, /const includeDisabled = sp\.get\('includeDisabled'\) === '1';/);
  assert.match(list, /if \(!includeDisabled\) \{\s*where\.isEnabled = true;/);
  const item = read('src/app/api/customers/[id]/route.ts');
  assert.match(item, /if \(!body\.isEnabled && \(existing\.isDefaultWalkIn \|\| existing\.isDefaultWholesale\)\)/);
  assert.match(item, /data\.isEnabled = body\.isEnabled;/);
  assert.match(item, /if \(body\.isActive === false && \(existing\.isDefaultWalkIn \|\| existing\.isDefaultWholesale\)\)/);
  assert.match(item, /系统默认零售客户\/批发客户不能停用或删除/);
  // v2.1.25（N3）：PATCH 改 isActive（软删除标记）必须具备 customers.delete 权限并通过与 DELETE 相同的校验
  assert.match(item, /if \(typeof body\.isActive === 'boolean' && body\.isActive !== existing\.isActive\) \{\s*const deletePermissionError = requirePermission\(auth\.user, 'customers\.delete'\);/);
  // v2.1.85：欠款判定改为事务内经 `lockCustomers` 持锁重读后再算（旧写法用事务外的 existing 快照）
  assert.match(item, /customerSoftDeleteBlockReason\(locked\)/);
  assert.match(item, /await lockCustomers\(tx, \[id\]\);/);
});

test('开单 cannot pick disabled customers: web editor + mobile pickers use the default (enabled-only) list; server rejects', () => {
  const editor = read('src/components/modules/SalesOrderEditor.tsx');
  assert.doesNotMatch(editor, /includeDisabled/);
  assert.match(editor, /\/api\/customers\?q=\$\{encodeURIComponent\(query\)\}&sort=picker/);
  for (const f of ['mobile/app/src/components/pickers.tsx', 'mobile/app/src/components/WebEntry.tsx', 'mobile/app/src/pages/SalesEditor.tsx']) {
    assert.doesNotMatch(read(f), /includeDisabled/, f);
  }
  const sales = read('src/app/api/sales/route.ts');
  assert.match(sales, /SELECT id, name, is_default_walk_in, is_active, is_enabled FROM customers/);
  // v2.1.88：停用/删除客户闸门抽到 src/lib/party-document-guards.ts（口径不变：停用客户不能新开销售单）
  const partyGuards = read('src/lib/party-document-guards.ts');
  assert.match(partyGuards, /if \(orderType !== 'RETURN' && customer\.isEnabled === false\) return '所选客户已停用，不能新建销售单';/);
  assert.match(sales, /salesCreateCustomerBlockReason\(d\.orderType, \{/);
  assert.match(read('src/app/api/sales/[id]/route.ts'), /salesCustomerSwitchBlockReason\(oldOrder\.orderType, \{/);
  assert.match(partyGuards, /if \(orderType !== 'RETURN' && customer\.isEnabled === false\) return '所选客户已停用，不能改为该客户';/);
  // 历史 / 对账 / 收款 / 筛选仍能看到已停用客户
  for (const f of ['src/components/modules/ReconciliationView.tsx', 'src/components/modules/FinanceOrderManager.tsx', 'src/components/modules/SalesOrderListView.tsx', 'src/components/QuickPriceModal.tsx']) {
    assert.match(read(f), /includeDisabled=1/, f);
  }
});

test('mobile App customer list shows 已停用 and offers 停用/启用 (not for default customers)', () => {
  const parties = read('mobile/app/src/pages/Parties.tsx');
  assert.match(parties, /includeDisabled: '1'/);
  assert.match(parties, /已停用/);
  assert.match(parties, /!menuFor\.isDefaultWalkIn && !menuFor\.isDefaultWholesale/);
  assert.match(parties, /menuFor\.isEnabled === false \? '启用客户' : '停用客户'/);
  assert.match(parties, /menuFor\.isEnabled !== false \? <button[^>]*>[\s\S]{0,200}给该客户开单/);
});

test('RowMoreMenu cssStyle only uses CSP-allowlisted properties (visibility crashed the page in a pre-release build)', async () => {
  const { SAFE_CSP_CSS_PROPERTIES } = await import('../src/lib/csp-style-sheet');
  const src = read('src/components/RowMoreMenu.tsx');
  const block = src.slice(src.indexOf('cssStyle={{'), src.indexOf('}}', src.indexOf('cssStyle={{')));
  const keys = [...block.matchAll(/^\s*([a-zA-Z]+):/gm)].map((m) => m[1].replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`));
  assert.ok(keys.length >= 5, keys.join(','));
  for (const key of keys) assert.ok(SAFE_CSP_CSS_PROPERTIES.includes(key), `CSP 白名单缺少 ${key}`);
  assert.doesNotMatch(block, /^\s*visibility:/m);
});

test('RowMoreMenu menu is fixed/w-max via class and guards an unstyled full-width measurement', () => {
  const src = read('src/components/RowMoreMenu.tsx');
  assert.match(src, /className="fixed w-max min-w-24 py-1/);
  assert.match(src, /measured <= 240 \? Math.max\(measured, ROW_MORE_MENU_WIDTH_PX\) : ROW_MORE_MENU_WIDTH_PX/);
});
