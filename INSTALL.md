# 嘉恒进销存（JH-ERP）部署指南 v2.2.79

本指南只针对 **v2.2.79 全新安装**。版本变更见 [CHANGELOG.md](CHANGELOG.md)，开发细节见 [AI-AGENT-HANDOFF.md](AI-AGENT-HANDOFF.md)。

- 版本：服务端 / Windows 客户端 2.2.79；手机 App 2.2.78（服务端接受 2.1.38 及以上的 App；本版无移动端功能改动，移动端保持 2.2.78 不重打）；数据库角色 schema 版本 8（Compose 已内置）。
- 组成：`app`（网页与 API，唯一对外端口）、`provisioner`（内部数据库结构服务，唯一持有迁移账号口令，无端口）、`db`（PostgreSQL 18，5432 不映射到宿主机）、`backup`（定时加密备份，非 root 运行）。

---

## 一、前置条件

1. NAS 或 Linux 主机（x86_64 / ARM64），已安装 Docker 与 Docker Compose v2（绿联 UGOS Pro 的 Docker 应用自带「项目」即 Compose）。
2. 至少 2 GB 可用内存、5 GB 磁盘。默认从 GHCR 拉取预构建镜像（`ghcr.io/finalforever/jh-erp` 与 `ghcr.io/finalforever/jh-erp-backup`，支持 x86_64 / ARM64）；改用本地源码构建（`docker-compose.local.yaml`）时需联网下载基础镜像和 npm 依赖（约 10–20 分钟）。
3. 把源码包解压到 NAS 共享文件夹（纯 GHCR 镜像部署也可只准备下一项的 5 项最小文件/目录），例如 `/docker/jh-erp`，下称「项目目录」。
   数据库数据存放在 Docker **命名卷 `pg18_data`** 中（实际卷名带 Compose 项目前缀，如项目名 `jh-erp` 时是 `jh-erp_pg18_data`），首次部署自动创建，卷内目录由 PostgreSQL 18 官方镜像按 UID 70 初始化；不需要建 `data/pg18`，也不需要手动 `chown`。
4. **纯 GHCR 镜像部署时，项目目录最少必须备齐这 5 项**（不能只复制一个孤立的 `docker-compose.yaml`）：
   - `docker-compose.yaml`
   - `.env`（参考 `.env.example` 配置）
   - `database/` 目录（含 `db-entrypoint.sh` 与角色 SQL）
   - `geoip/` 目录（`app` 使用 `type: bind` 只读挂载，缺目录会直接启动失败；保留原 `geoip/` 目录内容可显示登录 IP 归属地）
   - `backup/rclone.conf` 文件（`backup` 按只读文件挂载，缺文件会被 Docker 建为同名目录导致报错；不用远程同步也需留空文件或 `cp backup/rclone.conf.example backup/rclone.conf`）

   `uploads/`、`tenant-backups/`、`backups/`、`restore-uploads/` 会由 Docker 自动创建，无需提前准备。

> app 容器把 `uploads`、`tenant-backups` 交给 UID/GID 1001；backup 容器的 `backups`、`restore-uploads` 默认交给 UID/GID 1011（可改为 NAS 已有用户/组的数字 ID）。NAS 不需要创建名为 `backup` 的用户。**不要**对任何目录 `chmod 777`。

---

## 二、准备 .env

在项目目录把 `.env.example` 复制为 `.env`（可在电脑上编辑好再上传），逐项替换占位值；也可用电脑浏览器直接离线打开根目录的 `jh_erp_env.html`，一键生成全部随机密钥并导出 `.env` 文件（纯本地运行、不联网，保存到项目目录即可）。**仍是 `CHANGE_ME` / `REPLACE_WITH` 占位值或留空的必填密钥会让对应服务拒绝启动或拒绝备份**。

### 1. 生成随机密钥

每个密钥单独生成一次，互不复用（32 字节随机数 = 64 位十六进制）：

| 方式 | 命令 |
| --- | --- |
| Windows PowerShell（推荐 NAS 用户） | `$b=New-Object byte[] 32;[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b);-join($b\|%{$_.ToString('x2')})` |
| 任意电脑的浏览器（离线，本机生成） | 按 F12 打开「控制台」，运行 `Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('')` |
| Mac / Linux 终端 | `openssl rand -hex 32` |
| 已安装 Python | `python -c "import secrets;print(secrets.token_hex(32))"` |

