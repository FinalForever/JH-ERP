# 嘉恒进销存（JH-ERP）· 批发与赊销挂账 Web/PWA + iOS / Android 自托管系统
专为批发货品与赊销挂账业务优化的自托管中文进销存系统：多账套、进货、销售、库存、盘点、资金与应收应付、报表打印，配 Windows 桌面端和 Android / iOS App。无商城、无云店、无 AI 功能。

## 快速开始（Docker Compose）

一共 4 步：建文件夹 → 下载 `docker-compose.yaml` → 准备 `.env` → 启动。更详细的说明见 [INSTALL.md](INSTALL.md)。

### 第一步：建好项目文件夹

在服务器 / NAS 上新建一个项目文件夹（例如 `jh-erp`），里面准备好下面这些东西：

```text
jh-erp/
├── docker-compose.yaml      ← 第二步下载
├── .env                     ← 第三步生成或填写
├── geoip/                   ← 空文件夹即可，必须有
├── backup/
│   └── rclone.conf          ← 空文件即可，必须有
└── database/                ← 把仓库里的 database 整个文件夹放进来（不要建空文件夹）
    ├── db-entrypoint.sh
    ├── apply-application-roles.sh
    └── roles/
```

- `geoip/`：空文件夹即可，但必须有——`app` 只读挂载这个目录，缺少会直接启动失败。（以后要显示登录 IP 归属地，把 IP 地点库文件放进这里即可。）
- `backup/rclone.conf`：空文件即可，但必须有——不用云端备份也要留着；缺了它，Docker 会把 `rclone.conf` 自动建成同名文件夹，导致报错。（也可以把 `backup/rclone.conf.example` 复制一份改名为 `rclone.conf`，以后要用云端备份再填内容。）
- `database/`：把仓库里的 `database/` 整个文件夹下载放进来，里面要有 `db-entrypoint.sh`、`apply-application-roles.sh` 和 `roles/`，不要只建一个空文件夹。
- `uploads/`、`backups/`、`tenant-backups/`、`restore-uploads/` 会在启动时自动创建，不用手动建。

### 第二步：下载 `docker-compose.yaml`

打开仓库首页的 `docker-compose.yaml`，点右上角「Download raw file」下载，放到项目文件夹里。

> 也可以点仓库右上角绿色「Code」→「Download ZIP」把整个项目打包下载，解压后把 `docker-compose.yaml`、`database/` 等需要的文件 / 文件夹复制进项目文件夹。

### 第三步：准备 `.env`（下面两种方式任选一种）

**方式一（推荐）：用 `jh_erp_env.html` 一键生成**

1. 下载仓库根目录的 `jh_erp_env.html`，用电脑浏览器直接双击打开（纯本地运行、不联网）。
2. 一般保持默认选项即可，点「下载 .env 文件」。
3. 把下载下来的 `.env` 放到项目文件夹里（和 `docker-compose.yaml` 同一层）。

**方式二：自己填写**

下载仓库根目录的 `.env.example`，改名为 `.env` 放进项目文件夹，参照 [INSTALL.md](INSTALL.md) 第二节填好数据库密码和各项随机密钥（仍是占位值或留空的必填项会被拒绝启动）。

### 第四步：启动部署

**命令行（SSH 进入服务器）：** 进入项目文件夹执行：

```bash
cd jh-erp    # 换成你第一步建的项目文件夹路径
docker compose pull && docker compose up -d
```

**NAS / 面板（绿联、群晖、1Panel 等）：** 在 Docker / Compose 管理里新建项目，路径选第一步的项目文件夹（里面有 `docker-compose.yaml` 和 `.env`），直接点「部署 / 构建并启动」即可。

首次启动约 3～5 分钟，等 `jh-erp-db`、`jh-erp-provisioner`、`jh-erp-app` 依次变为「健康」后，按下一节「首次访问与隐藏超管入口」访问即可。

### 后续更新与本地构建（可选）

- **更新到最新版**：在项目文件夹执行同一条命令 `docker compose pull && docker compose up -d`。
- **锁定版本**：在 `.env` 里设置 `JH_ERP_IMAGE_TAG=sha-xxxxxxx`（某次提交的构建）或发行版标签 `JH_ERP_IMAGE_TAG=v2.2.75`，再执行 `docker compose pull && docker compose up -d`。默认 `latest` 跟随 main 最新构建。
- **本地源码构建**（不用预构建镜像，自己从源码构建）：需要把整个仓库源码放到项目目录，然后执行：
  ```bash
  docker compose -f docker-compose.local.yaml up -d --build
  ```

