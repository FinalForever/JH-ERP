# 嘉恒进销存（JH-ERP）部署指南 v2.2.75

本指南只针对 **v2.2.75 全新安装**，以绿联 NAS（UGOS Pro）等 **Docker Compose 图形界面** 为主，全程不需要 SSH。历代版本的变更与旧版升级记录见 [CHANGELOG.md](CHANGELOG.md)，开发与架构细节见 [AI-AGENT-HANDOFF.md](AI-AGENT-HANDOFF.md)。

- 版本：服务端 / Windows 客户端 2.2.75；手机 App 2.2.75（服务端接受 2.1.38 及以上的 App）；数据库角色 schema 版本 8（Compose 已内置）。
- 组成：`app`（网页与 API，唯一对外端口）、`provisioner`（内部数据库结构服务，唯一持有迁移账号口令，无端口）、`db`（PostgreSQL 18，5432 不映射到宿主机）、`backup`（定时加密备份，非 root 运行）。

---

## 一、前置条件

1. NAS 或 Linux 主机（x86_64 / ARM64），已安装 Docker 与 Docker Compose v2（UGOS Pro 的 Docker 应用自带「项目」即 Compose）。
2. 至少 2 GB 可用内存、5 GB 磁盘；首次部署需要联网从 GHCR 拉取预构建镜像（`ghcr.io/finalforever/jh-erp` 与 `ghcr.io/finalforever/jh-erp-backup`，支持 x86_64 / ARM64）。若需要在本机从源码构建或拉取失败回退构建，会联网下载基础镜像和 npm 依赖（约 10–20 分钟）。
3. 一台能生成随机密钥的电脑（见第二节，Windows 用 PowerShell 或浏览器即可）。
4. 把源码包解压到 NAS 共享文件夹，例如 `/docker/jh-erp`（下称「项目目录」）。在项目目录中用文件管理器新建以下 **空文件夹**：
   `uploads`、`backups`、`restore-uploads`、`tenant-backups`、`geoip`
   数据库数据 **不放在宿主机目录里**：`db` 服务挂载 Docker **命名卷** `pg18_data`（实际卷名带 Compose 项目前缀，例如项目名 `jh-erp` 时是 `jh-erp_pg18_data`），首次部署时由 Docker 自动创建。所以 **不需要** 建 `data/pg18`，也 **不需要** 手动给数据库目录 `chown`——卷内目录由 PostgreSQL 官方镜像按 UID 70 初始化。查看/删除卷：Docker →「卷」列表，或在终端 `docker volume ls`。老部署若已有 `data/pg18` 目录里的数据，升级前请按第八节「数据库改为命名卷」一条迁移。
   只使用 GHCR 预构建镜像部署时，同样不能只复制一个孤立的 `docker-compose.yaml`：项目目录里必须保留同级的 `database/` 目录（初始化 SQL 与角色脚本）与 `.env`，详见第三节「更新与固定版本」。
5. 在 `backup` 文件夹里把 `rclone.conf.example` 复制一份，改名为 `rclone.conf`（不做云端异地备份也必须有这个文件，否则 Docker 会把它挂载成文件夹）。

> app 容器会把 `uploads` 和 `tenant-backups` 交给 UID/GID 1001；backup 容器的 `backups` 与 `restore-uploads` 默认交给 UID/GID 1011（可按后文改为 NAS 上已有用户/组的数字 ID），数据库目录由 PostgreSQL 官方镜像设置为 UID 70。宿主机/NAS 不需要创建名为 `backup` 的用户。**不要**对任何目录 `chmod 777`。若 NAS 禁止容器修改目录归属，请在权限设置中按当前 `.env` 的 `BACKUP_UID`/`BACKUP_GID` 授予备份目录读写权限，并给 `uploads` 读取权限。

---

## 二、准备 .env

在项目目录把 `.env.example` 复制为 `.env`（可在电脑上编辑好再上传），逐项替换占位值。**仍是 `CHANGE_ME` / `REPLACE_WITH` 占位值或留空的必填密钥会让对应服务拒绝启动或拒绝备份**，这是有意的保护。

### 1. 生成随机密钥

每个密钥都要单独生成一次，互不复用。「64 位十六进制」= 32 字节随机数。

| 方式 | 命令（一般密钥生成 64 位十六进制；代理密钥用 24 字节生成 48 位十六进制） |
| --- | --- |
| Windows PowerShell（推荐 NAS 用户） | `$b=New-Object byte[] 32;[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b);-join($b\|%{$_.ToString('x2')})` |
| 任意电脑的浏览器（离线，本机生成） | 按 F12 打开「控制台」，运行 `Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('')` |
| Mac / Linux 终端 | `openssl rand -hex 32` |
| 已安装 Python | `python -c "import secrets;print(secrets.token_hex(32))"` |

不要使用在线密码生成网站。代理密钥在超管设置页输入，不写入 `.env`；保存后数据库只保留 SHA-256 摘要，页面不再显示明文。其余 `.env` 值应离线备份（U 盘或密码管理器），并与备份文件分开保存。

### 2. 密钥与口令一览（全部密钥类变量）