不要使用在线密码生成网站。代理共享密钥用 `openssl rand -hex 24` 生成 48 位十六进制共享密钥，在超管设置页输入，不写入 `.env`。各密钥请离线备份，并与备份文件分开保存。

### 2. 密钥与口令一览

| 变量 | 用途 / 使用容器 | 要求 | 能否更换、后果 |
| --- | --- | --- | --- |
| `POSTGRES_PASSWORD` | PostgreSQL 管理员口令；db、backup | 必填；非占位值；与另两个口令不同（建议 64 位十六进制） | **只在数据库首次初始化时生效**；之后只改 `.env` 会认证失败，需先在 db 容器 `ALTER ROLE ... PASSWORD` 再改 `.env` |
| `ERP_RUNTIME_PASSWORD` | 运行账号口令（只能增删改查）；db、app、backup | 必填；≥32 字符；与另两个口令不同 | 可以：改 `.env` 后重新部署整个项目 |
| `ERP_MIGRATOR_PASSWORD` | 迁移账号口令（建表、建账套）；db、provisioner、backup，app **不持有** | 同上 | 同上 |
| `ERP_TENANT_LOGIN_SECRET` | 派生每个账套的数据库登录口令；db、provisioner、app、backup 必须相同 | 必填；**正好 64 位十六进制** | 可以，不丢数据：同一个新值重新部署全部容器 |
| `JWT_SECRET` | 登录会话签名与内部服务认证；app、provisioner | 必填；≥32 字符且不能是占位/弱值 | 可以：所有人需重新登录；若 `DATA_ENCRYPTION_KEY` 留空则不能直接更换 |
| `DATA_ENCRYPTION_KEY` | 敏感字段（电话、地址、2FA 密钥等）AES-256-GCM 加密与账套全量备份；app | 可留空（由 `JWT_SECRET` 派生）；填写时 ≥32 字符，建议独立值 | **不能更换**：更换或丢失后已有密文无法解密，应用会拒绝启动 |
| `BACKUP_ENCRYPTION_KEY` | 整库定时备份的加密与 `.mac` 完整性校验；backup | 必填；非占位值（建议 64 位十六进制） | 可以：旧备份仍需旧密钥才能恢复；丢失则这些备份无法恢复 |
| `BACKUP_ALERT_SECRET` | backup 向 app 报「备份失败」的签名密钥；app、backup 相同 | 必填；≥32 字符 | 可以：重新部署整个项目，只影响告警 |
| HTTPS 反向代理共享密钥（请求头 `X-JH-Proxy-Secret`） | NAS 的 HTTPS 反向代理与 app；**不是 `.env` 变量** | `openssl rand -hex 24` 生成 48 位十六进制共享密钥，在超管「平台运行与备份设置」设置 | 可轮换；平台只存 SHA-256 摘要，不回显明文 |
| `DATABASE_URL` | 可选的运行账号连接串；app | 通常留空，由以上变量自动拼出 | — |
| `backup/rclone.conf` | 云端异地备份凭据（S3 / WebDAV），**不写在 `.env`** | WebDAV 密码用 `rclone obscure` 处理 | 修改后重启 backup 容器生效 |

- 备份策略只由 backup 容器读取 `.env`：`BACKUP_RETENTION_DAYS=30`、`BACKUP_CRON='0 3 * * *'`、`RCLONE_REMOTE=`（留空表示仅本地）；修改后需重新部署以重建 backup 容器。远端账号凭据只放 `backup/rclone.conf`，`RCLONE_REMOTE` 指向的目录只给 JH-ERP 备份专用。
- `PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` 仍保留在 `.env`。
- `APP_PORT`（默认 3000）只给局域网访问，**不要**在路由器上转发到公网；`APP_BIND_ADDR` 默认 `0.0.0.0`，只经本机反向代理时改为 `127.0.0.1`。
- `POSTGRES_USER`、`ERP_RUNTIME_USER`、`ERP_MIGRATOR_USER` 三个用户名必须互不相同，部署后不要再改。
- HTTP 白名单默认 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`；`TRUST_PROXY_HEADERS` 已移除，旧 `.env` 如有请删除。

---

## 三、部署（NAS Compose 图形界面或命令行）

1. 绿联等 NAS：Docker →「项目」→「创建」，项目路径选项目目录（其中的 `docker-compose.yaml` 会被自动读取，`.env` 放同一目录），点「部署 / 构建并启动」。命令行则在项目目录执行 `docker compose pull && docker compose up -d`。
2. 在「容器」列表确认 `jh-erp-db`、`jh-erp-provisioner`、`jh-erp-app` 依次变为**健康**，`jh-erp-backup` 为运行中（首次约 3–5 分钟；顺序为 db 健康 → provisioner 同步表结构后健康 → app 启动）。
3. 浏览器访问 `http://NAS局域网IP:3000`，按第四节完成初始化。查看日志：Docker →「容器」→ 选中容器 →「日志」。

