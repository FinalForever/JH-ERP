import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseNotificationConfigPatch } from '../src/lib/notifications';
import { normalizeSmtpHost, resolvePublicSmtpAddresses } from '../src/lib/notification-mail';
import {
  MAX_DECIMAL_12_2,
  assertDocumentAmountWithinLimit,
  assertLineAmountWithinLimit,
  assertQtyWithinLimit,
} from '../src/lib/order-amount-limits';

/**
 * v2.1.93 第三批（35 项清单第 1–16 项）后端/核心库回归：
 *
 *  1. PATCH 商品不再允许无 products.delete 的员工并发复活软删除档案。
 *  2. 进货改单沿用原单价时按行一一对应，同 key 多单价不再一律套第一行。
 *  3. 桌面端闲置锁配置密文损坏时同步刷新 idleLockEnabled，不再被绕过。
 *  4. 原生打印缓存锚点改存 safeStorage（见 tests/v2.1.93-low-risk-11.test.ts 第 9 项）。
 *  6. 作废采购退货前校验单/多规格形态与规格归属。
 *  7. 销售/进货/资金单据的合计数量、成本金额、毛利与结算金额写库前拦 Decimal(12,2) 溢出。
 *  8. 备份独占连接与迁移连接开 keepAlive、挂 error 监听，并在关键步骤前后复查锁。
 *  9. SMTP 主机方括号必须成对，交给 nodemailer 的是去括号后的地址；IPv4/IPv6 优先按 IP 判定。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

// ================================================================ 1. 商品软删除并发复活

test('v2.1.93-b3 #1 PATCH 商品：只有确认过状态切换且通过 products.delete 的请求才算恢复意图', () => {
  const code = read('src/app/api/products/[id]/route.ts');
  assert.match(code, /let softDeleteChange: 'delete' \| 'restore' \| null = null;/, '用明确的删除/恢复意图代替裸 body.isActive');
  assert.match(
    code,
    /if \(typeof body\.isActive === 'boolean' && body\.isActive !== existing\.isActive\) \{\s*\n\s*const deletePermissionError = requirePermission\(auth\.user, 'products\.delete'\);\s*\n\s*if \(deletePermissionError\) return deletePermissionError;\s*\n\s*softDeleteChange = body\.isActive \? 'restore' : 'delete';/,
    '状态切换必须先过 products.delete',
  );
  assert.match(code, /const isRestoreIntent = softDeleteChange === 'restore';/, '恢复意图单独落地');
  assert.match(code, /if \(softDeleteChange\) updateData\.isActive = softDeleteChange === 'restore';/, '未经校验的 isActive 不再写库');
  assert.match(code, /if \(softDeleteChange === 'delete'\) updateData\.barcode = null;/, '软删除释放条码跟随意图');
  assert.match(
    code,
    /if \(lockedProduct && lockedProduct\.isActive !== true && !isRestoreIntent\) \{\s*\n\s*throw new Error\('PRODUCT_INACTIVE'\);/,
    '持有行锁后按「已校验的恢复意图」判定放行',
  );
  assert.doesNotMatch(code, /lockedProduct\.isActive !== true && body\.isActive !== true/, '旧的裸 body.isActive 放行条件已移除');
});

// ================================================================ 2. 进货改单原单价按行对应

test('v2.1.93-b3 #2 进货改单：同 key 多行原单价整列保存，逐行消费，有歧义直接拒绝', () => {
  const code = read('src/app/api/purchases/[id]/route.ts');
  assert.match(code, /const existingUnitPricesByLine = new Map<string, number\[\]>\(\);/, '改为 key → 原单价队列');
  assert.match(code, /queue\.push\(round2\(Number\(item\.unitPrice\)\)\);/, '按出现顺序保存每行原单价');
  assert.match(code, /const plannedLineCountByKey = new Map<string, number>\(\);/, '统计新明细每个 key 的行数');
  assert.match(
    code,
    /if \(new Set\(prices\)\.size > 1 && count !== prices\.length\) \{\s*\n\s*throw new Error\(`同一商品在同一单位下原单有 \$\{prices\.length\} 行不同单价/,
    '行数不匹配即视为歧义并拒绝改单',
  );
  assert.match(code, /const takeExistingUnitPrice = \(/, '逐行取回原单价');
  assert.match(code, /if \(new Set\(prices\)\.size === 1\) return prices\[0\];/, '单价一致时复用');
  assert.match(code, /const price = prices\[seen\];/, '单价不一致时按一一对应顺序消费');
  assert.match(code, /const unitPrice = canWritePurchaseUnitPrice \? round2\(row\.unitPrice\) : round2\(takeExistingUnitPrice\(row, idx\)\);/, '落库单价必须走逐行取回（不能直接拿队列第一项）');
  assert.doesNotMatch(code, /existingUnitPriceByLine/, '旧的一 key 一价 Map 已移除');
});

// ================================================================ 3. 桌面端闲置锁密文损坏

test('v2.1.93-b3 #3 桌面端：闲置锁配置解不开时同步刷新 idleLockEnabled（不再被密文损坏绕过）', () => {
  const main = read('desktop/main.js');
  const fn = main.slice(main.indexOf('function readIdleLockConfig()'), main.indexOf('function persistIdleLockConfig('));
  assert.ok(fn.length > 0, '找到 readIdleLockConfig');
  const catchPart = fn.slice(fn.lastIndexOf('} catch {'));
  assert.match(catchPart, /idleLockConfig = normalizeIdleLockConfig\(\{ enabled: enabledFlag, locked: enabledFlag \}\);/, '损坏时按最严格状态处理');
  assert.match(catchPart, /idleLockEnabled = idleLockConfig\.enabled;/, '必须同步刷新模块级开关');
  // 开机计算锁定态用的是 idleLockEnabled：它停在上一次的值就等于锁没开
  assert.match(main, /isIdleLocked = process\.platform === 'win32' && idleLockEnabled && hasValidServer/, '锁定态取决于 idleLockEnabled');
  assert.match(main, /if \(!idleLockEnabled \|\| isIdleLocked \|\| process\.platform !== 'win32'/, '闲置定时器同样取决于 idleLockEnabled');
});

// ================================================================ 6. 采购退货作废形态校验

test('v2.1.93-b3 #6 作废采购退货：锁后读取 has_multi_spec 与规格归属，不一致拒绝作废', () => {
  const code = read('src/app/api/purchases/returns/[id]/route.ts');
  assert.match(code, /SELECT id, has_multi_spec FROM products WHERE id = \$\{productId\}/, '商品锁后带形态');
  assert.match(code, /SELECT id, product_id FROM product_variants WHERE id = \$\{variantId\}/, '规格锁后带归属');
  assert.match(
    code,
    /if \(productStates\.get\(item\.productId\) === true && !item\.variantId\) \{\s*\n\s*throw new Error\(`退货单商品“\$\{item\.productName\}”已是多规格商品但历史明细无规格编号，无法安全作废`\);/,
    '多规格商品的历史无规格明细拒绝作废',
  );
  assert.match(
    code,
    /if \(item\.variantId && variantOwners\.get\(item\.variantId\) !== item\.productId\) \{\s*\n\s*throw new Error\(`退货单规格关联已失效，无法安全作废：\$\{item\.productName\}`\);/,
    '规格不属于该商品时拒绝作废',
  );
});

// ================================================================ 7. Decimal(12,2) 溢出

test('v2.1.93-b3 #7 上限校验函数行为：边界放行、越界抛中文错误', () => {
  assert.doesNotThrow(() => assertDocumentAmountWithinLimit(MAX_DECIMAL_12_2, '金额'));
  assert.throws(() => assertDocumentAmountWithinLimit(MAX_DECIMAL_12_2 + 0.01, '应收金额'), /应收金额超出可处理范围/);
  assert.doesNotThrow(() => assertQtyWithinLimit(MAX_DECIMAL_12_2, '数量'));
  assert.throws(() => assertQtyWithinLimit(Number.POSITIVE_INFINITY, '销售单总数量'), /销售单总数量超出可处理范围/);
  assert.throws(() => assertLineAmountWithinLimit(MAX_DECIMAL_12_2 * 2, 3, '成本金额'), /第 3 行成本金额超出可处理范围/);
});

test('v2.1.93-b3 #7 销售开单/改单：行成本金额、毛利、总数量、成本与毛利合计都要在写库前拦住', () => {
  const create = read('src/app/api/sales/route.ts');
  assert.match(create, /assertLineAmountWithinLimit\(costAmount, idx \+ 1, '成本金额'\);/, '开单行成本金额');
  assert.match(create, /assertLineAmountWithinLimit\(grossProfit, idx \+ 1, '毛利'\);/, '开单行毛利');
  assert.match(create, /assertQtyWithinLimit\(totalQty, '销售单总数量'\);/, '开单合计数量');
  assert.match(create, /assertDocumentAmountWithinLimit\(totalCost, '成本金额合计'\);/, '开单成本合计');
  assert.match(create, /assertDocumentAmountWithinLimit\(totalProfit, '毛利合计'\);/, '开单毛利合计');

  const edit = read('src/app/api/sales/[id]/route.ts');
  assert.match(edit, /assertLineAmountWithinLimit\(costAmount, idx \+ 1, '成本金额'\);/, '改单行成本金额');
  assert.match(edit, /assertLineAmountWithinLimit\(grossProfit, idx \+ 1, '毛利'\);/, '改单行毛利');
  assert.match(edit, /assertQtyWithinLimit\(totalQty, '销售单总数量'\);/, '改单合计数量');
  assert.match(edit, /assertDocumentAmountWithinLimit\(totalCost, '成本金额合计'\);/, '改单成本合计');
  assert.match(edit, /assertDocumentAmountWithinLimit\(totalProfit, '毛利合计'\);/, '改单毛利合计');
  // 毛利只算一次，别一边校验一边另算
  assert.match(edit, /const grossProfit = round2\(amount - costAmount\);/, '改单毛利先因式化');
  assert.doesNotMatch(edit, /grossProfit: round2\(amount - costAmount\),/, '不再重复计算毛利');
});

test('v2.1.93-b3 #7 进货开单/改单：按 unitRate 换算后的入库数量也要校验', () => {
  const create = read('src/app/api/purchases/route.ts');
  assert.match(create, /const baseQty = round2\(qty \* row\.unitRate\);[\s\S]*?assertQtyWithinLimit\(baseQty, `第 \$\{idx \+ 1\} 行换算后入库数量`\);/, '开单换算数量');
  const edit = read('src/app/api/purchases/[id]/route.ts');
  assert.match(edit, /const baseQty = round2\(qty \* row\.unitRate\);[\s\S]*?assertQtyWithinLimit\(baseQty, `第 \$\{idx \+ 1\} 行换算后入库数量`\);/, '改单换算数量');
});

test('v2.1.93-b3 #7 收付款单：账户拆分累加后的实收/实付与结算金额合计都要校验', () => {
  const create = read('src/app/api/finance/orders/route.ts');
  // v2.1.94：开单不再在 try 外 assert（抛错 = 500），改为直接回 400
  assert.match(create, /if \(exceedsDecimalLimit\(totalPayAmount, MAX_DECIMAL_12_2\)\) \{/, '开单实收/实付');
  assert.match(create, /if \(exceedsDecimalLimit\(totalSettled, MAX_DECIMAL_12_2\)\) \{/, '开单结算合计');
  assert.doesNotMatch(create, /^\s*assertDocumentAmountWithinLimit\(/m, '开单不得再在 try 外抛错');
  const edit = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(edit, /assertDocumentAmountWithinLimit\(totalPayAmount, '实收\/实付金额'\);/, '改单实收/实付');
  assert.match(edit, /assertDocumentAmountWithinLimit\(totalSettled, '结算金额合计'\);/, '改单结算合计');
});

// ================================================================ 8. 独占连接 keepAlive 与 error 监听

test('v2.1.93-b3 #8 备份锁连接：keepAlive + error 监听置位，关键步骤前后复查锁', () => {
  const code = read('src/lib/tenant-backup.ts');
  assert.match(code, /connectionTimeoutMillis: 20_000, statement_timeout: 30_000, keepAlive: true/, '独占连接开 keepAlive');
  assert.match(code, /client\.on\('error', \(error\) => \{\s*\n\s*lockLostError = error instanceof Error/, 'error 必须先挂监听，避免 ERR_UNHANDLED_ERROR');
  assert.match(code, /if \(lockLostError\) throw new Error\(`备份锁连接已断开/, '锁状态复查函数');
  // v2.1.94：改为多账套锁列表（跨账套恢复同时持源与目标账套），前后各查一次锁仍在
  assert.match(code, /for \(const lock of locks\) lock\.assertLockAlive\(\);\s*\n\s*const value = await fn\(\);\s*\n\s*for \(const lock of locks\) lock\.assertLockAlive\(\);/, '操作前后各查一次');
  assert.match(code, /if \(!lockLostError\) await client\.query\('SELECT pg_advisory_unlock/, '连接已断时不再发解锁查询');
});

test('v2.1.93-b3 #8 迁移连接：keepAlive + error 监听，操作前后确认连接仍在', () => {
  const code = read('src/lib/prisma-migrator.ts');
  assert.match(code, /connectionString: migratorConnectionString\(\), connectionTimeoutMillis: 10_000, keepAlive: true/, '迁移连接开 keepAlive');
  assert.match(code, /client\.on\('error', \(error\) => \{/, '挂 error 监听');
  assert.match(code, /const assertConnected = \(\) => \{\s*\n\s*if \(connectionError\) throw new Error\(`迁移连接已断开/, '连接状态复查');
  assert.match(code, /assertConnected\(\);\s*\n\s*const value = await operation\(client\);\s*\n\s*assertConnected\(\);/, '操作前后各查一次');
  assert.match(code, /await client\.end\(\)\.catch\(\(\) => undefined\);/, '结束连接不再因已断开而抛错');
});

// ================================================================ 9. SMTP 主机方括号

test('v2.1.93-b3 #9 SMTP 主机：方括号必须成对，剥离后再判 IP / 域名', () => {
  const current = {
    notificationEmailEnabled: false,
    notificationSmtpHost: null,
    notificationSmtpPort: 587,
    notificationSmtpSecure: false,
    notificationSmtpUsername: null,
    notificationSmtpPassword: null,
    notificationEmailFrom: null,
    notificationEmailTo: null,
    notificationTelegramEnabled: false,
    notificationTelegramToken: null,
    notificationTelegramChatId: null,
    notificationWebhookEnabled: false,
    notificationWebhookUrl: null,
    notificationEvents: null,
  } as never;
  const hostOf = (value: string) => parseNotificationConfigPatch(current, { smtpHost: value, emailEnabled: false });

  for (const broken of ['[1.2.3.4', '1.2.3.4]', '[[2001:db8::1]]', '2001:db8::1]', 'a[b].example.com']) {
    const result = hostOf(broken);
    assert.equal(result.ok, false, `${broken} 必须拒绝`);
  }
  const ipv4 = hostOf('[1.2.3.4]');
  // v2.1.99：方括号在 SMTP 主机名里只允许 IPv6 字面量——`[1.2.3.4]` 剥括号后与裸 IPv4 无法区分，一律拒绝。
  assert.equal(ipv4.ok, false, '带括号的 IPv4 字面量必须拒绝');
  const ipv6 = hostOf('[2001:4860:4860::8888]');
  assert.equal(ipv6.ok, true, '带括号的公网 IPv6 字面量合法（v2.1.99 修好旧代码把冒号一律拒掉的问题）');
  if (ipv6.ok) assert.equal(ipv6.data.notificationSmtpHost, '[2001:4860:4860::8888]', '保存时保留用户输入写法');
  assert.equal(hostOf('smtp.example.com').ok, true, '普通域名合法');
  assert.equal(hostOf('bad host.com').ok, false, '空白拒绝');
  assert.equal(hostOf('[smtp.example.com]').ok, false, '方括号包域名拒绝');
});

test('v2.1.93-b3 #9 SMTP 连接：去括号后的公网 IPv6 直接按 IP 走，不当作域名解析', async () => {
  assert.equal(normalizeSmtpHost('[2001:4860:4860::8888]'), '2001:4860:4860::8888');
  assert.throws(() => normalizeSmtpHost('[2001:4860:4860::8888'), /方括号必须成对/);
  assert.throws(() => normalizeSmtpHost('2001:4860:4860::8888]'), /方括号必须成对/);
  // v2.1.99：方括号只服务 IPv6 字面量，剥括号后不是 IPv6 的一律拒绝（旧行为是原样剥下来当域名/IPv4 用）
  assert.throws(() => normalizeSmtpHost('[smtp.example.com]'), /方括号仅用于 IPv6/);
  assert.throws(() => normalizeSmtpHost('[1.2.3.4]'), /方括号仅用于 IPv6/);

  let resolverCalls = 0;
  const resolved = await resolvePublicSmtpAddresses('[2001:4860:4860::8888]', async () => {
    resolverCalls += 1;
    return [];
  });
  assert.equal(resolverCalls, 0, 'IP 字面量不该触发 DNS 解析');
  assert.deepEqual(resolved, [{ address: '2001:4860:4860::8888', family: 6 }]);
  await assert.rejects(resolvePublicSmtpAddresses('[10.0.0.1]', async () => []), /方括号仅用于 IPv6/, '带括号的非 IPv6 一律拒绝');
  await assert.rejects(resolvePublicSmtpAddresses('[127.0.0.1]', async () => []), /方括号仅用于 IPv6/, '回环地址（IPv4 写法）连括号本身就不合法');
  await assert.rejects(resolvePublicSmtpAddresses('[fd00::1]', async () => []), /不是公网地址/, '内网 IPv6 拒绝');
});
