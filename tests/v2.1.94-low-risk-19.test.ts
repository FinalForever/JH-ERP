import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import test from 'node:test';
import { formatBusinessDateTime, formatBusinessDate } from '../src/lib/business-date';

/**
 * v2.1.94 回归单测：35 项全仓审查清单最后 19 项里的后端 / Web / 桌面部分（第 25–30、35 项）
 *
 *  25. 7 个接口（含全部早退错误分支）统一 `Cache-Control: no-store`。
 *  26. 跨账套恢复按账套 ID 字典序同时锁源账套与目标账套（消除附件并发删除竞态与反向恢复死锁）。
 *  27. 邀请码列表补 `!res.ok` 处理，有效期改 `Asia/Shanghai` 格式化。
 *  28. Web 4 处异步提交补同步防重入锁（双击/回车连发只发一次）。
 *  29. AnalyticsView / FinanceView 列表加载加请求序号，丢弃过期响应。
 *  30. 打印合计行脱敏值为 `***` 时不再前置 `¥`。
 *  35. 桌面 `save-print-options` / `save-printer-mappings` 入口补 `assertClientUnlocked()`。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 25. 敏感接口 no-store

test('v2.1.94-低危 #25 七个接口所有响应（含早退错误）统一 no-store', () => {
  const files = [
    'src/app/api/settings/system-init/access/activity/route.ts',
    'src/app/api/export/excel/route.ts',
    'src/app/api/export/pdf/route.ts',
    'src/app/api/finance/orders/export/route.ts',
    'src/app/api/settings/backup/route.ts',
    'src/app/api/settings/backup/import/route.ts',
    'src/app/api/uploads/[filename]/route.ts',
  ];
  for (const file of files) {
    const code = codeOnly(read(file));
    assert.match(code, /from '@\/lib\/api-cache'/, `${file} 必须用统一禁缓存构造器`);
    // 裸 NextResponse.json 的响应没有 Cache-Control —— 这是本项的根因
    assert.doesNotMatch(code, /NextResponse\.json\(/, `${file} 不得再有裸 NextResponse.json`);
    assert.doesNotMatch(code, /return auth\.error;/, `${file} auth.error 也要补 no-store`);
    assert.match(code, /if \(auth\.error\) return withNoStore\(auth\.error\);/, `${file} auth.error 走 withNoStore`);
    // 权限错误分支同样不能裸返回
    assert.doesNotMatch(code, /if \((\w*[Pp]ermissionError\w*)\) return \1;/, `${file} 权限错误分支也要补 no-store`);
  }
});

test('v2.1.94-低危 #25 导出/附件/备份的成功响应仍带禁缓存头', () => {
  for (const file of [
    'src/app/api/export/excel/route.ts',
    'src/app/api/export/pdf/route.ts',
    'src/app/api/finance/orders/export/route.ts',
  ]) {
    const code = codeOnly(read(file));
    assert.match(code, /'Cache-Control': 'private, no-store, max-age=0'|'Cache-Control': 'no-store'/, `${file} 成功响应带 no-store`);
  }
  // 附件接口：304 与 200 共用同一份 headers（no-store + ETag + Vary）
  const uploads = codeOnly(read('src/app/api/uploads/[filename]/route.ts'));
  assert.match(uploads, /'Cache-Control': 'private, no-store, max-age=0'/);
  assert.match(uploads, /return new NextResponse\(null, \{ status: 304, headers \}\);/);
});

// ================================================================ 26. 跨账套恢复锁序

test('v2.1.94-低危 #26 跨账套恢复同时锁源账套与目标账套，按字典序取避免死锁', () => {
  const code = read('src/lib/tenant-backup.ts');
  // 多账套锁入口：去重 + 排序后才取锁（固定顺序是避免死锁的关键）
  assert.match(code, /function normalizeLockSchemas\(schemas: string \| readonly string\[\]\): string\[\] \{/);
  assert.match(code, /\[\.\.\.new Set\(\(Array\.isArray\(schemas\) \? schemas : \[schemas as string\]\)\.filter\(Boolean\)\)\]\.sort\(\)/);
  assert.match(code, /export async function withTenantBackupLocks<T>\(schemas: readonly string\[\], fn: \(\) => Promise<T>\): Promise<T>/);
  // 恢复路径：卡内重读备份记录（锁外只取 schemaName 算锁清单，防 TOCTOU）
  assert.match(
    code,
    /const lockSchemas = source\.schemaName === targetSchema \? \[targetSchema\] : \[targetSchema, source\.schemaName\];/,
    '跨账套恢复同时持两把锁',
  );
  assert.match(code, /return withTenantBackupLocks\(lockSchemas, async \(\) => \{/);
  // 进程内串行化也是按整张锁列表排队，且读写队尾在同一同步段内
  assert.match(code, /const prev = Promise\.all\(list\.map\(\(schema\) => schemaLocks\.get\(schema\) \|\| Promise\.resolve\(\)\)\);/);
  assert.match(code, /for \(const schema of list\) schemaLocks\.set\(schema, tail\);/);
  // 多把锁要按取的反序释放；某把没拿到就必须把已拿到的全部放掉（不能占着锁返回）
  assert.match(code, /for \(const lock of \[\.\.\.locks\]\.reverse\(\)\) \{/);
  assert.match(code, /if \(!lock\) \{\s*\n\s*if \(options\.skipIfBusy\) return \{ acquired: false \};/, '拿不到锁时进入统一清理');
  // 单账套入口行为不变
  assert.match(code, /export async function withTenantBackupLock<T>\(schema: string, fn: \(\) => Promise<T>\): Promise<T>/);
  assert.match(code, /runWithTenantBackupLocks\(schema, fn, \{ waitMs: BACKUP_LOCK_WAIT_MS, skipIfBusy: false \}\)/);
});

test('v2.1.94-低危 #26 多账套锁的取锁顺序与释放逻辑（函数级模拟）', async () => {
  // 用一份最小实现验证「字典序取锁 + 反序释放 + 中途失败全部释放」的语义，
  // 与 tenant-backup.ts 中的 normalizeLockSchemas/循环结构保持一致。
  const normalize = (schemas: string[]) => [...new Set(schemas.filter(Boolean))].sort();
  const takeLocks = async (schemas: string[], busy: Set<string>) => {
    const list = normalize(schemas);
    const held: string[] = [];
    for (const schema of list) {
      if (busy.has(schema)) {
        for (const name of [...held].reverse()) busy.delete(name);
        return null;
      }
      held.push(schema);
      busy.add(schema);
    }
    return { list, release: () => { for (const name of [...held].reverse()) busy.delete(name); } };
  };
  assert.deepEqual(normalize(['tenant_b', 'tenant_a', 'tenant_b']), ['tenant_a', 'tenant_b']);

  const busy = new Set<string>();
  const forward = await takeLocks(['tenant_a', 'tenant_b'], busy);
  assert.ok(forward);
  assert.deepEqual(forward.list, ['tenant_a', 'tenant_b']);
  // 反向发起（b, a）在字典序下也是先拿 a —— 早就被占，于是整体放弃，不会互相等成死锁
  const reverse = await takeLocks(['tenant_b', 'tenant_a'], busy);
  assert.equal(reverse, null);
  forward.release();
  assert.equal(busy.size, 0, '全部释放');

  // 中途冲突：已拿到的锁必须放掉，不能泄漏
  busy.add('tenant_b');
  const partial = await takeLocks(['tenant_a', 'tenant_b'], busy);
  assert.equal(partial, null);
  assert.deepEqual([...busy], ['tenant_b'], '只留下别人持有的锁');
});

// ================================================================ 27. 邀请码面板

test('v2.1.94-低危 #27 邀请码列表失败有提示、有效期按 Asia/Shanghai 展示', () => {
  const panel = codeOnly(read('src/components/superadmin/InviteCodePanel.tsx'));
  // v2.1.95：同一个模块里又多了 `parseBusinessDateTimeLocal`（datetime-local 按东八区解析）
  assert.match(panel, /import \{ formatBusinessDateTime, parseBusinessDateTimeLocal \} from '@\/lib\/business-date';/);
  // !res.ok 时清空并提示（旧代码只在 res.ok 时写列表，失败静默）
  assert.match(panel, /if \(!res\.ok\) \{\s*\n\s*setInvites\(\[\]\);\s*\n\s*appAlert\(d\.error \|\| `读取邀请码列表失败（HTTP \$\{res\.status\}）`\);\s*\n\s*return;/);
  assert.doesNotMatch(panel, /if \(res\.ok\) setInvites\(d\.invites \|\| \[\]\);/, '旧的无提示写法已移除');
  // 有效期不再用浏览器本地时区的 getFullYear/getHours
  assert.match(panel, /return formatBusinessDateTime\(iso\);/);
  assert.doesNotMatch(panel, /d\.getHours\(\)/);
});

test('v2.1.94-低危 #27 formatBusinessDateTime 固定按 UTC+8 输出', () => {
  // 2026-12-16T03:05:00Z = 北京时间 11:05（东八区），与本机时区无关
  assert.equal(formatBusinessDateTime('2026-12-16T03:05:00.000Z'), '2026-12-16 11:05');
  // UTC 前一天 16:00 属于北京时间次日凌晨（旧代码用本地时区会显示成前一天）
  assert.equal(formatBusinessDateTime('2026-12-15T16:00:00.000Z'), '2026-12-16 00:00');
  assert.equal(formatBusinessDateTime(new Date('2026-01-31T17:59:00.000Z')), '2026-02-01 01:59');
  assert.equal(formatBusinessDateTime('not-a-date'), '');
  // 与业务日期函数同一口径
  assert.equal(formatBusinessDate('2026-12-15T16:00:00.000Z'), '2026-12-16');
  assert.equal(formatBusinessDateTime('2026-12-15T16:00:00.000Z').slice(0, 10), formatBusinessDate('2026-12-15T16:00:00.000Z'));
});

// ================================================================ 28. Web 防重入

test('v2.1.94-低危 #28 四处 Web 异步提交补同步防重入锁', () => {
  const detail = codeOnly(read('src/components/modules/SalesOrderDetailView.tsx'));
  assert.match(detail, /const orderBusyRef = useRef\(false\);/);
  assert.match(detail, /async function toggleInvoice\(\) \{\s*\n\s*if \(orderBusyRef\.current\) return;\s*\n\s*orderBusyRef\.current = true;/);
  assert.match(detail, /async function handleVoid\(\) \{\s*\n\s*if \(orderBusyRef\.current\) return;\s*\n\s*orderBusyRef\.current = true;/);
  assert.equal([...detail.matchAll(/orderBusyRef\.current = false;/g)].length, 2, '两条路径都要在 finally 里解锁');

  const products = codeOnly(read('src/components/modules/ProductsView.tsx'));
  assert.match(products, /const importBusyRef = useRef\(false\);/);
  assert.match(products, /if \(importBusyRef\.current\) return;\s*\n\s*importBusyRef\.current = true;/);
  assert.match(products, /finally \{\s*\n\s*importBusyRef\.current = false;\s*\n\s*setImporting\(false\);/);

  const customers = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(customers, /const importBusyRef = useRef\(false\);/);
  assert.match(customers, /if \(importBusyRef\.current\) return;\s*\n\s*importBusyRef\.current = true;/);

  const superadmin = codeOnly(read('src/components/SuperAdminWorkspace.tsx'));
  assert.match(superadmin, /const tenantBusyRef = useRef\(false\);/);
  assert.match(superadmin, /async function handleCreateTenant\(e: React\.FormEvent\) \{\s*\n\s*e\.preventDefault\(\);\s*\n[\s\S]{0,200}?if \(tenantBusyRef\.current\) return;\s*\n\s*tenantBusyRef\.current = true;/);
  // v2.2.38：停用/启用账套改为先过 SuperAdminReauthDialog，提交逻辑在 submitToggleTenant 里（仍用 tenantBusyRef 同步闩）
  assert.match(superadmin, /function toggleTenant\(t: TenantRow\) \{\s*\n\s*if \(tenantBusyRef\.current \|\| tenantReauth\) return;\s*\n\s*setTenantReauth\(\{ kind: 'toggle_tenant', tenant: t \}\);/);
  assert.match(superadmin, /async function submitToggleTenant\(t: TenantRow, password: string, totpCode: string\): Promise<string \| null> \{\s*\n\s*if \(tenantBusyRef\.current\) return '操作进行中，请稍候';\s*\n\s*tenantBusyRef\.current = true;/);
});

// ================================================================ 29. Web 列表竞态

test('v2.1.94-低危 #29 AnalyticsView / FinanceView 用请求序号丢过期响应', () => {
  const analytics = codeOnly(read('src/components/modules/AnalyticsView.tsx'));
  assert.match(analytics, /const loadSeq = useRef\(0\);/);
  assert.match(analytics, /const id = \+\+loadSeq\.current;/);
  // v2.2.01：再加上 AbortController，主动作废与过期响应一并丢弃
  assert.match(analytics, /if \(controller\.signal\.aborted \|\| id !== loadSeq\.current\) return;/, '过期响应直接丢弃（含错误提示）');
  assert.doesNotMatch(analytics, /const res = await fetchJson<AnalyticsData>[\s\S]{0,200}setData\(res\.data\);\s*\n\s*\}, \[/, '旧的无序号写法已移除');

  const finance = codeOnly(read('src/components/modules/FinanceView.tsx'));
  assert.match(finance, /const flowSeq = useRef\(0\);/);
  assert.match(finance, /const loadFlows = useCallback\(async \(\) => \{[\s\S]{0,300}?const id = \+\+flowSeq\.current;/);
  assert.match(finance, /await fetchJson<\{ items\?: FlowItem\[\][\s\S]{0,400}?if \(controller\.signal\.aborted \|\| id !== flowSeq\.current\) return;/);
});

// ================================================================ 30. 打印合计脱敏

test('v2.1.94-低危 #30 合计行脱敏值不再前置 ¥', () => {
  const renderer = read('src/components/print/PrintRenderer.tsx');
  assert.match(renderer, /const yuanText = \(text: string\) => \(text === MASKED_MONEY_TEXT \? MASKED_MONEY_TEXT : `¥\$\{text\}`\);/);
  assert.match(renderer, /yuanText\(pageVars\.receivable_amount \|\| printMoneyText\(totalOrderAmount\)\)/);
  assert.doesNotMatch(renderer, /: `¥\$\{pageVars\.receivable_amount \|\| printMoneyText\(totalOrderAmount\)\}`/, '旧写法会印出 ¥***');
});

// ================================================================ 35. 桌面 IPC 锁定态

test('v2.1.94-低危 #35 桌面 save-print-options / save-printer-mappings 入口补 assertClientUnlocked', () => {
  const main = codeOnly(read('desktop/main.js'));
  const handler = (name: string) => {
    const start = main.indexOf(`ipcMain.handle('${name}'`);
    assert.ok(start > 0, `${name} 存在`);
    const fromStart = main.slice(start);
    const end = fromStart.indexOf('});');
    return fromStart.slice(0, end);
  };
  for (const name of ['save-print-options', 'save-printer-mappings']) {
    const body = handler(name);
    const trustedAt = body.indexOf('assertTrusted(event);');
    const unlockedAt = body.indexOf('assertClientUnlocked();');
    assert.ok(trustedAt >= 0, `${name} 仍校验来源`);
    assert.ok(unlockedAt > trustedAt, `${name} 锁定态必须拒绝写入`);
    assert.ok(unlockedAt < body.indexOf('store.set('), `${name} 必须先判锁再写配置`);
  }
  // 语法自检：改过的 main.js 仍能被 Node 解析（--check 不做任何副作用）
  execFileSync(process.execPath, ['--check', 'desktop/main.js'], { stdio: 'pipe' });
});
