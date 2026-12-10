#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${POSTGRES_TEST_IMAGE:-postgres:18.7-alpine3.24}"
TAG="jh-erp-v231-pgtest-$$-${RANDOM}"
NET="${TAG}-net"
VOL="${TAG}-data"
PG="${TAG}-db"
TMP="$(mktemp -d)"
BOOTSTRAP="v231_bootstrap"
BOOT_PASS="$(openssl rand -hex 32)"
RUNTIME_PASS="$(openssl rand -hex 32)"
MIGRATOR_PASS="$(openssl rand -hex 32)"
BACKUP_KEY="$(openssl rand -hex 32)"
KEEP_TEST_RESOURCES="${KEEP_TEST_RESOURCES:-0}"

cleanup() {
  status=$?
  if [[ "$KEEP_TEST_RESOURCES" != 1 ]]; then
    docker rm -f "$PG" >/dev/null 2>&1 || true
    docker volume rm "$VOL" >/dev/null 2>&1 || true
    docker network rm "$NET" >/dev/null 2>&1 || true
  else
    echo "[postgres18-test] 留存隔离资源：container=$PG volume=$VOL network=$NET"
  fi
  rm -rf "$TMP"
  exit "$status"
}
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { echo '需要 Docker CLI'; exit 2; }
command -v openssl >/dev/null || { echo '需要 openssl'; exit 2; }

docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null
docker run -d --name "$PG" --network "$NET" \
  --mount "source=$VOL,target=/var/lib/postgresql" \
  -e POSTGRES_USER="$BOOTSTRAP" -e POSTGRES_PASSWORD="$BOOT_PASS" -e POSTGRES_DB=jh_erp \
  "$IMAGE" >/dev/null
docker exec "$PG" apk add --no-cache openssl >/dev/null

ready=0
for _ in $(seq 1 120); do
  if docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" pg_isready -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]] || { docker logs --tail=100 "$PG"; echo 'PostgreSQL 18.7 未就绪'; exit 1; }

docker exec "$PG" mkdir -p /tmp/role-test/roles
docker cp "$ROOT/database/apply-application-roles.sh" "$PG:/tmp/role-test/apply-application-roles.sh"
docker cp "$ROOT/database/roles/application-roles.sql" "$PG:/tmp/role-test/roles/application-roles.sql"
docker cp "$ROOT/database/roles/prov-registry.sql" "$PG:/tmp/role-test/roles/prov-registry.sql"
docker cp "$ROOT/backup/restore.sh" "$PG:/tmp/restore.sh"
docker exec "$PG" chmod +x /tmp/role-test/apply-application-roles.sh /tmp/restore.sh

# Prepare a legacy database: legacy owns existing public and tenant objects, while bootstrap differs.
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<SQL
CREATE ROLE erp_legacy_test LOGIN;
CREATE ROLE erp_migrator_test LOGIN;
COMMENT ON ROLE erp_migrator_test IS 'JH-ERP managed migrator role';
CREATE TABLE public.tenants (id text PRIMARY KEY, schema_name text UNIQUE NOT NULL, is_owner boolean NOT NULL);
INSERT INTO public.tenants VALUES ('tenant-test', 'jh_t_shop_abcdef', false);
CREATE SCHEMA jh_t_shop_abcdef AUTHORIZATION erp_legacy_test;
CREATE TABLE public.legacy_owned_table (id integer PRIMARY KEY, note text);
ALTER TABLE public.legacy_owned_table OWNER TO erp_legacy_test;
CREATE TABLE jh_t_shop_abcdef.legacy_tenant_table (id integer PRIMARY KEY, note text);
ALTER TABLE jh_t_shop_abcdef.legacy_tenant_table OWNER TO erp_legacy_test;
CREATE TYPE public.legacy_enum AS ENUM ('old');
ALTER TYPE public.legacy_enum OWNER TO erp_legacy_test;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test GRANT ALL ON TABLES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test GRANT ALL ON SEQUENCES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test GRANT USAGE ON TYPES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA public GRANT ALL ON SEQUENCES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA public GRANT USAGE ON TYPES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA jh_t_shop_abcdef GRANT ALL ON TABLES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA jh_t_shop_abcdef GRANT ALL ON SEQUENCES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA jh_t_shop_abcdef GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migrator_test IN SCHEMA jh_t_shop_abcdef GRANT USAGE ON TYPES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} GRANT ALL ON TABLES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} GRANT ALL ON SEQUENCES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} GRANT USAGE ON TYPES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} IN SCHEMA public GRANT ALL ON SEQUENCES TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${BOOTSTRAP} IN SCHEMA public GRANT USAGE ON TYPES TO PUBLIC;
SQL