**两种 Compose 文件的区别**

- `docker-compose.yaml`（默认）：只使用 GHCR 预构建多架构镜像（`ghcr.io/finalforever/jh-erp` 与 `ghcr.io/finalforever/jh-erp-backup`），不写 `build:`。部署与更新都执行：
  ```bash
  docker compose pull && docker compose up -d
  ```
- `docker-compose.local.yaml`：只保留源码 `build:`，不写 GHCR `image:`，始终在本机从源码构建：
  ```bash
  docker compose -f docker-compose.local.yaml up -d --build
  ```
- **锁定版本**：在 `.env` 设 `JH_ERP_IMAGE_TAG=sha-xxxxxxx`（`sha-` 加 7 位提交号）或发行版标签 `JH_ERP_IMAGE_TAG=v2.2.75`（默认 `latest`，跟随 main 最新构建），再执行 `docker compose pull && docker compose up -d`，Compose 文件不用改。
- **新机器 / NAS 部署前提**：按第一节第 4 项的 5 项最小清单准备项目目录。

---

## 四、首次初始化（超级管理员必须在内网先完成）

1. 只在可信局域网/组网内打开登录页，**连续点击登录页上「主账号」15 次（两次点击间隔不超过 2.5 秒）** 进入超级管理员初始化界面（也可直接访问 `/login?mode=superadmin`）。首次初始化必须填写**一次性初始化令牌**：在 `.env` 设置 `SUPERADMIN_SETUP_TOKEN`（推荐，≥32 位高熵随机串，如 `openssl rand -hex 32`，不合规的值会被忽略并告警），或留空后从 `jh-erp-app` 容器日志查看首次访问时打印的 `[ERP][SUPERADMIN-SETUP]` 行（随机令牌的 SHA-256 摘要持久化在 `public.platform_settings.superadmin_setup_state`，重启或多实例仍沿用同一令牌；若令牌遗失，可在 `.env` 设置 `SUPERADMIN_SETUP_TOKEN` 后重启，或清空 `public.platform_settings.superadmin_setup_state` 后重启）；随后按引导创建平台超管（强密码至少 10 位）并**强制绑定 2FA**；首位超管创建后，一次性引导与令牌永久失效。
2. **超管创建完成之前不要开放公网访问**（不要配置第五节的反向代理）。
3. 在超管后台创建业务主账号（账套），再用该账号登录，在「设置 → 基础设置」创建角色与员工账号，并立即开启管理员 2FA。员工默认没有任何权限；系统不预置任何默认账号或密码。
4. 忘记超管密码：在 `jh-erp-provisioner` 容器终端执行 `node prisma/reset-superadmin.mjs`。

---

## 五、公网访问：HTTPS 反向代理与共享密钥

应用端口只给局域网/组网用，公网一律走 NAS 上的 HTTPS 反向代理，并附带共享密钥请求头 `X-JH-Proxy-Secret`。应用只把带正确密钥的请求视为 HTTPS 并为登录 Cookie 加 `Secure`；未设置共享密钥时，公网来源通常会被拒绝。

1. 先在内网登录超管后台「平台运行与备份设置」，用 `openssl rand -hex 24` 生成 48 位十六进制共享密钥，输入「HTTPS 反向代理共享密钥」并保存（平台只存 SHA-256 摘要，不会回显；保存前把明文放进代理配置）。
2. 反向代理转发到 `http://127.0.0.1:3000`（或 NAS 局域网 IP），设置：
   - 请求头 `X-JH-Proxy-Secret: <共享密钥>`；
   - `X-Forwarded-For` 为客户端地址；
   - **保持原始 `Host` 头**（不要改写，否则保存操作会被 CSRF 同源校验拦截）；
   - 上传大文件时把请求体上限调到 200 MB 以上（Nginx `client_max_body_size 200m;`）。
