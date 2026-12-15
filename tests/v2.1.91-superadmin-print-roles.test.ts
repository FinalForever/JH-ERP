import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 31–34 项）：超管运行时设置防自锁、打印模板权限与默认模板锁、角色 PATCH 锁后重读
 *
 *  1. `PATCH /api/superadmin/runtime-settings` 的「会不会把自己锁在外面」判定必须与 `src/proxy.ts` 的运行时
 *     判定一致：白名单为空时 proxy 强制打开守卫，所以清空白名单就是「全拒」。旧写法只看环境变量
 *     `HTTP_ACCESS_GUARD`，在它为 `off` 时允许清空，保存后管理台立即不可访问。
 *  2. 打印模板 4 个写接口改用 `settings.print.manage`（`requireAuth` + `requirePermission`），不再是管理员的独占。
 *  3. 打印模板 `DELETE` 与「取消默认」在 docType 咨询锁内重读 `isDefault`：并发设默认/删除不会让某个
 *     docType 一个默认模板都不剩。
 *  4. `PATCH /api/roles` 的角色读取与字段计算全部移到事务内 `roles FOR UPDATE` 之后，避免并发部分更新互相覆盖。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 31. 超管运行时设置防自锁

test('v2.1.91 超管运行时设置：守卫判定与 proxy 一致（白名单为空即视为守卫开启）', () => {
  const route = read('src/app/api/superadmin/runtime-settings/route.ts');
  assert.match(route, /const guardActive = parsed\.data\.httpAllowedCidrs === ''\s*\| \| \(process\.env\.HTTP_ACCESS_GUARD \|\| ''\)\.trim\(\)\.toLowerCase\(\) !== 'off';/.source === '' ? /x/ : /const guardActive = parsed\.data\.httpAllowedCidrs === ''/);
  assert.match(route, /\|\| \(process\.env\.HTTP_ACCESS_GUARD \|\| ''\)\.trim\(\)\.toLowerCase\(\) !== 'off';/);
  assert.match(route, /if \(!viaHttps && guardActive && requesterIp && !ipInCidrs\(requesterIp, parseCidrList\(parsed\.data\.httpAllowedCidrs\)\)\) \{/);
  assert.doesNotMatch(codeOnly(route), /const guardOff =/, '不再用「守卫关着」的单变量判定');

  // proxy 侧：白名单为空 → 强制 on
  const proxy = read('src/proxy.ts');
  assert.match(proxy, /HTTP_ACCESS_GUARD: runtimeSettings\.httpAllowedCidrs === '' \? 'on' : process\.env\.HTTP_ACCESS_GUARD,/);
});

// ================================================================ 32. 打印模板权限

test('v2.1.91 打印模板写接口：统一要求 settings.print.manage', () => {
  const files = [
    ['src/app/api/print-templates/route.ts', 1],
    ['src/app/api/print-templates/[id]/route.ts', 2],
    ['src/app/api/print-templates/import/route.ts', 1],
  ] as const;
  for (const [file, count] of files) {
    const source = read(file);
    const code = codeOnly(source);
    assert.equal((code.match(/requirePermission\(auth\.user, 'settings\.print\.manage'\)/g) || []).length, count, `${file} 应有 ${count} 处权限判定`);
    assert.doesNotMatch(code, /requireAdmin\(\)/, `${file} 不再用 requireAdmin`);
    assert.match(code, /const auth = await requireAuth\(\);/);
    // 权限判定在任何写入之前
    const permission = code.indexOf("requirePermission(auth.user, 'settings.print.manage')");
    const write = code.indexOf('printTemplate.create(');
    assert.ok(permission > 0, `${file} 缺少权限判定`);
    const update = code.indexOf('printTemplate.update(');
    const remove = code.indexOf('printTemplate.delete(');
    const firstWrite = [write, update, remove].filter((index) => index > 0).sort((a, b) => a - b)[0];
    if (firstWrite !== undefined) assert.ok(permission < firstWrite, `${file} 权限判定在写入之前`);
  }
  // 读取（GET/列表）保持原口径，不被顺手放宽
  assert.match(codeOnly(read('src/app/api/print-templates/route.ts')), /export async function GET\(req: NextRequest\) \{\s*const auth = await requireAuth\(\);/);
});

// ================================================================ 33. 默认模板锁

test('v2.1.91 打印模板 DELETE：docType 咨询锁内重读 isDefault 再删', () => {
  const source = read('src/app/api/print-templates/[id]/route.ts');
  const del = source.slice(source.indexOf('export async function DELETE'));
  const lock = del.indexOf('pg_advisory_xact_lock(hashtext(${defaultLockKey}))');
  const reRead = del.indexOf('const locked = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true, name: true } });');
  const guard = del.indexOf("if (locked.isDefault) throw new Error('PRINT_TEMPLATE_DELETE_DEFAULT');");
  const remove = del.indexOf(' await tx.printTemplate.delete({ where: { id } });');
  assert.ok(del.indexOf('prisma.$transaction') > 0, '删除必须在事务内');
  assert.ok(lock > 0 && reRead > lock && guard > reRead && remove > guard, '锁 → 重读 → 判定 → 删除');
  assert.match(del, /SELECT id, docType FROM print_templates|select: \{ docType: true, name: true \}/);
  assert.match(source, /err\.message === 'PRINT_TEMPLATE_DELETE_DEFAULT'[\s\S]{0,120}\{ status: 400 \}/);
  assert.match(source, /err\.message === 'PRINT_TEMPLATE_NOT_FOUND'[\s\S]{0,120}\{ status: 404 \}/);
});

test('v2.1.91 打印模板 PATCH：不能把唯一的默认模板取消掉', () => {
  const source = read('src/app/api/print-templates/[id]/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  const lock = patch.indexOf('pg_advisory_xact_lock(hashtext(${defaultLockKey}))');
  const reRead = patch.indexOf('const lockedTemplate = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true } });');
  const guard = patch.indexOf("if (body.isDefault === false && lockedTemplate.isDefault) throw new Error('PRINT_TEMPLATE_DEFAULT_KEEP');");
  assert.ok(patch.includes('if (body.isDefault === true || body.isDefault === false) {'), '设默认与取消默认都取同一把锁');
  assert.ok(lock > 0 && reRead > lock && guard > reRead);
  assert.match(source, /err\.message === 'PRINT_TEMPLATE_DEFAULT_KEEP'[\s\S]{0,160}\{ status: 400 \}/);
  assert.match(source, /不能直接取消默认模板；请改把其他模板设为默认/);
});

// ================================================================ 34. 角色 PATCH

test('v2.1.91 角色 PATCH：读取与字段计算都在锁后事务内', () => {
  const source = read('src/app/api/roles/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  const outsideTx = patch.slice(0, patch.indexOf('prisma.$transaction'));
  assert.doesNotMatch(outsideTx, /roleDefinition\.findUnique/, '事务外不再读角色');
  assert.doesNotMatch(outsideTx, /const nextName =/, '事务外不再计算 nextName');
  assert.doesNotMatch(outsideTx, /const nextBaseRole =/, '事务外不再计算 nextBaseRole');
  assert.doesNotMatch(outsideTx, /const nextPerms =/, '事务外不再计算 nextPerms');
  assert.doesNotMatch(outsideTx, /const accessChanged =/, '事务外不再计算 accessChanged');

  const lock = patch.indexOf('SELECT id FROM roles WHERE id = ${parsed.data.id} FOR UPDATE');
  const reRead = patch.indexOf('const target = await tx.roleDefinition.findUnique({ where: { id: parsed.data.id } });');
  const nextName = patch.indexOf('const nextName =');
  const nextBase = patch.indexOf('const nextBaseRole =');
  const nextPerms = patch.indexOf('const nextPerms =');
  const update = patch.indexOf('tx.roleDefinition.update({');
  assert.ok(lock > 0 && reRead > lock, '锁后重读整行');
  assert.ok(nextName > reRead && nextBase > nextName && nextPerms > nextBase, '字段计算基于锁定行');
  assert.ok(update > nextPerms, '写入在计算之后');
  assert.match(patch, /if \(lockedRoleRow\.length === 0\) throw new Error\('ROLE_NOT_FOUND'\);/);
  assert.match(patch, /if \(!target\) throw new Error\('ROLE_NOT_FOUND'\);/);
  // 自降级 / 最后管理员两道闸门仍在
  assert.match(patch, /if \(operator\?\.customRoleId === target\.id\) throw new Error\('ROLE_SELF_DEMOTION'\);/);
  assert.match(patch, /if \(remainingAdmins < 1\) throw new Error\('ROLE_LAST_ADMIN'\);/);
});