apply_roles_to_database() {
  local db="$1"
  docker exec -e POSTGRES_USER="$BOOTSTRAP" -e POSTGRES_PASSWORD="$BOOT_PASS" -e POSTGRES_DB="$db" \
    -e ERP_RUNTIME_USER=erp_runtime_test -e ERP_RUNTIME_PASSWORD="$RUNTIME_PASS" \
    -e ERP_MIGRATOR_USER=erp_migrator_test -e ERP_MIGRATOR_PASSWORD="$MIGRATOR_PASS" \
    -e LEGACY_DATABASE_USER=erp_legacy_test -e ERP_ROLE_SCHEMA_VERSION=7 \
    -e JH_ERP_ROLES_SQL=/tmp/role-test/roles/application-roles.sql \
    "$PG" sh /tmp/role-test/apply-application-roles.sh
}
apply_roles() { apply_roles_to_database jh_erp; }
apply_roles

echo '[postgres18-test] 已执行角色升级；验证旧 owner 转移与现有最小权限。'
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
DO $$
BEGIN
  IF (SELECT rolname FROM pg_roles WHERE oid = (SELECT relowner FROM pg_class WHERE oid = 'public.legacy_owned_table'::regclass)) <> 'erp_migrator_test' THEN RAISE EXCEPTION 'legacy public table owner was not transferred'; END IF;
  IF (SELECT rolname FROM pg_roles WHERE oid = (SELECT nspowner FROM pg_namespace WHERE nspname = 'jh_t_shop_abcdef')) <> 'erp_migrator_test' THEN RAISE EXCEPTION 'legacy tenant schema owner was not transferred'; END IF;
  IF NOT has_table_privilege('erp_runtime_test', 'public.legacy_owned_table', 'SELECT') OR has_table_privilege('erp_runtime_test', 'public.legacy_owned_table', 'TRUNCATE') THEN RAISE EXCEPTION 'runtime table grants are not least privilege'; END IF;
  IF (SELECT schema_version FROM jh_erp_meta.role_schema_metadata WHERE id = 1) <> 7 THEN RAISE EXCEPTION 'role schema version is not 7'; END IF;
  -- v2.1.55: tenant schema reachable only through its NOLOGIN tenant role; runtime may SET ROLE but not inherit.
  IF has_schema_privilege('erp_runtime_test', 'jh_t_shop_abcdef', 'USAGE') THEN RAISE EXCEPTION 'runtime still has direct tenant schema USAGE'; END IF;
  IF NOT has_schema_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef', 'USAGE') THEN RAISE EXCEPTION 'tenant role lacks its schema USAGE'; END IF;
  IF NOT pg_has_role('erp_runtime_test', 'jh_tr_shop_abcdef', 'SET') OR pg_has_role('erp_runtime_test', 'jh_tr_shop_abcdef', 'USAGE') THEN RAISE EXCEPTION 'runtime membership in tenant role must be SET-only'; END IF;
  IF has_schema_privilege('jh_tr_shop_abcdef', 'public', 'USAGE') THEN RAISE EXCEPTION 'tenant role must not reach public'; END IF;
  IF (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'jh_tr_shop_abcdef') THEN RAISE EXCEPTION 'tenant role must be NOLOGIN'; END IF;
  IF NOT has_schema_privilege('erp_migrator_test', 'jh_erp_prov', 'USAGE') OR has_schema_privilege('erp_runtime_test', 'jh_erp_prov', 'USAGE') THEN RAISE EXCEPTION 'provisioner registry schema ACL is wrong'; END IF;
  IF NOT has_table_privilege('erp_migrator_test', 'jh_erp_prov.schema_create_attempts', 'SELECT') OR NOT has_table_privilege('erp_migrator_test', 'jh_erp_prov.schema_create_attempts', 'INSERT') OR NOT has_table_privilege('erp_migrator_test', 'jh_erp_prov.schema_create_attempts', 'DELETE') THEN RAISE EXCEPTION 'migrator quota ledger grants are missing'; END IF;
  IF has_table_privilege('erp_runtime_test', 'jh_erp_prov.schema_create_attempts', 'SELECT') OR has_table_privilege('erp_runtime_test', 'jh_erp_prov.schema_create_attempts', 'INSERT') THEN RAISE EXCEPTION 'runtime unexpectedly has quota ledger access'; END IF;
