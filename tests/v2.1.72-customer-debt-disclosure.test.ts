import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(`${process.cwd()}/${path}`, 'utf8');
const customerRoute = read('src/app/api/customers/route.ts');
const analyticsRoute = read('src/app/api/analytics/route.ts');
const dashboardRoute = read('src/app/api/dashboard/route.ts');

test('customers.view 但无 sensitive.customerDebt 时 onlyDebtors 请求在查询前返回 403', () => {
  const guard = customerRoute.indexOf("if (onlyDebtors && !canViewCustomerDebt)");
  const countQuery = customerRoute.indexOf('prisma.customer.count({ where })');
  assert.notEqual(guard, -1, '缺少欠款名单权限拒绝');
  assert.match(customerRoute.slice(guard, guard + 220), /NextResponse\.json\(\{ error: .*\}, \{ status: 403 \}\)/);
  assert.ok(countQuery > guard, '拒绝必须早于查询客户数/欠款过滤结果');
  assert.match(customerRoute, /const canViewCustomerDebt = auth\.user\.role === UserRole\.ADMIN \|\| auth\.user\.permissions\?\.\['sensitive\.customerDebt'\] === true/);
});

test('analytics 无权时跳过 Top debtors 查询并返回空数组，不影响其他 analytics 字段', () => {
  assert.match(analyticsRoute, /const canViewCustomerDebt = hasPermission\(auth\.user, 'customers\.view'\) && hasPermission\(auth\.user, 'sensitive\.customerDebt'\)/);
  assert.match(analyticsRoute, /canViewCustomerDebt \? prisma\.customer\.findMany\([\s\S]*?\) : Promise\.resolve\(\[\]\)/);
  assert.match(analyticsRoute, /topProducts:/);
  assert.match(analyticsRoute, /topCustomers:/);
  assert.match(analyticsRoute, /debtors,/);
});

test('授权 analytics 仍按欠款余额降序返回最多 15 名债务客户', () => {
  assert.match(analyticsRoute, /orderBy: \{ debtBalance: 'desc' \}[\s\S]*?take: 15/);
  assert.match(analyticsRoute, /select: \{ id: true, name: true, phone: true, debtBalance: true, creditLimit: true \}/);
  assert.match(analyticsRoute, /const payload = \{[\s\S]*?debtors,/);
});

test('欠款名单权限约束与 dashboard 的 customers.view + sensitive.customerDebt 条件一致', () => {
  const dashboardCondition = dashboardRoute.match(/const canViewCustomerDebt = ([^;]+);/)?.[1];
  assert.ok(dashboardCondition, 'dashboard 中未找到欠款可见权限条件');
  assert.match(dashboardCondition!, /hasPermission\(auth\.user, 'customers\.view'\)/);
  assert.match(dashboardCondition!, /hasPermission\(auth\.user, 'sensitive\.customerDebt'\)/);
  assert.match(analyticsRoute, new RegExp(dashboardCondition!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
