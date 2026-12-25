import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('客户导出入口同时要求导出和客户欠款敏感权限，欠款重算入口仅管理员可见', () => {
  const view = read('src/components/modules/CustomersView.tsx');
  assert.match(view, /canExportCustomers\s*=\s*currentUser\.role === 'ADMIN' \|\| \(currentUser\.permissions\?\.\['customers\.export'\] === true && currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true\)/);
  assert.match(view, /\{canExportCustomers && <button[\s\S]*?downloadExcelWithAlert\(\s*`\/api\/export\/excel\?type=customers/);
  assert.match(view, /canRecalcCustomerDebt\s*=\s*currentUser\.role === 'ADMIN'/);
  assert.match(view, /\{canRecalcCustomerDebt && <button[\s\S]*?onClick=\{handleRecalcDebt\}/);
});

test('桌面解锁将大小写不敏感匹配绑定到会话用户ID与规范化用户名锁定键', () => {
  const route = read('src/app/api/auth/desktop-unlock/route.ts');
  assert.match(route, /auth\.user\.username\.toLowerCase\(\) !== username\.toLowerCase\(\)/);
  assert.match(route, /const normalizedUsername = auth\.user\.username\.toLowerCase\(\);[\s\S]*?const lockKey = `desktop-unlock:\$\{tenant\.accountCode\.toLowerCase\(\)\}:\$\{normalizedUsername\}`/);
  assert.match(route, /prisma\.user\.findUnique\(\{\s*where: \{ id: auth\.user\.userId \}/);
  assert.doesNotMatch(route, /prisma\.user\.findUnique\(\{\s*where: \{ username \}/);
});