| 变量 | 用途 / 使用容器 | 代码要求 | 能否事后更换、后果 |
| --- | --- | --- | --- |
| `POSTGRES_PASSWORD` | PostgreSQL 管理员（bootstrap）口令；db、backup | 必填；不得是占位值；不得与两个角色口令相同。建议 64 位十六进制 | **只在数据库首次初始化时生效**。之后只改 `.env` 不会改数据库里的口令，db 授权和备份都会认证失败。确需更换：先在 db 容器终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE \"$POSTGRES_USER\" PASSWORD '新口令'"`，再改 `.env` 并重新部署 |
| `ERP_RUNTIME_PASSWORD` | 运行账号口令（只能增删改查）；db、app、backup | 必填；≥32 字符；与另两个口令互不相同；非占位值 | 可以：改 `.env` 后重新部署整个项目，db 启动时自动按新值重设 |
| `ERP_MIGRATOR_PASSWORD` | 迁移账号口令（建表、建账套）；db、provisioner、backup，app **不持有** | 同上 | 同上 |
| `ERP_TENANT_LOGIN_SECRET` | 派生每个账套独立数据库登录口令；db、provisioner、app、backup 必须相同 | 必填；**正好 64 位十六进制** | 可以，不丢数据：用同一个新值重新部署整个项目，db 会按新值重设全部账套口令。只改部分容器会导致账套连接认证失败。丢失时生成新值并重新部署即可 |
| `JWT_SECRET` | 登录会话签名，也用于 app 与 provisioner 之间的内部认证；app、provisioner | 必填；≥32 字符；不得含 change/replace/example/secret/password/please 等占位词；不同字符 ≥8、单一字符 ≤40%、不能是短片段重复或长串顺序字符 | 可以：所有人（含超管、手机 App、Windows 客户端）需重新登录。**若 `DATA_ENCRYPTION_KEY` 留空则不能直接更换**（见下行） |
| `DATA_ENCRYPTION_KEY` | 敏感字段（电话、地址、2FA 密钥等）AES-256-GCM 加密，以及超管「账套全量备份」的加密；app | 可留空（此时由 `JWT_SECRET` 派生）；填写时 ≥32 字符。**强烈建议填写独立值** | **不能更换**。更换或丢失后已有密文无法解密，应用检测到密钥不符会拒绝启动；数据库备份和账套全量备份里也是密文，没有原密钥都无法读取。若一直留空且要更换 JWT：先把旧 `JWT_SECRET` 原值填进 `DATA_ENCRYPTION_KEY`，再换 JWT |
| `BACKUP_ENCRYPTION_KEY` | 整库定时备份的加密与 `.mac` 完整性校验；backup | 必填；非空且不是占位值（建议 64 位十六进制） | 可以：之后的新备份用新密钥；**旧备份仍需旧密钥才能恢复**，请把旧密钥与对应时间段的备份一起保存。丢失 = 该密钥加密的备份全部无法恢复 |
| `BACKUP_ALERT_SECRET` | backup 向 app 报告「备份失败」的签名密钥；app、backup 必须相同 | 必填；≥32 字符且非占位值才会发送告警 | 可以：重新部署整个项目，只影响告警 |
| HTTPS 反向代理共享密钥（请求头 `X-JH-Proxy-Secret`） | NAS 上的 HTTPS 反向代理与 app；**不是 `.env` 变量** | `openssl rand -hex 24` 生成 48 位十六进制值，在超管「平台运行与备份设置」中设置，并将同一明文写入代理配置 | 可轮换；平台只存 SHA-256 摘要，页面/API 不回显明文或摘要。轮换时同步更新代理配置 |
| `DATABASE_URL` | 可选的运行账号连接串（含口令）；app | 通常留空，由上面的变量自动拼出；填写时必须使用运行账号 | — |
| `backup/rclone.conf` | 云端异地备份的账号凭据（S3 / WebDAV），**不写在 .env** | 由 rclone 解析；WebDAV 密码用 `rclone obscure` 处理 | 修改后重启 backup 容器生效 |

HTTP 白名单默认 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`；代理共享密钥在首次启动并登录超管后，于「平台运行与备份设置」中设置、轮换或清除。

- **备份安全策略仅由 backup 容器读取 `.env`**：`BACKUP_RETENTION_DAYS=30`、`BACKUP_CRON='0 3 * * *'`、`RCLONE_REMOTE=`（留空表示仅本地）。保留天数须为 1–3650 的整数，Cron 必须可触发，远端目标须为已配置的 `remote-name:subdirectory`；任何一项非法时 backup 拒绝启动。app 与 provisioner 不接收这三项，数据库旧列会在升级时自动删除，不能再由数据库设置覆盖。
- **修改以上三项后需重建 backup 容器**：Compose 项目执行「重新部署」；纯 Docker 删除旧 backup 容器并按第七节重新运行 `docker run`。普通超管页面只保留低磁盘阈值（默认 85%）、HTTP 来源 CIDR、PDF 导出限制与孤儿上传清理设置；这些值保存在数据库并动态生效。
- 远端账号凭据只放在 `backup/rclone.conf`；远端过期清理仅删除目标目录顶层、名称符合 JH-ERP 备份格式的文件。WebDAV 密码需先用 `rclone obscure` 处理。
- `PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` **仍保留在 `.env`**。v2.1.59 已移除 `TRUST_PROXY_HEADERS`；旧 `.env` 若有该项请删除，未通过共享密钥认证的 `X-Forwarded-For` 不会被信任。
- **低磁盘告警默认值**：85%；PDF 请求体 5 MiB、并发 2、排队 8、等待 20 秒、渲染 40 秒、净化 5 秒；孤儿上传清理开启、最短年龄 72 小时、回收站 30 天、检查间隔 6 小时。

