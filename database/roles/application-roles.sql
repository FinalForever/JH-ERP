\set ON_ERROR_STOP on
\getenv runtime_user ERP_RUNTIME_USER
\getenv runtime_password ERP_RUNTIME_PASSWORD
\getenv migrator_user ERP_MIGRATOR_USER
\getenv migrator_password ERP_MIGRATOR_PASSWORD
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
SET log_parameter_max_length = 0;
SET log_parameter_max_length_on_error = 0;

SELECT coalesce(current_setting('jh_erp.tenant_login_secret', true), '') ~ '^[A-Fa-f0-9]{64}$' AS tenant_login_secret_valid \gset
\if :tenant_login_secret_valid
\else
\echo Refusing role migration: ERP_TENANT_LOGIN_SECRET must be a 64-character random hex key.
DO $$ BEGIN RAISE EXCEPTION 'JH-ERP tenant login secret is missing or invalid'; END $$;
\endif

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
      AND n.nspowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
    UNION ALL
    SELECT c.relowner AS owner_oid
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c')
      AND c.relowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    SELECT t.typowner
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
      AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
      AND t.typowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT p.proowner
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
      AND p.prokind IN ('f', 'p', 'a')
      AND p.proowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  ) unexpected_owners
) AS unsupported_owner_found \gset
\if :unsupported_owner_found
\echo Refusing role migration: inspect application objects owned by roles other than POSTGRES_USER (bootstrap) or ERP_MIGRATOR_USER.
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

-- Managed runtime and migrator roles must not inherit or SET ROLE into tenant or unmanaged identities.
SELECT format('REVOKE %I FROM %I CASCADE', granted.rolname, member.rolname)
FROM pg_auth_members m
JOIN pg_roles granted ON granted.oid = m.roleid
JOIN pg_roles member ON member.oid = m.member
WHERE (granted.rolname IN (:'runtime_user', :'migrator_user')
   OR member.rolname IN (:'runtime_user', :'migrator_user'))