3. Nginx 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-JH-Proxy-Secret "超管设置页中的共享密钥";
    client_max_body_size 200m;
}
```

4. 自检：公网 `https://你的域名` 能登录，浏览器里 `erp_session` Cookie 带 `Secure`；外网直接访问 `http://公网IP:3000` 应无法连接或返回 403。轮换密钥时同步更新代理配置与超管设置。

---

## 六、备份与恢复

- **先弄清要备份哪些文件（重要）**：备份不只是数据库，下面这些请一起备齐，换机器或重装时才能恢复：
  1. **`.env`（最关键）**：包含数据库密码以及 `DATA_ENCRYPTION_KEY`、`JWT_SECRET`、`BACKUP_ENCRYPTION_KEY` 等全部密钥；丢了 `.env`，数据库和已有的加密备份都解不开。请离线单独保存一份，不要只留在 NAS 上。
  2. **数据库**：定时任务生成的加密备份在 `./backups/`（`.sql.gz.enc`、`.uploads.tar.gz.enc` 必须与同名 `.mac` 校验文件一起保存）；如果不走定时备份、而是停库后直接拷贝数据库目录，则要备份 Docker 命名卷 `pg18_data`（实际卷名带项目前缀，例如 `jh-erp_pg18_data`）。
  3. **上传附件 `./uploads/`**：商品图片、单据凭证等上传文件不在数据库里，必须单独备份。
  4. **自定义配置**：改过部署配置的，顺手留一份 `docker-compose.yaml` 与 `backup/rclone.conf`（云端异地备份凭据）。
  5. **`./tenant-backups/`（可选）**：仅存放超管/账套后台手工导出的单账套加密快照；整库数据已包含在 `./backups/` 中，习惯按单账套单独恢复时再一并备份。
- **自动备份**：`backup` 容器按 `.env` 的 `BACKUP_CRON`（默认每天 03:00）在 `./backups` 生成加密的数据库 `jh_erp_<时间>.sql.gz.enc` 与附件 `jh_erp_<时间>.uploads.tar.gz.enc`，各带一个 `.mac` 校验文件；保留 `BACKUP_RETENTION_DAYS`（默认 30）天。立即备份一次：`docker exec jh-erp-backup /scripts/backup.sh`。
- **云端异地备份**：在 `backup/rclone.conf` 配置远端凭据，再在 `.env` 设 `RCLONE_REMOTE=s3backup:my-bucket/erp`（该目录只给 JH-ERP 备份专用，不要指向存储桶或网盘根目录），重建 backup 容器生效。
- **取回备份**：备份文件权限为 600，请用 NAS 文件管理器以管理员身份复制，或在 SSH 中 `sudo cp ./backups/<文件> ./backups/<文件>.mac <安全目录>/`；**不要**为方便下载而 `chmod 777`。恢复必须同时有 `.enc`、对应 `.mac` 和当时的 `BACKUP_ENCRYPTION_KEY`。
- **整库恢复（只恢复到空库）**：停 `jh-erp-app`、`jh-erp-provisioner`、`jh-erp-db`，删除卷 `<项目名>_pg18_data`（想保留旧数据先按原文档导出卷内容），再启动 `jh-erp-db`（等健康）和 `jh-erp-backup`，在 `jh-erp-backup` 容器终端执行 `/scripts/restore.sh /backups/jh_erp_<时间>.sql.gz.enc`；然后停 `jh-erp-backup`，把 `uploads` 改名 `uploads.old`、`restore-uploads` 改名 `uploads` 并新建空 `restore-uploads`，在项目页「重新部署」整个项目。
- **账套备份与删除账套**：超管后台的「账套备份与恢复」存放在 `./tenant-backups`（用 `DATA_ENCRYPTION_KEY` 派生的密钥加密）；删除的账套归档为 `jh_d_*`，在 `jh-erp-provisioner` 容器终端用 `node scripts/archive-maint.mjs list|restore|purge` 管理。
- **NAS 文件权限**：`.env` 默认 `BACKUP_UID=1011`、`BACKUP_GID=1011`，只作用于 backup 容器，NAS 无需创建同名用户。NAS 无法使用该身份时，改成 NAS 上已有用户/组的数字 UID/GID，并在 NAS 权限中给 `backups`、`restore-uploads` 读写权限和 `uploads` 读取权限；不要用 `chmod 777` 代替权限配置。