- `APP_PORT`（默认 3000）：局域网访问端口，**不要在路由器上转发到公网**。`APP_BIND_ADDR` 默认 `0.0.0.0`（局域网可直连）；只经本机反向代理访问时改为 `127.0.0.1`。
- `POSTGRES_USER`、`ERP_RUNTIME_USER`、`ERP_MIGRATOR_USER`：三个用户名必须互不相同，部署后不要再改。

---

## 三、绿联 NAS Compose 图形界面部署

1. 打开 Docker →「项目」→「创建」，项目路径选择项目目录（其中的 `docker-compose.yaml` 会被自动读取，`.env` 放在同一目录）。
2. 点「部署 / 构建并启动」。首次会优先从 GHCR 拉取预构建镜像（按 `.env` 的 `JH_ERP_IMAGE_TAG`，默认 `latest`），通常几分钟即可；拉取不到时会自动退回在本机从源码构建，耐心等待。
3. 在「容器」列表确认：`jh-erp-db`、`jh-erp-provisioner`、`jh-erp-app` 依次变为 **健康**，`jh-erp-backup` 为运行中。启动顺序是 db 健康 → provisioner 同步表结构后健康 → app 启动；首次约 3–5 分钟。
4. 浏览器访问 `http://NAS局域网IP:3000`，进入下一节初始化。

看日志：Docker →「容器」→ 选中容器 →「日志」。常见启动失败原因见第八节。

> 以后修改 `.env` 或更新源码：在项目页点「重新构建 / 重新部署」即可，数据目录不受影响。
>
> `app`、`provisioner`、`backup` 在 `docker-compose.yaml` 中同时写了 `image:` 与 `build:`：Compose 先拉取 GHCR 镜像，拉取不到才按 `build:` 在本机从源码构建。要固定版本可在 `.env` 设 `JH_ERP_IMAGE_TAG=v2.2.75`（默认 `latest` 跟随 main 最新构建）；强制本机构建用 `docker compose build` 或 `docker compose up -d --build`。

### 更新与固定版本（GHCR 预构建镜像）

- **YAML 不用自己重写**：直接同步仓库里的 `docker-compose.yaml`，已有部署的 `.env` 保持原样。以后更新到最新构建，在部署目录（终端 / SSH）执行：
  ```bash
  docker compose pull && docker compose up -d
  ```
- **锁死指定版本（不跟随 `main` 自动追新）**：在 `.env` 里设置 `JH_ERP_IMAGE_TAG`——填某次提交的构建 `JH_ERP_IMAGE_TAG=sha-29366b4`（`sha-` 加 7 位提交号），或填发行版标签 `JH_ERP_IMAGE_TAG=v2.2.75`（需该标签的镜像已由仓库的镜像工作流推送）。改完同样执行 `docker compose pull && docker compose up -d`，`docker-compose.yaml` 不用动。
- **新机器 / NAS 部署前提**：不能只复制一个孤立的 `docker-compose.yaml`，必须保留与它同级的 `database/` 目录（初始化 SQL 与角色脚本，`db`、`backup` 容器启动时只读挂载它）以及 `.env`（Compose 解析变量与各服务启动都依赖它），并按第一节第 4、5 条准备挂载目录和 `backup/rclone.conf`。如果部署目录里已有完整仓库代码，直接 `docker compose pull && docker compose up -d` 会优先拉取 GHCR 镜像，不会触发本地重新编译；只有镜像拉取失败或显式加 `--build` 时才从源码构建。

---

## 四、首次初始化（超级管理员必须在内网先完成）

1. **只在可信局域网 / 组网里** 打开登录页，切换到「超级管理台」，按引导创建平台超级管理员：设置强密码（至少 10 位）并绑定 2FA。首位超管创建后，这个一次性引导永久关闭。
2. **在超管创建完成之前，不要开放公网访问**（不要配置第五节的反向代理），否则任何人都可能先于你完成初始化。
3. 在超管后台「主账号与注册管理」中创建业务主账号（账套），再用该账号登录，在「账号与安全」里添加员工。员工默认没有任何权限，需要先建角色并分配。
4. 项目不预置任何默认账号或密码，`.env` 里也不存放业务账号。

忘记超管密码：在 `jh-erp-provisioner` 容器终端执行 `node prisma/reset-superadmin.mjs`，按提示操作。

---

## 五、公网访问：HTTPS 反向代理与共享密钥

规则：应用端口只给局域网 / 组网用；公网一律走 HTTPS，证书放在 NAS 上，由 NAS 上的反向代理解密后转发给应用，并附带共享密钥请求头 `X-JH-Proxy-Secret`。应用只把带正确密钥的请求视为 HTTPS，并给登录 Cookie 加 `Secure`。未设置共享密钥时，代理请求会按普通明文 HTTP 守卫处理，公网来源通常会被拒绝。

1. 先完成超管初始化并通过局域网访问超管后台「平台运行与备份设置」。用 `openssl rand -hex 24` 生成 48 位十六进制共享密钥，输入「HTTPS 反向代理共享密钥」并保存。应用只存 SHA-256 摘要，界面和 API 不会回显密钥；请在保存前将明文安全地放入代理配置。
2. 在反向代理里转发到 `http://127.0.0.1:3000`（或 NAS 局域网 IP），并设置：
   - 请求头 `X-JH-Proxy-Secret: <平台设置中的共享密钥>`（代理会覆盖客户端自带的同名头，外部无法伪造）；
   - `X-Forwarded-For` 设置或追加为客户端地址；
   - **保持原始 `Host` 头**（不要改写 Host，否则所有保存操作会被 CSRF 同源校验拦截）；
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

   frpc 的 `https2http` 插件同理：`requestHeaders.set.x-jh-proxy-secret = "平台设置中的共享密钥"`，不要设置 `hostHeaderRewrite`。完整的 frp + VPS 透传示例见 CHANGELOG.md 中 v2.1.57 INSTALL 原文第六节。