END $$;
SQL

# Create future objects as migrator in both schemas; global and schema-specific PUBLIC defaults must be gone.
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
SET ROLE erp_migrator_test;
CREATE TABLE public.future_table (id integer PRIMARY KEY, value text);
CREATE SEQUENCE public.future_sequence;
CREATE FUNCTION public.future_function() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
CREATE TYPE public.future_enum AS ENUM ('a', 'b');
CREATE TABLE jh_t_shop_abcdef.future_table (id integer PRIMARY KEY, value text);
CREATE SEQUENCE jh_t_shop_abcdef.future_sequence;
CREATE FUNCTION jh_t_shop_abcdef.future_function() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
CREATE TYPE jh_t_shop_abcdef.future_enum AS ENUM ('a', 'b');
RESET ROLE;
SQL

docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
DO $$
DECLARE ok boolean;
BEGIN
  IF NOT has_table_privilege('erp_runtime_test', 'public.future_table', 'SELECT') OR has_table_privilege('erp_runtime_test', 'public.future_table', 'TRUNCATE') THEN RAISE EXCEPTION 'future table runtime ACL wrong'; END IF;
  IF NOT has_sequence_privilege('erp_runtime_test', 'public.future_sequence', 'USAGE') OR has_sequence_privilege('erp_runtime_test', 'public.future_sequence', 'UPDATE') THEN RAISE EXCEPTION 'future sequence runtime ACL wrong'; END IF;
  IF has_function_privilege('erp_runtime_test', 'public.future_function()', 'EXECUTE') THEN RAISE EXCEPTION 'runtime unexpectedly has future function EXECUTE'; END IF;
  IF NOT has_type_privilege('erp_runtime_test', 'public.future_enum', 'USAGE') THEN RAISE EXCEPTION 'future type runtime USAGE missing'; END IF;
  IF has_table_privilege('erp_runtime_test', 'jh_t_shop_abcdef.future_table', 'SELECT') THEN RAISE EXCEPTION 'runtime unexpectedly has direct future tenant table access'; END IF;
  IF NOT has_table_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_table', 'SELECT') OR has_table_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_table', 'TRUNCATE') THEN RAISE EXCEPTION 'future tenant table tenant-role ACL wrong'; END IF;
  IF NOT has_sequence_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_sequence', 'USAGE') OR has_sequence_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_sequence', 'UPDATE') THEN RAISE EXCEPTION 'future tenant sequence tenant-role ACL wrong'; END IF;
  IF has_function_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_function()', 'EXECUTE') THEN RAISE EXCEPTION 'tenant role unexpectedly has future tenant function EXECUTE'; END IF;
  IF NOT has_type_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_enum', 'USAGE') THEN RAISE EXCEPTION 'future tenant type tenant-role USAGE missing'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'public.future_table'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future table'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('S', c.relowner))) a WHERE c.oid = 'public.future_sequence'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future sequence'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.future_function()'::regprocedure AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future function'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_type t CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a WHERE t.oid = 'public.future_enum'::regtype AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future type'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'jh_t_shop_abcdef.future_table'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future tenant table'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('S', c.relowner))) a WHERE c.oid = 'jh_t_shop_abcdef.future_sequence'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future tenant sequence'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'jh_t_shop_abcdef.future_function()'::regprocedure AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future tenant function'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_type t CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a WHERE t.oid = 'jh_t_shop_abcdef.future_enum'::regtype AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on future tenant type'; END IF;