---

## 七、纯 Docker 部署（无 Compose 时）

在项目目录（需要 SSH）按顺序执行。`ERP_TENANT_LOGIN_SECRET` 必须在 db、provisioner、app、backup 中一致；**app 环境中不得出现 `ERP_MIGRATOR_PASSWORD` 或 `DATABASE_MIGRATOR_URL`**；必须先启动同镜像 provisioner，再启动 app。

### 第 1 步：加载 .env、创建内网与目录

```bash
cd /path/to/jh-erp
set -a && . ./.env && set +a
docker network create jh_erp_internal
mkdir -p uploads backups restore-uploads tenant-backups geoip
# 数据库数据放在命名卷里（目录归属由 PostgreSQL 18 镜像按 UID/GID 70 初始化），无需宿主机目录与 chown
sudo docker volume create jh-erp-pg18-data
cp -n backup/rclone.conf.example backup/rclone.conf
```

### 第 2 步：构建镜像

```bash
docker build -t jh-erp-app:latest .
docker build -t jh-erp-backup:latest ./backup
```

也可改为拉取 GHCR 预构建镜像并打上同样的本地标签（自动匹配 x86_64 / ARM64）：

```bash
docker pull ghcr.io/finalforever/jh-erp:latest && docker tag ghcr.io/finalforever/jh-erp:latest jh-erp-app:latest
docker pull ghcr.io/finalforever/jh-erp-backup:latest && docker tag ghcr.io/finalforever/jh-erp-backup:latest jh-erp-backup:latest
```

### 第 3 步：启动 PostgreSQL 数据库（不映射 5432）

```bash
docker run -d --name jh-erp-db --restart unless-stopped \
  --network jh_erp_internal --network-alias db \
  --security-opt no-new-privileges:true \
  -e TZ=Asia/Shanghai \
  -e POSTGRES_USER="${POSTGRES_USER}" -e POSTGRES_PASSWORD="${POSTGRES_PASSWORD}" -e POSTGRES_DB="${POSTGRES_DB}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_ROLE_SCHEMA_VERSION=8 \
  -v jh-erp-pg18-data:/var/lib/postgresql \
  -v "$(pwd)/database:/jh-erp-db:ro" \
  --entrypoint /bin/sh postgres:18.7-alpine3.25 \
  /jh-erp-db/db-entrypoint.sh postgres -c timezone=UTC

# 等角色版本元数据达到 8 再继续（pg_isready 只表示可以连接）
ready=0
for _ in $(seq 1 150); do
  if docker exec jh-erp-db sh -c '
    actual="$(PGPASSWORD="$POSTGRES_PASSWORD" psql --no-psqlrc -XAtq -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
      -c "SELECT schema_version FROM jh_erp_meta.role_schema_metadata WHERE id = 1" 2>/dev/null)" &&
    [ "$actual" = "$ERP_ROLE_SCHEMA_VERSION" ]'; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || { docker logs --tail=100 jh-erp-db; exit 1; }
```

### 第 4 步：启动内部 provisioner（先于 app）

```bash
docker run -d --name jh-erp-provisioner --init --restart unless-stopped \
  --network jh_erp_internal --security-opt no-new-privileges:true \
  -e TZ=Asia/Shanghai -e NODE_ENV=production -e ERP_SERVICE_MODE=provisioner \
  -e POSTGRES_HOST=db -e POSTGRES_PORT=5432 -e POSTGRES_DB="${POSTGRES_DB}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e JWT_SECRET="${JWT_SECRET}" \
  -e PROVISIONER_MAX_CREATES_PER_HOUR="${PROVISIONER_MAX_CREATES_PER_HOUR:-20}" \
  jh-erp-app:latest

ready=0
for _ in $(seq 1 150); do
  if docker exec jh-erp-provisioner node -e "fetch('http://127.0.0.1:3001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || { docker logs --tail=100 jh-erp-provisioner; exit 1; }
```