4. 自检：公网 `https://你的域名` 能登录，浏览器里 `erp_session` Cookie 带 `Secure`；从外网直接访问 `http://公网IP:3000` 应无法连接或返回 403。

轮换密钥时需将反向代理配置与超管设置更新为同一值；平台设置保存后约 1 秒内生效。切换期间如两边值不一致，代理访问会被拒绝，请保留局域网管理入口。也可在此页勾选“清除已保存的代理共享密钥”；清除后代理请求按未认证明文 HTTP 处理，公网来源通常会被拒绝。

不推荐在 VPS 上解密后再明文转发到 NAS：那样 VPS 能看到全部业务数据。

---

## 六、备份与恢复

### 1. 自动备份

- `backup` 容器按 `.env` 中的 `BACKUP_CRON`（默认每天 03:00）生成加密备份到 `./backups`：数据库 `jh_erp_<时间>.sql.gz.enc`、附件 `jh_erp_<时间>.uploads.tar.gz.enc`，各带一个 `.mac` 校验文件；`BACKUP_RETENTION_DAYS` 默认 30 天。环境策略在容器启动时严格校验；修改后需重建 backup 容器。
- 立即备份一次：`jh-erp-backup` 容器终端执行 `/scripts/backup.sh`。
- 云端异地备份：编辑 `backup/rclone.conf` 配置远端凭据，再在 `.env` 设置 `RCLONE_REMOTE=s3backup:my-bucket/erp`。**该目录只给 JH-ERP 备份专用**，不要与其他数据共用、也不要指向存储桶或网盘根目录（清理只删目标目录顶层、名称符合 JH-ERP 备份格式的过期文件）。WebDAV 密码用 `rclone obscure` 处理；账号、密钥和密码绝不写入 `.env` 或网页设置。重建 backup 容器使目标生效。
- 备份失败会通过超管「通知中心」已启用的渠道告警（需要 `BACKUP_ALERT_SECRET` 两边一致）。
- 附件归档和计数会排除 `.image-cache/`、`.upload-auth/` 与 `*.xlsx.meta.json`；应用私有授权元数据不会进入附件包，也不会因 backup UID 无权读取而令整次备份失败。
- backup 在本地备份卷保存成功/到期状态和 Cron 指纹；兼容旧五字段状态。更改 `BACKUP_CRON` 并重建容器后会据新表达式更新未来期限；已经逾期的任务保留补跑期限。超期两小时仍未成功会写入简体中文告警并令容器 healthcheck 失败，不依赖应用可写的备份策略字段。
- 远端连续同步失败在同一到期周期只发送一次通知；备份成功后结束该故障周期，后续新故障可再次告警。
- 取回备份：备份文件权限为 600，请用 NAS 文件管理器以管理员身份复制，或在 SSH 中 `sudo cp ./backups/<文件> ./backups/<文件>.mac <安全目录>/`；**不要**为方便下载而 `chmod 777`。恢复必须同时有 `.enc`、对应 `.mac` 和当时的 `BACKUP_ENCRYPTION_KEY`。
- backup 容器启动时由 root 在降权前，将授权与恢复所需的三份角色 SQL 复制到 `/run/jh-erp-db` 私有目录，再交给配置的 UID/GID；旧源码 ZIP 解压后 SQL 文件即使为 `0600` 也可供备份和恢复使用。新源码 ZIP 普通文件为 `0644`、可执行文件及目录为 `0755`。
- 超管后台另有按账套的「账套备份与恢复」（存放在 `./tenant-backups`，用 `DATA_ENCRYPTION_KEY` 派生的密钥加密），与整库备份是两套机制，建议把 `./tenant-backups` 也纳入 NAS 备份。

#### NAS 文件权限：backup UID/GID

`.env.example` 默认设置 `BACKUP_UID=1011`、`BACKUP_GID=1011`。这是 backup 容器写入宿主机文件时使用的数字 UID/GID；容器启动时会同步容器内 `backup` 账号的 passwd/group 记录、HOME 和私有 rclone 配置，再降权运行。NAS 上不需要创建同名用户，也不要在 Compose 中给 backup 服务加 `user:`。

如果 NAS 没有 UID 1011，或不能创建这个身份，可在 `.env` 把两项改为 NAS 上**已有用户**的数字 UID 与其所属组 GID，例如通过 NAS/主机终端的 `id -u <用户名>` 和 `id -g <用户名>` 查询后填写；例如 `BACKUP_UID=1000`、`BACKUP_GID=1000`；GID 可以是 NAS 常见的用户组号（如 `100`），但不能是 100 以下的系统组号。一般情况下保留默认 1011 即可（容器启动时会自动把 `backups`、`restore-uploads` 交给它）。该设置只影响 backup 容器，不改变 app 的 UID/GID 1001。保存后在项目页重新部署以重建 backup 容器。若 NAS 禁止容器 `chown`，还须在 NAS 文件权限/ACL 中给所选 UID/GID 对 `backups`、`restore-uploads` 读写权限、对 `uploads` 读取权限；容器启动会检查备份和恢复目录是否可写，权限不足时会在日志中报错并停止。不要用 `chmod 777` 代替权限配置。

### 2. 整库恢复（替换主库）

恢复脚本只恢复到 **空数据库**，不会覆盖或合并现有数据。

