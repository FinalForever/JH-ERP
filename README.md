# 嘉恒进销存（JH-ERP）· 批发与赊销挂账 Web/PWA + iOS / Android 自托管系统
专为批发货品与赊销挂账业务优化的自托管中文进销存系统，界面风格与操作逻辑深度对标主流桌面端进销存，纯净无商城、无云店、无门店收银、无应用中心、无 AI 功能，无重型 ERP 审批流与 BOM。

## 快速使用说明
面向老板与员工的 5 步日常使用（服务器部署见下方 Docker 一键部署与 [INSTALL.md](INSTALL.md)，部署完成后按以下步骤上手）：

1. **初次初始化与员工账号**：在可信内网打开登录页，**连续点击登录页上「主账号」三个字 15 次（两次点击间隔不超过 2.5 秒）**，即可切换进入超级管理员初始化 / 登录界面（也可以直接访问 `/login?mode=superadmin`）；完成一次性初始化并创建平台主账号后，用老板（管理员）账号登录，在「设置 → 基础设置」创建员工账号并分配角色（员工看不到进货价、成本价与毛利），并建议立即开启管理员 2FA 双重验证。
2. **建商品与客户/供应商**：进入「商品管理」录入商品名称、规格、单位、条码、销售价与进货价（系统会自动生成拼音首字母，方便搜索）；在「客户管理」「供应商管理」录入往来单位，支持初始欠款与联系方式。
3. **进货 / 销售开单与打印**：采购到货在「进货」开单入库；销售在「销售」开单出库，选择客户、添加商品与数量、填写单价与实收，保存后即可打印销售单（支持 A4、针式、小票、标签纸型）。
4. **赊销对账与收付款**：客户赊账会自动计入客户欠款；在「收款」中登记客户还款并核销欠款，在「付款」中登记向供应商付款；随时在「报表」中查看销售统计、应收应付与对账明细。
5. **网页 / 桌面端 / 手机端连接**：电脑浏览器直接访问服务器地址即可使用；Windows 用户可双击根目录的 `启动嘉恒进销存-Windows客户端.bat` 或安装 Electron 安装包，输入服务器地址以获得独立窗口；手机端请根据系统下载下方 Release 中的 Android APK 或 iOS IPA，首次打开时填写服务器地址并登录。