## 首次访问与隐藏超管入口

启动后浏览器访问 `http://NAS局域网IP:3000`。首次初始化只在可信内网进行：在登录页**连续点击「主账号」15 次（两次间隔不超过 2.5 秒）** 进入超级管理员初始化界面（或直接访问 `/login?mode=superadmin`）；首次初始化需填写**一次性初始化令牌**（`docker compose logs app` 里的 `[ERP][SUPERADMIN-SETUP]` 行，或 `.env` 中的 `SUPERADMIN_SETUP_TOKEN`）并强制绑定 2FA，创建超管与业务主账号后，再按 INSTALL.md 第五节配置 HTTPS 反向代理开放公网。端口 3000 只给局域网用，不要端口转发到公网。

## 备份与彻底卸载

- 立即备份：`docker exec jh-erp-backup /scripts/backup.sh`（备份在 `./backups`，恢复见 INSTALL.md 第六节）。
- **需要备份哪些东西（照这张清单备就不会漏）**：
  1. `.env`（最关键）：数据库密码和 `DATA_ENCRYPTION_KEY`、`JWT_SECRET`、`BACKUP_ENCRYPTION_KEY` 等密钥都在里面；丢了这个文件，数据库和已有的加密备份都解不开。请单独离线保存一份，不要只留在服务器上。
  2. 数据库：日常靠 `./backups/` 里的定时加密备份（`.sql.gz.enc`、`.uploads.tar.gz.enc` 要与同名 `.mac` 校验文件一起备）；如果改为停库后直接拷贝数据目录，则是备份 Docker 命名卷 `pg18_data`（实际卷名带项目前缀，如 `jh-erp_pg18_data`）。
  3. `./uploads/`：商品图片、单据凭证等上传附件不在数据库里，要单独备份。
  4. 改过自定义配置的，再留一份 `docker-compose.yaml` 和 `backup/rclone.conf`（云端异地备份凭据）。
  5. `./tenant-backups/`（**可选**）：仅存放超管/账套后台手工导出的单账套加密快照；整库数据已包含在 `./backups/` 中，习惯按单账套单独恢复时再一并备份。
- 彻底卸载：数据库数据存放在 Docker 命名卷 `pg18_data`（实际卷名带项目前缀，如 `jh-erp_pg18_data`），只执行 `docker compose down` 或删除容器不会删除它。项目目录还在时用 SSH 执行 `docker compose down -v`；已删掉容器/项目时执行：
  ```bash
  docker volume ls | grep pg18_data
  docker volume rm <完整卷名>
  ```
  删除卷后数据不可恢复，操作前先备份。`uploads/`、`backups/`、`tenant-backups/`、`restore-uploads/`、`geoip/`、`.env`、`backup/rclone.conf` 留在硬盘上，不需要时一并删除。

## 客户端与下载

- 各版本安装包与更新说明见 [GitHub Releases](https://github.com/FinalForever/JH-ERP/releases)（Android APK、iOS IPA、Windows 安装包）。
- 电脑浏览器直接访问服务器地址即可；Windows 也可双击根目录的 `启动嘉恒进销存-Windows客户端.bat` 输入服务器地址运行，或在 `desktop/` 双击 `打包Windows安装包.bat` 自行生成 Electron 安装包。

## 开源协议与免责声明

- **开源协议**：本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0）** 协议开源，完整条款见 [LICENSE](LICENSE)。任何人对本项目进行修改后，如通过网络向他人提供服务（包括自建或对外提供的在线服务），必须依照 AGPL-3.0 的要求公开其全部修改后的完整源码。
- **免责与责任隔离**：本项目按「现状（AS IS）」提供，不附带任何明示或默示的担保，包括但不限于适销性、特定用途适用性及不侵权的担保。使用本软件所产生的一切风险由使用者自行承担。任何第三方基于本项目自行部署、二次开发或对外提供商业/收费服务的，其运营、数据、财税及一切法律与赔偿责任均由该运营方自行承担，与原作者及「嘉恒进销存」无关。未经授权，不得以原作者或「嘉恒进销存」的名义对外宣传、推广或收费。