1. 在项目页停止 `jh-erp-app` 和 `jh-erp-provisioner`。
2. 停止 `jh-erp-db`，删除数据库数据卷：Docker →「卷」里删掉 `<项目名>_pg18_data`（有 SSH 时 `docker volume rm <项目名>_pg18_data`）；想留着旧数据以便回滚，先把卷内容导出到项目目录：
   ```bash
   docker run --rm -v <项目名>_pg18_data:/from:ro -v "$(pwd)/data/pg18.old":/to alpine sh -c 'cp -a /from/. /to/'
   ```
   再启动 `jh-erp-db` 时 Docker 会建一个空卷并从零初始化。
3. 启动 `jh-erp-db`（等待健康）和 `jh-erp-backup`。
4. 在 `jh-erp-backup` 容器终端执行：`/scripts/restore.sh /backups/jh_erp_<时间>.sql.gz.enc`。脚本会先校验 `.mac`、预检附件包，再恢复数据库并自动重做数据库授权；附件解到 `./restore-uploads`。
5. 停止 `jh-erp-backup`；在文件管理器把 `uploads` 改名为 `uploads.old`，把 `restore-uploads` 改名为 `uploads`，再新建空的 `restore-uploads`。
6. 在项目页「重新部署」整个项目，确认四个容器正常、数据无误后，再删除 `.old` 目录。

### 3. 恢复演练（恢复到同一数据库服务的另一个库）

在 `jh-erp-db` 终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE DATABASE jh_erp_restore"`，再在 `jh-erp-backup` 终端执行 `PGDATABASE=jh_erp_restore /scripts/restore.sh <备份文件>`。在线库不受影响。

演练结束删除该库：`psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP DATABASE jh_erp_restore"`。

> **清理演练库留下的账套登录角色**：数据库角色是整个 PostgreSQL 服务共享的，恢复演练会为演练库创建一组独立的账套登录角色。删除演练库后，这些角色会在下次 provisioner 启动时自动禁用登录；想立即禁用，在 `jh-erp-provisioner` 终端执行 `node scripts/archive-maint.mjs orphan-roles`。它只处理「所属数据库已不存在」的角色，不会影响在线库。若还想彻底删除这些已禁用的角色，在 `jh-erp-db` 终端执行：
>
> ```sh
> psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT format('DROP ROLE %I;', r.rolname) FROM pg_roles r JOIN pg_shdescription d ON d.objoid = r.oid AND d.classoid = 'pg_authid'::regclass WHERE r.rolname LIKE 'jh\_tr\_%' AND d.description LIKE 'JH-ERP managed tenant role v8:%' AND NOT r.rolcanlogin AND NOT EXISTS (SELECT 1 FROM pg_database db WHERE db.datname = substr(d.description, 31))" > /tmp/drop-orphan-roles.sql
> cat /tmp/drop-orphan-roles.sql   # 先核对：只应列出演练库的角色
> psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /tmp/drop-orphan-roles.sql
> ```

### 4. 删除的账套（归档）

超管删除账套后，数据不会被物理删除，而是归档为 `jh_d_<原名>_<时间戳>` 且立即无法登录。维护命令在 `jh-erp-provisioner` 容器终端执行：

- `node scripts/archive-maint.mjs list`：查看归档；
- `node scripts/archive-maint.mjs restore <归档名>`：恢复为原账套，然后依次重启 provisioner 和 app；
- `node scripts/archive-maint.mjs purge <归档名> --confirm <归档名>`：永久删除（不可恢复）。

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
  --entrypoint /bin/sh postgres:18.7-alpine3.24 \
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

## 八、常见问题

**容器起不来，日志提示变量缺失或占位值**：`.env` 里还有 `CHANGE_ME` / `REPLACE_WITH` 或必填项为空。Compose 会直接报 `required variable ... is missing a value`；db 日志 `仍是 .env.example 中的占位值`；app 日志 `[ERP][FATAL] JWT_SECRET ...`。按第二节生成后重新部署。

**`ERP_TENANT_LOGIN_SECRET 必须是 64 位十六进制`**：值必须正好 64 个 0–9/a–f 字符，不能带引号或空格。

**app 日志「已绑定到另一把字段加密密钥」并拒绝启动**：`DATA_ENCRYPTION_KEY`（或留空时的 `JWT_SECRET`）与数据库里已有数据不一致。恢复原来的值即可，数据不会被改写；不要删除或改写数据库中的密钥绑定记录。

