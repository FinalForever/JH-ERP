\set ON_ERROR_STOP on
\getenv runtime_user ERP_RUNTIME_USER
\getenv runtime_password ERP_RUNTIME_PASSWORD
\getenv migrator_user ERP_MIGRATOR_USER
\getenv migrator_password ERP_MIGRATOR_PASSWORD
\getenv legacy_user LEGACY_DATABASE_USER
\getenv bootstrap_user POSTGRES_USER
\getenv bootstrap_password POSTGRES_PASSWORD
\getenv expected_database POSTGRES_DB
\getenv expected_role_schema_version ERP_ROLE_SCHEMA_VERSION

SELECT :'expected_role_schema_version' ~ '^[1-9][0-9]{0,8}$' AS role_schema_version_valid \gset
\if :role_schema_version_valid
\else
\echo Refusing role migration: ERP_ROLE_SCHEMA_VERSION must be a positive integer.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role schema version is invalid'; END $$;
\endif

SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_duration_sample = -1;

SELECT current_database() = :'expected_database' AS database_matches \gset
\if :database_matches
\else
\echo Refusing role migration: connected database does not match POSTGRES_DB.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif

-- The name pattern alone is not an ownership manifest. Refuse to touch tenant-like
-- schemas unless every one is registered in public.tenants with a supported name.
SELECT to_regclass('public.tenants') IS NOT NULL AS tenant_registry_exists \gset
\if :tenant_registry_exists
SELECT EXISTS (
  SELECT 1 FROM public.tenants
  WHERE schema_name <> 'public'
    AND schema_name !~ '^jh_t_[a-z0-9_]{3,40}$'
) AS invalid_registered_schema \gset
\if :invalid_registered_schema
\echo Refusing role migration: public.tenants contains an unsupported schema name.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif
SELECT EXISTS (
  SELECT 1 FROM public.tenants t
  WHERE t.schema_name <> 'public'
    AND NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = t.schema_name)
) AS missing_registered_schema \gset
\if :missing_registered_schema
\echo Refusing role migration: a registered tenant schema is missing.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif
SELECT EXISTS (
  SELECT 1 FROM pg_namespace n
  WHERE n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
    AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.schema_name = n.nspname)
) AS unregistered_tenant_schema \gset
\if :unregistered_tenant_schema
\echo Refusing role migration: a tenant-like schema is not registered in public.tenants.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif
\else
SELECT EXISTS (
  SELECT 1 FROM pg_namespace WHERE nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
) AS tenant_schema_without_registry \gset
\if :tenant_schema_without_registry
\echo Refusing role migration: tenant schemas exist but public.tenants is missing.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif
\endif

-- Refuse ambiguous role names, password reuse, and collisions with unmanaged PostgreSQL roles.
SELECT :'runtime_user' <> :'migrator_user'
   AND :'runtime_user' <> :'legacy_user'
   AND :'migrator_user' <> :'legacy_user'
   AND :'runtime_user' <> :'bootstrap_user'
   AND :'migrator_user' <> :'bootstrap_user'
   AND :'runtime_password' <> :'migrator_password'
   AND :'runtime_password' <> :'bootstrap_password'
   AND :'migrator_password' <> :'bootstrap_password' AS inputs_safe \gset
\if :inputs_safe
\else
\echo Refusing role setup: role names or credentials are not distinct.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM pg_roles r
  WHERE r.rolname = :'runtime_user'
    AND coalesce(shobj_description(r.oid, 'pg_authid'), '') <> 'JH-ERP managed runtime role'
) AS runtime_role_safe \gset
\if :runtime_role_safe
\else
\echo Refusing to modify an existing role not marked as the JH-ERP runtime role.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif
SELECT NOT EXISTS (
  SELECT 1 FROM pg_roles r
  WHERE r.rolname = :'migrator_user'
    AND coalesce(shobj_description(r.oid, 'pg_authid'), '') <> 'JH-ERP managed migrator role'
) AS migrator_role_safe \gset
\if :migrator_role_safe
\else
\echo Refusing to modify an existing role not marked as the JH-ERP migrator role.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif

-- Do not proceed if business objects are owned by an unexpected role; the operator must review them.
SELECT EXISTS (
  SELECT 1
  FROM (
    SELECT n.nspowner AS owner_oid
    FROM pg_namespace n
    WHERE (n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND n.nspowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
    UNION ALL
    SELECT c.relowner AS owner_oid
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c')
      AND c.relowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    SELECT t.typowner
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
      AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
      AND t.typowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT p.proowner
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND p.prokind IN ('f', 'p', 'a')
      AND p.proowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  ) unexpected_owners
) AS unsupported_owner_found \gset
\if :unsupported_owner_found
\echo Refusing role migration: inspect application objects owned by roles other than LEGACY_DATABASE_USER, POSTGRES_USER (bootstrap), or ERP_MIGRATOR_USER.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'runtime_user', :'runtime_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_user')
\gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'runtime_user', :'runtime_password')
\gexec
SELECT format('COMMENT ON ROLE %I IS %L', :'runtime_user', 'JH-ERP managed runtime role')
\gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'migrator_user', :'migrator_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migrator_user')
\gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'migrator_user', :'migrator_password')
\gexec
SELECT format('COMMENT ON ROLE %I IS %L', :'migrator_user', 'JH-ERP managed migrator role')
\gexec

-- Dedicated application roles must not inherit or SET ROLE to any other role. v2.1.55 exception: the runtime role's
-- SET-only membership (no INHERIT, no ADMIN, not granted by itself) in managed JH-ERP tenant roles. Those grants are
-- kept here rather than revoked wholesale, because roles are cluster-wide: restoring a backup into a second database
-- on the same PostgreSQL cluster must not cut the live database's tenant memberships. ensure_tenant_role() below
-- re-normalizes the memberships of every tenant registered in this database.
SELECT format('REVOKE %I FROM %I CASCADE', granted.rolname, member.rolname)
FROM pg_auth_members m
JOIN pg_roles granted ON granted.oid = m.roleid
JOIN pg_roles member ON member.oid = m.member
WHERE (granted.rolname IN (:'runtime_user', :'migrator_user')
   OR member.rolname IN (:'runtime_user', :'migrator_user'))
  AND NOT (member.rolname = :'runtime_user'
           AND granted.rolname ~ '^jh_tr_[a-z0-9_]{3,40}$'
           AND coalesce(shobj_description(granted.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
           AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option)
\gexec
SELECT NOT EXISTS (
  SELECT 1 FROM pg_auth_members m
  JOIN pg_roles granted ON granted.oid = m.roleid
  JOIN pg_roles member ON member.oid = m.member
  WHERE (granted.rolname IN (:'runtime_user', :'migrator_user')
     OR member.rolname IN (:'runtime_user', :'migrator_user'))
    AND NOT (member.rolname = :'runtime_user'
             AND granted.rolname ~ '^jh_tr_[a-z0-9_]{3,40}$'
             AND coalesce(shobj_description(granted.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
             AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option)
) AS memberships_clean \gset
\if :memberships_clean
\else
\echo Refusing role setup: existing role memberships could not be removed.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP role migration refused by safety guard'; END $$;
\endif

-- Preserve the database owner and the public schema owner; grant the migrator only the DDL rights it needs.
SELECT format('GRANT CONNECT ON DATABASE %I TO %I, %I', current_database(), :'migrator_user', :'runtime_user')
\gexec
SELECT format('GRANT CREATE ON DATABASE %I TO %I', current_database(), :'migrator_user')
\gexec
SELECT format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC, %I', current_database(), :'runtime_user')
\gexec

SELECT format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', 'public', :'migrator_user')
\gexec
SELECT format('ALTER SCHEMA %I OWNER TO %I', n.nspname, :'migrator_user')
FROM pg_namespace n
WHERE n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec

-- Transfer only non-extension application objects in public and project tenant schemas.
SELECT format('ALTER TABLE %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind IN ('r', 'p')
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER VIEW %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'v'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'm'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER FOREIGN TABLE %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'f'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'S'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec

SELECT CASE WHEN t.typtype = 'd'
       THEN format('ALTER DOMAIN %I.%I OWNER TO %I', n.nspname, t.typname, :'migrator_user')
       ELSE format('ALTER TYPE %I.%I OWNER TO %I', n.nspname, t.typname, :'migrator_user') END
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
  AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
  AND t.typowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
\gexec

SELECT format('ALTER %s %I.%I(%s) OWNER TO %I',
         CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
         n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), :'migrator_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND p.prokind IN ('f', 'p', 'a')
  AND p.proowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'legacy_user', :'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
\gexec

-- v2.1.31 (role schema 5): converge historical ACLs. Earlier versions or manual grants may have left
-- TRUNCATE / REFERENCES / TRIGGER / CREATE etc. on the runtime role. Revoke everything first, then grant
-- back exactly what the application needs below. This is idempotent and runs in the same transaction.
SELECT format('REVOKE ALL ON SCHEMA %I FROM %I', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', n.nspname)
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC', n.nspname, c.relname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('REVOKE ALL ON SEQUENCE %I.%I FROM PUBLIC', n.nspname, c.relname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'S'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('REVOKE ALL ON %s %I.%I(%s) FROM PUBLIC, %I',
         CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
         n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), :'runtime_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND p.prokind IN ('f', 'p', 'a')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
\gexec
SELECT format('REVOKE USAGE ON TYPE %I.%I FROM PUBLIC, %I', n.nspname, t.typname, :'runtime_user')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
  AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
\gexec
-- PostgreSQL default ACLs are additive: schema-level REVOKE cannot cancel a global grant.
-- Converge global and schema-specific defaults for both the normal DDL owner and restore bootstrap owner.
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM PUBLIC', r.rolname)
FROM pg_roles r WHERE r.rolname IN (:'migrator_user', :'bootstrap_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM PUBLIC', r.rolname)
FROM pg_roles r WHERE r.rolname IN (:'migrator_user', :'bootstrap_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON FUNCTIONS FROM PUBLIC', r.rolname)
FROM pg_roles r WHERE r.rolname IN (:'migrator_user', :'bootstrap_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TYPES FROM PUBLIC', r.rolname)
FROM pg_roles r WHERE r.rolname IN (:'migrator_user', :'bootstrap_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM %I', :'migrator_user', :'runtime_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM %I', :'migrator_user', :'runtime_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON FUNCTIONS FROM %I', :'migrator_user', :'runtime_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TYPES FROM %I', :'migrator_user', :'runtime_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', role_name, n.nspname)
FROM pg_namespace n CROSS JOIN (VALUES (:'migrator_user'), (:'bootstrap_user')) AS owners(role_name)
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', role_name, n.nspname)
FROM pg_namespace n CROSS JOIN (VALUES (:'migrator_user'), (:'bootstrap_user')) AS owners(role_name)
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM PUBLIC', role_name, n.nspname)
FROM pg_namespace n CROSS JOIN (VALUES (:'migrator_user'), (:'bootstrap_user')) AS owners(role_name)
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TYPES FROM PUBLIC', role_name, n.nspname)
FROM pg_namespace n CROSS JOIN (VALUES (:'migrator_user'), (:'bootstrap_user')) AS owners(role_name)
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TYPES FROM %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'
\gexec

-- v2.1.55 (role schema 7): the runtime role is granted ONLY the shared public schema (platform tables and the
-- owner tenant). Every jh_t_* tenant schema is reachable only through that tenant's NOLOGIN role (see the end of
-- this file); the REVOKE ALL block above already removed any direct runtime privilege on tenant schemas.
SELECT format('GRANT USAGE ON SCHEMA %I TO %I', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public'
\gexec
SELECT format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC, %I', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
\gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I', n.nspname, c.relname, :'runtime_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('GRANT SELECT ON TABLE %I.%I TO %I', n.nspname, c.relname, :'runtime_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('v', 'm', 'f')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', n.nspname, c.relname, :'runtime_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'S'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('GRANT USAGE ON TYPE %I.%I TO %I', n.nspname, t.typname, :'runtime_user')
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
  AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
\gexec

SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public'
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE ON TYPES TO %I', :'migrator_user', n.nspname, :'runtime_user')
FROM pg_namespace n
WHERE n.nspname = 'public'
\gexec

SELECT 'Role separation configured for database ' || current_database()
       || '; managed business schemas=' || count(*)
FROM pg_namespace
WHERE nspname = 'public' OR nspname ~ '^jh_t_[a-z0-9_]{3,40}$';


-- v2.1.35 (role schema 6): provisioning / archive registry and persistent quota ledger. Written only by the migrator (provisioner
-- container); the runtime role has no access. Included in full backups (unlike jh_erp_meta).
-- Only schemas recorded here may ever be archived-by-sweep or purged by the maintenance command.
\ir prov-registry.sql
REVOKE ALL ON ALL TABLES IN SCHEMA jh_erp_prov FROM PUBLIC;
SELECT format('REVOKE ALL ON SCHEMA jh_erp_prov FROM %I', :'runtime_user')
\gexec
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA jh_erp_prov FROM %I', :'runtime_user')
\gexec
SELECT format('GRANT USAGE ON SCHEMA jh_erp_prov TO %I', :'migrator_user')
\gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA jh_erp_prov TO %I', :'migrator_user')
\gexec

-- The version row is part of the same psql --single-transaction as every role/grant change.
-- v2.1.28p: lives in its own schema so Prisma `db push` (which manages only "public") never sees it,
-- and pg_dump backups can exclude it. Owned by the bootstrap role: neither runtime nor migrator can change it.
DROP TABLE IF EXISTS public.jh_erp_role_schema_metadata;
CREATE SCHEMA IF NOT EXISTS jh_erp_meta;
REVOKE ALL ON SCHEMA jh_erp_meta FROM PUBLIC;
CREATE TABLE IF NOT EXISTS jh_erp_meta.role_schema_metadata (
  id smallint PRIMARY KEY CHECK (id = 1),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE jh_erp_meta.role_schema_metadata FROM PUBLIC;
SELECT format('GRANT USAGE ON SCHEMA jh_erp_meta TO %I, %I', :'runtime_user', :'migrator_user')
\gexec
SELECT format('GRANT SELECT ON TABLE jh_erp_meta.role_schema_metadata TO %I, %I', :'runtime_user', :'migrator_user')
\gexec
-- =====================================================================================================
-- v2.1.55 (role schema 7): database-level tenant isolation.
-- Each registered jh_t_* schema gets one NOLOGIN role jh_tr_<suffix> holding only that schema's DML privileges.
-- The runtime login role holds no privilege on any tenant schema; it is a member of every tenant role with
-- INHERIT FALSE / SET TRUE, and the app opens each tenant's connection pool directly as that role
-- (startup option "-c role=jh_tr_<suffix>"). A query issued for tenant A therefore cannot touch tenant B's
-- schema even if application code selects the wrong schema. Boundary: a session that can run arbitrary SQL
-- as the runtime role can still SET ROLE to any tenant role; this protects against application-level
-- mis-routing, not against SQL injection with full statement control.
-- Tenant roles are created/converged only through jh_erp_meta.ensure_tenant_role(), a SECURITY DEFINER function
-- owned by the bootstrap role. Only the migrator (provisioner) may execute it, and only for an existing schema it
-- owns that is registered or recorded in the provisioning ledger.
-- =====================================================================================================
CREATE TABLE IF NOT EXISTS jh_erp_meta.role_config (
  id smallint PRIMARY KEY CHECK (id = 1),
  runtime_role name NOT NULL,
  migrator_role name NOT NULL
);
REVOKE ALL ON TABLE jh_erp_meta.role_config FROM PUBLIC;
INSERT INTO jh_erp_meta.role_config (id, runtime_role, migrator_role)
VALUES (1, :'runtime_user', :'migrator_user')
ON CONFLICT (id) DO UPDATE SET runtime_role = EXCLUDED.runtime_role, migrator_role = EXCLUDED.migrator_role;

CREATE OR REPLACE FUNCTION jh_erp_meta.tenant_role_name(p_schema text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT CASE WHEN p_schema ~ '^jh_t_[a-z0-9_]{3,40}$' THEN 'jh_tr_' || substr(p_schema, 6) END $fn$;

CREATE OR REPLACE FUNCTION jh_erp_meta.ensure_tenant_role(p_schema text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_role text;
  v_runtime text;
  v_migrator text;
  v_owner oid;
  v_registered boolean := false;
  r record;
BEGIN
  IF p_schema IS NULL OR p_schema !~ '^jh_t_[a-z0-9_]{3,40}$' THEN
    RAISE EXCEPTION 'JH-ERP: invalid tenant schema name';
  END IF;
  SELECT c.runtime_role, c.migrator_role INTO v_runtime, v_migrator FROM jh_erp_meta.role_config c WHERE c.id = 1;
  IF v_runtime IS NULL OR v_migrator IS NULL THEN
    RAISE EXCEPTION 'JH-ERP: role configuration missing';
  END IF;
  SELECT n.nspowner INTO v_owner FROM pg_namespace n WHERE n.nspname = p_schema;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'JH-ERP: tenant schema % does not exist', p_schema;
  END IF;
  IF v_owner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = v_migrator) THEN
    RAISE EXCEPTION 'JH-ERP: tenant schema % is not owned by the migrator role', p_schema;
  END IF;
  IF to_regclass('public.tenants') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.tenants WHERE schema_name = $1)' INTO v_registered USING p_schema;
  END IF;
  IF NOT v_registered AND to_regclass('jh_erp_prov.provisioned_schemas') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1)' INTO v_registered USING p_schema;
  END IF;
  IF NOT v_registered THEN
    RAISE EXCEPTION 'JH-ERP: tenant schema % is neither registered nor in the provisioning ledger', p_schema;
  END IF;

  v_role := jh_erp_meta.tenant_role_name(p_schema);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    IF coalesce(shobj_description((SELECT oid FROM pg_roles WHERE rolname = v_role), 'pg_authid'), '') <> 'JH-ERP managed tenant role' THEN
      RAISE EXCEPTION 'JH-ERP: refusing to modify existing role % not marked as a JH-ERP tenant role', v_role;
    END IF;
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL', v_role);
  ELSE
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', v_role);
    EXECUTE format('COMMENT ON ROLE %I IS %L', v_role, 'JH-ERP managed tenant role');
  END IF;
  -- Per-role settings could override the session (e.g. search_path); tenant roles never carry any.
  EXECUTE format('ALTER ROLE %I RESET ALL', v_role);

  -- The tenant role is a member of nothing; only the runtime role is a member of it (SET only, no inherit/admin).
  FOR r IN
    SELECT g.rolname AS granted, m.rolname AS member
      FROM pg_auth_members am
      JOIN pg_roles g ON g.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
     WHERE m.rolname = v_role OR (g.rolname = v_role AND m.rolname <> v_runtime)
  LOOP
    EXECUTE format('REVOKE %I FROM %I CASCADE', r.granted, r.member);
  END LOOP;
  EXECUTE format('GRANT %I TO %I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE', v_role, v_runtime);

  -- Neither PUBLIC nor the runtime role may reach the tenant schema directly.
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC, %I', p_schema, v_runtime);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC, %I', p_schema, v_runtime);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC, %I', p_schema, v_runtime);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC, %I', p_schema, v_runtime);
  FOR r IN
    SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = p_schema AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
       AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
  LOOP
    EXECUTE format('REVOKE USAGE ON TYPE %I.%I FROM PUBLIC, %I', p_schema, r.typname, v_runtime);
    EXECUTE format('GRANT USAGE ON TYPE %I.%I TO %I', p_schema, r.typname, v_role);
  END LOOP;
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC, %I', v_migrator, p_schema, v_runtime);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC, %I', v_migrator, p_schema, v_runtime);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM PUBLIC, %I', v_migrator, p_schema, v_runtime);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TYPES FROM PUBLIC, %I', v_migrator, p_schema, v_runtime);

  -- Other tenant roles must hold nothing in this schema (converges drift from manual grants).
  FOR r IN
    SELECT DISTINCT gr.rolname
      FROM (
        SELECT (aclexplode(n.nspacl)).grantee AS g FROM pg_namespace n WHERE n.nspname = p_schema AND n.nspacl IS NOT NULL
        UNION ALL
        SELECT (aclexplode(c.relacl)).grantee FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = p_schema AND c.relacl IS NOT NULL
        UNION ALL
        SELECT (aclexplode(d.defaclacl)).grantee FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
         WHERE n.nspname = p_schema
      ) x
      JOIN pg_roles gr ON gr.oid = x.g
     WHERE gr.rolname <> v_role
       AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', p_schema, r.rolname);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', p_schema, r.rolname);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', p_schema, r.rolname);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', p_schema, r.rolname);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', v_migrator, p_schema, r.rolname);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', v_migrator, p_schema, r.rolname);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TYPES FROM %I', v_migrator, p_schema, r.rolname);
  END LOOP;

  -- Exactly the DML privileges the application needs, on this schema only.
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', p_schema, v_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', p_schema, v_role);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', p_schema, v_role);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', p_schema, v_role);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', p_schema, v_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', p_schema, v_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', v_migrator, p_schema, v_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', v_migrator, p_schema, v_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE ON TYPES TO %I', v_migrator, p_schema, v_role);
  RETURN v_role;