## 版本更新与下载
各版本的功能变更、安装包和校验信息请查看 [GitHub Releases](https://github.com/FinalForever/JH-ERP/releases)。
服务器安装与升级步骤请见 [INSTALL.md](INSTALL.md)。
## 技术栈与架构亮点

- **全栈框架**：Next.js 16 (App Router) + React 19 + TypeScript 6 / 7 + Tailwind CSS 4 + PostgreSQL 18 + Prisma 7。
- **公网安全达标**：
  - 彻底关闭自助注册，仅管理员（老板）可在 `设置 -> 基础设置` 创建/禁用员工账号。
  - 密码 `bcryptjs` (cost 12) 存储；JWT 仅存 `HttpOnly + Secure + SameSite=Lax` Cookie；支持管理员一键开启 TOTP 2FA 二维码绑定。
  - 登录接口内置防暴力破解：同一账号连续失败 5 次或单 IP 连续失败 20 次自动锁定 15 分钟。
  - 员工角色在后端 API 返回层彻底剔除进货价、成本价、毛利字段。
  - 图片/PDF 附件严格校验文件真实 **Magic Bytes**（仅放行 jpg/png/webp/pdf，单文件上限 10MB，最多 5 个），UUID 随机重命名。
  - 全量 `audit_logs` 安全审计日志 + CSP / X-Frame-Options: DENY / X-Content-Type-Options: nosniff 响应头。
- **数据强壮性与防卡顿**：
  - 所有金额/单价/欠款使用 `DECIMAL(12, 2)`，所有列表强制后端分页（20/50/100 条/页 + 页码跳转）。
  - 商品与客户自动生成拼音首字母 `pinyin`，组合索引加速检索。
  - 开单、改单（先精确差量回滚原库存与欠款再应用新数据）、作废、退货、进货、收款核销全部在 PostgreSQL 事务中加 `FOR UPDATE` 行级锁原子执行；单号（如 `XSD202611220001`）通过 `doc_sequences` 原子表递增防并发冲突。
  - 所有租户 Schema 的连接池共享单进程 PostgreSQL 连接预算（默认 40），每个池的上限随预算动态收缩；预算为 2 时 public/租户池各最多 1 条，使租户列表并行查询在池内排队，而不争抢被 public 空闲连接占用的第二个许可。空闲连接 1 秒后回收；多 app 实例需合并预算并为备份与运维连接留出余量，详见 `INSTALL.md`。

## Docker Compose 一键部署步骤

1. 将解压后的 `JH-ERP` 目录放到任意支持 Docker Compose 的 Linux 服务器、VPS、NAS 或其他自托管主机（例如 `/srv/JH-ERP`）。
2. 复制环境变量模板并修改强密码：
   ```bash
   cd /srv/JH-ERP
   cp .env.example .env
   # 编辑 .env：按 INSTALL.md 第二节为每个密钥生成独立随机值（含 ERP_TENANT_LOGIN_SECRET、JWT、数据加密与备份密钥）；占位值会被拒绝
   ```
3. 创建 rclone 配置文件（不做异地备份也需要这个文件；需要时再配置 S3 或 WebDAV）：
   ```bash
   cp backup/rclone.conf.example backup/rclone.conf
   # 按模板填写您的 S3 或 WebDAV 凭据；远端目标在 .env 的 RCLONE_REMOTE 中填写
   ```
4. 在主机的 Docker Compose 管理界面新建项目并指向该目录，或在终端中执行：
   ```bash
   mkdir -p uploads backups restore-uploads tenant-backups geoip
   docker compose pull     # 从 GHCR 拉取预构建多架构镜像（x86_64 / ARM64），无需在本机构建
   docker compose up -d
   ```
   `app`、`provisioner`、`backup` 的 `image:` 指向 GHCR 预构建镜像 `ghcr.io/finalforever/jh-erp` 与 `ghcr.io/finalforever/jh-erp-backup`（标签由 `.env` 的 `JH_ERP_IMAGE_TAG` 控制，默认 `latest`，可填 `v2.2.75` 这类版本标签固定）。镜像拉取不到时 Compose 会自动退回 `build:` 在本机从源码构建；需要强制本机构建时执行 `docker compose up -d --build`。
5. Compose 按 `db` 健康 → 内部 `provisioner` 同步数据库结构并健康 → `app` 启动的顺序运行；数据库端口不映射到宿主机。**不会自动播种业务账号、初始密码或演示数据**。启动后必须先从可信内网打开登录页，切换到超管并完成一次性初始化；首位超管创建前不要开放公网访问。现有数据库升级前先备份并按 `INSTALL.md` 暂停 app、核实旧对象所有者；未知 owner 会使授权事务失败。业务主账号由平台管理员手动创建。启用 GeoIP 时请按 `INSTALL.md` 通过 NAS SSH 将 `geoip/` 设为 UID/GID `1001:1001`、目录 `750`、xdb 文件 `640`；无 `.xdb` 也可正常启动。从旧版本升级或迁移数据前，请先核对 `INSTALL.md` 中的兼容性说明并完成备份。
6. **公网 HTTPS**：应用端口 3000 只给局域网/组网用，严禁在路由器上端口转发到公网。完成可信内网超管初始化后，按 `INSTALL.md` 第五节配置 HTTPS 反向代理，并把共享密钥设为与超管页面一致；`COOKIE_SECURE` 保持默认 `auto`。局域网 HTTP 来源网段也在超管设置页管理。首次业务登录后请立即在 `设置 -> 基础设置` 开启管理员 **2FA 双重验证**。

### 更新与固定版本（GHCR 预构建镜像）

- **YAML 不用自己重写**：直接同步仓库里的 `docker-compose.yaml`，`.env` 保持原样即可。以后更新到最新构建，只需在部署目录执行：
  ```bash
  docker compose pull && docker compose up -d
  ```
- **锁死指定版本（不跟随 `main` 自动追新）**：在 `.env` 中设置 `JH_ERP_IMAGE_TAG`——填某次提交的构建 `JH_ERP_IMAGE_TAG=sha-29366b4`（`sha-` 加 7 位提交号），或填发行版标签 `JH_ERP_IMAGE_TAG=v2.2.75`（需该标签的镜像已由仓库的镜像工作流推送）。改完同样执行 `docker compose pull && docker compose up -d`，`docker-compose.yaml` 不用动。
- **新机器 / NAS 部署前提**：不能只复制一个孤立的 `docker-compose.yaml`，必须保留与它同级的 `database/` 目录（初始化 SQL 与角色脚本，`db`、`backup` 容器启动时只读挂载它）以及 `.env`（Compose 解析变量与各服务启动都依赖它），并按上方第 3、4 步准备 `backup/rclone.conf` 与挂载目录。如果部署目录里已有完整仓库代码，直接 `docker compose pull && docker compose up -d` 会优先拉取 GHCR 镜像，不会触发本地重新编译。

## 超管平台运行设置

- 「平台运行与备份设置」管理低磁盘阈值、HTTP 来源 CIDR、`PDF_*` 导出限制和 `UPLOAD_ORPHAN_*` 清理参数；这些设置写入数据库并动态生效。备份保留天数、Cron 和远端目标由 backup 容器独占读取 `.env`，数据库旧列已移除，不能由 app 运行账号改写。
- 备份策略默认 `BACKUP_RETENTION_DAYS=30`、`BACKUP_CRON='0 3 * * *'`、`RCLONE_REMOTE=`（仅本地）；改动后需重新部署以重建 backup 容器。远端账号凭据只放在 `backup/rclone.conf`，清理范围限定为目标目录顶层且名称匹配的 JH-ERP 备份文件。HTTP CIDR 默认 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`；低盘阈值 85%；PDF 为 5 MiB/并发 2/排队 8/等待 20 秒/渲染 40 秒/净化 5 秒；孤儿上传清理开启、最短年龄 72 小时、回收站 30 天、检查间隔 6 小时。
- backup 文件身份默认 `BACKUP_UID=1011`、`BACKUP_GID=1011`，只作用于 backup 容器；NAS 无需创建同名用户。若该身份不可用，可在 `.env` 填入 NAS 上已有用户/组的数字 UID/GID，并按安装指南给 `backups`、`restore-uploads` 写权限以及 `uploads` 读取权限。app 仍以 UID/GID 1001 写入上传目录。
- `PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` 仍保留在 `.env`。v2.1.59 已移除 `TRUST_PROXY_HEADERS`，旧 `.env` 若有该项请删除；只有通过共享密钥认证的代理才能让 `X-Forwarded-For` 参与客户端 IP 判断。
- 代理共享密钥在超管页面设置、轮换或清除；数据库只存 SHA-256 摘要，页面/API 不回显明文或摘要。清除后代理请求不再作为已认证 HTTPS 处理，公网访问通常会被拒绝；远端账号和密钥仍只放 `backup/rclone.conf`，WebDAV 密码先用 `rclone obscure` 处理。

## 备份验证与一键恢复

- 手动触发一次加密备份测试：
  ```bash
  docker exec jh-erp-backup /scripts/backup.sh
  ```
- 验证完整性标签后解密并恢复指定备份（`.sql.gz.enc` 与同名 `.mac` 文件必须成对保留；旧的无认证标签备份会安全拒绝）：
  ```bash
  docker exec -it jh-erp-backup /scripts/restore.sh /backups/jh_erp_YYYYMMDD_HHMMSS.sql.gz.enc
  ```

- 附件备份会排除 `.image-cache/`、`.upload-auth/` 与 `*.xlsx.meta.json` 应用私有 sidecar；远端失败通知在同一个到期周期内去重，备份成功后新故障仍可重新告警。
- backup 启动时由 root 在降权前准备备份与恢复所需的角色 SQL 私有副本，因此旧 ZIP 解压后 SQL 文件为 `0600` 也能使用；新源码 ZIP 显式设置普通文件 `0644`、可执行文件和目录 `0755`。修改 `BACKUP_CRON` 后会按新表达式更新未来期限，既有逾期任务仍会补跑。

## 彻底卸载与清理（含数据库存储卷）

- **为什么删了容器/项目还有旧数据**：PostgreSQL 18 的全部数据库数据存放在 Docker **命名卷 `pg18_data`** 中（实际卷名带 Compose 项目前缀，例如项目名 `jh-erp` 时是 `jh-erp_pg18_data`）。在 NAS 网页端删除容器/项目，或仅执行 `docker compose down`，**都不会删除该命名卷**；若不删除就直接重装，新容器会继续复用旧数据库（原有账号、密码和业务数据都还在）。
- **操作前提醒**：如需保留数据，请先按上一节做好备份；**删除卷后数据库不可恢复**。
- **彻底清理（以下两种方式经 SSH 执行）**：
  1. **项目目录还在时**：SSH 登录后切到项目目录执行 `docker compose down -v`，会一并移除容器、内部网络和该项目创建的 `pg18_data` 命名卷（若 Compose 项目名与目录名不同，可加 `-p <项目名>` 指定）：
     ```bash
     cd /srv/JH-ERP   # 换成您的实际项目目录
     docker compose down -v
     ```
  2. **已在 NAS 界面删掉容器/项目时**：SSH 登录后先查出完整卷名，再按名称删除：
     ```bash
     docker volume ls | grep pg18_data
     docker volume rm <完整卷名>
     ```
     若提示卷仍被占用，请先确认相关容器（如 `jh-erp-db`、`jh-erp-app`、`jh-erp-provisioner`、`jh-erp-backup`）已全部移除。
- **宿主机上的其它残留**：项目目录下的挂载目录与配置文件（`uploads/`、`backups/`、`tenant-backups/`、`restore-uploads/`、`geoip/`、`.env`、`backup/rclone.conf`）也会保留在硬盘上，确认不再需要后再连同项目文件夹一并删除。

## Windows 桌面端使用与一键打包 (.exe)

1. **免编译即开即用**：直接双击根目录的 `启动嘉恒进销存-Windows客户端.bat`，输入您的服务器访问地址后即可在无地址栏的独立桌面窗口中运行（复用 Windows 10/11 自带 Edge 应用模式）。
2. **一键打包独立 Electron .exe 安装包**：在安装了 Node.js 22+（推荐 24 LTS）的 Windows 电脑上，进入 `desktop/` 目录双击 `打包Windows安装包.bat`，即可自动在 `desktop/dist/` 下生成 NSIS 安装包（`嘉恒进销存-安装版-<版本>.exe`）与绿色免安装版（`嘉恒进销存-绿色免安装版-<版本>.exe`），支持切换自建服务器，并按 A4、针式、小票、标签纸型自动选择对应打印机。

## 开源协议与免责声明

- **开源协议**：本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0）** 协议开源，完整条款见 [LICENSE](LICENSE)。任何人对本项目进行修改后，如通过网络向他人提供服务（包括自建或对外提供的在线服务），必须依照 AGPL-3.0 的要求公开其全部修改后的完整源码。
- **免责与责任隔离**：本项目按「现状（AS IS）」提供，不附带任何明示或默示的担保，包括但不限于适销性、特定用途适用性及不侵权的担保。使用本软件所产生的一切风险由使用者自行承担。任何第三方基于本项目自行部署、二次开发或对外提供商业/收费服务的，其运营、数据、财税及一切法律与赔偿责任均由该运营方自行承担，与原作者及「嘉恒进销存」无关。未经授权，不得以原作者或「嘉恒进销存」的名义对外宣传、推广或收费。
