# 嘉恒进销存（JH-ERP）· 批发与赊销挂账 Web/PWA + iOS / Android 自托管系统
专为批发货品与赊销挂账业务优化的自托管中文进销存系统，界面风格与操作逻辑深度对标主流桌面端进销存，纯净无商城、无云店、无门店收银、无应用中心、无 AI 功能，无重型 ERP 审批流与 BOM。

## 版本更新与下载
各版本的功能变更、安装包和校验信息请查看 [GitHub Releases](https://github.com/FinalForever/ERP/releases)。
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
   docker compose up -d --build
   ```
5. Compose 按 `db` 健康 → 内部 `provisioner` 同步数据库结构并健康 → `app` 启动的顺序运行；数据库端口不映射到宿主机。**不会自动播种业务账号、初始密码或演示数据**。启动后必须先从可信内网打开登录页，切换到超管并完成一次性初始化；首位超管创建前不要开放公网访问。现有数据库升级前先备份并按 `INSTALL.md` 暂停 app、核实旧对象所有者；未知 owner 会使授权事务失败。业务主账号由平台管理员手动创建。启用 GeoIP 时请按 `INSTALL.md` 通过 NAS SSH 将 `geoip/` 设为 UID/GID `1001:1001`、目录 `750`、xdb 文件 `640`；无 `.xdb` 也可正常启动。从旧版本升级或迁移数据前，请先核对 `INSTALL.md` 中的兼容性说明并完成备份。
6. **公网 HTTPS**：应用端口 3000 只给局域网/组网用，严禁在路由器上端口转发到公网。完成可信内网超管初始化后，按 `INSTALL.md` 第五节配置 HTTPS 反向代理，并把共享密钥设为与超管页面一致；`COOKIE_SECURE` 保持默认 `auto`。局域网 HTTP 来源网段也在超管设置页管理。首次业务登录后请立即在 `设置 -> 基础设置` 开启管理员 **2FA 双重验证**。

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

## Windows 桌面端使用与一键打包 (.exe)

1. **免编译即开即用**：直接双击根目录的 `启动嘉恒进销存-Windows客户端.bat`，输入您的服务器访问地址后即可在无地址栏的独立桌面窗口中运行（复用 Windows 10/11 自带 Edge 应用模式）。
2. **一键打包独立 Electron .exe 安装包**：在安装了 Node.js 22+（推荐 24 LTS）的 Windows 电脑上，进入 `desktop/` 目录双击 `打包Windows安装包.bat`，即可自动在 `desktop/dist/` 下生成 NSIS 安装包（`嘉恒进销存-安装版-<版本>.exe`）与绿色免安装版（`嘉恒进销存-绿色免安装版-<版本>.exe`），支持切换自建服务器，并按 A4、针式、小票、标签纸型自动选择对应打印机。