\gexec
SELECT NOT EXISTS (
  SELECT 1 FROM pg_auth_members m
  JOIN pg_roles granted ON granted.oid = m.roleid
  JOIN pg_roles member ON member.oid = m.member
  WHERE (granted.rolname IN (:'runtime_user', :'migrator_user')
     OR member.rolname IN (:'runtime_user', :'migrator_user'))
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
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER VIEW %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'v'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'm'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER FOREIGN TABLE %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'f'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', n.nspname, c.relname, :'migrator_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND c.relkind = 'S'
  AND c.relowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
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
  AND t.typowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
\gexec

SELECT format('ALTER %s %I.%I(%s) OWNER TO %I',
         CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
         n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), :'migrator_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname = 'public' OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$' OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
  AND p.prokind IN ('f', 'p', 'a')
  AND p.proowner IN (SELECT oid FROM pg_roles WHERE rolname IN (:'migrator_user', :'bootstrap_user'))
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

-- v2.1.56 (role schema 8): the runtime role is granted ONLY the shared public schema (platform tables and the
-- owner tenant). Every non-public jh_t_* tenant schema is reachable only through its database-scoped LOGIN role
-- (see the end of this file); the REVOKE ALL block above removed direct runtime privilege on tenant schemas.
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
-- v2.1.56 (role schema 8): database-scoped tenant LOGIN roles; the shared runtime role is not a member of them.
-- Each registered jh_t_* schema gets a LOGIN role jh_tr_<database-tag>_<suffix> holding only that schema's DML privileges.
-- The shared runtime login role is not a member of any tenant role and has no direct tenant-schema ACL.
-- The app opens each tenant pool directly as its tenant role. A runtime-role SQL session cannot SET ROLE to a
-- tenant role. Boundary: an attacker with full app-process control can still derive credentials because the
-- app needs the shared derivation secret; this protects the database identity boundary, not a compromised app.
-- Tenant roles are created/converged only through jh_erp_meta.ensure_tenant_role(text,text), a SECURITY DEFINER function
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

CREATE OR REPLACE FUNCTION jh_erp_meta.hmac_sha256(p_key text, p_message text) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_key bytea := convert_to(p_key, 'UTF8');
  v_ipad bytea := decode(repeat('36', 64), 'hex');
  v_opad bytea := decode(repeat('5c', 64), 'hex');
  i integer;
BEGIN
  IF octet_length(v_key) > 64 THEN v_key := sha256(v_key); END IF;
  v_key := v_key || decode(repeat('00', 64 - octet_length(v_key)), 'hex');
  FOR i IN 0..63 LOOP
    v_ipad := set_byte(v_ipad, i, get_byte(v_ipad, i) # get_byte(v_key, i));
    v_opad := set_byte(v_opad, i, get_byte(v_opad, i) # get_byte(v_key, i));
  END LOOP;
  RETURN sha256(v_opad || sha256(v_ipad || convert_to(p_message, 'UTF8')));
END
$fn$;
REVOKE ALL ON FUNCTION jh_erp_meta.hmac_sha256(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION jh_erp_meta.tenant_login_password(p_schema text, p_secret text) RETURNS text
LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_schema !~ '^jh_t_[a-z0-9_]{3,40}$' OR p_secret !~ '^[A-Fa-f0-9]{64}$' THEN
    RAISE EXCEPTION 'JH-ERP: invalid tenant login derivation input';
  END IF;
  RETURN translate(
    rtrim(encode(jh_erp_meta.hmac_sha256(p_secret, 'jh-erp-tenant-db-login-v2:' || current_database() || ':' || p_schema), 'base64'), '='),
    '+/', '-_'
  );
END
$fn$;
REVOKE ALL ON FUNCTION jh_erp_meta.tenant_login_password(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION jh_erp_meta.tenant_role_name(p_schema text) RETURNS text
LANGUAGE sql STABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT CASE WHEN p_schema ~ '^jh_t_[a-z0-9_]{3,40}$' THEN 'jh_tr_' || substr(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 1, 16) || '_' || substr(p_schema, 6) END $fn$;

CREATE OR REPLACE FUNCTION jh_erp_meta.tenant_role_marker() RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT 'JH-ERP managed tenant role v8:' || current_database() $fn$;
REVOKE ALL ON FUNCTION jh_erp_meta.tenant_role_marker() FROM PUBLIC;

DROP FUNCTION IF EXISTS jh_erp_meta.ensure_tenant_role(text);
CREATE OR REPLACE FUNCTION jh_erp_meta.ensure_tenant_role(p_schema text, p_password text) RETURNS text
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
  IF p_password IS NULL OR p_password !~ '^[A-Za-z0-9_-]{43}$' THEN
    RAISE EXCEPTION 'JH-ERP: invalid derived tenant login credential';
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
    IF coalesce(shobj_description((SELECT oid FROM pg_roles WHERE rolname = v_role), 'pg_authid'), '') <> jh_erp_meta.tenant_role_marker() THEN
      RAISE EXCEPTION 'JH-ERP: refusing to modify existing role % not marked as a JH-ERP tenant role', v_role;
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', v_role, p_password);
  ELSE
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', v_role, p_password);
    EXECUTE format('COMMENT ON ROLE %I IS %L', v_role, jh_erp_meta.tenant_role_marker());
  END IF;
  -- Per-role settings could override the session (e.g. search_path); tenant roles never carry any.
  EXECUTE format('ALTER ROLE %I RESET ALL', v_role);

  -- Tenant LOGIN roles have no memberships in either direction. In particular the shared runtime role cannot SET ROLE to them.
  FOR r IN
    SELECT g.rolname AS granted, m.rolname AS member
      FROM pg_auth_members am
      JOIN pg_roles g ON g.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
     WHERE m.rolname = v_role OR g.rolname = v_role
  LOOP
    EXECUTE format('REVOKE %I FROM %I CASCADE', r.granted, r.member);
  END LOOP;
  EXECUTE format('ALTER ROLE %I SET log_parameter_max_length = 0', v_role);
  EXECUTE format('ALTER ROLE %I SET log_parameter_max_length_on_error = 0', v_role);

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
       AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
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
CREATE OR REPLACE FUNCTION jh_erp_meta.disable_tenant_role(p_schema text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_role text;
  v_migrator text;
  v_owner oid;
  v_registered boolean := false;
  r record;
BEGIN
  IF p_schema IS NULL OR p_schema !~ '^jh_t_[a-z0-9_]{3,40}$' THEN
    RAISE EXCEPTION 'JH-ERP: invalid tenant schema name';
  END IF;
  SELECT c.migrator_role INTO v_migrator FROM jh_erp_meta.role_config c WHERE c.id = 1;
  SELECT n.nspowner INTO v_owner FROM pg_namespace n WHERE n.nspname = p_schema;
  IF v_migrator IS NULL OR v_owner IS NULL OR v_owner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = v_migrator) THEN
    RAISE EXCEPTION 'JH-ERP: tenant schema is missing or not owned by migrator';
  END IF;
  IF to_regclass('public.tenants') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.tenants WHERE schema_name = $1)' INTO v_registered USING p_schema;
  END IF;
  IF NOT v_registered AND to_regclass('jh_erp_prov.provisioned_schemas') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1)' INTO v_registered USING p_schema;
  END IF;
  IF NOT v_registered THEN
    RAISE EXCEPTION 'JH-ERP: tenant schema is neither registered nor in the provisioning ledger';
  END IF;
  v_role := jh_erp_meta.tenant_role_name(p_schema);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    IF coalesce(shobj_description((SELECT oid FROM pg_roles WHERE rolname = v_role), 'pg_authid'), '') <> jh_erp_meta.tenant_role_marker() THEN
      RAISE EXCEPTION 'JH-ERP: refusing to modify existing role % not marked as a JH-ERP tenant role', v_role;
    END IF;
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL', v_role);
    EXECUTE format('ALTER ROLE %I RESET ALL', v_role);
    FOR r IN
      SELECT g.rolname AS granted, m.rolname AS member
        FROM pg_auth_members am
        JOIN pg_roles g ON g.oid = am.roleid
        JOIN pg_roles m ON m.oid = am.member
       WHERE m.rolname = v_role OR g.rolname = v_role
    LOOP
      EXECUTE format('REVOKE %I FROM %I CASCADE', r.granted, r.member);
    END LOOP;
  END IF;
  RETURN true;
END
$fn$;
-- v2.1.58: disable v8 tenant LOGIN roles whose scoped database no longer exists in this cluster
-- (e.g. a restore drill into jh_erp_restore that was later dropped). Roles are cluster-global, so this only ever touches
-- roles whose marker names a database absent from pg_database; roles of every existing database (the live one included)
-- are left untouched. NOLOGIN + PASSWORD NULL is reversible: restoring into a database of the same name re-enables them.
CREATE OR REPLACE FUNCTION jh_erp_meta.disable_orphan_tenant_roles() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_prefix constant text := 'JH-ERP managed tenant role v8:';
  v_count integer := 0;
  r record;
BEGIN
  FOR r IN
    SELECT ro.rolname
      FROM pg_roles ro
      JOIN pg_shdescription d ON d.objoid = ro.oid AND d.classoid = 'pg_authid'::regclass
     WHERE ro.rolname LIKE 'jh\_tr\_%'
       AND left(d.description, length(v_prefix)) = v_prefix
       AND length(d.description) > length(v_prefix)
       AND NOT ro.rolsuper
       AND ro.rolcanlogin
       AND NOT EXISTS (SELECT 1 FROM pg_database db WHERE db.datname = substr(d.description, length(v_prefix) + 1))
  LOOP
    EXECUTE format('ALTER ROLE %I NOLOGIN PASSWORD NULL', r.rolname);
    EXECUTE format('ALTER ROLE %I RESET ALL', r.rolname);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$fn$;
REVOKE ALL ON FUNCTION jh_erp_meta.disable_orphan_tenant_roles() FROM PUBLIC;
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.disable_orphan_tenant_roles() TO %I', :'migrator_user')
\gexec
REVOKE ALL ON FUNCTION jh_erp_meta.tenant_role_name(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION jh_erp_meta.ensure_tenant_role(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION jh_erp_meta.disable_tenant_role(text) FROM PUBLIC;
SELECT format('REVOKE ALL ON FUNCTION jh_erp_meta.ensure_tenant_role(text, text) FROM %I', :'runtime_user')
\gexec
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.ensure_tenant_role(text, text) TO %I', :'migrator_user')
\gexec
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.disable_tenant_role(text) TO %I', :'migrator_user')
\gexec
SELECT format('GRANT EXECUTE ON FUNCTION jh_erp_meta.tenant_role_name(text) TO %I, %I', :'runtime_user', :'migrator_user')
\gexec

-- Converge: tenant roles hold nothing outside their own schema (public, other tenants, archived jh_d_* schemas).
SELECT format('REVOKE ALL ON SCHEMA %I FROM %I', n.nspname, gr.rolname)
FROM pg_namespace n
CROSS JOIN LATERAL aclexplode(n.nspacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE n.nspacl IS NOT NULL
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
  AND gr.rolname IS DISTINCT FROM jh_erp_meta.tenant_role_name(n.nspname)
GROUP BY n.nspname, gr.rolname
\gexec
SELECT format('REVOKE ALL ON %s %I.%I FROM %I', CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, n.nspname, c.relname, gr.rolname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL aclexplode(c.relacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE c.relacl IS NOT NULL
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
  AND gr.rolname IS DISTINCT FROM jh_erp_meta.tenant_role_name(n.nspname)
GROUP BY c.relkind, n.nspname, c.relname, gr.rolname
\gexec
-- v2.1.58: also converge routine and type ACLs (e.g. EXECUTE / USAGE left on objects in archived jh_d_* schemas).
-- Array types cannot carry their own ACL. Table/view row types are skipped on purpose: default ACLs never apply to
-- them and USAGE on a row type exposes no rows (table privileges still apply). Standalone composite types, enums,
-- domains and ranges are covered.
SELECT format('REVOKE ALL ON ROUTINE %I.%I(%s) FROM %I', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), gr.rolname)
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL aclexplode(p.proacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE p.proacl IS NOT NULL
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
  AND gr.rolname IS DISTINCT FROM jh_erp_meta.tenant_role_name(n.nspname)
GROUP BY n.nspname, p.proname, p.oid, gr.rolname
\gexec
SELECT format('REVOKE ALL ON TYPE %I.%I FROM %I', n.nspname, t.typname, gr.rolname)
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
CROSS JOIN LATERAL aclexplode(t.typacl) a
JOIN pg_roles gr ON gr.oid = a.grantee
WHERE t.typacl IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid)
  AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class rc WHERE rc.oid = t.typrelid AND rc.relkind = 'c'))
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
  AND gr.rolname IS DISTINCT FROM jh_erp_meta.tenant_role_name(n.nspname)
GROUP BY n.nspname, t.typname, gr.rolname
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
  AND coalesce(shobj_description(gr.oid, 'pg_authid'), '') IN ('JH-ERP managed tenant role', jh_erp_meta.tenant_role_marker())
  AND gr.rolname IS DISTINCT FROM jh_erp_meta.tenant_role_name(n.nspname)
GROUP BY owner.rolname, n.nspname, d.defaclobjtype, gr.rolname
\gexec

-- Create or converge one direct LOGIN role per registered tenant schema (the safety guards above already proved that every
-- jh_t_* schema is registered and owned by the migrator).
\if :tenant_registry_exists
SELECT coalesce(string_agg(jh_erp_meta.ensure_tenant_role(
         t.schema_name,
         jh_erp_meta.tenant_login_password(t.schema_name, current_setting('jh_erp.tenant_login_secret'))
       ), ',' ORDER BY t.schema_name), '') AS ensured_tenant_roles
FROM public.tenants t
WHERE t.schema_name <> 'public'
\gset
\endif

-- Converge only this database's v8 roles. PostgreSQL roles are cluster-global, so never disable/revoke a role
-- scoped to another database merely because it is absent from this database's tenant registry.
\if :tenant_registry_exists
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL', r.rolname)
FROM pg_roles r
WHERE coalesce(shobj_description(r.oid, 'pg_authid'), '') = jh_erp_meta.tenant_role_marker()
  AND NOT EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE t.schema_name <> 'public'
      AND jh_erp_meta.tenant_role_name(t.schema_name) = r.rolname
  )
\gexec
SELECT format('ALTER ROLE %I RESET ALL', r.rolname)
FROM pg_roles r
WHERE coalesce(shobj_description(r.oid, 'pg_authid'), '') = jh_erp_meta.tenant_role_marker()
  AND NOT EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE t.schema_name <> 'public'
      AND jh_erp_meta.tenant_role_name(t.schema_name) = r.rolname
  )
\gexec
SELECT format('REVOKE %I FROM %I CASCADE', granted.rolname, member.rolname)
FROM pg_auth_members am
JOIN pg_roles granted ON granted.oid = am.roleid
JOIN pg_roles member ON member.oid = am.member
WHERE (coalesce(shobj_description(granted.oid, 'pg_authid'), '') = jh_erp_meta.tenant_role_marker()
    OR coalesce(shobj_description(member.oid, 'pg_authid'), '') = jh_erp_meta.tenant_role_marker())
\gexec
\endif

-- v2.1.58: orphan v8 tenant roles of databases that no longer exist lose LOGIN (also re-run at every provisioner start).
SELECT jh_erp_meta.disable_orphan_tenant_roles() AS disabled_orphan_tenant_roles \gset

-- Invariant check: the runtime role is not a tenant-role member; every tenant role is LOGIN-enabled,
-- has only its own schema privileges, and has no role memberships in either direction.
SELECT NOT EXISTS (
  SELECT 1 FROM pg_namespace n
  WHERE n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
    AND (has_schema_privilege(:'runtime_user', n.oid, 'USAGE') OR has_schema_privilege(:'runtime_user', n.oid, 'CREATE')
         OR NOT has_schema_privilege(jh_erp_meta.tenant_role_name(n.nspname), n.oid, 'USAGE')
         OR NOT (SELECT rolcanlogin FROM pg_roles WHERE rolname = jh_erp_meta.tenant_role_name(n.nspname))
         OR pg_has_role(:'runtime_user', jh_erp_meta.tenant_role_name(n.nspname), 'SET')
         OR pg_has_role(:'runtime_user', jh_erp_meta.tenant_role_name(n.nspname), 'USAGE')
         OR EXISTS (SELECT 1 FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid
                    JOIN pg_roles m ON m.oid = am.member
                    WHERE r.rolname = jh_erp_meta.tenant_role_name(n.nspname)
                       OR m.rolname = jh_erp_meta.tenant_role_name(n.nspname)))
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
