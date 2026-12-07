#!/bin/sh
# v2.1.25（N2）：PostgreSQL 容器入口包装。
# 由 root 执行（root 能读取任何权限的挂载文件），先把角色初始化脚本以固定权限复制到容器自身文件系统：
#   - /docker-entrypoint-initdb.d/10-application-roles.sh  0755（initdb.d 里只放这一个 .sh，.sql 不再被 initdb 重复执行）
#   - /usr/local/share/jh-erp/application-roles.sql       0644（由上面的 .sh 显式读取）
# 这样即使解压后宿主机文件是 0600 等受限权限，首次初始化（以 postgres 用户执行）也不会 Permission denied。
# 之后交给官方 docker-entrypoint.sh，行为与官方镜像一致。
set -eu
SRC_DIR="${JH_ERP_DB_DIR:-/jh-erp-db}"
install -d -m 0755 /docker-entrypoint-initdb.d /usr/local/share/jh-erp
rm -f /docker-entrypoint-initdb.d/10-application-roles.sql
install -m 0755 "$SRC_DIR/init/10-application-roles.sh" /docker-entrypoint-initdb.d/10-application-roles.sh
install -m 0644 "$SRC_DIR/roles/application-roles.sql" /usr/local/share/jh-erp/application-roles.sql
exec docker-entrypoint.sh "$@"