### 第 5 步：启动应用（不含迁移账号口令）

```bash
docker run -d --name jh-erp-app --init --restart unless-stopped \
  --network jh_erp_internal --network-alias app --security-opt no-new-privileges:true \
  -p "${APP_BIND_ADDR:-0.0.0.0}:${APP_PORT:-3000}:3000" \
  -e TZ=Asia/Shanghai -e NODE_ENV=production \
  -e POSTGRES_HOST=db -e POSTGRES_PORT=5432 -e POSTGRES_DB="${POSTGRES_DB}" -e DATABASE_URL="${DATABASE_URL}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_SCHEMA_PROVISIONER_URL=http://jh-erp-provisioner:3001 \
  -e JWT_SECRET="${JWT_SECRET}" -e DATA_ENCRYPTION_KEY="${DATA_ENCRYPTION_KEY}" \
  -e BACKUP_ALERT_SECRET="${BACKUP_ALERT_SECRET}" \
  -e PG_CONNECTION_BUDGET="${PG_CONNECTION_BUDGET:-40}" -e PG_CONNECTION_WAIT_TIMEOUT_MS="${PG_CONNECTION_WAIT_TIMEOUT_MS:-15000}" \
  -e COOKIE_SECURE="${COOKIE_SECURE:-auto}" \
  -e HTTP_ACCESS_GUARD="${HTTP_ACCESS_GUARD:-on}" \
  -e UPLOAD_DIR=/app/uploads -e TENANT_BACKUP_DIR=/app/tenant-backups \
  -e IP2REGION_DB_DIR="${IP2REGION_DB_DIR:-/app/geoip}" \
  -e GEOLITE2_CITY_DB="${GEOLITE2_CITY_DB}" \
  -e TENANT_BACKUP_CHECK_INTERVAL_MS="${TENANT_BACKUP_CHECK_INTERVAL_MS}" \
  -v "$(pwd)/uploads:/app/uploads" \
  -v "$(pwd)/tenant-backups:/app/tenant-backups" \
  -v "$(pwd)/geoip:${IP2REGION_DB_DIR:-/app/geoip}:ro" \
  jh-erp-app:latest
```

### 第 6 步：启动每日定时加密备份容器

```bash
docker run -d --name jh-erp-backup --init --restart unless-stopped \
  --network jh_erp_internal --security-opt no-new-privileges:true \
  --cap-drop ALL --cap-add CHOWN --cap-add FOWNER --cap-add DAC_READ_SEARCH --cap-add SETUID --cap-add SETGID \
  -e TZ=Asia/Shanghai \
  -e BACKUP_UID="${BACKUP_UID:-1011}" -e BACKUP_GID="${BACKUP_GID:-1011}" \
  -e PGHOST=db -e PGPORT=5432 -e PGUSER="${POSTGRES_USER}" -e PGPASSWORD="${POSTGRES_PASSWORD}" -e PGDATABASE="${POSTGRES_DB}" \
  -e BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}" -e BACKUP_CRON="${BACKUP_CRON:-0 3 * * *}" \
  -e RCLONE_REMOTE="${RCLONE_REMOTE:-}" \
  -e BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY}" -e BACKUP_ALERT_SECRET="${BACKUP_ALERT_SECRET}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_ROLE_SCHEMA_VERSION=8 \
  -v "$(pwd)/backups:/backups" -v "$(pwd)/uploads:/uploads:ro" -v "$(pwd)/restore-uploads:/restore-uploads" \
  -v "$(pwd)/database:/jh-erp-db:ro" -v "$(pwd)/backup/rclone.conf:/config/rclone/rclone.conf:ro" \
  jh-erp-backup:latest
```

纯 Docker 下 Compose 的「重新部署」对应：修改 `.env` 后 `docker rm -f jh-erp-backup` 并重新执行该步的 `docker run`（数据库目录不动）。

---

---

## 八、常见问题

**容器起不来，日志提示变量缺失或占位值**：`.env` 里还有 `CHANGE_ME` / `REPLACE_WITH` 或必填项为空。按第二节生成后重新部署。`ERP_TENANT_LOGIN_SECRET` 必须正好 64 位 0–9/a–f，不能带引号或空格。