END
$fn$;
REVOKE ALL ON FUNCTION jh_erp_meta.ensure_tenant_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION jh_erp_meta.tenant_role_name(text) FROM PUBLIC;
SELECT format('REVOKE ALL ON FUNCTION jh_erp_meta.ensure_tenant_role(text) FROM %I', :'runtime_user')
\gexec
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.ensure_tenant_role(text) TO %I', :'migrator_user')
\gexec
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.tenant_role_name(text) TO %I, %I', :'runtime_user', :'migrator_user')
\gexec

-- Converge: tenant roles hold nothing outside their own schema (public, other tenants, archived jh_d_* schemas).
SELECT format('REVOKE ALL ON SCHEMA %I FROM %I', n.nspname, gr.rolname)
FROM pg_namespace n
CROSS JOIN LATERAL aclexplode(n.nspacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE n.nspacl IS NOT NULL
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
  AND n.nspname IS DISTINCT FROM ('jh_t_' || substr(gr.rolname, 7))
GROUP BY n.nspname, gr.rolname
\gexec
SELECT format('REVOKE ALL ON %s %I.%I FROM %I', CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, n.nspname, c.relname, gr.rolname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL aclexplode(c.relacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE c.relacl IS NOT NULL
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
  AND n.nspname IS DISTINCT FROM ('jh_t_' || substr(gr.rolname, 7))
GROUP BY c.relkind, n.nspname, c.relname, gr.rolname
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON %s FROM %I',
              owner.rolname, n.nspname,
              CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' ELSE 'SCHEMAS' END,
              gr.rolname)
FROM pg_default_acl d
JOIN pg_namespace n ON n.oid = d.defaclnamespace
JOIN pg_roles owner ON owner.oid = d.defaclrole
CROSS JOIN LATERAL aclexplode(d.defaclacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE d.defaclobjtype IN ('r', 'S', 'f', 'T')
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role'
  AND n.nspname IS DISTINCT FROM ('jh_t_' || substr(gr.rolname, 7))
GROUP BY owner.rolname, n.nspname, d.defaclobjtype, gr.rolname
\gexec

-- Create or converge one role per registered tenant schema (the safety guards above already proved that every
-- jh_t_* schema is registered and owned by the migrator).
\if :tenant_registry_exists
SELECT coalesce(string_agg(jh_erp_meta.ensure_tenant_role(t.schema_name), ',' ORDER BY t.schema_name), '') AS ensured_tenant_roles
FROM public.tenants t
WHERE t.schema_name <> 'public'
\gset
\endif

-- Invariant check: the runtime role must hold no direct privilege on any tenant schema, and must be able to
-- SET ROLE to (but not inherit) each registered tenant role.
SELECT NOT EXISTS (
  SELECT 1 FROM pg_namespace n
  WHERE n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
    AND (has_schema_privilege(:'runtime_user', n.oid, 'USAGE') OR has_schema_privilege(:'runtime_user', n.oid, 'CREATE')
         OR NOT has_schema_privilege(jh_erp_meta.tenant_role_name(n.nspname), n.oid, 'USAGE')
         OR NOT pg_has_role(:'runtime_user', jh_erp_meta.tenant_role_name(n.nspname), 'SET')
         OR pg_has_role(:'runtime_user', jh_erp_meta.tenant_role_name(n.nspname), 'USAGE'))
) AS tenant_isolation_ok \gset
\if :tenant_isolation_ok
\else
\echo Refusing role setup: tenant schema isolation invariant failed.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP tenant isolation invariant failed'; END $$;
\endif

INSERT INTO jh_erp_meta.role_schema_metadata (id, schema_version, updated_at)
VALUES (1, :'expected_role_schema_version'::integer, now())
ON CONFLICT (id) DO UPDATE
SET schema_version = EXCLUDED.schema_version,
    updated_at = EXCLUDED.updated_at;