END $$;
SQL

echo '[postgres18-test] 验证归档/恢复按单个类型对象撤销与恢复 ACL。'
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
SET ROLE erp_migrator_test;
GRANT USAGE ON TYPE public.future_enum TO PUBLIC, erp_runtime_test;
GRANT USAGE ON TYPE jh_t_shop_abcdef.future_enum TO PUBLIC, erp_runtime_test;
SELECT format('REVOKE USAGE ON TYPE %I.%I FROM PUBLIC, %I', n.nspname, t.typname, 'erp_runtime_test')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname IN ('public', 'jh_t_shop_abcdef') AND t.typname = 'future_enum' AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
\gexec
DO $$
DECLARE ok boolean;
BEGIN
  IF has_type_privilege('erp_runtime_test', 'public.future_enum', 'USAGE') THEN RAISE EXCEPTION 'archive failed to revoke runtime type USAGE'; END IF;
  IF has_type_privilege('erp_runtime_test', 'jh_t_shop_abcdef.future_enum', 'USAGE') THEN RAISE EXCEPTION 'archive failed to revoke tenant runtime type USAGE'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_type t CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a WHERE t.oid IN ('public.future_enum'::regtype, 'jh_t_shop_abcdef.future_enum'::regtype) AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'archive failed to revoke PUBLIC type USAGE'; END IF;
END $$;
SELECT format('GRANT USAGE ON TYPE %I.%I TO %I', n.nspname, t.typname, 'erp_runtime_test')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname IN ('public', 'jh_t_shop_abcdef') AND t.typname = 'future_enum' AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
\gexec
DO $$
DECLARE ok boolean;
BEGIN
  IF NOT has_type_privilege('erp_runtime_test', 'public.future_enum', 'USAGE') THEN RAISE EXCEPTION 'restore failed to grant runtime type USAGE'; END IF;
  IF NOT has_type_privilege('erp_runtime_test', 'jh_t_shop_abcdef.future_enum', 'USAGE') THEN RAISE EXCEPTION 'restore failed to grant tenant runtime type USAGE'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_type t CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a WHERE t.oid IN ('public.future_enum'::regtype, 'jh_t_shop_abcdef.future_enum'::regtype) AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'restore unexpectedly granted PUBLIC type USAGE'; END IF;
END $$;
RESET ROLE;
SQL

echo '[postgres18-test] 验证非 Compose 兼容迁移器归档的逐类型权限撤销。'
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
INSERT INTO public.tenants VALUES ('tenant-legacy-archive-v231', 'jh_t_legacy_archive_v231', false);
CREATE SCHEMA jh_t_legacy_archive_v231 AUTHORIZATION erp_migrator_test;
SET ROLE erp_migrator_test;
CREATE TYPE jh_t_legacy_archive_v231.synthetic_enum AS ENUM ('a', 'b');
GRANT USAGE ON TYPE jh_t_legacy_archive_v231.synthetic_enum TO PUBLIC, erp_runtime_test;
RESET ROLE;
SET ROLE erp_migrator_test;
SELECT format('REVOKE USAGE ON TYPE %I.%I FROM PUBLIC, %I', n.nspname, t.typname, 'erp_runtime_test')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'jh_t_legacy_archive_v231'
  AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
  AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