**从旧版本升级到 v2.2.75**（Compose 图形界面）：先在 `jh-erp-backup` 终端执行 `/scripts/backup.sh`，确认数据库和附件备份及其 `.mac` 校验文件已生成；然后停止 `jh-erp-app` 和 `jh-erp-provisioner`，再用新版文件覆盖项目目录（保留 `.env`、`uploads/`、`backups/`、`tenant-backups/`、`geoip/`、`backup/rclone.conf`；旧的 `data/pg18` 目录 **不再被挂载**，升级前必须先按下一条把里面搬进命名卷）。**从 v2.1.55 及更早版本升级时，`.env` 必须新增一行 `ERP_TENANT_LOGIN_SECRET=<64 位十六进制>`**（按第二节任一方式生成，在文件管理器里编辑 `.env` 加入即可，长期离线保存；丢失或更换的后果见第二节表格），否则 Compose 会拒绝部署。确认 `.env` 有 `BACKUP_RETENTION_DAYS`、`BACKUP_CRON`、`RCLONE_REMOTE`（可采用模板默认值）；`BACKUP_UID`/`BACKUP_GID` 若不存在会使用 `1011:1011`，NAS 无法使用该身份时按本节说明填写已有用户/组的数字 ID。然后在项目页「重新构建 / 重新部署」；若从 v2.1.72 或更早版本直接升级，provisioner 会应用此前版本的备份策略列迁移并同步 schema，backup 容器会校验策略、兼容旧监控状态并保存 Cron 指纹。等待 db、provisioner、app 均显示健康、backup 容器运行中，并查看日志。若旧 `.env` 仍有其他占位值，也要一并替换。v2.2.62（含 v2.2.60–v2.2.61）升级 Next.js 至 16.5.3 并新增销售单/商品/客户三处 Excel 导入异步模式（`?async=1` + `GET /api/import-jobs/[jobId]` 进度轮询），不改变数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项；v2.2.61（含 v2.2.35–v2.2.59）不改变数据库角色 schema 版本（仍为 `8`）或 `.env` 必填项：`sales_orders` 新增向后兼容列 `ledger_applied BOOLEAN NOT NULL DEFAULT true`，`fund_flows` / `purchase_returns` / `purchase_return_items` 新增查询索引（部署时 `jh-erp-provisioner` 自动同步，旧单据默认视为已入账，无需手工迁移），无依赖升级；从 v2.2.04 及之后版本升级无需额外配置或迁移。v2.2.38 在 v2.2.37 基础上收口全仓 184 项审查清单核实的 P1/P2/P3 缺陷（平台超管高危操作二次验证、退货/报价改单与详情权限、商品导入库存盘点权限、业务员归属校验、SMTP 清空主机同步清密码、角色管理员边界、收付款冲突复核、进货单付款账户、对账/盘点/角色/打印等前端修正），并修复 v2.2.37 导出文件 0600 导致附件备份失败的问题。v2.2.37 补齐 TOTP 95 秒防重放、SMTP 换主机禁沿用旧密码、Excel 导出 7 天与 0600 落盘；v2.2.36 修复资金汇总/采购退货权限/收付款与进货销售表单等 11 项；v2.2.35 修复导入未入账单回滚等 10 项核心缺陷。详见 CHANGELOG。v2.2.32 说明：本版完成第 64 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由分区为 0 缺陷），收口其余 4 分区全部 7 项缺陷（2 高危 + 4 中危 + 1 低危），详见 CHANGELOG v2.2.32。v2.2.31 说明：本版完成第 61 轮全仓 5 分区逐文件逐行复审（后端 API、移动端与原生 2 大分区均为 0 缺陷），收口其余 3 分区全部 8 项缺陷（1 严重 + 1 高危 + 6 中危），详见 CHANGELOG v2.2.31。v2.2.30 说明：本版完成第 58 轮全仓 5 分区逐文件逐行复审（移动端与原生、桌面端/测试/CI/文档 2 大分区均为 0 缺陷），收口其余 3 分区全部 7 项缺陷（1 高危 + 4 中危 + 2 低危），详见 CHANGELOG v2.2.30。v2.2.29 说明：本版完成第 55 轮全仓 5 分区逐文件逐行复审（三大分区 0 缺陷），收口其余 2 分区全部 3 项中危缺陷，详见 CHANGELOG v2.2.29。v2.2.28 说明：本版完成第 53 轮全仓 5 分区逐文件逐行复审（三大分区 0 缺陷），收口其余 2 分区全部 5 项缺陷（4 中危 + 1 低危），详见 CHANGELOG v2.2.28。v2.2.27 说明：本版完成第 51 轮全仓 5 分区逐文件逐行复审（三大分区 0 缺陷），收口其余 2 分区全部 3 项缺陷（1 中危 + 2 低危），详见 CHANGELOG v2.2.27。v2.2.26 说明：本版完成第 48 轮全仓 5 分区逐文件逐行复审（三大分区 0 缺陷），收口其余 2 分区全部 4 项缺陷（1 高危 + 2 中危 + 1 低危），详见 CHANGELOG v2.2.26。v2.2.25 说明：本版完成第 45 轮全仓 5 分区逐文件逐行复审（三大分区 0 缺陷），收口其余 2 分区全部 4 项缺陷（2 中危 + 2 低危），详见 CHANGELOG v2.2.25。v2.2.24 说明：本版完成第 42 轮全仓 5 分区逐文件逐行复审（后端 API 分区 0 缺陷），收口其余 4 分区全部 16 项缺陷（3 中危 + 13 低危），详见 CHANGELOG v2.2.24。v2.2.23 说明：本版完成第 40 轮全仓 5 分区逐文件逐行复审（四大分区 0 缺陷），收口 Web 前端最后 4 项细节缺陷（1 中危 + 3 低危），详见 CHANGELOG v2.2.23。v2.2.22 说明：本版完成第 38 轮全仓 5 分区逐文件逐行复审（核心库与基础架构 0 缺陷），收口全部 7 项剩余缺陷（5 中危 + 2 低危）并恢复发布包标准 DEFLATE 压缩，详见 CHANGELOG v2.2.22。v2.2.21 说明：本版完成第 36 轮全仓 5 分区逐文件逐行复审，收口全部 13 项新发现缺陷（1 高危 + 6 中危 + 6 低危）并补齐 8 个管理/设置子面板的 `seqRef + AbortController` 取消守卫，详见 CHANGELOG v2.2.21。v2.2.20 说明：本版完成第 34 轮全仓 5 分区逐文件逐行复审（核心库与基础架构 0 缺陷），收口 15 项缺陷/回归（含 3 处同步 CI 断言），详见 CHANGELOG v2.2.20。v2.2.19 说明：本版完成全仓 5 分区逐文件逐行复审（第 32 轮），收口 24 项剩余缺陷（0 高危 + 15 中危 + 9 低危），详见 CHANGELOG v2.2.19。v2.2.18 不改变数据库角色 schema 版本（仍为 `8`）或 `.env` 必填项：本版完成全仓 5 分区逐文件逐行深度复审（核心库/脚本/Docker 与桌面端/CI/单测/文档均为 0 缺陷），收口 12 项剩余缺陷（0 高危 + 7 中危 + 5 低危）：`PATCH /api/products/[id]` 补齐规格 `initialStock` 负库存校验、统一 `hasMultiSpec === true` 条件防止未落库规格覆盖主商品成本，并捕获并发删除 `P2025` 返回 404；多规格 Excel 导入保留 `rawCost` 支持将成本清零；商品创建与导入的 `INIT` 库存流水 `unitCost` 统一按 `sensitive.costPrice` 权限门控；打印模板导入重名消歧先截断基础名再拼后缀；盘点零差异拒单前不再消耗 `PDD` 序列号；销售/收付款/客户核销接口补齐数组与文本上限；Web 进货/销售编辑器与详情补齐多规格税码、条码与辅单位条码联动；移动端经营分析页其他收支与进货统计失败时显式展示错误提示与重试。逐条说明见 CHANGELOG v2.2.18；v2.2.17 收口 11 项剩余缺陷（移动端与原生连续两轮 0 缺陷），收口 11 项剩余缺陷（0 高危 + 8 中危 + 3 低危）：收紧销售开单/改单与 `calculateOrderLineTotals` 的小数位校验并阻断换算后基础数量为 0；采购退货与销售导入阻断换算后出/入库数量为 0 及超两位小数折扣；修复 `backup/cron-matcher.sh` 逗号列表早退与尾逗号漏校验；客户对账单弹窗打印改用计算样式序列化 + 隔离 iframe（移动端走 AirPrint）避免多页被 `position:fixed` 截断；进货单打印透传 `variantId` 保留多规格税码与图片；商品修改接口补齐文本长度上限与 200 规格上限；销售/进货详情与编辑器补齐多规格税码与规格缩略图；打印模板编辑器 `/api/settings` 同步补 `AbortController` 与 `r.ok` 守卫；同步更新 2 处历史进货单测正则。逐条说明见 CHANGELOG v2.2.17；v2.2.16 收口 12 项剩余缺陷（2 高危 + 4 中危 + 6 低危）：修复两份 Windows `.bat` 批处理在 `if (...)` 块内未转义右括号导致的语法中止；收紧进货开单/改单的数量、单价、换算率小数位校验并阻断四舍五入为 0 的入库与金额错配；商品搜索缓存纳入商品与规格税收编码；修复收付款单与对账单桌面浏览器打印丢失 Tailwind 排版与印章样式；采购退货缺 `finance.pay` 权限统一返回 403；超管名称修改补齐 32 字符上限防 JWT Cookie 超限；商品相关度排序修复 `Infinity - Infinity` 产生 `NaN`；IP 归属地库查询失败同步关闭并释放句柄；桌面端 5 处保存弹窗补 `!mainWindow || mainWindow.isDestroyed()` 守卫；修正文档中 `SuperAdminWorkspace.tsx` 路径。逐条说明见 CHANGELOG v2.2.16；v2.2.15 收口 17 项剩余缺陷（2 高危 + 7 中危 + 8 低危），涵盖全局确认弹窗焦点在取消/关闭按钮按回车误触发确认、移动端桥接退出登录与在途请求/图片 blob 撤销竞态、Excel 并发导出同秒文件名覆盖与元数据错配、客户极小金额收款四舍五入为 0 写入空流水、`prisma.ts` 加密 `count` 带 `skip/take` 误入分批、`POST /api/export/pdf` 补齐 `finance.collect`/`finance.pay`/`purchases.create` 权限、纯 Docker 命令补 `--network-alias app` 以打通备份告警回调、设备撤销并发原子校验、分块聚合纯 `_count: true` 短路、移动端开单样式原生回水写入代次守卫及 5 处文档口径同步，逐条说明见 CHANGELOG v2.2.15；v2.2.14 收口 7 项核心底层与客户端缺陷（AES-256-GCM IV/认证标签长度校验、密文 `OR`/`NOT` 中 `{ field: null }` 列遗漏、分块聚合 `_min`/`_max` 保留 `Date`/`string` 且严格过滤 `enabled === true`、`count`/`aggregate` 非分批路径负数 `take` 与前向过滤游标补偿、`prisma/seed.ts` 统一 72 字节 UTF-8 bcrypt 限制、桌面端主窗口 `closed` 清引用与 `isDestroyed()` 守卫、移动端说明文档与 `ios.yml` 触发/Release 口径对齐），逐条说明见 CHANGELOG v2.2.14；v2.2.13 收口 97 项全仓审查代码与工程缺陷（前四轮 36 项 + 已删除账套备份锁修复 1 项 + 第五至九轮 60 项）并同步 26 处回归单测断言与文档口径，逐条说明见 CHANGELOG v2.2.13；v2.2.12 说明见 CHANGELOG v2.2.12：Web 销售单列表的 `sales.view` 门控收窄到筛选行与高级查询面板，只有开单 / 导入权限的账号重新看得到「新增」「导入销售单」（v2.2.11 回归）；销售单 Excel 导入的「低于进货价」闸门在持锁后按最新档案价（多规格取规格价、单规格取商品价）重跑一遍，堵住「预加载到落库之间被调价」的竞态；搜索索引的后台全量校正不再拿旧快照盖掉排定后新起的前台刷新，`ensureFresh` 对无效刷新先补刷一次、补不上再回退脱离副本，不再把旧 / 空索引当最新结果；进货单、采购退货、收付款单与资金视图补 `purchases.view` / `finance.view` 门控（无权限不再白发 403 请求、对账与资金流水入口与查询筛选区按权限显隐，新增入口与空态引导保留）；客户名称排行缓存的版本键补上索引代次；客户 Excel 导入全部批次失败时回 400（旧代码回 207，前端把「一家都没写进去」当部分成功）。

