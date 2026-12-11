// v2.1.58：恢复到同集群新库再删库后，遗留的 v8 账套 LOGIN 角色被禁用；只按 pg_database 判定，不误伤现存库。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const sql = readFileSync('database/roles/application-roles.sql', 'utf8');

test('v2.1.58 disable_orphan_tenant_roles 只处理标记库已不存在的 jh_tr_ LOGIN 角色', () => {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION jh_erp_meta.disable_orphan_tenant_roles()');
  assert.ok(start > 0);
  const fn = sql.slice(start, sql.indexOf('$fn$;', start));
  assert.match(fn, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.match(fn, /'JH-ERP managed tenant role v8:'/);
  assert.match(fn, /rolname LIKE 'jh\\_tr\\_%'/);
  assert.match(fn, /NOT ro\.rolsuper/);
  assert.match(fn, /NOT EXISTS \(SELECT 1 FROM pg_database db WHERE db\.datname = substr\(d\.description, length\(v_prefix\) \+ 1\)\)/);
  assert.match(fn, /ALTER ROLE %I NOLOGIN PASSWORD NULL/);
  assert.doesNotMatch(fn, /DROP ROLE/, '只禁用、不删除：同名库恢复时可重新启用');
  assert.match(sql, /REVOKE ALL ON FUNCTION jh_erp_meta\.disable_orphan_tenant_roles\(\) FROM PUBLIC;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION jh_erp_meta\.disable_orphan_tenant_roles\(\) TO %I', :'migrator_user'/);
  assert.match(sql, /SELECT jh_erp_meta\.disable_orphan_tenant_roles\(\) AS disabled_orphan_tenant_roles \\gset/);
});

test('v2.1.58 provisioner 启动与维护脚本都会调用孤儿角色清理（失败不阻止启动）', () => {
  const sync = readFileSync('prisma/sync-tenant-columns.mjs', 'utf8');
  assert.match(sync, /disable_orphan_tenant_roles\(\)/);
  assert.match(sync, /孤儿账套登录角色检查未完成（不影响启动）/);
  const maint = readFileSync('scripts/archive-maint.mjs', 'utf8');
  assert.match(maint, /cmd === 'orphan-roles'/);
});

test('v2.1.58 角色 SQL 收敛账套角色在函数与类型上的越界授权（归档 schema 残留）', () => {
  assert.match(sql, /REVOKE ALL ON ROUTINE %I\.%I\(%s\) FROM %I', n\.nspname, p\.proname, pg_get_function_identity_arguments\(p\.oid\)/);
  assert.match(sql, /REVOKE ALL ON TYPE %I\.%I FROM %I', n\.nspname, t\.typname/);
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM pg_type e WHERE e\.typarray = t\.oid\)/);
});