ORDER BY t.typname
\gexec
RESET ROLE;
DO $$
DECLARE public_has_usage boolean;
BEGIN
  IF has_type_privilege('erp_runtime_test', 'jh_t_legacy_archive_v231.synthetic_enum', 'USAGE') THEN RAISE EXCEPTION 'legacy archive failed to revoke runtime type USAGE'; END IF;
  SELECT EXISTS (
    SELECT 1 FROM pg_type t
    CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a
    WHERE t.oid = 'jh_t_legacy_archive_v231.synthetic_enum'::regtype AND a.grantee = 0
  ) INTO public_has_usage;
  IF public_has_usage THEN RAISE EXCEPTION 'legacy archive failed to revoke PUBLIC type USAGE'; END IF;
END $$;
SQL

# Objects created by bootstrap (pg_restore --no-owner) also get no PUBLIC defaults; grant migration later transfers owners.
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
CREATE TABLE public.future_bootstrap_table (id integer PRIMARY KEY, note text);
CREATE SEQUENCE public.future_bootstrap_sequence;
CREATE FUNCTION public.future_bootstrap_function() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
CREATE TYPE public.future_bootstrap_enum AS ENUM ('a', 'b');
CREATE TABLE jh_t_shop_abcdef.future_bootstrap_table (id integer PRIMARY KEY, note text);
CREATE SEQUENCE jh_t_shop_abcdef.future_bootstrap_sequence;
CREATE FUNCTION jh_t_shop_abcdef.future_bootstrap_function() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
CREATE TYPE jh_t_shop_abcdef.future_bootstrap_enum AS ENUM ('a', 'b');
SQL
apply_roles
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
DO $$
DECLARE ok boolean;
BEGIN
  IF (SELECT rolname FROM pg_roles WHERE oid = (SELECT relowner FROM pg_class WHERE oid = 'public.future_bootstrap_table'::regclass)) <> 'erp_migrator_test' THEN RAISE EXCEPTION 'bootstrap owner was not accepted and transferred'; END IF;
  IF NOT has_table_privilege('erp_runtime_test', 'public.future_bootstrap_table', 'SELECT') THEN RAISE EXCEPTION 'runtime grant missing after bootstrap owner transfer'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'public.future_bootstrap_table'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on bootstrap-created table'; END IF;
  IF (SELECT rolname FROM pg_roles WHERE oid = (SELECT relowner FROM pg_class WHERE oid = 'jh_t_shop_abcdef.future_bootstrap_table'::regclass)) <> 'erp_migrator_test' THEN RAISE EXCEPTION 'bootstrap tenant owner was not accepted and transferred'; END IF;
  IF has_table_privilege('erp_runtime_test', 'jh_t_shop_abcdef.future_bootstrap_table', 'SELECT') OR NOT has_table_privilege('jh_tr_shop_abcdef', 'jh_t_shop_abcdef.future_bootstrap_table', 'SELECT') THEN RAISE EXCEPTION 'tenant-role grant wrong after bootstrap tenant owner transfer'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'jh_t_shop_abcdef.future_bootstrap_table'::regclass AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on bootstrap-created tenant table'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('S', c.relowner))) a WHERE c.oid IN ('public.future_bootstrap_sequence'::regclass, 'jh_t_shop_abcdef.future_bootstrap_sequence'::regclass) AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on bootstrap-created sequence'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid IN ('public.future_bootstrap_function()'::regprocedure, 'jh_t_shop_abcdef.future_bootstrap_function()'::regprocedure) AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on bootstrap-created function'; END IF;
  SELECT NOT EXISTS (SELECT 1 FROM pg_type t CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) a WHERE t.oid IN ('public.future_bootstrap_enum'::regtype, 'jh_t_shop_abcdef.future_bootstrap_enum'::regtype) AND a.grantee = 0) INTO ok;
  IF NOT ok THEN RAISE EXCEPTION 'PUBLIC has privileges on bootstrap-created type'; END IF;
