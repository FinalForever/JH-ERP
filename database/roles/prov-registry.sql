-- v2.1.30：建账/归档登记表的结构（纯 SQL，可重复执行）。
-- 由 application-roles.sql 引用；backup.sh 也把它写进全量备份，使恢复到全新空库或已初始化的库都能成功。
-- 权限在 application-roles.sql 中设置：只有迁移账号可读写，运行账号无任何权限。
CREATE SCHEMA IF NOT EXISTS jh_erp_prov;
REVOKE ALL ON SCHEMA jh_erp_prov FROM PUBLIC;
CREATE TABLE IF NOT EXISTS jh_erp_prov.provisioned_schemas (
  schema_name text PRIMARY KEY CHECK (schema_name ~ '^jh_t_[a-z0-9_]{3,40}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jh_erp_prov.archived_schemas (
  archive_name text PRIMARY KEY CHECK (archive_name ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$'),
  original_schema text NOT NULL CHECK (original_schema ~ '^jh_t_[a-z0-9_]{3,40}$'),
  tenant_row jsonb,
  reason text NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now()
);

-- v2.1.35：允许多个 provisioner 实例共享同一滚动小时配额，并在进程重启后保留已准入的创建尝试。
-- 事件仅保留一个小时；schema_name 用于运维诊断，不与可变生命周期台账建立外键。
CREATE TABLE IF NOT EXISTS jh_erp_prov.schema_create_attempts (
  schema_name text NOT NULL CHECK (schema_name ~ '^jh_t_[a-z0-9_]{3,40}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS schema_create_attempts_created_at_idx
  ON jh_erp_prov.schema_create_attempts (created_at);