**app 日志「已绑定到另一把字段加密密钥」并拒绝启动**：`DATA_ENCRYPTION_KEY`（或留空时的 `JWT_SECRET`）与数据库已有数据不一致。恢复原来的值即可，不要删改数据库中的密钥绑定记录。

**从旧版本升级到 v2.2.79**：先在 `jh-erp-backup` 终端执行 `/scripts/backup.sh`，确认数据库和附件备份及其 `.mac` 校验文件已生成；然后停止 `jh-erp-app` 和 `jh-erp-provisioner`，用新版文件覆盖项目目录（保留 `.env`、`uploads/`、`backups/`、`tenant-backups/`、`geoip/`、`backup/rclone.conf`；旧的 `data/pg18` 目录不再被挂载，先从 v2.1.79 之前的部署升级时先按下条把里面搬进命名卷），再在项目页「重新部署」。**从 v2.1.55 及更早版本升级时，`.env` 必须新增一行 `ERP_TENANT_LOGIN_SECRET=<64 位十六进制>`**（按第二节生成）。确认 `.env` 有 `BACKUP_RETENTION_DAYS`、`BACKUP_CRON`、`RCLONE_REMOTE`。更多历史版本说明见 CHANGELOG.md。

**数据库改为命名卷（不再挂载 `./data/pg18` 目录）**：v2.1.79 起 `db` 服务挂载命名卷 `pg18_data`。已有部署要先停 db、建卷、把旧目录内容原样搬进卷，再重新部署：

```bash
cd /path/to/jh-erp                                   # 先在项目页停止项目，或 docker compose stop db
docker volume ls | grep pg18                         # 确认项目前缀，例如 jh-erp_pg18_data
sudo docker volume create <项目名>_pg18_data
sudo docker run --rm -v "$(pwd)/data/pg18":/from:ro -v <项目名>_pg18_data:/to \
  alpine sh -c 'cp -a /from/. /to/ && chown -R 70:70 /to'
docker compose up -d                                 # 或在项目页「重新部署」
```

卷内容必须保持属主 UID/GID 70，否则 db 日志会报权限错误。确认 db 健康、数据完整后再删除旧目录。

**白名单改错导致打不开超管页面**：在 `jh-erp-db` 终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "UPDATE platform_settings SET http_allowed_cidrs = NULL WHERE id = 1"` 恢复默认白名单（约 1 秒后生效）。

**局域网访问返回 403「请使用 HTTPS 访问」**：来源 IP 不在超管 HTTP 白名单中，把所在网段加入白名单；不要放行整个 Docker 私网 `172.16.0.0/12`。

**解除登录锁定**：同一账号 15 分钟内输错 5 次或同一 IP 输错 20 次锁 15 分钟，到期自动解除；急需时在 `jh-erp-db` 终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DELETE FROM login_attempts;"`。

**backup 容器显示 unhealthy**：计划备份到期 2 小时后仍未成功，查看 backup 日志里 `[Backup][ERROR]` 所在阶段修复（常见：远端不可达、磁盘满、配置有误），修复后 15 分钟内自动补跑。若日志提示「漏备监测状态缺失或损坏」且容器不断重启，删除 `backups/.jh-erp-backup-monitor` 后重新部署。

**上传提示 413**：反向代理的请求体上限太小，见第五节。

**登录地点显示「未定位」**：地点库可选（GeoCN / GeoLite2-City.mmdb / ip2region .xdb），推荐在超管后台「IP 归属地库」直接上传。也可以把 `GeoLite2-City.mmdb` 或 `ip2region_v4.xdb`、`ip2region_v6.xdb` 放进项目的 `geoip/` 目录后重启 app；此时需要给 UID/GID 1001 读取权限（有 SSH 时：`sudo chown 1001:1001 ./geoip ./geoip/*` 后 `sudo chmod 750 ./geoip`、`sudo chmod 640 ./geoip/*`），禁止 `chmod 777`。

**开发者：单元测试与 E2E**：`docker compose -f docker-compose.test.yml run --build --rm test`。真实 HTTP E2E（`scripts/e2e/`）只能连可丢弃的测试库；超管 E2E 要求被测 app 服务端设置 `TENANT_BACKUP_CHECK_INTERVAL_MS=30000`；多个套件复用同一测试账套时需清理 `device_sessions` 和登录锁定/限流记录。详见 AI-AGENT-HANDOFF.md。