END $$;
SQL

echo '[postgres18-test] 创建 bootstrap 与 legacy 不同的 pg_dump --no-owner 完整恢复场景。'
docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" createdb -h 127.0.0.1 -U "$BOOTSTRAP" restore_source_v231
docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" createdb -h 127.0.0.1 -U "$BOOTSTRAP" restore_target_v231
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d restore_source_v231 <<'SQL'
CREATE TABLE public.tenants (id text PRIMARY KEY, schema_name text UNIQUE NOT NULL, is_owner boolean NOT NULL);
INSERT INTO public.tenants VALUES ('restore-tenant', 'jh_t_restore_abcdef', false);
CREATE SCHEMA jh_t_restore_abcdef AUTHORIZATION erp_legacy_test;
CREATE TABLE public.restore_public_data (id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO public.restore_public_data VALUES (1, 'synthetic-restore-check');
ALTER TABLE public.restore_public_data OWNER TO erp_legacy_test;
CREATE TABLE jh_t_restore_abcdef.restore_tenant_data (id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO jh_t_restore_abcdef.restore_tenant_data VALUES (1, 'synthetic-tenant-check');
ALTER TABLE jh_t_restore_abcdef.restore_tenant_data OWNER TO erp_legacy_test;
SQL

docker exec -e PGPASSWORD="$BOOT_PASS" -e BACKUP_ENCRYPTION_KEY="$BACKUP_KEY" \
  -e PGHOST=127.0.0.1 -e PGUSER="$BOOTSTRAP" -e PGDATABASE=restore_source_v231 "$PG" sh -ec '
    pg_dump --no-owner --no-acl --format=plain "$PGDATABASE" | gzip -c > /tmp/restore.sql.gz
    openssl enc -aes-256-cbc -salt -pbkdf2 -iter 100000 -pass env:BACKUP_ENCRYPTION_KEY -in /tmp/restore.sql.gz -out /tmp/restore.sql.gz.enc
    mac_key=$(printf "jh-erp-backup-mac-v1:%s" "$BACKUP_ENCRYPTION_KEY" | sha256sum | awk "{print \$1}")
    openssl dgst -sha256 -mac HMAC -macopt "hexkey:$mac_key" /tmp/restore.sql.gz.enc | awk "{print \$NF}" > /tmp/restore.sql.gz.enc.mac
  '

docker exec -e BACKUP_ENCRYPTION_KEY="$BACKUP_KEY" -e PGHOST=127.0.0.1 -e PGPORT=5432 \
  -e PGUSER="$BOOTSTRAP" -e PGPASSWORD="$BOOT_PASS" -e PGDATABASE=restore_target_v231 \
  -e ERP_RUNTIME_USER=erp_runtime_test -e ERP_RUNTIME_PASSWORD="$RUNTIME_PASS" \
  -e ERP_MIGRATOR_USER=erp_migrator_test -e ERP_MIGRATOR_PASSWORD="$MIGRATOR_PASS" \
  -e LEGACY_DATABASE_USER=erp_legacy_test -e ERP_ROLE_SCHEMA_VERSION=7 \
  -e JH_ERP_ROLE_SCRIPT=/tmp/role-test/apply-application-roles.sh \
  -e JH_ERP_ROLES_SQL=/tmp/role-test/roles/application-roles.sql \
  -e RESTORE_UPLOADS_DIR=/tmp/restore-uploads \
  "$PG" bash /tmp/restore.sh /tmp/restore.sql.gz.enc

# Runtime user can read restored public content directly; tenant content only through the tenant role (v2.1.55).
docker exec -e PGPASSWORD="$RUNTIME_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U erp_runtime_test -d restore_target_v231 \
  -c "DO \$\$ BEGIN IF (SELECT value FROM public.restore_public_data WHERE id=1) <> 'synthetic-restore-check' THEN RAISE EXCEPTION 'public restore data mismatch'; END IF; END \$\$;"
docker exec -e PGPASSWORD="$RUNTIME_PASS" -e PGOPTIONS='-c role=jh_tr_restore_abcdef' "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U erp_runtime_test -d restore_target_v231 \
  -c "DO \$\$ BEGIN IF (SELECT value FROM jh_t_restore_abcdef.restore_tenant_data WHERE id=1) <> 'synthetic-tenant-check' THEN RAISE EXCEPTION 'tenant restore data mismatch'; END IF; END \$\$;"
if docker exec -e PGPASSWORD="$RUNTIME_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U erp_runtime_test -d restore_target_v231 \
  -c "SELECT 1 FROM jh_t_restore_abcdef.restore_tenant_data" >/dev/null 2>&1; then
  echo 'runtime 不应直接读取恢复后的账套 schema。' >&2
  exit 1
fi
if docker exec -e PGPASSWORD="$RUNTIME_PASS" -e PGOPTIONS='-c role=jh_tr_restore_abcdef' "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U erp_runtime_test -d restore_target_v231 \
  -c "SELECT 1 FROM public.restore_public_data" >/dev/null 2>&1; then
  echo '账套角色不应读取 public。' >&2
  exit 1
fi

# Roles are cluster-wide: restoring into a second database must not cut the live database's tenant memberships.
docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp \
  -c "DO \$\$ BEGIN IF NOT pg_has_role('erp_runtime_test', 'jh_tr_shop_abcdef', 'SET') THEN RAISE EXCEPTION 'restore into another database removed live tenant membership'; END IF; END \$\$;"

echo '[postgres18-test] 验证未知 owner 必须被拒绝。'
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d restore_target_v231 <<'SQL'
CREATE ROLE erp_unknown_test LOGIN;
CREATE TABLE public.unknown_owner_table (id integer);
ALTER TABLE public.unknown_owner_table OWNER TO erp_unknown_test;
SQL
if apply_roles_to_database restore_target_v231 >"$TMP/unknown-owner.log" 2>&1; then
  echo '授权脚本错误地接受未知 owner。' >&2
  exit 1
fi
grep -q 'other than LEGACY_DATABASE_USER, POSTGRES_USER (bootstrap), or ERP_MIGRATOR_USER' "$TMP/unknown-owner.log" || {
  cat "$TMP/unknown-owner.log" >&2
  echo '未知 owner 拒绝失败原因与预期不符。' >&2
  exit 1
}

echo '[postgres18-test] 并发测试两个不同租户的归档锁，不允许 SHARE 锁升级死锁。'
docker exec -i -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp <<'SQL'
INSERT INTO public.tenants VALUES ('lock-test-a', 'jh_t_lock_test_a', false), ('lock-test-b', 'jh_t_lock_test_b', false);
SQL
docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp \
  -c "BEGIN; SELECT pg_advisory_xact_lock(hashtext('jh-erp-tenant-lifecycle'), hashtext('lock-test-a')); LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE; SELECT pg_sleep(2); DELETE FROM public.tenants WHERE id='lock-test-a'; COMMIT" >/dev/null &
LOCK_A_PID=$!
sleep 0.2
docker exec -e PGPASSWORD="$BOOT_PASS" "$PG" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$BOOTSTRAP" -d jh_erp \
  -c "BEGIN; SELECT pg_advisory_xact_lock(hashtext('jh-erp-tenant-lifecycle'), hashtext('lock-test-b')); LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE; DELETE FROM public.tenants WHERE id='lock-test-b'; COMMIT" >/dev/null
wait "$LOCK_A_PID"

echo '[postgres18-test] PASS：PostgreSQL 18.7 旧 ACL 收敛、新建表/序列/函数/类型的 PUBLIC 与 runtime 有效权限、bootstrap≠legacy 完整恢复、unknown-owner 拒绝及并发归档锁均通过。'