**数据库改为命名卷（不再挂载 `./data/pg18` 目录）**：v2.1.79 起 `db` 服务挂载命名卷 `pg18_data`，宿主机上的 `./data/pg18` 不再被读取。直接拿新 `docker-compose.yaml` 重新部署会得到一个 **空库**（旧数据仍在磁盘上，没有丢失，但应用看不到）。已有部署要先停 db、建卷、把旧目录内容原样搬进卷，再重新部署：

```bash
cd /path/to/jh-erp                                   # 先在项目页停止项目，或 docker compose stop db
docker volume ls | grep pg18                         # 确认项目前缀，例如 jh-erp_pg18_data
sudo docker volume create <项目名>_pg18_data
sudo docker run --rm -v "$(pwd)/data/pg18":/from:ro -v <项目名>_pg18_data:/to \
  alpine sh -c 'cp -a /from/. /to/ && chown -R 70:70 /to'
docker compose up -d                                 # 或在项目页「重新部署」
```

卷内容必须保持属主 UID/GID `70`（PostgreSQL 18 Alpine 镜像内的 `postgres`），否则 db 日志会报权限错误。启动后确认 db 健康、登录后数据完整，再删除旧目录。不想迁移也可以走上面的整库恢复：让 db 以空卷启动，再用 `backup` 容器把备份恢复进去。

**某些打印模板不见了**：provisioner 启动时会把旧格式模板转换为新格式；极少数无法自动转换的模板会在列表中隐藏（模板管理页顶部提示数量，provisioner 日志列出模板 ID），请重新创建对应模板。

**登录时偶尔提示「服务繁忙，请稍后再试」（503）**：大量并发输错密码时的保护，稍等几秒重试即可。

**白名单改错导致打不开超管页面**：在 `jh-erp-db` 终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "UPDATE platform_settings SET http_allowed_cidrs = NULL WHERE id = 1"` 恢复默认白名单（约 1 秒后生效）。

**backup 容器显示 unhealthy / 日志出现 `[Backup][ALERT]`**：计划备份到期 2 小时后仍未成功。查看 backup 日志里 `[Backup][ERROR]` 所在阶段并修复（常见：远端不可达、磁盘满、`.env` 备份策略或 rclone 配置有误）；修复后 15 分钟内自动补跑，成功后恢复 healthy。若日志提示「漏备监测状态缺失或损坏」且容器不断重启，在 NAS 文件管理器删除 `backups/.jh-erp-backup-monitor` 后重新部署即可（下次到期时间会按 `BACKUP_CRON` 重新计算）。

**局域网访问返回 403「请使用 HTTPS 访问」**：来源 IP 不在超管「平台运行与备份设置」的 HTTP 白名单中。app 日志 `[ERP][ACCESS] 拒绝明文 http 访问：来源 x.x.x.x` 会显示地址，确认是自己的设备后把所在网段加入白名单。不要为消除 403 放行整个 Docker 私网 `172.16.0.0/12`。

**上传提示 413**：反向代理的请求体上限太小，见第五节。上传提示目录不可写：给 `uploads` / `tenant-backups` 授予 UID 1001 读写权限。

**登录地点显示「未定位」**：地点库是可选项。推荐用超管后台「IP 归属地库」直接上传或下载（GeoCN / GeoLite2-City.mmdb / ip2region .xdb）。也可以把 `GeoLite2-City.mmdb` 或 `ip2region_v4.xdb`、`ip2region_v6.xdb` 放进项目的 `geoip/` 目录后重启 app；此时需要给 UID/GID 1001 读取权限（有 SSH 时：`sudo chown 1001:1001 ./geoip ./geoip/*` 后 `sudo chmod 750 ./geoip`、`sudo chmod 640 ./geoip/*`），禁止 `chmod 777`。

**解除登录锁定**：账号 15 分钟内输错 5 次锁 15 分钟，同一 IP 输错 20 次锁 15 分钟，到期自动解除。急需时在 `jh-erp-db` 终端执行 `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DELETE FROM login_attempts;"`。

**PDF 导出慢或 429**：同时渲染默认 2 个、排队 8 个；请求体上限、并发和队列时限都可在超管「平台运行与备份设置」中调整。不要为启用 Chromium 沙箱给 app 加 `SYS_ADMIN` 或关闭 seccomp。

**开发者：单元测试与 E2E**：`docker compose -f docker-compose.test.yml run --build --rm test`。真实 HTTP E2E（`scripts/e2e/`）只能连可丢弃的测试库；超管 E2E 要求被测 app 服务端设置 `TENANT_BACKUP_CHECK_INTERVAL_MS=30000`；多个套件复用同一测试账套时需清理 `device_sessions` 和登录锁定/限流记录。详见 AI-AGENT-HANDOFF.md。
