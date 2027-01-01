# 嘉恒进销存（JH-ERP）版本变更记录

## v2.2.79 (2027-01-01)

### 开单明细表 UI 优化、B1/B2 修复与第 3–5 轮全面审查 A-01~A-07 收口（服务端/网页；桌面端仅版本号同步，移动端保持 2.2.78）
- **开单明细表 4 处 UI/交互优化（销售开单/退货/报价与进货/进货退货共用明细表，`SalesOrderEditor.tsx`、`PurchasesView.tsx`、`globals.css`）**：
  - 移除表格底部重复的「+ 增加一行」与「⚙️ 自定义列/顺序」按钮栏，保留表头 ⚙️ 图标继续打开「自定义列/顺序」。
  - 行号列平时显示行号，鼠标悬停时替换为 `+`（在该行下方插入空行）与 `-`（删除该行，去掉原垃圾桶图标）；只剩 1 行且为空行时 `-` 置灰，非空行时允许点 `-` 清空该行，避免空表无法新增。
  - 数量/单价等数字输入框的上下步进箭头改为仅悬停所在单元格时显示；Firefox 下不做 hover 切回以消除横向跳动；`@media (hover: none)` 触屏设备仍保持可见可点。
  - 商品名称为空时，该行后续可编辑列（规格、单位、数量、单价、金额、备注及自定义列等）统一按字段语义禁用（不再按列下标判断，防止自定义列拖到商品名称前绕过锁定），选中/填入商品后立即恢复。
- **开单明细表审查 B1/B2 与边角隐患修复（`SalesOrderEditor.tsx`、`PurchasesView.tsx`、`globals.css`）**：
  - B1：插入/删除行时同步重置历史价浮层状态（`setPriceHintIdx(null)`），修复浮层错行。
  - B2：商品名称输入框 `onBlur` 的 180ms 定时器改为按 `rowKey` 判定，不再用闭包旧下标误关新行搜索下拉；销售与进货两个编辑器同步修复。
  - 只剩 1 行点 `-` 的清空语义、清空商品名称时残留明细清理，及对应回归单测 `tests/v2.2.78-order-grid-audit-fixes.test.ts`。
- **第三轮审查 A-01/A-02/A-03**：
  - **A-01 同步 XLSX 导入统一并发槽位**：`products/customers/sales` 三个导入路由在读取上传体之前统一占用导入并发槽位（单租户 2 / 全局 6），同步模式在 `finally` 释放；`import-jobs.ts` 新增 `pin()`，读完请求体进入解析/写库后取消 5 分钟占位超时，异步模式保持原子交接。
  - **A-02 合并单元格累计面积预算**：`xlsx-guard.ts` 新增 `XLSX_MAX_TOTAL_MERGE_CELLS = 200_000`，跨 `<mergeCell>` 累计面积超限即拒（与单区域面积、数量上限同时生效）。
  - **A-03 附件配额并发原子租约 + fail-closed**：`upload.ts` 增加按账套的进程内互斥队列 + PostgreSQL 会话级咨询锁（`pg_advisory_lock`）租约，把「扫描已用量 → 配额校验 → 写盘」原子化消除 TOCTOU；附件目录/文件状态非 `ENOENT` 读取错误与跨进程锁不可用一律 fail-closed 拒传（HTTP 503）。
- **第四轮审查 A-04/A-05/A-06**：
  - **A-04 工作表数量与 `sheetId` 上限**：`xlsx-guard.ts` 新增 `XLSX_MAX_SHEETS = 256`、`XLSX_MAX_SHEET_ID = 1024`，在 `workbook.xml` 预检阶段拒绝缺失/非法/重复/超限 `sheetId` 与超量工作表（兼容命名空间前缀、大小写、单双引号与自闭合标签）。
  - **A-05 整本工作簿单元格总量预算**：新增 `XLSX_MAX_TOTAL_CELLS = 500_000`，跨工作表累计 `<c>` 单元格数超限（如 10,000 行 × 100 列 = 1,000,000 格）在 ExcelJS `load` 之前即拒；10,000 × 30–40 列正常导入不受影响。
  - **A-06 上传并发槽位前置**：`POST /api/uploads` 在 `readFormDataWithLimit()` 缓冲请求体之前按用户 3 / 账套 6 / 全局 16 占用进程内并发槽位（挂 `globalThis` 跨路由 chunk 共享），超限返回 HTTP 429 中文提示，`finally` 幂等释放。
- **第五轮审查 A-07 上传并发槽位与读体生命周期对齐**：
  - `request-body-limit.ts` 的 `readBodyBytesWithLimit()` / `readBodyTextWithLimit()` / `readFormDataWithLimit()` 新增可选 `timeoutMs` 与 `signal`；超时或客户端断开时主动 `cancel()` 读取器、释放锁并抛出专用 `RequestBodyTimeoutError`（`reason: 'timeout' | 'aborted'`）。
  - `upload.ts` 新增 `UPLOAD_BODY_READ_TIMEOUT_MS = 2 分钟`（小于并发槽位 TTL 5 分钟）与 `getUploadBodyReadTimeoutMs()`（支持 `UPLOAD_BODY_READ_TIMEOUT_MS` 环境变量覆盖并钳制在 1ms–槽位 TTL）；上传并发槽位新增 `pin()`（与 A-01 同口径，读体完成后取消 TTL，仍由 `release()` 幂等释放）。
  - `POST /api/uploads` 读体传入 `timeoutMs: getUploadBodyReadTimeoutMs()` 与 `signal: req.signal`，读体完成后立即 `uploadSlot.pin()` 再进入配额租约/写盘；`RequestBodyTimeoutError` 映射为 HTTP 408 中文提示（「上传请求读取超时或连接已中断，请检查网络后重试」）。
  - 新增回归单测 `tests/v2.2.79-review5-a07.test.ts`（慢速流超时中止并释放槽位、`pin()` 后超 TTL 不被误删、读体超时 < 槽位 TTL、信号联动与路由源码守卫）。
- **版本**：服务端主版本与 `package.json`/`package-lock.json` 升至 `2.2.79`；`desktop/package.json` 与 `desktop/package-lock.json` 同步为 `2.2.79`（`tests/unified-version.test.ts` 强校验 Windows 客户端与服务端同号，无功能/依赖改动）；`mobile/` 全部保持 `2.2.78` 不动（无移动端功能或依赖改动、不重打客户端），`src/lib/mobile-client.ts` 的 `MOBILE_APP_VERSION` 仍为 `2.2.78`、最低兼容 `2.1.38`。

## v2.2.78 (2026-12-30)

### 安全审查 H1/M2–M5/L6–L8/L10/L12 全量修复与两项体验改进（服务端/网页改动；手机 App 同步升至 2.2.78，仅版本号更新并重打 iOS IPA）
- **H1 超管首次初始化防抢注与强制 2FA**：新增 `src/lib/superadmin-setup-token.ts`，首次初始化需一次性 bootstrap token（优先 `SUPERADMIN_SETUP_TOKEN`，未设置时首次访问自动生成 256-bit 随机串并仅在服务端日志打印一次，`sha256 + crypto.timingSafeEqual` 校验）；`GET /api/superadmin/setup` 不再返回 TOTP 密钥/二维码，改由 `POST {action:'init-totp'}` 校验 token 后生成并暂存 10 分钟；创建超管强制 `enableTotp: true` 并消费密钥与 token。登录页初始化表单新增「初始化令牌」输入与「生成 2FA 二维码」按钮；`docker-compose*.yaml`、`.env.example`、`README.md`、`INSTALL.md` 同步说明。
- **M2 超管危险操作二次验证全覆盖**：`POST /api/tenants`（创建账套）、`PATCH /api/tenants` 的 `platform_settings` 与 `remark` 分支、以及 `/api/superadmin/invites` 的 `POST/PATCH/DELETE` 统一要求 `verifySuperAdminReauth`（登录密码 + 已开启时的 2FA 动态口令）；前端 `SuperAdminWorkspace.tsx`（创建账套/平台设置/备注）与 `InviteCodePanel.tsx`（新建/修改/删除邀请码）改为先弹 `SuperAdminReauthDialog` 再提交，并同步更新全部 E2E 脚本。
- **M3 运行时 `db push` 加固**：去掉 `src/lib/tenant.ts` 本地回退与 `scripts/schema-provisioner.mjs` 中非必要的 `--accept-data-loss`；本地回退路径增加 `globalThis` 进程内并发信号量（最多同时 2 个 Prisma CLI 子进程）。
- **M4 单据明细快照字段防伪造**：新增 `src/lib/order-snapshot.ts`；销售/进货及其改单路由中，凡命中库内已有商品（含自动建档复用的同名同规格商品）的明细行，一律用库内 `product.name/spec/skuCode/barcode` 与 `variant.specName/skuCode/barcode` 覆盖 `productName/spec/skuCode/barcode` 快照；仅本次自动建档的新商品采信客户端输入。
- **M5 设备恢复 `list` 一次性化**：`/api/auth/device-recovery` 的 `list` 分支成功返回后写审计标记 `DEVICE_RECOVERY_CHALLENGE_LISTED`，同一挑战重复 `list` 返回 409 并要求重新登录（同一 token 仍可继续 `revoke` 一次，不打断登录后踢设备流程）；网页登录页移除「刷新设备列表」自动重拉。
- **L6 浮点口径统一为 BigInt 十进制**：`src/lib/money.ts` 新增 `toScaledBigInt` / `decimalTextToScaledBigInt` / `decimalTextToNumber` / `divideBigIntHalfUp` / `round4` / `divideRound4` 等；改造 `customer-price.ts`（`toBaseUnitPrice`）、`purchase-inventory.ts`（加权成本 4 位定点 BigInt）、`quick-price` 历史最低/最高价、`purchases/[id]` 的成本估算，并将 `assertTransferBalance` 抽到 `src/lib/finance-transfer.ts` 用 BigInt 分计算，消除半分边界浮点误差。
- **L7 未知账套登录锁定键归一化**：`/api/auth/login` 的 `lockKey` 对不存在账套统一改用 `tenant:__unknown__:<username>` 常量桶，防止换未知账套拼写绕过账号级 5 次锁定。
- **L8 上传接口实体白名单与租户配额**：`/api/uploads` 若声明 `entity`/`purpose` 必须命中基础实体白名单；新增租户附件总容量配额（环境变量 `TENANT_UPLOAD_QUOTA_MB`，默认 2048MB），超限返回 413 并提示清理/调大配额。
- **L10 全量备份恢复行级字段校验**：`backup-restore.ts` 在结构校验外新增关键业务表行级校验（金额/数量有限数值或合法十进制字符串、范围与正负约束、状态/类型枚举白名单、日期格式、布尔/字符串类型及明细行数量/单价校验），避免损坏或恶意备份写库 500 或写入脏数据。
- **L12 容器权限最小化**：`docker-compose.yaml` / `docker-compose.local.yaml` 的 `app` 服务新增 `cap_drop: [ALL]` 与最小 `cap_add`（`CHOWN`、`FOWNER`、`DAC_OVERRIDE`、`SETUID`、`SETGID`），保持 `no-new-privileges:true`。
- **高级查询/高级搜索输入框统一「×」清除按钮**：`SearchClearButton` 支持自定义 `aria-label`；新增 `AdvancedSearchInput` 组件（有内容时才显示 ×、统一预留 `pr-7` 不挡文字）；销售单（含退货单/报价单）、进货单高级查询的商品名称/规格/货号/税收编码/条形码/客户（同步清空 `customerId`/`customerName` 与下拉状态）/商品备注/单据备注/快递单号，商品列表高级查询全部文本与数字输入框，以及收付款选单弹窗的单据编号与备注均已接入。
- **快速查价「进货价(仅老板)」开关**：系统设置新增 `showPurchasePriceInQuickPrice`（默认开启，仅 ADMIN 可改；数据库 `SystemSetting` 新列默认 `true`）；关闭后即便老板在快速查价接口与弹窗中也不下发/不显示进货价（`hidePurchasePriceInQuickPrice: true`），不影响进货单、开单联想等其他页面的进货价权限口径。
- **复审报告 P1–P5 与深挖补充 N2/N4/N7/N8 修复（2026-12-31，版本号仍 `2.2.78`，服务端/网页）**：
  - **P1 备份恢复放行全额抹零流水**：`src/lib/backup-restore.ts` 的 `fundFlows.amount` 由 `{ min: 0, exclusiveMin: true }` 改为 `{ min: 0 }`，并新增联合校验 `amount + discountAmount + prepayDeduct > 0`（定点 BigInt 求和）；合法的 `amount=0, discountAmount>0`（或 `prepayDeduct>0`）流水恢复通过，三项全 0 的伪造流水仍 400 拒绝。
  - **P2 超管初始化状态落库**：`PlatformSetting` 新增可空列 `superadminSetupState`（`superadmin_setup_state`）；未配置有效环境变量令牌时生成的 256-bit 随机令牌仅以 sha256 摘要持久化，`init-totp` 生成的待绑定 2FA 密钥以 `enc:v1:` 加密并带 10 分钟过期时间写入同一 JSON，事务级 advisory lock `7812345602` 串行化读写；多实例或中途重启后 `init-totp` → 提交链路不中断，初始化成功在同一事务内原子清空。
  - **P3 快速查价嵌套进货价屏蔽**：新增 `src/lib/quick-price-mask.ts`，开关关闭时深度将顶层 `purchasePrice`、`multiUnits[].purchasePrice`、`variants[].purchasePrice` 与 `variants[].subPrices[].purchasePrice` 等任意嵌套层置为 `null`，其他价格字段不变；`?for=purchase` 与 `?mode=suggest` 原口径不变。
  - **P4 上传配额去重扫描**：`POST /api/uploads` 保留读文件内容前按声明大小的早拒，只调用一次 `getTenantUploadUsageBytes()` 并把用量经 `saveValidatedUploadBatch(..., { precomputedUsageBytes })` 传入，避免整批保存再扫一遍全目录；单测等直接调用默认仍做全量配额校验。
  - **P5 初始化令牌强度校验**：`SUPERADMIN_SETUP_TOKEN` 复用 `jwtSecretProblem` 口径（≥32 字符、非占位词、非低熵），不合规时视为未配置并在服务端日志打印 `[ERP][SUPERADMIN-SETUP]` 告警一次后回退随机日志令牌；`order-snapshot.ts` 的 `specName ?? ''` 经核实无害保持。
  - **N2 恢复后标识校正**：`src/lib/tenant-backup.ts` 去掉 `backup.schemaName !== targetSchema` 条件，同账套与跨账套恢复后一律以 `public.tenant` 校正 `system_settings.orgAccount / orgEmail`。
  - **N4 超管备份二次验证**：`/api/superadmin/backups` 的 `PATCH`（含关闭定时备份）与 `POST action=run` 补齐 `verifySuperAdminReauth`；`TenantBackupPanel` 保存策略/立即备份接入 `SuperAdminReauthDialog` 并随请求提交密码与 2FA 动态口令。
  - **N8 销售导入快照覆盖**：`sales/import` 命中已有商品/规格时调用 `resolveItemSnapshot` 用库内真值覆盖 `productName/spec/skuCode/barcode` 快照（自动新建商品仍采信导入行输入）。
  - **N7 多规格父库存汇总**：`sales/import`、`purchases/returns`、`purchases/returns/[id]`、`sales/[id]`、`purchases/[id]` 共 10 处 `round2(variants.reduce(...))` 统一改为 `sumMoney(...)`。
  - **测试**：新增 `tests/v2.2.78-review-p1-p5.test.ts`（5 项）与 `tests/v2.2.78-n2-n4-n7-n8.test.ts`（4 项），并同步旧静态断言。
- **版本**：服务端、Windows 桌面端与手机 App 统一为 `2.2.78`（手机 App 无功能改动，仅版本号同步并重打 iOS IPA；服务端仍接受 `2.1.38` 及以上）。
- **三端依赖安全修复与同大版本小版本全面升级（2026-12-31，版本号仍 `2.2.78`，三端 `npm audit` 均 0 漏洞）**：
  - 根目录：`overrides.glob` 升至 `15.0.20`（修复 GHSA-ph72-6qx5-m2gq / CVE-2026-162270），`overrides` 内 `minimatch` 升至 `11.0.31`；直接依赖同大版本升级 `lucide-react@1.97.0`、`mmdb-lib@3.0.7`、`tsx@4.23.18`，`npm update` 刷新间接小版本（`glob@15.0.20`、`minimatch@11.0.31`、`electron-to-chromium@1.5.516`）。
  - 桌面端：`electron` 升至 `45.8.3`、`electron-builder` 升至 `26.18.1`；`minimatch` 升至 `11.0.31`（修复 GHSA-p9q2-3w37-w9wr / CVE-2026-162207 及更早的 minimatch 7–11.0.7 漏洞）、`rimraf` 升至 `6.1.7`（其依赖 `glob@15.0.20`）。不再用顶层 `overrides.glob` 强行覆盖 `@electron/asar` 自带的 `glob@7`：asar 3.4.1 以 `promisify(glob)` 调用旧版回调接口，强顶到 glob 14/15 会使 electron-builder 打包挂起，现改为按包精确覆盖（`@electron/asar`、`dir-compare` 保留未受影响的 `minimatch@3.1.5`，`@electron/universal`、`app-builder-lib`、`filelist` 用 `minimatch@11.0.31`），残留 `glob@7.2.3` 不在 GHSA-ph72 受影响区间（`>=10.4.0 <=15.0.4`）。
  - 移动端：`overrides.tar` 升至 `8.2.3`，`npm update` 刷新 `glob@15.0.20`、`minimatch@11.0.31`（随后版本号同步升至 `2.2.78`，无功能改动）。
  - 由于跨大版本存在破坏性变更暂未升级（仍锁在原大版本）：根目录 `prisma@8.0.1`（当前 `7.10.1`；`@prisma/client`、`@prisma/adapter-pg` 最新仍为 `7.10.1`）、`typescript@7.1.2`（当前 `6.0.3`，另有别名 `typescript7` 已在 `7.1.2`）、`html-to-image@2.3.99`（当前 `1.11.13`）、`@types/node@26.x`（当前 `24.19.5`）、`uuid@14`（当前 `11.1.1`）、`archiver@8`（当前 `5.3.2`，经 exceljs 4.4.0）；桌面端 `electron-store@12.0.0`（当前 `8.2.0`，ESM-only）、`got@16`、`conf@16` 等 electron-builder 间接依赖；移动端 `vite@8.4.6`（当前 `7.3.8`）、`@vitejs/plugin-react@6.4.0`（当前 `5.2.0`）、`pdfjs-dist@6.5.438`（当前 `4.10.38`）、`html-to-image@2.3.99`（当前 `1.11.13`）、`typescript@7.1.2`（当前 `5.9.3`）。
  - 新增 `tests/v2.2.78-dependency-upgrade.test.mjs`（3 项），并同步 `tests/v2.2.77-dashboard-custom-and-deps.test.mjs` 的版本断言。
- **全面审查报告 M-1 / M-2 / L-1 ~ L-5 修复（2026-12-31，版本号仍 `2.2.78`，服务端/网页/测试/文档）**：
  - **M-1 CSV 导出实收金额权限脱敏**：`GET /api/sales?export=csv` 的 `receivedAmount` 补上与 `unpaidAmount` 相同的 `canViewUnpaidAmount = hasPermission(auth.user, 'sensitive.unpaidAmount') || auth.user.role === 'ADMIN'` 门控，无权限输出空串；仅被授予 `sales.export` 的自定义 STAFF 角色不能再从 CSV 读到实收金额。
  - **M-2 多规格加权成本统一 BigInt 十进制口径**：`src/lib/product-cost.ts` 的 `weightedVariantCost`（2 位与 4 位两个导出复用）改为 `money.ts` 的 `toScaledBigInt` + `divideBigIntHalfUp` 定点实现（数量/成本各 4 位小数、乘积 8 位定点，half-up，去除浮点累加与 EPSILON 舍入）；`src/app/api/purchases/[id]/route.ts` 的 `calculatePurchaseCost` 同步改为 BigInt 定点累加与除法（与 `purchase-inventory.ts` 的 `weightedAverageCost4` 同口径）；`inventory/route.ts` 的 4 位调用自动享受同一口径。
  - **L-1 离线 `.env` 生成器补齐两项变量**：`jh_erp_env.html` 新增 `SUPERADMIN_SETUP_TOKEN`（可选，留空则首次启动日志打印并持久化随机令牌；填写需 ≥32 位、非占位词、非低熵，校验口径与 `check-jwt-secret.mjs` / `setupTokenEnvProblem` 一致）与 `TENANT_UPLOAD_QUOTA_MB`（默认 `2048`），并同步版本徽章/placeholder 为 `v2.2.78`、配置计数 31 → 33。
  - **L-2 `INSTALL.md` 超管初始化令牌说明**：删掉过时的「重启会重新生成」，改为与 P2 持久化实现一致：随机令牌的 sha256 摘要持久化在 `public.platform_settings.superadmin_setup_state`，重启/多实例沿用同一令牌；遗失时可在 `.env` 设置 `SUPERADMIN_SETUP_TOKEN` 后重启，或清空该列后重启。
  - **L-3 Windows 单元测试可移植性**：`tests/` 中所有 `new URL(..., import.meta.url).pathname`（`backup-script`、`backup-security-hardening`、`v2.1.25-deploy`、`v2.1.61-hark-*` 4 个、`desktop-idle-lock`）改为 `fileURLToPath(new URL(...))`；`tests/ip-location.test.ts` 的 `/geoip/...` 断言改用 `path.join`；`tests/v2.1.86-purchase-return-offset-guards.test.ts` 的 `endsWith` 白名单前统一 `full.replace(/\\/g, '/')`；`tests/v2.1.72-sales-template-and-exit-exclusion.test.mjs` 解析 Python stdout 前把 `\r\n` 归一化为 `\n`。
  - **L-4 2FA 启用 secret 绑定服务端短时票据**：新增 `src/lib/totp-setup-ticket.ts`，`GET /api/auth/2fa` 与 `GET /api/superadmin/security` 生成二维码时把 `secret` 与用途（tenant/superadmin）、`userId`、账套/超管标识和 10 分钟过期时间用 `enc:v1:` AES-256-GCM 加密后写入 HttpOnly、SameSite=Strict、仅限该接口路径的短时 Cookie（无需改数据库 schema）；`POST action=enable` 只认该票据的 `secret`（缺票据/过期/跨用户/自造或篡改 secret 一律 400 并提示重新获取二维码），校验通过并成功开启后立即清除 Cookie；前端请求体保持兼容无需改动。
  - **L-5 初始化状态只读预检**：`ensureSetupTokenState` 在进入写事务前先做一次只读 `platformSetting.findUnique`；状态行已存在、令牌就绪（环境变量或已持久化摘要）且无过期待绑定 TOTP 时直接返回内存状态，不再每次 GET 开启写事务与 advisory lock；仅缺失/过期/需要生成或清理时才进原事务并 double-check。
  - **测试**：新增 `tests/v2.2.78-m1-l5-review.test.ts`（8 项），覆盖 M-1 权限门控、M-2 半分边界与大数值 BigInt 口径及与 `weightedAverageCost4` 对齐、L-1 生成器变量与版本、L-2 文档口径、L-3 可移植性、L-4 票据加解密/篡改/过期/跨身份、L-5 只读预检源码守卫。
- **复审收口 R-1 / R-2 / R-3 修复（2026-12-31，版本号仍 `2.2.78`，服务端/测试）**：
  - **R-1 多规格父库存汇总补齐 `sumMoney`**：`inventory/route.ts`、`purchases/route.ts`、`sales/route.ts` 剩余 3 处 `round2(variants/aggregate.reduce(...))` 改为 `@/lib/money` 的 `sumMoney(...)` 十进制 BigInt 累加，与 N7 的 10 处同口径。
  - **R-2 Windows `tar` 测试可移植性**：`tests/v2.1.62-backup-retry.integration.test.mjs` 改为 `spawnSync('tar', ['-tzf', path.basename(decryptedTar)], { cwd: path.dirname(decryptedTar) })`，避免带盘符的绝对路径被 Windows `tar` 当作远程主机。
  - **R-3 2FA 绑定 GET 复用有效同身份票据**：`src/lib/auth.ts` 新增 `generateTotpSetupForSecret`（原 `generateTotpSetup` 签名与行为不变）；`GET /api/auth/2fa` 与 `GET /api/superadmin/security` 先读取当前身份的有效未过期票据，命中则复用其 `secret` 生成二维码且不覆盖旧票据，缺失/过期/身份不符时才生成新 `secret` 并下发新票据（避免多标签页或重复 GET 作废正在扫描的二维码）。
  - **测试**：新增 `tests/v2.2.78-r1-r3-review.test.ts`（3 项）。
- **Docker 实测报告 F1–F4 修复（2026-12-31，版本号仍 `2.2.78`，部署配置/测试/E2E 脚本）**：F1 两份 compose 的 `app`/`backup` 服务 `cap_add` 补充 `KILL`（让 PID 1 `tini` 能向 `su-exec` 降权子进程转发 `SIGTERM` 实现优雅关闭），并同步 `tests/v2.2.78-hardening.test.ts` 的 L12 断言覆盖两份 compose 的 `app` 与 `backup`；F2 `.dockerignore` 不再排除 `jh_erp_env.html` 供 `Dockerfile.test` 单测容器读取，生产 `Dockerfile` 的 runner 阶段仍只按白名单 `COPY --from=builder`、不会把该文件打进运行镜像（同步更新 `tests/v2.2.77-review-hardening.test.mjs` 断言）；F3 `scripts/e2e/lib.mjs` 新增进程内未消费新鲜 TOTP 辅助 `nextFreshTotp`，`bootstrapSuperAdmin`/`superAdminLogin`/`superAdminReauthFields`（改为异步）及 `e2e-full`、`e2e-auth-logout`、`e2e-v2171`、`e2e-v2172`、`e2e-v2173-audit-fixes`、`e2e-v2175-sensitive-export`、`e2e-v2165-audit`、`e2e-superadmin`（手动备份 `action=run` 与备份策略 `PATCH /api/superadmin/backups`）、`e2e-multiworker-device-invite` 统一改用未消费新鲜 `totpCode` 并适配超管强制 2FA 登录；F4 `tests/v2.1.80-cache-consistency.test.ts` 的 `finally` 改为清理并断言 0 残留后再按原值恢复或删除 `process.env.DATABASE_URL`，最后 `$disconnect()`。

- **F4 真库用例连接串修复（2026-12-31，版本号仍 `2.2.78`，测试）**：仅设 `TEST_DATABASE_URL`（不设 `DATABASE_URL`）运行 `tests/v2.1.80-cache-consistency.test.ts` 时，`src/lib/prisma.ts` 的 `publicPrisma` 在模块求值时已按当时空白的 `DATABASE_URL` 建池，用例查询会回落到 `localhost:5432` 报 ECONNREFUSED；真库用例现在写入 `process.env.DATABASE_URL = TEST_DATABASE_URL` 后先 `await disconnectTenantPrisma('public')` 丢弃旧连接池，再用 `getPrismaForSchema('public')` 重建，`finally` 仍按原值恢复或 `delete process.env.DATABASE_URL` 并断言 0 残留。

- **backup 容器 `docker stop` 后直接 `docker start` 崩溃循环修复（2026-12-31，版本号仍 `2.2.78`，backup 入口脚本/测试）**：`backup` 首次启动会把 `/run/jh-erp-db`、`/home/backup`、`/backups`、`/restore-uploads` 交给 `BACKUP_UID`（默认 1011），在 `cap_drop: [ALL]`（只补 `CHOWN`、`FOWNER`、`DAC_READ_SEARCH`、`SETUID`、`SETGID`、`KILL`，无 `DAC_OVERRIDE`）下，复用容器可写层重启时 root 无法删除/进入非 root 属主的 0700 目录，`backup/entrypoint.sh` 的 `rm -rf /run/jh-erp-db` 报 `Permission denied` 退出 1 并陷入重启循环（整库定时备份静默停摆）。现改为：`prepare_private_role_sql` 在 `rm -rf` 前先用已授予的 `CHOWN` 执行 `chown -R 0:0 "$private_dir"` 收回属主；`/home/backup` 在 `mkdir -p` 准备 rclone 私有配置前先 `chown -R 0:0`；`/backups`、`/restore-uploads` 递归 `chown` 前若属主非 root 也先收回属主，避免重启告警噪声（NAS 禁止 chown 时仍走原告警路径）。新增 `tests/backup-security-hardening.test.mjs` 回归用例覆盖上述先后次序与「仅 CHOWN、无 DAC_OVERRIDE」的 compose 断言。

## v2.2.77 (2026-12-28)

### 首页自定义卡片、依赖/镜像安全升级与边界加固
- **首页经营概况工作台支持自定义卡片**：
  - 新增 `src/lib/dashboard-layout.ts` 与重构 `src/components/modules/DashboardView.tsx`，支持点击「自定义卡片」开关 7 张卡片的显隐、通过拖拽或上下箭头自由组合顺序、在固定三档尺寸（小 `1/4` 宽 / 中 `1/2` 宽 / 大整行宽，列表类卡片限制中/大以防窄列变形）间切换，以及一键「恢复默认」。
  - 布局按用户 ID 自动保存至浏览器 `localStorage`（`jh-erp:dashboard-layout:v1:<userId>`），并新增「最近销售单」卡片（复用 `/api/dashboard` 已返回的 `recentOrders`，展示单号、客户、日期、应收/欠款与收款状态徽标，保持既有全部权限门控不退化）。
- **三端依赖安全修复与同大版本升级（`npm audit` 全 0 漏洞）**：
  - 根目录：`parse5` 升至 `8.1.1`（修复 CVE-2026-133245 / GHSA-wp8c-jm64-5g84）、`overrides` 新增 `mysql2@3.27.0`（修复 CVE-2026-139877 / GHSA-f763-mv98-7rv9），同步升级 `jose@6.3.1`、`lucide-react@1.96.0`、`ip2region.js@3.2.2`、`eslint-config-next@16.5.3`、`eslint@10.17.0`、`tsx@4.23.16`、`typescript7@7.1.2`、`postcss@8.5.35`、`@types/react@19.3.4`、`@types/node@24.19.5` 及 `overrides` 内 `minimatch@11.0.28`、`glob@14.0.9`、`deepmerge-ts@8.0.3`、`effect@3.22.6`。
  - 移动端：延续 Capacitor `9.2.1` 全家桶，升级 `@capacitor/barcode-scanner@4.1.0`、`@types/react@19.3.4` 与 `overrides.tar@8.2.2`。
  - 桌面端：`electron` 升至 `45.8.2`，`overrides.app-builder-lib` 新增 `semver@7.8.6`（修复 CVE-2026-137201 / GHSA-rfgr-cjwv-66j6）并升级 `minimatch@11.0.28`、`tar@8.2.2`、`glob@14.0.9`、`rimraf@6.1.6`。
- **Docker 基础镜像与构建工具升级**：`Dockerfile` / `Dockerfile.test` 全局 `npm@11.21.3`，`docker-compose.yaml` / `docker-compose.local.yaml` 升级至 `postgres:18.7-alpine3.25`，`backup/Dockerfile` 升级至 `alpine:3.25`。
- **首页展示口径、拖拽兼容与空态权限收口**：`DashboardView.tsx` 的「最近销售单」改用 `formatBusinessDate(order.orderDate)` 按东八区展示业务日期，并按 `orderType` 区分退货单（标「退货」+ 负号金额，不显「欠」与收款状态）和报价单（标「报价单」，不显收款状态与欠款）；`today/month` 与 `recentOrders` 的 `receivedAmount` / `unpaidAmount` 改为可选并严格判空门控，消除无 `sensitive.unpaidAmount` 时的假 `¥0.00`；`onDragStart` 补齐 `dataTransfer.setData` 兼容 Firefox 拖拽；按 `canLoadDashboard && hasAnyPermittedCard` 隐藏无可用卡片用户的「自定义卡片」按钮与空态提示。
- **SMTP 多 IP 故障转移预算与 SNI 规范化**：`src/lib/notification-mail.ts` 限制最多尝试 4 个候选 IP 并在 IPv4/IPv6 并存时交错尝试、增加 20 秒总重试预算（仅约束 `connectionTimeout` / `greetingTimeout`，建连成功后的 `socketTimeout` 保持 8 秒完整超时），并统一剥离 FQDN 尾部点号后传入 `tls.servername`。
- **本地离线 `.env` 生成器防锁死与强校验**：`jh_erp_env.html` 导入已有 `.env` 时保留留空的 `DATA_ENCRYPTION_KEY`（未显式开启严格模式或留空 `REQUIRE_DATA_ENCRYPTION_KEY=` 时自动切兼容模式 `0`）与非空短口令（原样保留并标红告警，绝不静默覆盖）；含单引号口令改用双引号并转义 `\` / `"` / `$` / `` ` ``（无损往返）；移除 `Math.random()` 弱随机回退、对齐 `scripts/check-jwt-secret.mjs` 完整强度校验与换行注入拦截，下拉框导入非标布尔值或自定义绑定 IP 时自动归一化/动态追加选项；并将 `jh_erp_env.html` 加入 `.dockerignore`。
- **全端版本同步**：服务端、Windows 桌面端、Android（`versionCode` `2027701`）、iOS 及部署/移动端文档统一同步至 `2.2.77`。
- **源码审查报告 F-01 / F-02 / F-03 修复（2026-12-29，仅服务端，版本号仍 2.2.77）**：
  - **F-01 恢复附件一致性与哈希校验**：`BackupMeta` 新增可选 `attachmentHashes`（SHA-256 hex，兼容旧备份包），备份时为每个附件计算哈希；恢复在数据库事务开始前先校验附件文件名合法、源文件存在可读且哈希一致，把待恢复附件复制到目标账套 `.restore-staging-<uuid>/` 暂存并逐项校验长度与 SHA-256（目标同名文件哈希一致才复用，损坏/不一致用暂存文件覆盖），任一失败立即清理暂存并抛错（数据库零改动）；事务提交后再原子 `rename`（跨设备回退 copy+unlink）切换并如实返回 `attachmentsRestored` / `attachmentsReused`，提交后切换失败抛出 `RestoreAttachmentCommitError`、接口返回 `partial: true` 而非静默成功；恢复前的 `PRE_RESTORE` 保护性快照容忍目标账套自身已缺失的附件，避免被损坏的账套无法用备份救回；恢复切换完成后把已恢复的附件内容同步回共享附件库，避免保护性备份写入损坏同名文件后影响再次恢复。
  - **F-02 备份快照与附件目录扫描竞态**：`listTenantAttachments(schema)` 移入 `RepeatableRead` 事务（第一条查询取定快照之后）执行，并在备份期间持有 per-schema 上传守卫（同进程 `globalThis` 计数）与备份咨询锁协调；孤儿清理与清理扫描在备份进行中直接跳过，跨进程用 `pg_try_advisory_xact_lock(hashtext('jh-erp:tenant-backup:<schema>'))` 避开正在备份的账套；事务内扫描数据库快照行 JSON 中所有 `/api/uploads/` 引用，发现磁盘缺失附件立即中止本次备份（不写入备份记录、不留半成品）；共享附件库写入前也先比对哈希，损坏的同名存储文件原子替换。
  - **F-03 多文件上传批次回滚**：`src/lib/upload.ts` 新增 `saveValidatedUploadBatch` / `removeSavedUpload`，`POST /api/uploads` 整批顺序保存，任一文件校验或落盘失败时自动删除本批次前序已写入的文件与 `.upload-auth` 元数据后再返回错误，不留孤儿文件。
  - **测试**：新增 `tests/v2.2.77-f01-f02-f03-backup-upload.test.ts`（7 项单测）与 `tests/v2.2.77-f01-f02-f03-backup-integration.test.ts`（2 项真库集成，未配置 `TEST_DATABASE_URL` 时跳过）。
  - **源码审查报告 F-NEW-01 / F-NEW-02 修复与三端同大版本小依赖更新（2026-12-29，版本号仍 2.2.77）**：
    - **F-NEW-01 `definedNames` 预检与安全剥离**：`src/lib/xlsx-guard.ts` 新增 `isWorkbookEntryName`、`stripDefinedNamesFromWorkbookXml`、`stripDefinedNamesFromXlsx` 与 `xl/workbook.xml` 扫描。`assertSafeXlsxArchive` 检查 `xl/workbook.xml`（兼容大小写与前导 `/`），解析 `<definedNames>` / `<definedName>`（含命名空间前缀如 `<x:definedName>`），对每个名称提取单元格/整行/整列/3D 引用范围（含 `&#36;` 等实体编码与双引号包裹的工作表名），条目超过 200 个、任一范围超过 `XLSX_MAX_ROWS` / `XLSX_MAX_COLUMNS` / 面积预算（`XLSX_MAX_ROWS * XLSX_MAX_COLUMNS`）或无法识别时直接抛 `XlsxLimitError`（HTTP 400）。`loadGuardedXlsxWorkbook` 在 `workbook.xlsx.load()` 前把 `xl/workbook.xml` 的 `<definedNames>` 整个元素剥离并重建 ZIP（重新计算 CRC 与长度、重排中央目录，其余条目压缩字节原样保留、XML 保持合法），确保 ExcelJS 4.4.0 绝不触发 `definedNames` 逐格展开路径。新增 `tests/v2.2.77-definednames.test.ts`（7 项单测）。
    - **F-NEW-02 桌面端 `tar`**：`desktop/package.json` 的 `overrides` 新增顶层 `"tar": ">=8.2.3"`，并将 `app-builder-lib.tar` 升至 `8.2.3`；`desktop/package-lock.json` 中 `tar` 统一为 `8.2.3`（修复 GHSA-4fq2-59rh-c7cw）。
    - **三端同大版本小依赖更新**：`mobile/` 将 `@capacitor/status-bar` 升至 `9.0.4` 并刷新同大版本间接小版本（保持 `vite@7.3.8`、`@vitejs/plugin-react@5.2.0`、`pdfjs-dist@4.10.38`、`html-to-image@1.11.13`、`typescript@5.9.3`）；根目录同大版本 `npm update` 刷新间接小版本（保持 `prisma@7.10.1`、`typescript@6.0.3` / `typescript7@7.1.2`、`@types/node@24.19.5`、`html-to-image@1.11.13`）；三端 `npm audit` 均 0 漏洞。

## v2.2.76-fix1 (2026-12-26)

### 安全与配置审查收口（V276-M01 ~ V276-L03）
- **Docker `REQUIRE_DATA_ENCRYPTION_KEY` 透传与 `provisioner` 跳过 DEK 校验（V276-M01）**：`docker-compose.yaml` 与 `docker-compose.local.yaml` 的 `app.environment` 补齐 `REQUIRE_DATA_ENCRYPTION_KEY: ${REQUIRE_DATA_ENCRYPTION_KEY:-0}`；`scripts/check-jwt-secret.mjs` 在 `ERP_SERVICE_MODE=provisioner` 时跳过 `DATA_ENCRYPTION_KEY` 告警分支，消除迁移容器启动误告警。
- **非空 `DATA_ENCRYPTION_KEY` 强度校验（V276-M02）**：`scripts/check-jwt-secret.mjs` 对已填写的 `DATA_ENCRYPTION_KEY` 复用 `jwtSecretProblem` 校验长度（≥32）、占位词与低熵，严格模式（`REQUIRE_DATA_ENCRYPTION_KEY=1`）下直接拒启，默认模式下输出 `[ERP][WARN]` 平滑兼容老部署。
- **超管提权成功审计与前置快速限流（V276-L01）**：`POST /api/superadmin/reauth` 签发提权 Cookie 成功时写入 `SUPERADMIN_REAUTH_SUCCESS`（`entityType: 'PlatformAdmin'`）平台审计日志，同步加入超管安全面板查询白名单、中文标签与安全分类，并将 `/api/superadmin/reauth` 纳入 `AUTH_RATE_LIMITED_PATHS`。
- **平台通知中心补齐超管二次验证与 `ip-databases` 缓存头一致（V276-L02）**：`PATCH /api/superadmin/notifications` 接入 `verifyElevatedAccess` + `verifySuperAdminReauth`，前端 `PlatformNotificationCenter.tsx` 与 `NotificationCenterPanel.tsx` 接入 `SuperAdminReauthDialog`；`src/app/api/superadmin/ip-databases/route.ts` 三处 `readJsonBody` 错误返回补齐 `withNoStore(...)`。
- **十进制求和与保存锁收口（V276-L03）**：`src/app/api/export/excel/route.ts`（客户欠款表合计）、`src/app/api/products/[id]/route.ts`（事务外预估与事务内持锁重算）与 `src/app/api/products/import/route.ts` 的多规格汇总库存改用 `sumMoney(...)` 直接十进制求和，并同步更新 `v2.1.96` 与 `v2.0.8` 静态锁/库存单测；`NotificationCenterPanel` 的 `beforeSave()` 移入 `try/finally` 内确保异常时锁复位。

## v2.2.76 (2026-12-26)

### 安全与一致性加固（超管重认证补齐、密钥平滑校验与全业务十进制舍入）
- **超级管理台高危写操作统一二次验证**：
  - 新增 `POST /api/superadmin/reauth`（`src/app/api/superadmin/reauth/route.ts`），校验超管登录密码（及 2FA 动态口令）后签发 60 秒有效的 `erp_elevated` HttpOnly Cookie（绑定 `userId` 与 `sessionId`），供二进制流上传等无法在请求体携带密码的高危操作使用。
  - `PATCH /api/superadmin/runtime-settings` 与 `POST`/`PUT`/`DELETE /api/superadmin/ip-databases` 全部接入 `verifyElevatedAccess` + `verifySuperAdminReauth` 双通道校验（二进制上传未提权时返回 `403 requireReauth: true`）。
  - 前端 `SuperAdminWorkspace.tsx` 向 `PlatformBackupSettings.tsx` 与 `IpDatabaseManager.tsx` 透传 `totpEnabled`，两处保存、上传、下载、改序与删除前统一弹出 `SuperAdminReauthDialog`；同步更新 E2E 脚本 `e2e-multiworker-device-invite.mjs`、`e2e-v2165-audit.mjs` 与单测 `tests/v2.1.18-ip-databases.test.ts`。
- **`DATA_ENCRYPTION_KEY` 平滑强校验**：`scripts/check-jwt-secret.mjs` 在 `JWT_SECRET` 校验通过后检查 `DATA_ENCRYPTION_KEY`——默认向后兼容不阻断老部署升级，未配置独立密钥或与 `JWT_SECRET` 相同时在启动日志输出醒目 `[ERP][WARN]` 提示；同时支持通过环境变量 `REQUIRE_DATA_ENCRYPTION_KEY=1` 开启严格拒启模式（推荐新部署开启），并在 `.env.example` 补充说明。
- **剩余业务路径统一十进制 `round2`**：将 `src/app/api/export/excel/route.ts`（客户欠款合计）、`src/app/api/customers/import/route.ts`、`src/app/api/products/[id]/route.ts`、`src/app/api/products/import/route.ts` 以及移动端 `mobile/app/src/pages/Inventory.tsx`、`mobile/app/src/pages/SalesEditor.tsx` 残留的 `Math.round(x * 100) / 100` 全部替换为十进制 BigInt `round2`（`mobile/app/src/lib/order-lines.ts` 导出 `round2` 供页面复用）。
- **备份锁文件权限收紧**：`backup/backup.sh` 创建锁文件后同步收紧为 `chmod 600`（位于 `0700` 权限的 `BACKUP_DIR` 内）。
- **版本号对齐**：服务端、Windows 桌面端、Android（`versionCode` `2027601`）与 iOS 统一升至 `2.2.76`。

## v2.2.75-fix8 (2026-12-26)

### 安全审查收口（前端/移动端十进制舍入对齐与备份锁路径收敛）
- **前端与移动端统一十进制 `round2`**：将 `src/components/modules/SalesOrderEditor.tsx`、`src/components/modules/ProductEditor.tsx`、`src/components/modules/ProductDetailView.tsx` 中残留的 `Math.round(x * 100) / 100` 统一替换为 `@/lib/money` 的十进制 BigInt `round2`；同步将 `mobile/app/src/lib/order-lines.ts` 的 `round2` 升级为与服务端完全一致的十进制 BigInt 实现，消除 `1.005` 等半分数边界在前后端及三端间的 1 分偏差。
- **备份锁文件迁入私有 `BACKUP_DIR`**：`backup/backup.sh` 默认锁文件路径从共享 `/tmp/jh-erp-backup.lock` 改为权限 `700` 的 `${BACKUP_DIR}/.jh-erp-backup.lock`（仍支持通过环境变量 `BACKUP_LOCK_FILE` 显式覆盖），消除 `/tmp` 符号链接抢占风险。

## v2.2.75-fix7 (2026-12-26)

### 隔离上机验收最终收口（旧版无 `sessionId` 超管令牌口径对齐）
- **明示并对齐 fail-closed 策略**：保持 `src/lib/auth.ts` 中 `if (!parsed.sessionId) return null;` 的严格服务端会话校验——v2.0.9 及更早版本签发的无 `sessionId` 超管 JWT 升级后直接返回 `401` 失效（须重新登录获取带 `sessionId` 的新会话），`POST /api/auth/logout` 仍正常返回 `200` 并清理 Cookie。同步更新 `scripts/e2e/e2e-auth-logout.mjs` 断言与 `AI-AGENT-HANDOFF.md` 说明。

## v2.2.75-fix6 (2026-12-26)

### 隔离上机验收阻断修复
- **TypeScript 闭包空值收窄（TS2345）**：`src/lib/notifications.ts` 在进入异步通知闭包前以局部 `const` 捕获经 `hasUsableSecret` 收窄的 `telegramToken`、`telegramChatId`、`webhookUrl`，修复 `tsc` / `next build` 类型检查失败。
- **ESLint `prefer-const` 修复**：`src/lib/ip-location.ts` 将 `let task!` 改为 `const task`，消除 lint 报错。
- **停用租户锁定通知与单测对齐**：`src/app/api/auth/login/route.ts` 停用租户失败分支补齐 `notifyLoginFailureAtLockout` 回调，并同步更新 `tests/v2.0.9-notifications-security.test.ts` 失败计数分支断言（`8 === 8`）。
- **Prisma 数组事务惰性 `PrismaPromise` 兼容**：`src/lib/prisma.ts` 改用 `WeakMap` + 惰性 `Proxy` 包装 `$queryRaw` / `$executeRaw` 返回值，独立 `await` 时追踪在途操作计数，传入 `$transaction([...])` 时自动解包还原为原生 `PrismaPromise`，修复真库数组事务集成测试失败。

## v2.2.75-fix5 (2026-12-26)

### 测试断言最终同步（T-01 ~ T-02）
- **移动端单测版本号正则同步（T-01）**：`mobile/tests/mobile-app.test.mjs` 第 314、368 行正则 `2\.2\.73` 同步更新为 `2\.2\.75`。
- **Windows 提权取消退出码单测同步（T-02）**：`tests/v2.2.66-print-plan-b.test.ts` 第 156 行更新为匹配 `spawnElevatedRegisterForms` 中的 `if (code === 1223) return done({ ok: false, error: 'cancelled' });`。

## v2.2.75-fix4 (2026-12-26)

### 隔离复查收口（F3-01 ~ F3-03）
- **单测断言同步（F3-01）**：`tests/login-attempt-lockout.test.ts` 同步更新邀请码限流 4 参数断言（含 `windowMinutes`），修复全量单测回归。
- **防爆破并发清理竞态修复（F3-02）**：`src/lib/login-attempts.ts` 后台 1% 抽样清理增加 `updatedAt < staleBefore` 条件，并在 `recordLoginAttemptFailure` 事务内 `FOR UPDATE` 未命中时直接重建计数行，消除并发删行导致的非重试 500。
- **GeoIP 异步单飞与热重载代次保护（F3-03）**：`src/lib/ip-location.ts` 改用 `Promise.resolve().then(() => open(file))` 并在 `finally` 按引用匹配删除 `mmdbPending`，消除同步抛错残留死 Promise；查询入口校验 `lookupGen`，防止跨热重载代次的旧结果写入新 `locationCache`。
- **版本号文档与单测全量对齐**：同步更新 `INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md` 以及 `tests/v2.1.58-mobile-version-policy.test.mjs`、`mobile/tests/android-client.test.mjs`、`mobile/tests/mobile-app.test.mjs` 中的 `2.2.75` / `2027501` 版本口径。

## v2.2.75-fix3 (2026-12-26)

### 全仓深挖收口（N-01 ~ N-05）
- **保留名校验对齐（N-01）**：`src/lib/tenant-registry-sync.ts` 的 `buildTenantRegistryPatch()` 补齐 `superadmin` 保留名称拦截，防止已有账套改名为 `superadmin`。
- **会话与防爆破表自动清理（N-02）**：`src/lib/device-sessions.ts` 在新建设备会话时清理过期或撤销超过 30 天的历史记录；`src/lib/login-attempts.ts` 按 1% 抽样异步清理超过 24 小时且已解锁的陈旧记录。
- **邀请码防爆破窗口（N-03）**：`src/lib/registration-invite.ts` 向 `recordLoginAttemptFailure` 传入固定 15 分钟计数窗口，避免共享出口 IP 跨月累计误锁。
- **GeoIP 异步非阻塞加载（N-04）**：`src/lib/ip-location.ts` 将 MMDB 读取由 `readFileSync` 改为 `fs/promises.readFile` 并配合单飞 Promise 缓存，避免首次加载或热重载大库阻塞主线程。
- **移动端认证路径扩展防误登出（N-05）**：`mobile/app/src/lib/api.ts` 的 `AUTH_PATHS` 预置 `/api/auth/password`、`/api/auth/2fa`、`/api/auth/device-recovery`、`/api/settings/system-init/access`。

## v2.2.75-fix2 (2026-12-26)

### 一致性微调
- **桌面端打印 IPC `deviceName` 校验对齐**：`desktop/main.js` 中 `print-html` 与 `print-native` 同步补充 ASCII 控制字符拦截，与 `register-paper-forms` 保持一致。
- **PowerShell 提权 `-Printer:` 冒号绑定**：`desktop/native-print.js` 改用 `-Printer:${printerName}` 传参，消除打印机名以 `-` 开头时的参数名解析歧义。

## v2.2.75-fix1 (2026-12-26)

### 细节与边界微调（V75-01 ~ V75-05）
- **Windows UAC 提权转义与脚本边界（V75-01）**：`desktop/native-print.js` 新增标准 `CommandLineToArgvW` 参数转义 `quoteWindowsArg` 并修正 `resolveElevatedNativeDir` 对 `app.asar.unpacked` 的幂等判断；`desktop/main.js` 拦截含控制字符的 `deviceName`；`jh-gdi-print.ps1` 在 `registerForms` 模式禁止传入 `$Cache/$Job/$Result/$HashOut` 且 `catch` 分支不写文件。
- **提权注册纸型 UI 提示修复（V75-02）**：`PaperPrinterSettings.tsx` 在提权成功未返回具体计数时展示「已完成常用针打纸型注册（241×139.7 / 93.1 / 279.4mm）」，不再误显示「新增 0 个、已存在 0 个」。
- **系统初始化 409 锁冲突、附件弱 ETag 协商格式与对账导出文件名清洗（V75-03 ~ V75-05）**：`system-init/route.ts` 补齐租户备份锁冲突 `409` 返回；`uploads/[filename]/route.ts` 弱 ETag 纳入协商后的 `contentType`；`finance/reconciliation/export/route.ts` 剥离控制字符并按码点截断超长往来单位名。

## v2.2.75 (2026-12-26)

### 深度复查残余风险与边界收口（R-01 ~ R-08）
- **Windows UAC 提权链彻底加固（R-01）**（`desktop/native-print.js`、`desktop/native/jh-gdi-print.ps1`、`desktop/native/JhGdiPrint.cs`）：`elevate: true` 严格 fail-closed 仅允许 `registerForms` 且必须命中只读解包目录，绝不静默回退 `%APPDATA%`；不再传入 `-Cache/-Job/-Result/-HashOut`，改由只读 `JhGdiPrint.cs` 纯内存 `Add-Type` 编译并经 `[JhGdiPrint]::RunRegisterForms($Printer)` 无文件 I/O 执行，仅靠进程退出码回报结果，彻底消除提权 DLL TOCTOU 与管理员任意文件覆写风险。
- **超管端解封与重置密码锁键统一（R-02）**（`src/lib/auth.ts`、`src/app/api/users/route.ts`、`src/app/api/tenants/[id]/users/route.ts`）：抽离统一 `buildTenantLoginLockKeys()`，同步修复超管端 `reset_password` 与 `unlock_login` 漏清 `user:tenant:` 与 `user:desktop-unlock:` 锁定键的问题。
- **备份导入子表行数上限与锁冲突提示（R-03、R-08）**（`src/lib/backup-restore.ts`、`src/app/api/settings/backup/import/route.ts`、`src/app/api/auth/login/route.ts`）：`MAX_BACKUP_IMPORT_ROWS = 200_000` 同步计入 `salesOrders`/`purchaseOrders`/`stocktakeOrders`/`purchaseReturns` 的全部嵌套 `items` 与 `allocations`；备份导入遇租户备份锁冲突明确返回 `409`；停用租户触发第 5 次登录失败时返回 `429` 锁定提示。
- **数据库原生 SQL 在途追踪与系统初始化事务超时（R-04）**（`src/lib/prisma.ts`、`src/app/api/settings/system-init/route.ts`）：`transactionAwareClient` 同步包装 `$queryRaw`/`$executeRaw`/`$queryRawUnsafe`/`$executeRawUnsafe` 的 `prismaInFlightOps` 计数与时间戳刷新；系统初始化清空 19 张业务表事务配置 `{ maxWait: 15_000, timeout: 120_000 }`。
- **桌面端打印锁竞态、附件弱 ETag 与日志编码边界（R-05、R-06、R-07）**（`desktop/native-print.js`、`src/app/api/uploads/[filename]/route.ts`、`scripts/peer-stamp.cjs`）：`showDialog` 仅在锁内确认 `expectedCacheHash` 有效时才放锁启动弹窗，需重编译 DLL 时在锁内完成；附件接口改用 `O(1)` 弱 ETag 并在 200 响应正常下发，消除 SHA-256 开销与 304 死代码；`peer-stamp.cjs` 仅对 `hex`/`base64`/`base64url` 做字节解码，修复 `utf16le`/`ucs2` NUL 乱码并对未知编码透传原生处理。

## v2.2.74 (2026-12-26)

### 安全审计与稳定性全面加固
- **Prisma 连接池与密文扫描加固**（`src/lib/prisma.ts`）：在 `$allOperations` 与 `$transaction` 中维护每租户在途操作计数 `prismaInFlightOps` 并实时刷新最近使用时间，仅在无在途请求/事务、无活跃连接且超出宽限期时淘汰非 `public` 租户客户端，同时新增低频后台回收定时器；为密文非分批扫描路径增加 50,000 行上限熔断防 OOM。
- **登录防爆破与提权会话收口**（`src/app/api/users/route.ts`、`src/app/api/auth/login/route.ts`、`src/lib/auth.ts`、`src/lib/system-init-access.ts`、`src/app/api/auth/reauth/**`）：管理员重置员工密码时同步清理 `user:tenant:`、`user:desktop-unlock:` 及历史锁定键；停用租户登录失败亦计入防爆破计数；租户/超管登录成功统一清理残留提权与系统初始化 Cookie；提权令牌与系统初始化令牌绑定 `deviceSessionId` / `sessionId`。
- **备份锁与导入导出加固**（`src/lib/tenant-backup.ts`、`src/app/api/settings/backup/**`、`src/app/api/settings/system-init/route.ts`、`src/lib/backup-restore.ts`、`src/lib/import-jobs.ts`、`src/app/api/export/excel/route.ts`）：将 JSON 备份导入与系统初始化的保护性备份和删表重建事务合并纳入同一次 `withTenantBackupLock` 临界区；补齐 `customerOpeningDebts` ID 校验与 20 万行导入上限；导出取消 `null, 2` 缩进降低内存峰值；账套物理备份表清单收窄为 `relkind = 'r'`；补齐 Excel 历史持久化告警日志与导入测试清理。
- **通知派发、附件鉴权与日志基础加固**（`src/lib/notifications.ts`、`backup/backup.sh`、`src/app/api/notifications/tenant/route.ts`、`src/app/api/superadmin/notifications/route.ts`、`src/lib/upload-access.ts`、`src/app/api/uploads/[filename]/route.ts`、`src/lib/access-guard.ts`、`scripts/peer-stamp.cjs`）：多通知渠道改为 `Promise.allSettled` 并行派发并提升 `backup.sh` 告警超时至 15 秒；Webhook 修改 URL 时无论启用状态均校验 DNS；附件鉴权改为按命中率短路顺序查库并在常规 `no-store` 请求跳过冗余 SHA-256 ETag；`X-Forwarded-For` 复用严格 IPv4/IPv6 解析；`peer-stamp.cjs` 改用 `StringDecoder` 修复 `Uint8Array`、非 UTF-8 编码与跨分片中文乱码。
- **Windows 桌面端与移动端加固**（`desktop/package.json`、`desktop/native-print.js`、`desktop/main.js`、`desktop/native/JhGdiPrint.cs`、`mobile/android/.../TokenStore.java`、`mobile/ios/.../ServerStore.swift`）：桌面端通过 `asarUnpack` 解包原生打印脚本，UAC 提权优先执行只读安装目录脚本；`showDialog` 打印改为短时持锁校验缓存后放锁执行；ZIP 分块导出在弹窗前原子占槽防止并发绕过；`JhGdiPrint.cs` 不再向前端泄露异常完整堆栈并记录 `SetHdevmode` 告警；Android/iOS 令牌存储修复瞬时异常清旧值与 `SecItemAdd`/`SecItemUpdate` 状态码检查。

> 本文件保存 v2.1.57 及更早版本 INSTALL.md 中的历代变更说明与历史部署/升级记录（自 v2.1.58 起从 INSTALL.md 移出，原文未删改，仅供查阅历史）。
> **不要按本文件中的旧版本号、旧角色 schema 版本或旧步骤部署当前版本**；当前全新安装请以 INSTALL.md 为准，开发交接见 AI-AGENT-HANDOFF.md。

## v2.2.73 (2026-12-25)

### 全量日志时间戳 + 历史边界缺陷修复 + 性能/架构优化 + ESLint 零告警（版本号迭代至 2.2.73）

1. **全链路容器与服务日志逐行时间戳**（`scripts/peer-stamp.cjs`、`docker-entrypoint.sh`、`database/db-entrypoint.sh`）
   - 在 `peer-stamp.cjs` 预加载入口拦截 `process.stdout.write` / `process.stderr.write`，为每一行非空输出自动补齐本地 `YYYY-MM-DD HH:mm:ss` 前缀（已带时间戳的行自动跳过，支持 `JH_LOG_TIMESTAMPS=0` 关闭）。
   - `docker-entrypoint.sh` 与 `database/db-entrypoint.sh` 统一使用 `log_ts` / `log_err` 辅助函数输出 `[ERP]` 与 `[JH-ERP]` 日志，并将 `schema-provisioner.mjs` 纳入 `peer-stamp.cjs` 预加载。
2. **业务与端侧历史边界缺陷修复**
   - **采购单编辑负库存净变动预检**（`src/app/api/purchases/[id]/route.ts`）：禁止负库存时改按多规格/单规格净变动（`当前库存 - 旧入库 + 新入库`）校验，避免合法调减采购单因中间态回滚被误拒。
   - **销售导入停用客户拦截**（`src/app/api/sales/import/route.ts`）：预校验阶段显式拦截已停用客户名称，防止重复创建同名客户。
   - **过期令牌退出登录放行**（`src/proxy.ts`）：将 `/api/auth/logout` 加入公开路径白名单（仍受 CSRF 与 IP 限流保护），确保 JWT 过期或缺失时仍可清理客户端 Cookie。
   - **Android 并发打印防中断**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：打印任务进行中拒绝并发新打印请求，避免误释放正在渲染的 `printWebView`。
   - **移动端 Blob URL 延迟回收**（`mobile/www/erp-mobile-bridge.js`）：缓存淘汰时如仍被 DOM 引用则加入待回收队列，待脱离文档后自动 `revokeObjectURL`，避免内存泄漏。
   - **长单据分享图画布像素上限**（`src/lib/share-image.ts`）：预览与生成统一限制画布总像素 `<= 14,000,000` 且单边 `<= 8192`，防止超长单据触发浏览器 Canvas OOM。
   - **桌面端图片 ZIP 并发传输上限**（`desktop/main.js`）：限制同时活跃传输会话不超过 5 个。
   - **Windows 原生 GDI 打印测量缓存与 JSON 边界保护**（`desktop/native/JhGdiPrint.cs`）：`WrapLines` 按文本缓存宽度测量值，`Json.Strng` 补充转义/Unicode 越界检查。
3. **性能与架构优化**
   - **租户列表统计并发池**（`src/app/api/tenants/route.ts`）：限制并发统计为 4 路，避免租户数量增长时瞬时打满数据库连接池。
   - **多租户 PrismaClient 连接池 LRU 上限**（`src/lib/prisma.ts`）：限制最多缓存 64 个账套客户端，超出时按 LRU 淘汰并异步 `$disconnect()`（永不淘汰 `public`）。
   - **登录成功通知非阻塞化**（`src/app/api/auth/login/route.ts`）：超管与租户登录成功后的 IP 归属地查询及通知派发改为后台异步执行，不再阻塞登录响应。
   - **财务与销售导出行数上限**（`src/app/api/finance/orders/export/route.ts`、`src/app/api/sales/route.ts`）：单次导出超过 30,000 行返回 HTTP 400 并提示缩小筛选范围。
   - **租户备份解压防炸弹与 `ctid` 游标分页**（`src/lib/tenant-backup.ts`）：`gunzipSync` 限制最大解压 512MB；备份导出由 `OFFSET` 改为 `ctid > $1::tid` 游标分页，消除大表 `O(N^2)` 扫描退化。
   - **MMDB 元数据缓存**（`src/lib/ip-geo-store.ts`）：按路径、大小、修改时间缓存 MMDB 元数据（上限 16 项），避免重复同步整文件读盘。
   - **CSP 样式表规则上限裁剪**（`src/lib/csp-style-sheet.ts`、`src/lib/csp-nonce.tsx`）：规则数超过 20,000 条时按最旧优先裁剪至 80%，防止长会话样式表无限膨胀。
   - **打印测量依赖收敛与编辑器撤销合并**（`src/components/print/PrintRenderer.tsx`、`src/components/print/PrintTemplateEditor.tsx`）：使用 `sheetsSignature` 替代数组引用依赖；400ms 内连续属性微调自动合并撤销栈。
4. **ESLint 零告警清理**（`src/app/api/products/route.ts`、`src/app/api/purchases/returns/route.ts`、`src/app/api/purchases/returns/[id]/route.ts`）
   - 移除 3 处历史未使用变量与导入（`canSeeRemark`、`PaymentStatus`），全仓库 `npm run lint` 达到 0 warning。

## v2.2.72 (2026-12-25)

### 安全与稳定性加固 + 新版本一键更新（版本号同步迭代至 2.2.72）

1. **PDF HTML 净化孤立 UTF-16 代理项纵深防护**（`src/lib/pdf-html-sanitizer.mjs`）
   - 新增并导出 `sanitizeLoneSurrogates()`（优先调用原生 `String.prototype.toWellFormed()`，并保留线性兜底实现），在 `sanitizePdfHtmlDetailed()` 调用 `parseFragment()` 前将未配对高/低代理项替换为 `U+FFFD`、保留合法代理对（如 emoji），彻底规避 `parse5@7.3.0` 遇到连续低代理项（如 `\uDC00\uDC00`）抛出未捕获 `RangeError` 的拒绝服务漏洞（CVE-2026-133245）。
2. **PDF 导出 `filename` 长度上限与字符白名单清洗**（`src/app/api/export/pdf/route.ts`）
   - 新增 `sanitizePdfFilename()`，剥离控制字符与文件系统/响应头非法字符（`\ / : * ? " < > |`、`..`），按 Unicode 码点截断基础文件名使最终文件名不超过 120 字符（含 `.pdf`），防止超长中文文件名经 `encodeURIComponent` 膨胀后触发 Node 16KB 响应头上限导致 500。
3. **孤儿上传文件清理入口补齐显式 Schema 白名单校验**（`src/lib/upload-orphan-sweeper.ts`）
   - 在导出函数 `collectReferencedUploadNames(schema)` 入口显式调用 `isValidTenantSchema(schema)`，与 `product-image-orphan-cleanup.ts` 对齐，为 `$queryRawUnsafe` 拼接提供入口级纵深防御。
4. **顶部栏服务端新版本提醒与一键刷新更新（承接 v2.2.71-fix4/fix5/fix6）**（`src/app/api/version/route.ts`、`src/lib/app-update-check.ts`、`src/components/ServerUpdateButton.tsx`、`src/proxy.ts`、`src/lib/use-session-guard.ts`、`src/components/ErpWorkspace.tsx`、`src/components/SuperAdminWorkspace.tsx`）
   - 租户与超管工作台顶栏新增版本/构建号变更检测与一键清缓存刷新按钮；`GET /api/version` 放行超管登录态；修复超管一键刷新与桌面端菜单刷新误触 `pagehide` 退出登录的问题（一次性 10 秒 TTL 豁免，不影响真实关页撤销）。

## v2.2.71 (2026-12-24)

### 全量深度审查与缺陷修复（版本号同步迭代至 2.2.71）

1. **手机端 `table-fixed` 表格固定「操作」列宽错乱修复**（`src/app/globals.css`）
   - 在 `<= 767px` 移动端下将 `.erp-list-table.table-fixed` 切换为 `table-layout: auto !important`，并将操作列 `th:last-child` 设为 `width: 1% !important`（配合 `white-space: nowrap`），彻底解决此前 `table-fixed + width: auto` 在隐藏列或宽表场景下操作列撑占半屏或塌陷裁切的问题。
2. **Windows 桌面端超级管理员控制台补齐「客户端菜单」**（`src/components/SuperAdminWorkspace.tsx`）
   - 补齐因隐藏原生菜单栏而缺失的顶栏客户端菜单按钮（支持点击外部与 `Escape` 关闭，提供「切换服务器地址 / 刷新页面 / 放大 / 缩小 / 重置缩放」完整入口）。
3. **iOS 顶部安全区视觉衔接修复**（`src/components/ErpWorkspace.tsx`）
   - 将 `pt-[env(safe-area-inset-top)]` 从浅灰根容器移至深蓝 `<header>`，消除 `viewportFit: 'cover'` 下 iOS 刘海/灵动岛区域在深蓝顶栏上方露出的浅灰条。
4. **桌面端锁屏遮罩与服务器设置页顶栏高度对齐 WCO 环境变量**（`src/components/DesktopIdleLockGate.tsx`、`desktop/setup.html`）
   - 统一改用 `desktop-titlebar-header` 及 `max()` / `clamp()` 保护的 `env(titlebar-area-height)` / `env(titlebar-area-width)`，确保缩放或大字号下与原生窗口按钮精准对齐。
5. **账套备份读取解析加固**（`src/lib/tenant-backup.ts`）
   - 为 `readBackupContent` 的元数据 `JSON.parse` 补充异常捕获，并校验 `D\t` 数据行分隔符下标，防止损坏备份文件触发未包装异常或静默截断。

## v2.2.70 (2026-12-24)

优化销售单明细导出体验并修复批量操作下拉菜单交互问题，同步升级全端版本号至 `2.2.70`（Android 默认 `versionCode` `2027001` / iOS Build 1，最低兼容 App 仍为 `2.1.38`，不改数据库角色 schema 版本 `8`、表结构或 `.env` 必填项）：

- **自定义导出销售单明细优化**（`SalesOrderListView.tsx`、`src/app/api/export/excel/route.ts`、`src/lib/sales-export-summary.ts`）：
  - 字段名与导出 Excel 表头由「原价/单价」统一简化为「单价」。
  - 导出弹窗新增「合计」勾选项（自动记忆选择）；勾选后会在清单末尾自动追加合计行（首列「合计：」、合并列中文大写金额公式与缓存结果、金额列 `SUM` 汇总与 `¥#,##0.00` 格式），并兼容任意列组合与排序。
- **修复批量操作菜单点击空白处不收回**（`SalesOrderListView.tsx`）：为销售单、销售退货单、报价单列表的「批量操作」下拉菜单补充外部点击（`mousedown` / `touchstart`）与 `Escape` 键自动关闭逻辑。
- **全站搜索框一键清空并恢复全部列表**（`src/components/SearchClearButton.tsx` 及 10 个列表/查价视图）：搜索框有输入内容时在末尾自动显示清除图标 `×`，点击立即清空关键词并回退到未搜索状态。
- **Windows 桌面端导出/下载后自动定位文件**（`desktop/main.js`）：导出 Excel/CSV/PDF/图片/ZIP 完成后自动打开 Windows 资源管理器并高亮选中目标文件（校验窗口来源、同源链与锁屏态）。
- **单据列表「单据编号」列解锁为可隐藏**（`SalesOrderListView.tsx`、`ColumnConfigModal.tsx`）：取消销售单、销售退货单、报价单自定义列配置中「单据编号」的必选锁定，同时保留至少显示 1 列的兜底保护。
- **修复手机浏览器端上下遮挡/划不动与表格「操作」列过宽**（`ErpWorkspace.tsx`、`src/app/globals.css`）：移动端工作台外壳改为 `fixed inset-0` 贴合真实可视视口，根治 iOS Safari/Brave 等浏览器因 `100vh` 视口跳动导致的顶栏或底部导航被顶出屏幕且无法回滑的问题；同时收紧手机端列表右侧「操作」列内边距与按钮尺寸，避免 44px 全局最小按钮宽度撑占半屏。
- **Windows 桌面端顶部三行合并为单行融合标题栏**（`desktop/main.js`、`desktop/preload.js`、`desktop/setup.html`、`ErpWorkspace.tsx`、`SuperAdminWorkspace.tsx`、`src/app/login/page.tsx`、`DesktopIdleLockGate.tsx`、`globals.css`）：启用 `titleBarStyle: 'hidden'` + 深蓝 `titleBarOverlay`（44px）并默认隐藏原生菜单栏，将窗口拖拽与最小化/最大化/关闭按钮直接融入顶部深蓝主栏，同时在顶栏右侧提供紧凑「客户端菜单」（切换服务器地址 / 刷新页面 / 放大 / 缩小 / 重置缩放）并保留全部快捷键。

## v2.2.69 (2026-12-23)

修复 Windows 实机验证发现的横向对账单打印排版问题，并在销售单/退货单/报价单列表「批量操作」中新增批量打印功能，同步升级版本号至 `2.2.69`（Android 默认 `versionCode` `2026901` / iOS Build 1，最低兼容 App 仍为 `2.1.38`，不改数据库角色 schema 版本 `8`、表结构或 `.env` 必填项）：

- **对账单/报表打印防页脚重叠与防数字折行**：`desktop/main.js`（`fitWidthCss`）与 `src/lib/print-layout.ts`（`REPORT_FIT_WIDTH_CSS`）补齐容器与表格元素 `height: auto !important; max-height: none !important; min-height: 0 !important;` 覆盖 `serializeElementWithComputedStyles` 固化的屏幕像素高度，彻底消除表格换行撑高后底部「累计总欠款 / 客户签字」与「合计」行重叠；同时压缩打印单元格内边距与字号（`4px` / `10.5px`）并对金额/日期单元格（`td.font-mono` / `td.text-right` / `td.whitespace-nowrap`）保持 `white-space: nowrap !important`，杜绝金额数字被从中间折成两行。
- **列表「批量操作」新增批量打印单据**：`SalesOrderListView.tsx` 在「批量操作」下拉菜单新增「批量打印单据」（按 `sales.print` 权限门控，单次上限 50 张），新增 `BatchPrintOrdersModal.tsx` 与公共上下文模块 `src/lib/order-print-context.ts`；支持选模板/打印机/字体/份数/横向开关、跨页勾选补齐详情、实时进度与中途停止；Windows 桌面端走原生 GDI（失败自动回退 Chromium）逐单静默直发，浏览器与移动端自动合并为单次打印任务并自动标记「已打印」。
- **Windows 客户端图标与移动端统一**：`desktop/assets/icon.ico` 由 iOS/Android 1024×1024 主图标重新生成为多分辨率（16–256px）圆角透明图标，三端视觉保持一致。

## v2.2.68 (2026-12-23)

收口 v2.2.67 终审的 4 项低危体验与运维细节，发布终版 `2.2.68`（服务端、Windows 桌面端与移动 App 同步为 `2.2.68`，Android 默认 `versionCode` `2026801` / iOS Build 1，最低兼容 App 仍为 `2.1.38`，不改数据库角色 schema 版本 `8`、表结构或 `.env` 必填项）：

- **#1 打印模板编辑器接入本机字体刷新按钮**：`PrintTemplateEditor.tsx` 字体下拉框旁新增桌面端「刷新本机字体列表」按钮，点击调用 `getSystemFonts({ refresh: true })` 绕过进程缓存，运行中新装 Windows 字体无需重启客户端即可选用。
- **#2 低库存商品 Excel 导出超限口径统一**：`src/app/api/export/excel/route.ts` 的 `lowStockOnly` 分支由 `LIMIT 30000` 静默截断升级为 `LIMIT 30001` 判超限返回 HTTP `400`，与常规商品/销售单/往来单位导出上限提示保持一致。
- **#3 Docker 启动按需 `chown` 优化**：`docker-entrypoint.sh` 在 `uploads` 与 `tenant-backups` 顶层目录属主已为 `nextjs:nodejs` 时跳过重复递归 `chown -R`（大文件量 NAS 重启更快），首次初始化或设置 `ERP_FORCE_CHOWN=1` 时仍完整修复归属。
- **#4 文档笔误修正**：修正 `AI-AGENT-HANDOFF.md` 中旧 iOS Tag 标注。

## v2.2.67 (2026-12-23)

收口 v2.2.66 审查检出的报表打印窄纸适配、Excel 导出超限保护与系统字体缓存刷新问题，并修复相关单测与移动端裸 Node 导入回归，同步升级服务端、Windows 桌面端与移动 App 至 `2.2.67`（Android 默认 `versionCode` `2026701` / iOS Build 1，最低兼容 App 仍为 `2.1.38`），不改数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项：

- **#1 报表打印窄纸自适应与浏览器回退统一**：`desktop/main.js` 将 `fitWidthCss` 选择器提升至 `html body [class*="jh-pdf-"]` 覆盖 `.jh-pdf-N` 优先级，并对 `fitToPageWidth && landscape` 补全 `@page { size: landscape; }`；`src/lib/print-layout.ts` 新增零外部导入依赖的 `REPORT_FIT_WIDTH_CSS` 与 `buildReportBrowserPrintHtml`（内置 `<title>` HTML 转义，保持裸 Node 24 直接导入兼容），`ReconciliationView`、`CustomersView`、`FinanceOrderPrintModal` 的浏览器回退打印统一切换复用。
- **#2 Excel 导出超限显式拦截**：`src/app/api/export/excel/route.ts` 移除勾选超过 2,000 条 ID 时的静默截断，改为返回 HTTP `400` 提示分批操作；并为全量导出增加上限保护（销售单 10,000 单、商品与往来单位各 30,000 行）。
- **#3 系统字体列表支持按需刷新缓存**：`desktop/main.js`（`get-system-fonts`）与 `desktop/preload.js` 支持传入 `{ refresh: true }` 绕过进程内缓存重新枚举本机字体，默认无参调用保持向后兼容。

## v2.2.66 (2026-12-22)

按「方案 B」全面升级 Windows 桌面端、原生 GDI 与网页打印链路，解决二等分/三等分连续纸走纸偏位、无法弹出系统打印框、无法选用本机系统字体及无条件注入 3MB 内置字体的问题；同步升级版本号至 `2.2.66`（Android 默认 `versionCode` `2026601` / iOS Build 1，最低兼容 App 仍为 `2.1.38`），不改数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项：

- **#1 原生 GDI 自定义纸型两级兜底与横向透传**：`desktop/native/JhGdiPrint.cs` 在未匹配到预注册表单（`RawKind == 0`）时显式向 `DEVMODEW` 写入 `DMPAPER_USER` / `dmPaperWidth` / `dmPaperLength` / `dmOrientation` 并调用 `DocumentPropertiesW(DM_IN_BUFFER | DM_OUT_BUFFER)` 让驱动校验生效；取消 `pg.Landscape = false` 硬编码并透传前端 `landscape`；打印后按 `GetDeviceCaps(PHYSICALHEIGHT / LOGPIXELSY)` 自动检测驱动实际纸高，偏差 > 3mm 时回报 `paperMismatch` 与 `actualHeightMm` 提示用户。同时新增 `registerForms` 动作（Win32 `AddFormW`），在「设置 → 打印机」提供「一键注册常用针打纸型（241×139.7 / 93.1 / 279.4mm）」按钮。
- **#2 放开系统打印框入口 & 统一财务/对账单桌面打印**：`PrintOrderModal` 新增「弹出系统打印框」开关（按本机偏好记住）：Chromium 路径传 `silent: false`，原生 GDI 路径透传 `showDialog: true` 调起 Windows `PrintDialog`；取消弹窗时静默中止不再误回退 Chromium。财务收付款单（`FinanceOrderPrintModal`）、往来对账单（`ReconciliationView`）与客户对账单（`CustomersView`）在桌面客户端下统一接入 `desktopBridge.printHtml`。
- **#3 按需加载 3MB 内置字体 & 开放本机系统字体**：`desktop/main.js`（`print-html`）与 `buildBrowserPrintDocument` 改为仅在选用 `bundled` 或模板含 `JHPrint Sans SC` 时才注入 `woff2` 与等待字体加载，选用系统字体时零开销直出；新增 `get-system-fonts` IPC（基于 `InstalledFontCollection` 缓存），`PrintTemplateEditor` 支持直接选择本机全部已安装字体；`print-native-layout.ts` 放开 8 字体硬编码白名单，合法 Windows/针打硬件字体名直接透传给 `CreateFontW`；原生 GDI 模式下 `PrintOrderModal` 预览字体与实打字体保持一致，并修正 `printFont` `catch` 分支回退 `'bundled'`。
- **#4 纯网页端纸型区分与宽纸 PDF 兜底**：`buildBrowserPrintDocument` 对高 ≥ 宽的纸型（A4、一等分、80mm 小票）恢复输出 `@page { size: w h; margin: 0; }`，宽 > 高的二等分/三等分保留防横转策略并在打印弹窗提供「PDF 打印（防横转）」按钮。

## v2.2.65 (2026-12-22)

收口 v2.2.64 复查检出的全部 5 项问题（含 1 项桌面端高危回归与 4 项前后端/移动端边界优化），同步升级服务端、Windows 桌面端与移动 App 至 `2.2.65`（Android 默认 `versionCode` `2026501` / iOS Build 1，最低兼容 App 仍为 `2.1.38`），不改变数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项：

- **#1 修复桌面端闲置锁解锁后立即重锁回归（高危）**：`desktop/main.js` 的 `completeIdleUnlock(extraConfigPatch)` 恢复 `lastIdleActivityAt = Date.now()`、`mainWindow.webContents.send('desktop-idle-lock-state', { locked: false })`、`mainWindow.show()` 与 `mainWindow.focus()`；同时 `desktop-idle-lock-unlock-hello` 通过 `completeIdleUnlock({ helloCredential: credential })` 合并为单次安全存储写入。
- **#2 前后端审计日志截断提示对齐**：Web 端 `AuditLogsView.tsx` 与移动端 `mobile/app/src/pages/AuditLogs.tsx` 消费 `GET /api/audit-logs` 返回的 `truncated` 与 `scanLimit`，当密文关键词检索触发扫描上限时显式展示黄色提示条，引导配合日期范围或操作人缩小筛选。
- **#3 低库存检索 SQL 交集与导出串行分块**：`GET /api/products` 在已有 `cachedIds` 时直接在 SQL 层通过 `AND id = ANY(...::text[])` 求低库存交集（避免无序 `LIMIT 30000` 漏掉命中项），无 `cachedIds` 时补 `ORDER BY updated_at DESC, id ASC LIMIT 30000`；`GET /api/export/excel` 商品导出分块查询由 `Promise.all` 改为顺序 `for` 循环，避免大批量导出并发占满单租户连接池。
- **#4 移动端图片 Blob 缓存改为 LRU 并在撤销前检查 DOM 引用**：`mobile/www/erp-mobile-bridge.js` 在缓存命中时刷新 LRU 顺序，并在淘汰旧条目调用 `URL.revokeObjectURL()` 前检查当前 DOM 中是否存在仍引用该 `blob:` 地址的 `<img>`，避免可见图片裂图。
- **#5 异步导入并发上限前置拦截**：销售单、客户、商品三处 `POST /api/*/import` 在 `?async=1` 时于 `readFormDataWithLimit()` 读取上传体之前先执行 `checkImportJobConcurrency()`，繁忙时立即返回 HTTP `429`，避免先耗尽内存/带宽读取 20MB 文件后再拒绝。

## v2.2.64 (2026-12-22)

收口 v2.2.63-fix 全仓静态代码审查中核实的全部第一类（核心缺陷）与第二类（低风险修复）问题，共 14 项改动，不改变数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项：

### 核心缺陷修复（第一类）
- **#1 密文检索带 `orderBy` 游标回退**：`src/lib/encrypted-search.ts` 移除空批时回退 `orderBy: [{ id: 'asc' }], where: { id: { gt: lastId } }` 的错误逻辑，改为沿原始 `orderBy` 逐级回退 `tailIds`（最近 8 条锚点）并配合 `seenIds` 去重，避免破坏排序或漏扫/重复扫描。
- **#2 财务往来对账客户明细口径对齐**：`GET /api/finance/reconciliation`（`partyId` 客户明细分支）改为按资金流水自身 `bizDate` 独立查询 `SALE_RECEIPT` / `CUSTOMER_RECEIPT` / `SALE_REFUND` 并计入 `amount + discountAmount + prepayDeduct`，与汇总分支及客户对账单（`customer-statement.ts`）保持严格一致。
- **#3 异步导入并发限流**：`src/lib/import-jobs.ts` 新增 `IMPORT_JOB_MAX_CONCURRENT_PER_TENANT = 2` 与 `IMPORT_JOB_MAX_CONCURRENT_GLOBAL = 6` 及 `checkImportJobConcurrency()`，销售单、客户、商品三处 `?async=1` 异步导入入口超限时返回 HTTP `429`。
- **#5 销售单导入停用商品条码冲突拦截**：`POST /api/sales/import` 在自动建品前检查 `isActive = false` 但仍占用同一唯一条码的历史商品，直接给出明确报错而非触发 `P2002` 整批回滚。
- **#12 多规格商品改单价格保护与代码清理**：`PATCH /api/products/[id]` 在多规格已同步主商品参考价时阻止顶层 `retailPrice`/`wholesalePrice`/`purchasePrice` 覆盖，并清理重复三元表达式。

### 低风险修复与边界加固（第二类）
- **#6 明文 Excel 导出全局定时清扫**：新增 `src/lib/export-cleanup.ts` 抽离过期导出文件清理逻辑，接入 `src/lib/upload-orphan-sweeper.ts` 周期性全局清理所有账套过期明文 `.xlsx`。
- **#7 超管安全事件审计白名单补全**：`GET /api/superadmin/security` 补齐 `TENANT_REGISTER`、`PLATFORM_RUNTIME_SETTINGS_UPDATE`、`PLATFORM_NOTIFICATION_SETTINGS_UPDATE`、`IP_DB_UPLOAD`、`IP_DB_ORDER`、`IP_DB_DELETE` 6 类平台高危操作。
- **#8 打印纸张尺寸上限四端统一**：`POST /api/export/pdf`、`desktop/main.js`、`desktop/native-print.js` 统一与 `print-template-limits.ts` 对齐为宽 `20–600` mm、高 `20–1000` mm。
- **#9 低库存查询与导出安全上限**：`GET /api/products` 与 `GET /api/export/excel` 为低库存 ID 集合补齐相交裁剪与分块查询（列表 `LIMIT 30000`、导出 5000 条分块），避免超大 `IN` 列表。
- **#10 审计日志密文扫描截断标记与同页 IP 去重**：`GET /api/audit-logs` 在密文关键词检索超过 2000 条上限时返回 `truncated: true` 与 `scanLimit: 2000`，并对当前页重复 IP 做查询去重缓存。
- **#11 财务单据改单权限校验前移**：`PUT /api/finance/orders/[id]` 先校验任一财务写权限（`requireAnyPermission`）再查单据，不存在返回 `404` 后按单据类型精确校验对应权限。
- **#12 导出体验与客户列表细节**：销售单 Excel 导出与前端列配置补齐 `skuCode`（货号）；`GET /api/customers` 在无 `sensitive.customerDebt` 时跳过欠款聚合并在 `catch` 记录告警日志；新增 `src/lib/excel-download.ts`，客户/商品列表导出改为 `fetch + Blob + appAlert` 以便直出权限/频率错误提示。
- **#13 缓存上限保护**：`src/lib/search-cache.ts` 新增 `SEARCH_CACHE_MAX_SCHEMAS = 16` 的 LRU 淘汰；`mobile/www/erp-mobile-bridge.js` 为 `imageBlobCache` 新增 `MAX_IMAGE_BLOB_CACHE = 100` 上限并在淘汰时调用 `URL.revokeObjectURL`。
- **#15 供应商搜索按权限裁剪手机号字段**：`src/lib/search-cache.ts` 为 `filterSupplierSearchRows` / `searchSuppliers` 新增 `fields` 参数，`GET /api/suppliers` 无 `sensitive.supplierPhone` 时仅按名称/联系人/备注检索，阻断密文搜索侧信道。
- **#17 桌面端空锁解锁减少冗余落盘**：`desktop/main.js` 的 `completeIdleUnlock()` 合并为单次 `persistIdleLockConfig` 写盘。

## v2.2.63 (2026-12-21)

收口 v2.2.62 全仓深度代码审查报告中核实的 6 项安全与逻辑缺陷（1 中危 + 4 低危 + 1 纵深加固），不改变数据库角色 schema 版本（仍为 `8`）、表结构或 `.env` 必填项：

- **M1 财务收付款单业务员校验**：`POST /api/finance/orders` 与 `PUT /api/finance/orders/[id]` 补齐 `salespersonId` 账套启用账号校验（不存在或已停用返回 400），并强制以数据库真实姓名为准，不再信任客户端传入的 `salespersonName`（与 `POST/PUT /api/sales` 口径完全对齐）。
- **L1 销售单 Excel 导入业务员一致性**：`POST /api/sales/import` 将表格中的业务员姓名与本账套启用账号（按姓名/用户名）匹配，命中则成对写入对应 `salespersonId` 与库中真实姓名，未命中回退为当前导入人，消除 `salespersonId` 与 `salespersonName` 错配。
- **L2 实收/实付金额敏感权限门控**：`src/lib/security.ts` 将 `receivedAmount` 与 `paidAmount` 纳入 `STAFF_FORBIDDEN_FIELDS` 及 `sensitive.unpaidAmount` 权限映射；`src/app/api/export/excel/route.ts` 同步门控 `receivedAmount` 导出列与审计记录，堵住无 `sensitive.unpaidAmount` 权限时通过 `receivableAmount - receivedAmount` 反推未收金额的侧信道。
- **L5 财务收付款单局部更新保留备注**：`PUT /api/finance/orders/[id]` 增加 `d.remark !== undefined` 判断，避免省略 `remark` 字段时误将已有备注清空为 `null`。
- **L6 用户角色切换解绑残留自定义角色**：`PATCH /api/users` 仅变更基础 `role` 且未传 `customRoleId` 时自动清空旧 `customRoleId`（以及未显式传入时的旧 `roleLabel`）。
- **I3 PDF 附件下载加固**：`GET /api/uploads/[filename]` 对 `application/pdf` 响应补齐 `Content-Disposition: attachment` 响应头，避免浏览器内联渲染。

## v2.2.62（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.62`（Android 默认 `versionCode 2026201` / iOS Build `1`，最低兼容 App `2.1.38`，数据库角色 Schema 版本 `8`，不改表结构、`.env` 必填项或 `.github/workflows`）。

### 升级与改造
1. **升级 Next.js 至 `16.5.3`（精确锁定）**：`package.json` 使用 `"next": "16.5.3"`，同步更新 `package-lock.json`。
2. **大批量 Excel 导入异步化（防 504）**：`POST /api/sales/import`、`/api/products/import`、`/api/customers/import` 保留默认同步行为以兼容既有单测与 E2E，新增 `?async=1` 显式异步模式：POST 仅做鉴权、权限与 `readFormDataWithLimit` 文件接收校验，通过后立即生成租户隔离的后台任务并返回 `202 Accepted { jobId, status: 'queued' }`；后台执行 `loadGuardedXlsxWorkbook`、全表预校验与分批事务写库，并实时更新阶段（`parsing` / `validating` / `importing`）、当前批次/总批次、已处理/总条数与最终结果（含 HTTP 等效状态码、报错详情与 `rowErrors`）。
3. **进度查询接口**：新增 `GET /api/import-jobs/[jobId]`，严格校验登录态、`tenantSchema` 与 `userId`（仅任务发起人或同租户管理员可查，跨租户/越权统一 404）；任务完成后保留 30 分钟 TTL 并自动清理过期记录，内存任务表设上限防泄漏。
4. **前端三处导入弹窗**：销售单、商品、客户导入统一改走 `submitAsyncImport()`（`?async=1` + 每秒轮询），界面实时显示「正在解析校验…」「正在导入第 X / Y 批…（已处理 N / M 条）」，导入中禁用关闭与重复提交，完成后沿用原成功/失败提示与列表刷新。
5. **测试**：新增 `tests/v2.2.62-async-import-jobs.test.ts`（11 项），覆盖任务状态机、分批进度与钳制、校验失败透传、207 部分成功、未预期异常 500、跨租户/越权隔离、TTL 自动清理、前端轮询助手与三处路由接入。
6. **高级查询「商品名称」只匹配名称**：`GET /api/sales/route.ts`（销售单/退货单/报价单列表）与 `GET /api/purchases/route.ts`（进货单列表）的 `productName` 条件原先误调全字段 `searchProducts(..., productName)`，会把条形码/货号/规格含关键字的商品一起带出；改为 `searchProductsByFilters(..., '', { name: productName })`，通用 `q` 与 `barcode` 条件保持原全字段/条码口径。新增 `tests/v2.2.62-product-name-search.test.ts`（2 项）验证名称不含 `99` 但条码含 `99` 不被 `productName=99` 命中、而 `q=99` / `barcode=99` 仍命中。

### 移动端体验补充（2026-12-20，仅移动端；版本号保持 `2.2.62`，未改服务端）
1. **左边缘右滑返回**：新增 `mobile/app/src/lib/swipe-back.ts`（`useSwipeBack` + 纯函数 `decideEdgeSwipe` / `isSwipeBackAllowedPath` / `isEditableTarget` / `isHorizontalScrollableTarget`）与 `App.tsx` 根组件接入：仅从屏幕左侧 `clientX <= 28px` 起手、水平右滑 ≥72px 且明显大于纵向位移才触发；一级 Tab（`/`、`/analytics`、`/mine`）与 `/login` 不启用；输入框/contentEditable、横向滚动容器、Sheet/ZoomViewer/BiometricGate 遮罩不误触；有页面 `useBackClose` 栈（含未保存确认等 `onBack`）或弹层时优先关闭顶层；附带轻量左边缘跟随指示器（`.swipe-back-indicator`）。
2. **经营分析「销售统计」跟随顶部日期**：移除独立的「近7天 / 近30天」切换，改为直接跟随顶部 `dates.startDate`–`dates.endDate`；新增 `mobile/app/src/lib/sales-trend.ts`（纯逻辑 + `loadSalesTrendWith`）与 `daily-sales.ts` 的 `loadSalesTrend`：1–90 天按日（复用逐日 `SALE − RETURN` 缓存），>90 天按周聚合（每桶 1 次 SALE + 1 次 RETURN），>365 天只显示最近 365 天（最多 53 个周桶）；`Analytics.tsx` 用 `trendSeq` 递增序号 + `alive` 防止快速切换日期时旧响应覆盖新区间，标题右侧显示当前区间与「按周汇总」提示。
3. **深色模式**：`mobile/app/src/lib/app-prefs.ts` 新增外观偏好 `themeMode`（`system`（默认）/ `light` / `dark`，localStorage + 原生 `getUiPref/setUiPref` 同步，写失败时内存副本兜底）；`lib/theme.ts` 解析生效主题写入 `<html data-theme>` 与 `color-scheme`、更新 `theme-color` 与状态栏样式，并监听 `matchMedia('(prefers-color-scheme: dark)')`；`lib/status-bar.ts` 按主题切换 `LIGHT`（深色文字）/ `DARK`（浅色文字）；「我的 → 设置 → 显示设置」新增「外观模式」单选；`styles.css` 补全深色变量（含 `@media (prefers-color-scheme: dark)` 首帧兜底）并替换顶栏、卡片、输入框、Sheet、Tag、表格、WebEntry 紧凑开单页等硬编码浅色，`LineChart.tsx` 与 `Analytics.tsx` 进度条底色改走主题变量。
4. **销售单筛选条件补全**：`SalesList.tsx` 的 `SalesFilters` / `EMPTY_SALES_FILTERS` / `salesQuery` / `countActiveFilters` / `SalesFilterSheet` 新增单据状态（全部 / 草稿 / 已确认）、商品名称、条形码（带 `ScanButton` 扫码图标按钮）、规格与货号（并排紧凑）、单据备注、明细备注（按服务端同口径 `sensitive.customerAddress` 门控，无权限不渲染也不下发）、快递单号；新增 `sanitizeSalesFilters` 在应用前裁剪无权限字段，筛选徽标计数同步准确。
5. **测试**：新增 `mobile/tests/v2.2.62-mobile-ux.test.mjs`（9 项，覆盖手势判定与路径/输入/滚动/弹层限制、趋势区间边界与周聚合请求数、外观偏好持久化与主题/状态栏映射、深色样式与设置页、销售单高级筛选字段与备注权限门控），并同步更新 `mobile/tests/v2.1.93-high-risk-mobile.test.mjs` 中经营分析趋势依赖断言。仅移动端改动，未改动 `mobile/package.json`、Android/iOS 版本文件与服务端版本（仍为 `2.2.62`）；真机手势与深色视觉需重新打 IPA/APK 后在 iPhone/Android 实机体验。

## v2.2.61（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.61`（Android 默认 `versionCode 2026101` / iOS Build `1`，最低兼容 App `2.1.38`，数据库角色 Schema 版本 `8`）。本版本基于 ARM64 环境 六阶段全量实测验收报告（`0` 严重 / `0` 高危 / `0` 中危），仅同步 4 处包内测试资产断言与安全策略，不改动任何已通过实测验收的生产业务代码。

### 修复（测试资产与 E2E 同步）
- **单测断言同步（L-1）**：
  - `tests/list-selection.test.ts`：更新 `SalesOrderListView.tsx` 拉取 `useEffect` 的源码锚点以匹配 `v2.2.59` 新增的 `prevFixedOrderTypeRef` 切换单据类型守卫。
  - `tests/v2.1.91-print-debt-batch-accounts-views.test.ts`：放宽 `SalesOrderEditor.tsx` 账户接口正则以兼容 `v2.2.60` 接入的 `{ signal }` 取消参数（与 `PurchasesView.tsx` 保持一致）。
- **E2E 脚本安全策略同步（L-2）**：
  - `scripts/e2e/e2e-v2173-audit-fixes.mjs` 与 `scripts/e2e/e2e-v2175-sensitive-export.mjs`：引入与 `e2e-v2165-audit.mjs` 一致的 `nextTotp()` 轮换时间片助手，避免 95s 内 TOTP 同码复用被防重放策略拒绝；为两处 `toggle_active` 停用员工接口补齐 `password: SUPERADMIN_PASSWORD` 超管二次验证参数。

## v2.2.60（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.60`（Android 默认 `versionCode 2026001` / iOS Build `1`，最低兼容 App 仍为 `2.1.38`，数据库角色 Schema 版本仍为 `8`，`.env` 无新增必填项）。

### 修复与加固（v2.2.59 全仓深度复审收口）
1. **加密表聚合 4 位小数升级为 `BigInt` 定点数累加（中危/低危）**：`src/lib/money.ts` 的 `sumDecimal4` 与 `src/lib/encrypted-search.ts` 的 `aggregateMatchedIds` 改为 `BigInt`（`×10000n`）定点数累加，彻底消除超大额 `Decimal(14,4)` 跨分块聚合超过 `Number.MAX_SAFE_INTEGER` 时的低位精度丢失，并同步更新 `encrypted-search.ts` 注释。
2. **对账单明细汇总改用 `sumMoney`（中危）**：`src/lib/reconciliation-totals.ts` 移除私有 `round2` 改为复用 `@/lib/money` 的 `round2`/`sumMoney`，消除明细行 `qty`/`amount` 裸浮点累加尾差。
3. **经营分析与往来对账接口补齐倒置日期区间 400 校验（低危）**：`GET /api/analytics` 与 `GET /api/finance/reconciliation` 校验 `startDate > endDate` / `dateFrom > dateTo` 直接返回 HTTP `400`。
4. **Web 前端核销合计、多规格库存与打印数量合计改用定点累加（低危）**：`FinanceOrderManager.tsx`（编辑态 `allocTotals` 与详情态 `allocSum`）改用 `sumMoney`；`ProductMultiSpecEditor.tsx`（多规格总库存）与 `PrintRenderer.tsx`（打印单据总数量）改用 `sumDecimal4`。
5. **Web 前端商品编辑与销售开单补齐 `AbortController` 与挂单请求序号守卫（低危）**：`ProductEditor.tsx` 商品详情请求、`SalesOrderEditor.tsx` 初始化 `Promise.all` 与 `loadDrafts()` 接入 `AbortController` 及 `draftsSeqRef` 卸载/重入中止。
6. **移动端定点累加、定时器清理、首页请求序号守卫与文档同步（低危）**：`mobile/app/src/pages/Products.tsx` 库存合计改为 4 位小数定点数累加，`Analytics.tsx` 经营分析 KPI 与趋势合计改为整数分累加，`WebEntry.tsx` 聚焦 `setTimeout` 纳入 `focusTimer` 卸载清理，`Home.tsx` 首页看板补齐 `loadSeq` 防过期响应覆盖，`mobile/README-移动端.md` 同步修正过期的目标标签说明。

## v2.2.59（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.59`（Android 默认 `versionCode 2025901` / iOS Build `1`，最低兼容 App 仍为 `2.1.38`，数据库角色 Schema 版本仍为 `8`，`.env` 无新增必填项）。

### 修复与加固（v2.2.58 全仓复审收口）
1. **加密表分批聚合 `_sum / _avg` 补齐 4 位小数定点数精度（中危）**：将 `sumDecimal4` 抽至 `src/lib/money.ts` 供 `src/lib/prisma.ts` 与前端复用；`src/lib/encrypted-search.ts` 的 `aggregateMatchedIds` 改为按 `×10000` 整数定点数跨分块累加 `_sum` 与 `_avg`，消除 `round2`/`.toFixed(2)` 对 `Decimal(14,4)`/`Decimal(12,4)` 列的跨块舍入截断。
2. **`PurchasesView` 供应商列表补齐 `canViewSuppliers` 守卫（中危）**：`loadSuppliers()` 与其 `useEffect` 增加 `canViewSuppliers` 判断（并同步更新 `tests/v2.1.84-lock-order-and-return-guards.test.ts` 依赖断言），避免无权限时触发 403 请求。
3. **`FinanceOrderManager` / `SalesOrderListView` 消除切换单据类型时的冗余中止请求（低危）**：在列表拉取 `useEffect` 中校验 `prevKindRef`/`prevFixedOrderTypeRef` 并将复位 `useEffect` 置于其后，切类型时直接等复位状态提交后只发一次干净请求。
4. **`SalesOrderListView` 打印完成后同步更新底部详情抽屉状态（低危）**：`PrintOrderModal` 的 `onPrinted` 同步刷新 `selectedOrder.printStatus = 'PRINTED'`。
5. **`CustomersView` 对账单导出图片文件名对齐已加载周期（低危）**：`handleShareStatementImage` 文件名优先使用 `stmtRange.start` / `stmtRange.end`，避免未点查询修改日期框导致文件名与图片内容周期错配。
6. **`PurchaseReturnManager` 数量与金额汇总改用定点累加（低危）**：`displayTotalQty` 兜底求和改用 `round2` 步进累加，`estimate` 改用 `sumMoney` 消除浮点尾差。
7. **`ProductDetailView` 补齐 `AbortController` 与 4 位库存汇总（低危）**：商品详情 `fetch` 接入 `AbortController` 卸载/切换中止，多规格库存合计改用 `sumDecimal4`。
8. **iOS `ServerStore.swift` / `Info.plist` 明文 HTTP 提示文案与注释对齐（低危）**：`cleartextPolicyError` 与 `Info.plist` 注释同步改为「局域网 IP、.local 或 localhost」，与实际局域网判定逻辑及 Android 文案一致。

## v2.2.58（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.58`（Android 默认 `versionCode 2025801` / iOS Build `1`，最低兼容 App 仍为 `2.1.38`，数据库角色 Schema 版本仍为 `8`，`.env` 无新增必填项）。

### 修复与加固（全仓 916 文件逐行审查收口）
1. **加密表 `aggregate(_sum / _avg)` 4 位小数精度保留（中危）**：`src/lib/prisma.ts` 非分批加密聚合兜底路径由 2 位 `sumMoney` 改为 4 位小数定点数累加 `sumDecimal4`（`×10000` 四舍五入后再除 `10000`），避免 `Decimal(14,4)` / `Decimal(12,4)` 成本与单价列在 `_sum` / `_avg` 中被截断为 2 位小数，同时移除不再使用的 `sumMoney` 导入。
2. **移除无效的密文条码唯一索引（中危）**：`prisma/order-search-indexes.mjs` 移除对随机 IV 加密列 `product_variants.barcode` 建立的 `product_variants_barcode_uidx` 索引（密文列建库层唯一索引无法拦截明文重复；条码唯一性由应用层在 `jh-erp:product-identity-unique` 事务顾问锁内解密校验保证）。
3. **销售单 Excel 导出 `ids` 长度与条数上限对齐（低危）**：`src/app/api/export/excel/route.ts` 的 `type === 'sales'` 分支补齐 `idsParam.length > 40000` 返回 `400` 与 `selectedIds.slice(0, 2000)`，与商品/客户导出口径一致。
4. **财务转账列表分页大小联动（低危）**：`src/components/modules/FinanceView.tsx` 新增 `transferPageSize` 状态并接入 `/api/finance/transfers?page=${transferPage}&pageSize=${transferPageSize}` 与 `PaginationBar` 的 `onPageSizeChange`（切每页条数时同步重置 `transferPage = 1`）。
5. **收付款单 / 销售单列表切换类型完整复位（低危）**：`src/components/modules/FinanceOrderManager.tsx` 切换 `kind` 时同步重置 `datePreset`、`dateFrom`、`dateTo` 与完整 `submittedFilters`；`src/components/modules/SalesOrderListView.tsx` 切换 `fixedOrderType` 时同步重置 `datePreset`、`startDate`、`endDate`、`hideVoided`、`q`、`adv` 与 `appliedFilters`。

## v2.2.57（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.57`（Android 默认 `versionCode 2025701` / iOS Build `1`，最低兼容 App 仍为 `2.1.38`，数据库角色 Schema 版本仍为 `8`，`.env` 无新增必填项）。

### 并发成本、加密字段排序与前端切换体验收口
- **#119 进货与销售开单持锁后重读成本**：
  - `src/app/api/purchases/route.ts`：多规格入库在锁定父商品后同步对 `product_variants` 行加 `FOR UPDATE` 锁并读取最新库存、期初/加权成本与进货价，不再复用锁前快照。
  - `src/app/api/sales/route.ts`：`postsLedger` 路径在 `lockProducts` + `lockProductVariants` 持锁后批量重读商品与规格最新成本与进货价，刷新明细 `unitCost` / `costAmount` / `grossProfit` 与单据 `totalCost` / `totalProfit`（并复检 `Decimal(12,2)` 上限），同一批锁定快照同步用于低于进货价权限复检。
- **#123 禁止列表按加密备注排序**：
  - 后端 `src/app/api/customers/route.ts`、`src/app/api/products/route.ts`、`src/app/api/sales/route.ts` 从 `sortableFields` 移除 `remark`（同步清理无效权限分支）。
  - 前端 `CustomersView.tsx`、`ProductsView.tsx` 移除 `remark` 排序键，`SalesOrderListView.tsx` 将备注列改为不可排序表头（`CspStyled as="th"`，保持 0 CSP 违规）。
- **#135 / #136 / #139 / #142 / #143 前端切换与清空状态重置**：
  - `PurchasesView.tsx`：切换至供应商子标签时同步重置 `supPage` 为 1。
  - `SalesOrderListView.tsx`：切换单据类型（`fixedOrderType`）时重置页码、勾选集合、选中详情与排序；高级筛选点击「清空」同步重置页码。
  - `FinanceOrderManager.tsx`：切换收款单/付款单（`kind`）时重置页码、关键词、隐藏作废与排序筛选。
  - `CustomersView.tsx`：从客户列表打开对账单（未显式传日期）时自动复位为当月默认区间，且切换客户时清空上一客户旧数据，避免沿用另一客户的自定义筛选区间。

## v2.2.56（2026-12-19）

> 服务端 / Windows 客户端 / Android & iOS 移动 App 同步版本 `2.2.56`（Android 默认 `versionCode 2025601` / iOS Build `1`，最低兼容 App 仍为 `2.1.38`，数据库角色 Schema 版本仍为 `8`，`.env` 无新增必填项）。

### 缺陷修复（ARM64 环境 v2.2.55 全量验收检出）
- **F-01【中】超管二次验证错误密码不再消耗 TOTP 防重放槽位**（`src/lib/superadmin-reauth.ts`）：`passwordOk` 为 `false` 时短路跳过 `verifyTotpCode`，防止「错误密码 + 有效动态口令」写入 95 秒防重放缓存导致紧随其后的正确「密码 + 同一动态口令」重试被误判为「2FA 动态口令不正确」并触发锁定级联。
- **F-02【低】打印模板编辑器自定义商品属性异步加载同步保存基线**（`src/components/print/PrintTemplateEditor.tsx`）：`/api/settings` 异步加载 `productFieldConfig.customAttributes` 并对 `elements` 与 `historyState.stack` 应用 `applyCustomAttrs` 时，同步对 `savedSnapshotRef.current` 中的 `elements` 应用相同转换，修复租户启用自定义商品属性后打开模板未作任何修改直接关闭仍弹出「未保存修改」确认框的问题。

### 测试与 E2E 资产同步
- **合并 v2.2.55 6 处单测源码断言同步**（`ReconciliationView` / `print-amounts` / `products` / `products/import` / `InventoryView` / 移动端 `v2.1.93`）。
- **F-03 E2E 脚本适配 v2.2.37/v2.2.38 安全策略**：
  - `scripts/e2e/e2e-v2173-audit-fixes.mjs` 与 `scripts/e2e/e2e-v2175-sensitive-export.mjs`：超管 `PATCH /api/tenants/[id]/users` 的 `reset_password` 与 `reset_2fa` 请求补传 `password: SUPERADMIN_PASSWORD`。
  - `scripts/e2e/e2e-v2165-audit.mjs` 与 `scripts/e2e/e2e-superadmin.mjs`：新增 `nextTotp()` 依次取用 `[-1, 0, +1]` 有效 30 秒时间片并在耗尽后等待下一窗口，避免连续操作复用同一 6 位口令触发 v2.2.37 防重放拦截（`e2e-superadmin.mjs` 错误密码负向用例保留 `totp(totpSecret)` 以持续回归验证 F-01）。

## v2.2.55（2026-12-19）— 全仓金额/数量整数分累加统一与安全校验收紧

- **金额与数量整数分累加统一（#83–#105）**：
  - `src/lib/money.ts` 新增 `sumMoney()`，并在零依赖打印模块 `src/lib/print-amounts.mjs` 同步新增 `sumRounded2()` 与整数分版 `sumKnownAmounts()`，统一按整数分（`×100` 四舍五入）累加后再除 `100`，消除二进制浮点累加尾差。
  - 全仓 22 处聚合/打印/对账/展示累加统一收口：包括 `src/lib/prisma.ts`（`_sum`/`_avg`）、`src/lib/encrypted-search.ts`、`src/lib/print-template.ts`、`src/lib/print-native-layout.ts`、`src/lib/purchase-return-display.ts`、`src/lib/supplier-reconciliation.ts`，以及 `ReconciliationView`、`FinanceOrderPrintModal`、`ProductDetailView`、`FinanceOrderManager` 与 `customers/[id]/statement`、`purchases/[id]`、`purchases/returns`、`finance/reconciliation`、`products`、`products/import` 接口。
- **安全与缓存微调（#110 / #56）**：
  - `src/lib/backup-restore.ts` 的 `backupMatchesCurrentTenant` 在系统设置行缺失时改为默认拒绝（fail-closed，`return false`），并同步更新 `tests/backup-restore.test.ts`（#110）。
  - `src/lib/search-cache.ts` 与 `src/lib/order-search-cache.ts` 的全量校准周期 `FULL_RELOAD_MS` 由 30 分钟缩短至 5 分钟（#56）。
- **v2.2.53/v2.2.54 复验问题修复（4 项）**：
  - **【阻断修复】** `mobile/android/app/src/main/java/com/jherp/mobile/TokenStore.java` 移除 multi-catch 中与父类 `BadPaddingException` 存在继承关系的 `AEADBadTagException`（及多余 import），消除 Android `javac` 编译报错。
  - `tests/unified-version.test.ts` 默认 `versionCode` 断言同步为 Build 1（`+ 1`），与 `build.gradle` 和 `tests/v2.1.58-mobile-version-policy.test.mjs` 一致。
  - `mobile/tests/mobile-app.test.mjs` 两处遗留 `2.1.53` 断言（`MOBILE_APP_VERSION`、`MARKETING_VERSION`）同步至 `2.2.55`。
  - `mobile/tests/v2.1.14-features.test.mjs` 同步 `PrintOrderModal.tsx` 多份打印（#161）后的 `multiCopyCss` / `multiCopyHtml` 断言。
- **版本同步**：服务端 / 桌面端 / 移动端统一同步至 `v2.2.55`（Android `versionCode 2025501`，iOS `2.2.55` Build `1`，标签 `ios-v2.2.55-1` / `android-v2.2.55-1`，最低兼容 App 版本维持 `2.1.38`，数据库角色 schema 维持 `8`）。

## v2.2.54（2026-12-19）— 数据库唯一索引、默认业务日期统一与前端交互/异常处理收口

- **数据库与接口（#114 / #124）**：
  - `prisma/order-search-indexes.mjs` 新增 `product_variants_barcode_uidx` PostgreSQL 非空部分唯一索引（`WHERE barcode IS NOT NULL AND barcode <> ''`），允许空条码的同时从库层彻底拦截重复规格条码；确认 `rate_limits`（#118）已由 `key @id` 主键唯一约束保障。
  - 统一销售单、进货单、采购退货、资金流水、收付款单、资金转账等后端接口的默认业务日期解析，全部复用 `parseBusinessDate()`（`src/lib/business-date.ts`），消除手写拼接差异。
- **前端错误样式、异常捕获与条码校验位（#155–#156 / #158 / #160 / #163 / #164 / #168）**：
  - `PaperPrinterSettings.tsx` 拆分 `optionError` / `nativeTestError` 状态，打印模式保存或原生测试打印失败改用红色告警样式（`role="alert" text-red-600`），不再套用成功绿色样式（#168）。
  - `ProductMultiSpecEditor.tsx` 规格图片上传补齐 `catch` 分支拦截异常并弹窗提示（#158）；`PrintTemplateEditor.tsx` 画布 `onDrop` 的 `JSON.parse` 包裹 `try/catch` 防止畸形拖放数据抛未捕获异常（#160），并在自定义属性列异步加载后同步更新撤销栈基线（#163）。
  - `ProductsView.tsx` / `CustomersView.tsx` 在导入、新建、编辑保存后 `await` 列表刷新，确保刷新异常提示顺序可控（#155/#156）；`InventoryView.tsx`、`FinanceView.tsx`、`PurchasesView.tsx` 补齐切栏/返回列表时的页码重置（#140/#144/#145）。
  - `src/lib/barcode-generate.ts` 新增 `computeEan13CheckDigit`：纯数字前缀生成 13 位条码时自动计算标准 GS1 EAN-13 第 13 位校验位，并同步更新 `tests/v2.1.91-reconciliation-sort-received-stocktake-barcode.test.ts`（#164）。
- **版本同步**：服务端 / 桌面端 / 移动端统一同步至 `v2.2.54`（Android `versionCode 2025401`，iOS `2.2.54` Build `1`，标签 `ios-v2.2.54-1` / `android-v2.2.54-1`，最低兼容 App 版本维持 `2.1.38`，数据库角色 schema 维持 `8`）。

## v2.2.53 (2026-12-18)

### 移动端与原生端安全及体验收口（App v2.2.53 / Build 1）
- **#12 / #24 局域网判定与自签证书豁免收紧**：Android `ServerStore.java`、iOS `ServerStore.swift` 与 `mobile/www/server-url.js` 的 `isLocalNetworkHost` 移除 CGNAT `100.64.0.0/10` 与单标签无点主机名豁免，仅允许 `localhost`、`.local`、RFC1918 私网、回环、链路本地及 IPv6 ULA/链路本地/`::1`，同步收窄明文 HTTP 与局域网自签证书放行范围。
- **#68 原生打印 HTML 净化不误伤正文**：Android `JHNativePlugin.java` 与 iOS `JHNativePlugin.swift` 新增 `normalizePrintCss` / `normalizeCssText`，将 CSS 十六进制/反斜杠转义还原与 `/*...*/` 注释剥离严格限定在 `<style>...</style>` 块及内联 `style=` 属性内，正文中的路径反斜杠或注释字面量不再被篡改，同时保持 CSS 绕过防御有效。
- **#169 生物识别解锁后立刻切后台补记时间**：`mobile/app/src/lib/biometric-lock.ts` 的 `BiometricLockController.appState` 在 `ignoreUntil` 窗口内收到切后台（`isActive === false`）时仍记录 `backgroundAt`，仅在窗口内返回前台时忽略锁屏，修复解锁后立即切后台长时间返回漏锁的问题。
- **#170 Android 令牌瞬时读取异常不删令牌**：`mobile/android/app/src/main/java/com/jherp/mobile/TokenStore.java` 仅在密文损坏或密钥永久失效（`AEADBadTagException` / `BadPaddingException` / `IllegalBlockSizeException` / `IllegalArgumentException` / `KeyPermanentlyInvalidatedException`）时清理已存令牌，瞬时 Keystore 不可用仅返回 `null` 以便后续重试。
- **#171 WebP 图片上传保留 `.webp` 扩展名**：`mobile/app/src/lib/image-upload.ts` 的 `uploadFilename` 新增 `image/webp -> .webp` 分支，小图直传不再将 WebP 误命名为 `.jpg`。
- **#172 原生注释同步**：更新 `JHNativePlugin.java` 与 `ServerStore` 注释，与位图内联图片白名单及收紧后的局域网规则保持一致。

### 版本说明
- 服务端 / Windows 客户端升级至 `2.2.53`；iOS / Android 移动 App 同步升级至 `2.2.53`（iOS Build 1 / Android Build 1，默认 `versionCode 2025301`，目标标签 `ios-v2.2.53-1` / `android-v2.2.53-1`）；最低兼容 App 版本保持 `2.1.38`；数据库角色 schema 版本保持 `8`。

## v2.2.52 (2026-12-18)

- **数据库唯一约束与历史成本快照（#115/#116/#117/#120）**：
  - `prisma/schema.prisma`：`SalesOrderItem` 与 `PurchaseOrderItem` 新增 `@@unique([orderId, lineNo])` 唯一约束，杜绝同单重复行号。
  - `prisma/order-search-indexes.mjs`、`prisma/sync-tenant-columns.mjs`、`scripts/schema-provisioner.mjs`：新增 `ensureDefaultUniqueIndexes`，为 `fund_accounts(is_default)`、`customers(is_default_walk_in)`、`customers(is_default_wholesale)` 建立 PostgreSQL `WHERE ... = true` 部分唯一索引，从数据库层保证默认账户与默认散客唯一。
  - `src/app/api/sales/[id]/route.ts`：修改历史销售单时按原明细 `productId + variantId` 队列保留历史 `unitCost` 快照，不再按商品当前最新成本覆盖历史毛利（新增商品行仍取当前成本）。
- **资金与业务接口收口（#121/#122/#125）**：
  - `src/app/api/sales/[id]/route.ts`：显式传入 `accountId: null/""` 且零实收时允许清空结算账户。
  - `src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/route.ts`、`src/app/api/purchases/[id]/route.ts`：即使实收/实付为 0，只要传入了非空 `accountId` 即校验账户真实存在，避免外键 500。
  - `src/app/api/finance/transfers/route.ts`：列表查询与 `count` 统一限定 `status: COMPLETED` 且 `transferGroupNo: { not: null }`，修正分页总数口径。
- **前端高频交互与打印/导出体验（#67/#154/#159/#161/#162/#167）**：
  - `src/components/SuperAdminWorkspace.tsx`：复制临时密码改用 `async/await` 并捕获剪贴板失败，不再失败时仍提示复制成功。
  - `src/components/MobileScanButton.tsx`：扫码流程补齐 `catch` 异常提示，消除未捕获 Promise 拒绝。
  - `src/components/PrintOrderModal.tsx`：普通浏览器打印模式按所选 `copies`（1–20）输出分页副本，份数设置生效。
  - `src/components/print/PrintTemplateEditor.tsx`：纸张宽/高上限由 1000/2000 对齐后端 600/1000；关闭按钮检测模板是否修改并弹出未保存确认。
  - `src/components/modules/CustomersView.tsx` 与 `src/app/api/export/excel/route.ts`：客户导出支持传递 `ids`，勾选客户后点击导出仅导出勾选项。

## v2.2.51 (2026-12-18)

- **修复 v2.2.50 真机复测发现的残留缺陷 D-03（桌面端销售开单单价框聚焦全选丢失）**：
  - `src/components/NumericInputSafety.tsx`：在 `onFocusIn` 执行 `target.select()` 后同步将选区写入 `lastSelection`，并在 `MutationObserver` 恢复 `type='text'` 时若尚未发生键盘输入则兜底重新全选，防止任何带 `onFocus` 重渲染的数字输入框丢掉聚焦全选状态。
  - `src/components/modules/SalesOrderEditor.tsx`：桌面端单价框 `onFocus` 仅在 `row.productId && visiblePriceHintFields.length > 0` 时调用 `setPriceHintIdx(idx)`，消除无价格提示时的无效重渲染。

## v2.2.50 (2026-12-18)

- **修复 v2.2.39 真机验收发现的 2 项数字输入框缺陷（D-01 / D-02）**：
  - **D-01（`▲▼` 步进按钮在 Chromium 159 中消失不可点）**：删除 `src/app/globals.css` 中 `input[type='number']::-webkit-inner-spin-button` 的 `height: 100%`，保留 `opacity: 0.85`（hover `1`）、`cursor: pointer`、`width: 20px`、`margin-left: 4px`，恢复 `▲▼` 正常渲染与点击增减，且不引入内联样式（CSP 0 违规）。
  - **D-02（非法输入失焦未还原原值）**：`src/components/NumericInputSafety.tsx` 新增聚焦期 `MutationObserver`（监听 `type` 属性并在 React 受控重渲染将其同步回 `number` 时立即维持 `text` 与草稿/光标）与捕获阶段 `input` 草稿记录，失焦校验非法值时通过 `HTMLInputElement.prototype.value` 原生 setter 恢复聚焦前数值并派发 `input` 事件同步 React 状态，修复误敲字母或重复小数点导致原值被清空的问题。

## v2.2.39 (2026-12-18)

- **数字输入框 `▲▼` 增减按钮修复与手感优化**：
  - `src/components/NumericInputSafety.tsx` 新增捕获阶段 `pointerdown` 监测：当用户点击 `input[type="number"]` 右侧 `28px` 增减按钮区域时，跳过 `focusin` 阶段把 `type` 切为 `text` 的动作，避免原生 `▲▼` 控件在鼠标按下瞬间被销毁导致点不到；同时对聚焦中的数字输入框拦截滚轮 `wheel` 默认事件，防止滚动页面误改数值。
  - `src/app/globals.css` 为非打印编辑器内的 `input[type="number"]::-webkit-inner-spin-button` 设置常显透明度（0.85 / hover 1.0）、`cursor: pointer` 与更宽的点击热区（`width: 20px; height: 100%; margin-left: 4px`），不引入任何内联样式（保持 CSP `style-src-attr 'none'`）。
- **附件与导出体验补齐**：
  - `src/components/modules/FinanceOrderManager.tsx`（详情与编辑表单两处）与 `src/components/modules/SalesOrderDetailView.tsx`：对 `.pdf` 附件改用清晰的 PDF 卡片占位展示并支持点击新标签打开，不再用 `<Image>` 强行渲染导致破图。
  - `src/lib/export-pdf.ts`：`exportOrderSheetsToPdf` 导出文件名统一清洗 `[\\/:*?"<>|\u0000-\u001f]` 字符，避免客户/单据名称含特殊字符导致下载文件名异常。
- **全模块日期区间 `start > end` 自动钳制与分页重置**：
  - 覆盖 8 个日期范围筛选模块（`AnalyticsView`、`AuditLogsView`、`CustomersView`、`FinanceOrderManager` 列表与核销选择器、`FinanceView`、`PurchasesView`、`ReconciliationView` 汇总与明细、`SalesOrderListView`）：当开始日期晚于结束日期或结束日期早于开始日期时自动对齐另一端，并在分页列表中同步重置回第 1 页。

## v2.2.38 (2026-12-18)

- **全仓 184 项审查清单（v2.2.34 版报告）真机核查与分批修复**：ARM64 隔离环境（Compose 项目 `erp_qa_test`、回环端口 13037/15439/13445）上先跑通 v2.2.37 基线，再按 P1→P4 边测边修。184 条逐条台账与最终汇总见随包交付的 `REPORT-FULL.md`。
- **P1 公网安全与权限边界**：
  - 平台超管高危操作补 `verifySuperAdminReauth`：`PATCH /api/tenants/[id]/users` 的 `reset_password` / `reset_2fa` / `toggle_active` 与 `PATCH /api/tenants` 的停用/启用账套，必须在请求体带超级管理员登录密码（开启 2FA 时还需动态口令）；`SuperAdminWorkspace.tsx` 接入 `SuperAdminReauthDialog` 统一收集并回传 `password`/`totpCode`。
  - `PUT /api/sales/[id]` 修改退货单/报价单叠加 `sales.return.create` / `sales.quote.create` 权限；`GET /api/sales/[id]` 与 `GET /api/sales?orderType=RETURN|QUOTE` 同步放开给对应开单权限，`ErpWorkspace` 的退货/报价列表入口不再叠在 `sales.create` 上。
  - `POST /api/products/import` 表格含库存列（当前库存/初始库存）且填写了数值时要求 `inventory.stocktake`，否则 403。
  - 开单/改单业务员必须指向账套内启用中的真实账号，姓名取库值（`sales/route.ts`、`sales/[id]/route.ts`）。
  - `PATCH /api/roles` 不允许修改其他启用中管理员绑定的自定义角色（补上「管理员不能管理其他管理员」的绕过路径）。
  - `PATCH /api/notifications`（及测试发信）清空 `smtpHost` 时同步清空 `smtpPassword`，并把“旧主机有值、新主机为空”计为换主机，堵住「先清主机再换主机沿用旧密码」的两步绕过。
  - 真库 PostgreSQL 实测 `jh_erp_meta.*` 的 3 个 `SECURITY DEFINER` 函数：运行时角色无 EXECUTE、租户角色连 schema USAGE 都没有，调用均被拒绝（保持了角色 schema 8，不改 `application-roles.sql`）。
- **P2 账目 / 并发 / 数据正确性**：`FinanceOrderManager`、`SalesOrderEditor`、`PurchasesView` 三端冲突横幅的「再次查看最新」同步刷新 `latestUpdatedAt` 基线；`PurchasesView` 编辑无付款账户历史单时不再自动选中第一个账户（下拉新增「不指定付款账户」）；加密检索排序分页遇到游标行被删时退回按 id 续扫；`encrypted` 条件 `updateMany`/`deleteMany` 分块写回时保留原 SQL 筛选条件；`fund_flows`/`purchase_returns`/`purchase_return_items` 补关联查询索引；`scripts/bench/order-index-bench.mts` 的 `BENCH_RESET=1` 在非测试库上需显式 `BENCH_ALLOW_DESTRUCTIVE=1`。
- **P3 前端交互 / 校验**：`RolePermissionsManager` 管理员专属权限矩阵与 `baseRole` 对齐（自定义 ADMIN 角色可勾选/反映真实状态）；用户编辑弹窗角色下拉加「请选择角色」占位并在未选角色时拦截提交；Excel 导出记录 7 天文案与接口提示对齐；对账单抬头周期改为显示实际查询区间；盘点扫到已停用规格条码时不再自动换成第一个可用规格；对账页下拉补齐明细往来方；关闭多单位设置时保留商品既有辅单位/换算率/价格/条码；商品删除当前页最后一件自动回退一页；收付款打印单补「预收抵扣」；`NumericInputSafety` 失焦时将非法数字还原为聚焦前的值并同步表单状态。
- **回归修复（v2.2.37 引入）**：`backup/backup.sh` 附件归档排除 `uploads/exports`（`0o600` 明文导出件属 7 天临时产物，跨 UID 读取会让 tar 退出码 2 拖垮整次备份）；同步 3 处因 v2.2.35 改动而失效的旧单测断言（供应商 PATCH 两处、`v2.1.91` 改单欠款闸门一处）。
- **验证**：`tsc --noEmit` 0 错；`npm run lint` 0 错 4 条既有警告；TS 单测 1476 项全通过（含新增 `tests/v2.2.38-audit-fixes.test.ts` 8 项）+ Node `.mjs` 179 项全通过；独立 `TEST_DATABASE_URL` 真库集成 32/32；`next build` + 四容器 Compose 健康；Playwright 1440px 107/107 与 390px 冒烟 `console.error=0`、`CSP=0`；10 万商品库 HTTPS 销售导入 200（2.4s）不 504；备份/恢复演练数据与密文摘要一致。

## v2.2.37 (2026-12-18)

- **公网 HTTPS 安全纵深加固（3 项）**：
  - **2FA 动态口令防重放**：`src/lib/auth.ts` 的 `verifyTotpCode` 新增 95 秒内存消费记录（SHA-256 哈希键 + 自动过期清理），同一 6 位动态口令在容差窗口内只能成功验证一次。
  - **SMTP 更换主机防旧密码外泄**：`src/lib/notifications.ts` 在修改 `smtpHost` 时禁止沿用库内既有 `smtpPassword`（保存配置与测试发信均生效），必须显式重新输入密码或先清除密码，同步更新 `tests/v2.1.10-email-notifications.test.ts`。
  - **Excel 明文导出存储加固**：`src/app/api/export/excel/route.ts` 移除失败降级到系统共享 `os.tmpdir()` 的路径，将导出 `.xlsx` 文件权限收紧为 `0o600`，并将磁盘保留期由 30 天缩短为 7 天。
- **v2.2.36 三处前端细节收尾**：`SalesOrderEditor.tsx` 窄屏卡片视图（`md:hidden`）删除行同步关闭选品与规格弹窗；`FinanceView.tsx` 新建账户期初余额输入框改为 `type="text" inputMode="decimal"`（同步兼容未保存检测）以真正支持粘贴千分位数字；`RolePermissionsManager.tsx`「全部勾选」按 `editingRole.baseRole` 保留自定义管理员角色的管理员专属权限。

## v2.2.36 (2026-12-18)

- **后端权限与资金汇总口径修复（中危）**：
  - `PATCH /api/purchases/returns/[id]`：作废涉及现金退款（`cashRefundAmount > 0`）的采购退货单时校验 `finance.pay` 权限，无权限返回 `403`。
  - `GET /api/finance`：未限定单个账户或流水类型时，资金汇总 `totalIn`/`totalOut` 自动排除 `TRANSFER` 内部转账，避免账户间划转同时虚高总收入与总支出。
- **收付款单与进货/销售表单防错（中危）**：
  - `FinanceOrderManager.tsx`：多账户核销同步时若非首行金额超出应付/应收总额则按顺序收敛，保证账户拆分合计与实收/实付一致；快捷抹零在首账户余额不足时自动跨账户扣减足额差额；切换往来方时清空原优惠金额与拆分金额。
  - `PurchasesView.tsx`：保存前校验所有非空明细行，拦截未从下拉选择有效商品的行、非正数量及非法/负单价，不再静默丢行或把错误单价折算为 `0`。
  - `SalesOrderEditor.tsx`：条码扫码未命中或查询失败时同步清空残留旧单价、规格与参考价；提交前对 `qty` 与 `freightAmount` 执行 `round2` 两位小数规整；删除行时同步关闭选品与多规格弹窗，防止回写到错行。
  - `FinanceView.tsx`：新建资金账户的期初余额自动兼容千分位逗号与空格，并对非数字输入弹窗拦截而非静默存成 `0`。
  - `RolePermissionsManager.tsx`：编辑以管理员为基础的自定义角色时按 `r.baseRole` 过滤权限，不再误用 `'STAFF'` 剥离管理员专属权限。

## v2.2.35 (2026-12-18)

- **历史销售导入未入账单据防误回滚（严重）**：`prisma/schema.prisma` 的 `SalesOrder` 新增 `ledgerApplied Boolean @default(true) @map("ledger_applied")`；`POST /api/sales/import` 按是否勾选「同步扣减库存与累加欠款」写入 `ledgerApplied`；`PUT/DELETE /api/sales/[id]` 在改单与作废时仅对 `ledgerApplied !== false` 的已完成单据回滚库存、欠款与资金，避免未入账历史单据被作废/修改时凭空加回库存或冲减欠款。
- **权限边界与安全加固（高危）**：
  - `PUT /api/sales/[id]` 显式拒绝将 `COMPLETED` 单据直接改回 `DRAFT`（须走具备 `sales.void` 权限的作废流程），未传 `status` 时保持原状态；同时未传 `discountPercent`、`freightAmount`、`receivedAmount` 时沿用原单数值而非重置为 `100 / 0 / 0`。
  - `PATCH /api/products/[id]` 在单规格或新增/修改多规格库存变动时强制校验 `inventory.stocktake` 权限（缺权限返回 `403`）。
  - `POST /api/auth/reauth` 仅在请求同时满足受信任移动端标识且携带 `Authorization: Bearer` 令牌时授予 15 分钟二次验证有效期，防止网页 Cookie 会话伪造请求头拉长 60 秒二次验证窗口。
  - `PATCH /api/superadmin/backups` 调小保留份数时仅保存策略、不再未经二次验证立即物理删除历史备份（交由后续定时轮换或带二次验证的手动删除执行），同步更新 `TenantBackupPanel.tsx` 确认文案。
- **前后端数据正确性修复（高危 + 中危）**：
  - `SalesOrderEditor.tsx` 载入挂单时记录 `loadedDraftOrder` 与 `baseUpdatedAt`，保存时以 `PUT /api/sales/[id]` 原地更新原挂单而非重复新建单据。
  - `FinanceOrderManager.tsx` 在删光已选核销单据时自动将收付款拆分金额清零为 `0.00`，避免残留旧金额被误存为直接收付款。
  - `PATCH /api/suppliers` 改为仅更新请求中显式提供的 `phone`、`contact`、`address`、`remark`，避免只改供应商名称时清空其他字段。
  - `POST /api/sales/import` 读取系统设置 `autoCreateProduct`，关闭自动建档时遇到未建档商品拒绝隐式新建并给出明确行号提示。
- **测试隔离安全（严重）**：27 个数据库集成测试统一移除 `|| process.env.DATABASE_URL` 回退（仅在显式提供 `TEST_DATABASE_URL` 时连接测试库）；`tests/v2.1.91-print-default-and-role-lock-integration.test.ts` 在测试前记录既有默认 `SALES_ORDER` 打印模板并在 `finally` 中恢复。

## v2.2.34 (2026-12-18)

### 修复与优化
- **销售单批量导入性能与并发冲突修复**（`src/app/api/sales/import/route.ts`）：
  - 预加载与批内条码刷新改走进程内增量解密索引（`getCustomerSearchRows` / `getProductSearchRows`）定位命中的 ID 后按 `id IN` 分块回表，消除 10 万级商品库下每次导入及每批次全表解密导致 HTTPS 反向代理超时（HTTP 504）的问题。
  - 批次事务持咨询锁后在事务内重查 `tx.salesOrder.findMany` 并去重 `orderNo`，彻底修复代理超时重试或并发导入触发 `Unique constraint failed on the constraint: sales_orders_order_no_key`（P2002）的报错；前端收到 HTTP 504 时给出调大代理超时与重传自动跳过的明确提示。
- **销售单 / 销售退货单 / 报价单列表自定义列与列宽拖动**（`src/components/modules/SalesOrderListView.tsx`）：
  - 补齐工具栏「自定义列/顺序」按钮、表头齿轮入口、列显示/隐藏与排序弹窗（`ColumnConfigModal`）以及相邻列宽拖动调整（`startAdjacentColumnResize`，全量兼容生产 CSP `style-src-attr 'none'`），合计行金额列与动态列顺序自动对齐，按单据类型独立持久化。

## v2.2.33（2026-12-17）

- **ARM64 环境 10 阶段真机与安全验收缺陷收口**：基于 `v2.2.32` 在 ARM64 环境 真机隔离环境完成 10 阶段全量验收（0 严重、0 高危），收口实测发现的全部 **5 项缺陷**（3 中危 + 2 低危），无数据库迁移与依赖变更：
  1. **【中危】客户对账单无 `sensitive.customerDebt` 权限泄露期初欠款修复**（`src/app/api/customers/[id]/statement/route.ts`、`src/components/modules/CustomersView.tsx`）：`STATEMENT_DEBT_FIELD_PERMISSIONS` 补齐 `periodOpeningDoc` 与 `debtDelta`；无 `sensitive.customerDebt` 权限时从 `entries` 过滤 `kind === 'OPENING'` 期初欠款单行并同步从 `totals.receivableAmount` 扣除其金额（普通 `SALE` 单据 `receivableAmount` 仍正常展示）；前端结算口径与表格 `debtDelta` 同步按 `canSeeCustomerDebt` 门控。
  2. **【中危】Prisma `@default(...)` 明文默认值写入加密列修复**（`src/lib/crypto-field.ts`、`src/lib/prisma.ts`）：新增 `ENCRYPTED_CREATE_DEFAULTS` 与 `encryptWriteData(..., { applyCreateDefaults: true })`，在 `create`/`createMany`/`createManyAndReturn`/`upsert.create`（含嵌套关联创建）缺省时先补齐 `Customer.category`、`Supplier.category`、`SystemSetting.shopName`/`defaultCustomerName`/`defaultWholesaleCustomerName`/`defaultPaymentTerms` 与 `PlatformAdmin.name` 全部非空加密列默认值再统一 AES-256-GCM 加密落库，零迁移消除明文默认值。
  3. **【中危】`updateMany`/`updateManyAndReturn`/`deleteMany` 加密字段 `where` 静默匹配 0 行修复**（`src/lib/prisma.ts`）：当批量更新/删除的 `where` 命中加密列时，先经 `scanEncryptedMatchIds` 解密扫描定位命中主键，再按 `id IN` 分块下推写操作并汇总 `count`/解密返回行，消除随机 IV 密文直接匹配恒为 0 行的问题。
  4. **【低危】加密字段 `orderBy` 按密文排序修复**（`src/lib/crypto-field.ts`、`src/lib/prisma.ts`）：导出 `compareScalars` 并新增 `hasEncryptedOrderBy` / `sortRowsByOrderBy`，当 `findMany`/`findFirst`/`findFirstOrThrow`/`count`/`aggregate` 的 `orderBy` 命中加密列时退出 SQL 排序与分批路径，在内存中解密后按明文（支持 `asc`/`desc` 与 `nulls`）精确排序并兼容内存游标分页。
  5. **【低危】`PATCH /api/customers/[id]` 传入 `debtBalance` 静默返回 200 修复**（`src/lib/customer-patch.ts`）：`validateCustomerPatchBody` 显式拒绝只读欠款余额字段 `debtBalance` 并返回 HTTP `400`，提示通过单据或收款核销调整。
  6. **【iOS CI 编译修复】Swift `Result<Data, String>` 不满足 `Failure: Error` 约束修复**（`mobile/ios/App/App/JHNativePlugin.swift`、`mobile/tests/v2.1.97-mobile-native-locks.test.mjs`、`mobile/tests/v2.1.98-mobile-native-locks.test.mjs`）：新增内部 `FileDecodeResult` 枚举替代 `Result<Data, String>`，消除 Xcode/Swift 编译报错并同步 3 处移动端单测签名断言。
  7. **【Android CI 配置修复】`network_security_config.xml` 补齐 `includeSubdomains` 属性**（`mobile/android/app/src/main/res/xml/network_security_config.xml`）：为 `127.0.0.1` 与 `::1` 的 `<domain>` 补齐 `includeSubdomains="false"`，满足 Android 资源校验规范。
- **版本策略**：服务端 / Windows 客户端升级至 `2.2.33`；移动端 App 保持 `2.1.53`（Build 2 / `versionCode 2015302`，最低兼容 `2.1.38`）；数据库角色 schema 版本保持 `8`。

## v2.2.32（2026-12-17）

- **全仓 5 分区逐文件逐行深度复审（第 64 轮）**：后端 API（74 个路由）分区保持 **0 缺陷**；收口其余 4 分区全部 **7 项真实缺陷**（2 高危 + 4 中危 + 1 低危）：
  1. **【高危】`updateManyAndReturn` 绕过字段级 AES-256-GCM 写入加密修复**（`src/lib/prisma.ts`）：写入加密操作列表补齐 `updateManyAndReturn`，防止经该 Prisma 操作写入敏感列时落库明文。
  2. **【高危】销售单编辑器实收金额按 `priceDecimals` 格式化导致 400 拒单或静默欠款修复**（`src/components/modules/SalesOrderEditor.tsx`）：自动填充零售全收、`defaultFullPayment` 与「填入全额」按钮统一改为 `totals.receivable.toFixed(2)`，与后端 `Decimal(12,2)` 结算精度严格对齐（消除 `priceDecimals=0/1` 时四舍五入超额拒单或少收挂账）。
  3. **【中危】`findFirstOrThrow` 绕过加密条件与去重拦截修复**（`src/lib/prisma.ts`）：将 `findFirstOrThrow` 纳入加密 `where`/`distinct` 拦截路径，命中返回解密记录、未命中抛出 Prisma 兼容 `P2025`（`NotFoundError`），避免直接对随机 IV 密文执行 SQL 查询导致恒定报错。
  4. **【中危】销售单与进货单行金额展示与底部合计差 1 分修复**（`src/components/modules/SalesOrderEditor.tsx`、`src/components/modules/PurchasesView.tsx`）：PC 表格与手机卡片的 `lineAmt` 展示统一改用 `round2(round2(q) * round2(p) * d)` / `round2(round2(q) * round2(p))`，消除浮点中间误差导致的单行与合计 1 分偏差。
  5. **【中危】销售开单/详情与进货单表头列宽拖拽全局监听泄漏修复**（`src/components/modules/SalesOrderEditor.tsx`、`src/components/modules/PurchasesView.tsx`、`src/components/modules/SalesOrderDetailView.tsx`）：`startColResize` 启动前先释放旧拖拽、监听 `window` `blur` 并提供幂等 `cleanup`，防止切窗或重拖后 `mousemove`/`mouseup` 永久泄漏。
  6. **【中危】移动端从客户列表/详情进入零售散客开单丢失 `isDefaultWalkIn` 修复**（`mobile/app/src/pages/Parties.tsx`、`mobile/app/src/pages/SalesEditor.tsx`）：跳转 `/sales/new` 时透传 `walkIn=1` 并在开单页还原 `isDefaultWalkIn`，避免 UI 按赊销客户渲染而后端按零售散客强制全收。
  7. **【低危】Windows 打包批处理路径含 `&` 字符截断修复**（`desktop/打包Windows安装包.bat`）：第 52 行输出目录改为双引号包裹 `"%~dp0dist"`（保持纯 ASCII 与 CRLF）。
- **版本策略**：服务端 / Windows 客户端升级至 `2.2.32`；移动端 App 保持 `2.1.53`（Build 2 / `versionCode 2015302`，最低兼容 `2.1.38`）；数据库角色 schema 版本保持 `8`。

## v2.2.31（2026-12-17）

- **全仓 5 分区逐文件逐行深度复审（第 61 轮）**：后端 API 与移动端/原生 2 大分区均为 **0 缺陷**；收口其余 3 分区全部 **8 项真实缺陷**（1 严重 + 1 高危 + 6 中危）：
  1. **【严重】Electron 沙箱预加载脚本启动崩溃修复**（`desktop/preload.js`、`tests/zip-transfer.test.mjs`）：`mainWindow` 开启 `sandbox: true` 时 preload 仅允许 `require('electron')` 等受限模块，移除 `require('./zip-transfer')` 并内联 `transferZipBytesInChunks` 逻辑，消除启动时 `window.erpDesktop` 丢失导致的初始化崩溃，并同步单测校验。
  2. **【高危】加密字段 `aggregate` `_min`/`_max` 密文比较与泄露修复**（`src/lib/prisma.ts`）：新增 `hasEncryptedAggregateExtreme` 判定并在拦截条件与 `canBatch` 中接入，将针对加密列的 `_min`/`_max` 聚合统一路由至先解密后聚合路径，避免对随机 IV 密文直接做 SQL 极值比较或回传原始 `enc:v1:...` 密文。
  3. **【中危】加密查询路径补齐 `aggregate` `_avg` 支持**（`src/lib/encrypted-search.ts`、`src/lib/prisma.ts`）：在分块聚合路径通过合并 `_sum` 与 `_count` 跨块精确求均值，并在非分批内存聚合路径补齐 `_avg` 字段选择与均值计算，空集或全空时返回 `null`。
  4. **【中危】并发写与加密读的请求内缓存失效竞态修复**（`src/lib/prisma.ts`）：写操作在 `await query(args)` 结束后（`finally` 中）再次清理 `encryptedMatchCacheStorage`，避免在途并发读回填旧命中集。
  5. **【中危】销售单编辑器行级四舍五入与后端对齐**（`src/components/modules/SalesOrderEditor.tsx`）：改用 `@/lib/money` 的 `round2` 逐行先舍入再累加，消除 UI 应收总额与后端差 1 分导致全额收款落库为 `PARTIAL` 欠款。
  6. **【中危】进货单编辑器行级四舍五入与后端对齐**（`src/components/modules/PurchasesView.tsx`）：改用 `round2` 逐行舍入并累加，保证「全额付款」自动填入金额与后端应付总额严格一致。
  7. **【中危】采购退货单预估金额与退款账户显隐对齐**（`src/components/modules/PurchaseReturnManager.tsx`）：`estimate`、`debtOffset`、`cashRefund` 全部改用逐行 `round2` 计算，避免因差 1 分隐藏必填退款资金账户选择器导致提交被后端拒单。
  8. **【中危】客户/商品表列宽拖拽全局监听泄漏修复**（`src/components/ColumnConfigModal.tsx`、`src/components/modules/CustomersView.tsx`、`src/components/modules/ProductsView.tsx`）：`startAdjacentColumnResize` 返回幂等 `cleanup` 函数并监听 `window` `blur`，两个列表视图通过 `activeDragCleanupRef` 在重新拖拽和卸载时释放全局监听与光标样式。
- **版本策略**：服务端 / Windows 客户端升级至 `2.2.31`；移动端 App 保持 `2.1.53`（Build 2 / `versionCode 2015302`，最低兼容 `2.1.38`）；数据库角色 schema 版本保持 `8`。

## v2.2.30（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.30`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **第 58 轮全仓 5 分区逐文件逐行复审收口（移动端与原生、桌面端/测试/CI/文档 2 大分区均为 0 缺陷，收口其余 3 分区全部 7 项缺陷：1 高危 + 4 中危 + 2 低危）**：
  - **高危 · 打印模板编辑器异步图片上传过期闭包截断撤销历史（`src/components/print/PrintTemplateEditor.tsx`）**：将 `history` 与 `histIdx` 合并为原子 `historyState`（`{ stack, idx }`），新增 `tplRef` 与 `mountedRef`；`commitElements` 改为无依赖函数式更新并基于 `tplRef.current` 排布动态表格，`undo`/`redo` 补齐边界守卫，`handleUploadElementImage` 在 `await uploadFilesToServer` 返回后校验 `mountedRef.current`，彻底消除异步上传期间编辑画布后按撤销出现 `elements = undefined` 崩溃。
  - **中危 · 客户欠款 / 供应商应付更新补齐 `Decimal(12,2)` 溢出前置校验**：覆盖 `src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`（作废 + 改单回滚/挂账）、`src/app/api/sales/import/route.ts`（批内按客户累进追踪 `customerDebtById`）、`src/app/api/purchases/route.ts`、`src/app/api/purchases/[id]/route.ts`（改单回滚/挂账 + 作废）、`src/app/api/purchases/returns/[id]/route.ts` 与 `src/app/api/finance/orders/[id]/route.ts`（回滚与改单扣减），在已持 `FOR UPDATE` 锁下先读取当前余额并用 `exceedsDecimalLimit(..., MAX_DECIMAL_12_2)` 拦截超限，返回清晰 400 提示而非数据库 22003 报错。
  - **中危 · 加密查询 `distinct` + 前向 `cursor` 分页去重错位（`src/lib/prisma.ts`）**：在 `count`/`aggregate` 与 `findMany`/`findFirst` 两条路径中，当存在 `distinctFields` 且传入 `cursor` 时不再把游标下推到 SQL，统一先扫描、解密、过滤并执行 `deduplicateByDistinct`，再在去重结果集上按唯一游标定位分页起点（不存在或不在去重结果集内则返回空），避免后续页重复吐出已去重记录。
  - **中危 · 补全 `RELATION_MODEL_MAP` 全量模型关联（`src/lib/crypto-field.ts`）**：对照 `prisma/schema.prisma` 补齐所有 25 张关联模型的双向关系（`RoleDefinition`、`User`、`DeviceSession`、`Product`、`ProductVariant`、`Customer`、`Supplier`、`FundAccount`、`SalesOrder`、`PurchaseOrder`、`PurchaseOrderItem`、`StocktakeItem`、`FundFlow`、`PlatformAdmin`/`PlatformAdminSession`、`PurchaseReturn`、`PurchaseReturnDebtAllocation` 等），确保嵌套写入加密与跨关联密文筛选不遗漏。
  - **中危 · 多规格商品税收分类编码无法修改或清空（`src/components/modules/ProductEditor.tsx`）**：`addSpecValues()` 不再把当前 `form.taxCode` 快照进新增规格行；编辑回填时若规格 `taxCode` 与父商品一致则置空以继承父商品编码（仅保留独立规格覆盖值），修改或清空商品级税收分类编码后所有继承规格同步生效。
  - **低危 · 不存在的单据 ID 修改/作废统一返回 HTTP `404`**：在 `src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/[id]/route.ts`、`src/app/api/purchases/returns/[id]/route.ts` 与 `src/app/api/finance/orders/[id]/route.ts` 引入 `NotFoundError`，单据不存在时在 `PUT`/`PATCH` 统一返回 `404`（原为 `400`）。
  - **低危 · 密文联合查询 `DateTimeFilter` 兼容 ISO-8601 字符串（`src/lib/crypto-field.ts`）**：新增 `toDateTimestamp()` 并在 `scalarEquals` 与 `compareScalars` 中统一解析 `Date` 与 ISO 字符串，修复混合密文过滤时传入 ISO 时间字符串被误判不匹配。

## v2.2.29（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.29`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 55 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、移动端与原生、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 **3 项**中危缺陷：
  - **核心库（1 中危）**：`src/lib/prisma.ts` 扩展加密查询拦截条件，当 `distinct` 包含加密字段（即使 `where` 省略或不含加密条件，如 `GET /api/sales?facets=1` 的 `distinct: ['salespersonName']`）时同样进入解密后 `deduplicateByDistinct` 内存去重路径，修复随机 IV 密文落入 SQL `DISTINCT ON` 无法去重的问题。
  - **Web 前端（2 中危）**：`CustomersView.tsx`、`ProductsView.tsx`、`SalesOrderListView.tsx` 三处 Excel 导入弹窗为 `<input type="file">` 绑定 `importInputRef`，在导入后清空 `importFile` 时同步复位 `importInputRef.current.value = ''`，解决修改同名文件后无法重新触发 `onChange` 的问题（同步更新 `tests/sales-import-bulk.test.ts` 静态断言）；`ProductEditor.tsx` 为 `batchPrice`、`batchSku`、`removeSpec`、`handleCancel` 四处异步弹窗处理器补齐同步 `dialogBusyRef` 防重入锁与 `mountedRef` 卸载守卫。

## v2.2.28（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.28`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 53 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、移动端与原生、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 **5 项**缺陷（4 中危 + 1 低危）：
  - **核心库（1 中危）**：`src/lib/prisma.ts` 移除密文 `WHERE` 非分批扫描中的 SQL `DISTINCT` 提前下推与详情回查残留 `distinct`，改为在 `scanSelect` 中补齐 `distinct` 字段并在解密与 `matchesDecryptedWhere` 过滤后按解密值元组去重（新增 `normalizeDistinctFields`/`serializeDistinctValue`/`deduplicateByDistinct`），修复明文/密文 `distinct` 列与密文条件组合时的漏行与去重失效。
  - **Web 前端（3 中危 + 1 低危）**：`AttachmentUploader.tsx` 补齐 `mountedRef` 卸载守卫与 `onChangeRef` 最新回调，同时 `SettingsView.tsx` 店铺 Logo 回调改为函数式更新 `setForm((prev) => ...)` 防止并发编辑被旧闭包覆盖；`MobileScanButton.tsx` 补齐 `mountedRef` 与 `onScanRef`；`ProductMultiSpecEditor.tsx` 补齐 `batchFillingRef` 弹窗防重入、`onChangeRef` 最新回调、上传框统一 `disabled={uploadingIdx !== null}` 并清空 `e.target.value = ''`（同步更新 `tests/v2.1.98-limits-locks.test.ts` 静态断言）；`FinanceOrderManager.tsx` 两处附件 `<input type="file">` 补齐 `e.target.value = ''` 复位以便失败重试与重选同名文件。

## v2.2.27（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.27`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 51 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、核心库与基础架构 255 文件、移动端与原生三大分区均为 **0 缺陷**），收口其余 2 分区全部 **3 项**缺陷（1 中危 + 2 低危）：
  - **Web 前端（1 中危 + 1 低危）**：`src/components/ProductMultiSpecEditor.tsx` 的 `batchFill` 在 `await appPrompt(...)` 后补齐 `mountedRef.current` 卸载守卫并改用 `variantsRef.current` 消除过期闭包覆盖问题；`src/components/MobileScanButton.tsx` 的 `handleClick` 补齐同步 `busyRef` 防重入锁防止双击竞态。
  - **文档对齐（1 低危）**：更新 `AI-AGENT-HANDOFF.md` 第 30 行过期的 v2.1.65 Actions 加固建议，与 v2.2.13 已完成的 3 个 workflow 各自 7/7 外部 Action SHA 固定及 `publish-release` 写权限限缩实际状态保持一致。

## v2.2.26（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.26`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 48 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、Web 前端、移动端与原生三大分区均为 **0 缺陷**），收口其余 2 分区全部 **4 项**缺陷（1 高危 + 2 中危 + 1 低危）：
  - **核心库（1 中危 + 1 低危）**：`src/lib/crypto-field.ts` 提取 `evalWhere` + `orTri` 将 SQL 三值逻辑贯穿 `OR`/`AND`/`NOT` 逻辑组合，解密损坏值（`DECRYPTION_ERROR_MARKER`）改为返回 `UNKNOWN`（`null`）防止经 `NOT` 泄漏，并忽略过滤对象中值为 `undefined` 的 `equals`/`not`/`gt`/`gte`/`lt`/`lte` 操作符以对齐 Prisma 语义。
  - **单测与 CI 对齐（1 高危 + 1 中危）**：同步更新 `mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs:341` 的 iOS 主队列 `call.resolve(payload)` 正则断言（修复 Android/iOS CI 回归）；`tests/upload-access.test.ts:38-39` 改用合法 UUID 测试文件名避免在 schema 校验前被 `isSafeUploadFilename` 短路。

## v2.2.25（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.25`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 45 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、Web 前端 63 文件、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 **4 项**缺陷（2 中危 + 2 低危）：
  - **核心库（1 低危）**：`src/lib/crypto-field.ts` 的 `matchScalarCondition` 对齐 PostgreSQL/Prisma 三值逻辑，`notIn`（非空数组）与非双否定的非 `null` `not` 条件遇到 `null`/`undefined` 时返回 `false`。
  - **移动端（2 中危 + 1 低危）**：`mobile/app/src/lib/product-form.ts`（`findProductByBarcode`）、`mobile/app/src/pages/Products.tsx`（`handleScan`）与 `mobile/app/src/pages/QuickPrice.tsx`（`QuickPricePage`）三处补齐 `upcAlternative` 二次兜底查询，修复 iOS Vision 扫码返回 13 位前导 `0` EAN-13 时匹配不到 12 位 UPC-A 商品档案的问题。

## v2.2.24（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.24`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 第 42 轮全仓 5 分区逐文件逐行复审（后端 API 74 个路由分区 **0 缺陷**），共收口其余 4 分区 **16 项**缺陷（3 中危 + 13 低危）：
  - **核心库与基础架构（3 低危）**：`prisma.ts` 加密分块聚合对齐 `_sum` 空集/全 `null` 返回语义；`auth.ts`、`system-init-access.ts`、`proxy.ts` 的 `jwtVerify` 显式钉死 `{ algorithms: ['HS256'] }`；`upload.ts` 补齐内部 `isSafeUploadFilename` 守卫防止路径穿越。
  - **Web 前端（1 中危 + 7 低危）**：`FinanceOrderManager.tsx` 修复 `handleSave` 闭包过期读取状态；`PrintTemplatesManager.tsx` 避免对 React state 数组原地 `.sort()`；`PrintOrderModal.tsx`、`FinanceOrderPrintModal.tsx`、`CustomersView.tsx`、`ReconciliationView.tsx` 修复打印隔离 `<iframe>` 异常分支泄漏；`login/page.tsx` 重置 `recoveryConfirmId`；`ErpWorkspace.tsx` 对齐 `currentUser.role` 判空；`SettingsView.tsx`、`SuperAdminWorkspace.tsx`、`RolePermissionsManager.tsx`、`SalesOrderDetailView.tsx` 补齐 4 处提示清除 `setTimeout` 卸载清理；`PurchasesView.tsx`、`SalesOrderEditor.tsx`、`PrintTemplateEditor.tsx` 等 4 处拖拽/缩放补齐全局监听卸载清理；`PrintOrderModal.tsx` 补齐 `r.ok` 校验。
  - **移动端与原生（1 中危 + 2 低危）**：iOS `JHNativePlugin.swift` 与 Android `JHNativePlugin.java` 在分配最大 64 MiB 解码缓冲前先做 Base64 预解码长度校验；iOS `getBiometricLoginCredential` 确保 `call.resolve` 回到主队列执行；移动端 `ImageUploader.tsx` 补齐 `mountedRef` 卸载守卫并在 `multiple` 模式下扣除 `uploading` 在途张数。
  - **桌面端与 Windows 启动脚本（1 中危 + 1 低危）**：`启动嘉恒进销存-Windows客户端.bat` 改写 `:validate_url` 在 `DisableDelayedExpansion` 下直接读取 `%ERP_URL%`（不再经 `%~1` 展开）并拦截 `["&|<>^!]` 特殊字符；`desktop/main.js` 为 4 个导出 IPC（`export-pdf`、`save-image-png`、`save-image-png-bytes`、`save-image-zip-bytes`）新增 `normalizeExportFilename`，对空串、纯空白、`.`、`..` 安全回退到默认文件名。

## v2.2.23（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.23`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **后端 API / 核心库与基础架构 / 移动端与原生 / 桌面端与测试文档（四大分区）**：第 40 轮全量复审均为 **0 缺陷**。
- **Web 前端（4 项，1 中危 + 3 低危）**：
  - `src/components/modules/SalesOrderEditor.tsx`：编辑已有销售单、取挂单载入与 409 冲突重载构造 `GridRow` 时同步回填 `purchasePrice`、`wholesalePrice`、`retailPrice`（优先匹配规格，回退主商品），修复编辑态低价预警失效及价格提示弹窗显示假零。
  - `src/components/modules/SalesOrderEditor.tsx`：点击「快速新建客户」弹窗「取消」按钮时同步清空 `newCustName`、`newCustPhone` 与 `quickCustomerError`，消除空白单据误报未保存与草稿残留。
  - `src/components/ProductMultiSpecEditor.tsx`：规格图片异步上传完成后改按稳定标识（`id` / 原对象引用 / `specName`）在最新 `variantsRef.current` 中定位回写并补 `mountedRef` 卸载守卫，防止上传期间删除前置规格行导致写错目标行；同步更新 `tests/v2.1.98-limits-locks.test.ts`。
  - `src/components/modules/ReconciliationView.tsx`：对账单导出 PNG 与 PDF 文件名改用已生成账单的实际周期 `detail.dateFrom` / `detail.dateTo`，不再受顶部未提交日期草稿影响。

## v2.2.22（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.22`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **核心库与基础架构（Partition 2）**：第 38 轮全量复审 **0 缺陷**。
- **后端 API（1 项中危）**：
  - `POST /api/customers/recalc-debt`：在正式执行（`!dryRun`）时将 `SELECT id FROM customers ORDER BY id FOR UPDATE` 与关联子查询聚合拆分为同事务内两条先后语句，消除 PostgreSQL `READ COMMITTED` 下 EPQ 仅刷新 `customers` 行却复用旧快照读取 `sales_orders`/`fund_flows` 导致静默回滚并发开单/收款欠款的竞态；同步更新 `tests/v2.1.84-lock-order-and-return-guards.test.ts`。
- **Web 前端（3 项，2 中危 + 1 低危）**：
  - `src/components/modules/SalesOrderEditor.tsx`：PC 表格与移动端卡片的「低于进货价」预警统一复用 `belowPurchaseEffectiveUnitPrice`（`src/lib/below-purchase-guard.ts`），计入单位换算率、行折扣与整单折扣并增加 `Boolean(row.productId)` 守卫，与后端权限闸门完全同口径。
  - `src/components/modules/SalesOrderEditor.tsx`：PC 与移动端修改商品名称为未建档新品时同步清空 `purchasePrice`、`wholesalePrice`、`retailPrice`、`lastSalePrice`、`historyMinPrice`、`historyMaxPrice`、`priceFromCustomer`，防止残留旧商品进货价触发误报。
  - `src/components/modules/SalesOrderEditor.tsx`：为商品联想搜索的 `productSearchTimer` 防抖定时器与 `productSearchAbort` 补齐组件卸载清理 `useEffect`。
- **移动端（1 项中危）**：
  - `mobile/app/src/lib/order-lines.ts`、`mobile/app/src/lib/scan.ts`、`mobile/app/src/components/LineItems.tsx`：`matchBarcode` 命中 `variant`/`product`/`multi-spec-parent` 时返回命中的规范条码 `candidate`，`useScanAdd.handleCode` 透传 `result.code`，且 `addOrMergeLine` 兼容 13 位前导 `0` UPC-A 转换匹配，修复 iOS 扫码 UPC-A 时「扫码合并相同商品」失效。
- **测试、Windows 启动脚本与发布包压缩（2 项 + 打包修复）**：
  - `tests/v2.1.97-backend-web-locks.test.ts`：同步第 248、254 行两处 `sliceBetween` 起点为当前 `src/app/api/sales/import/route.ts` 的 `baseQty` 写法。
  - `启动嘉恒进销存-Windows客户端.bat`：启动时先以 `DisableDelayedExpansion` 读取 `%~dp0` 保存 `CONF`，再开启 `EnableDelayedExpansion` 并以 `"!CONF!"` 读写配置，修复解压目录含 `!` 时路径被截断。
  - 发布包打包脚本显式为所有普通文件条目设置 `ZIP_DEFLATED` 压缩，安装包体积恢复至约 11.85 MB。

## v2.2.21（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.21`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **移动端与原生（2 项，1 高危 + 1 中危）**：
  - 修复 iOS `ServerStore.swift` 的 `persistServerUrl(_:)` 在切换服务器时遗漏 `MobileTokenStore.clear()` 的高危跨服 Keychain 令牌残留问题，并让 `save(_:)` 统一委托调用 `persistServerUrl(_:)` 去重。
  - 修复 `mobile/app/src/lib/order-lines.ts` 的 `buildLine` 与 `changeLineUnit` 丢失辅单位条码的问题（扫码合并辅单位条码与切换单位时正确同步 `option.barcode`）。
- **后端 API 与单测锁序断言（6 项，4 中危 + 2 低危）**：
  - 移除 `sales/route.ts`、`sales/[id]/route.ts`、`customers/[id]/collect/route.ts`、`purchases/returns/route.ts` 中对已由 `lockFundAccounts`/前置 `FOR UPDATE` 锁定账户行的重复 `FOR UPDATE`，修复 `v2.1.81-lock-order-and-guards.test.ts` 与 `v2.1.82-allocation-lock-order.test.ts` 的 `countSqlForUpdate` 回归。
  - 同步更新 `tests/v2.2.11-audit-fixes.test.ts:399` 匹配带 `{ signal: controller.signal }` 的 `facets` 请求。
  - 为 `purchases/[id]/route.ts`（`PUT` 与 `PATCH` 作废）及 `sales/[id]/route.ts`（`PATCH` 作废与 `PUT` 回滚）的 `OUT` 流水回滚加回路径补齐 `Decimal(12,2)`（`9,999,999,999.99`）账户余额上限校验。
- **核心库（2 项低危）**：
  - `src/lib/sales-settlement.ts` 与 `src/lib/payment-allocation.ts` 在调用 `round2()` 前先对原始数值执行 `Number.isFinite(...)` 校验，避免 `NaN`/`Infinity` 被 `round2` 提前规整为 `0` 绕过守卫。
- **Web 前端异步取消与竞态收敛（13 处，含 8 个管理/设置子面板 + 5 处其他组件）**：
  - 为 8 个管理/设置子面板（`IpDatabaseManager`、`DeviceSessionsManager`、`EmployeeAccountSecurityManager`、`RolePermissionsManager`、`InviteCodePanel`、`PlatformBackupSettings`、`TenantBackupPanel`、`PrintTemplatesManager`）补齐 `loadSeqRef + loadAbortRef` 与卸载取消清理。
  - 为 `NotificationCenterPanel`、`SuperAdminWorkspace`（`loadTenants`/`loadSecurity`）、`PaperPrinterSettings`（`refresh` 与初始 `getPrintOptions`）、`QuickPriceModal`（客户下拉）及 `src/app/login/page.tsx`（挂载探测并补 `r.ok`）补齐请求序号/取消守卫与卸载清理。

## v2.2.20（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.20`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **核心库与基础架构（Partition 2）**：第 34 轮全量复审 **0 缺陷**。
- **后端 API（3 项）**：
  - `POST /api/purchases/returns` 与 `POST /api/purchases/returns/[id]` 移除本地 `paymentStatus` 函数，统一复用 `calcPaymentStatus`（`src/lib/money.ts`），修复零应付退货抵扣单被错标为 `UNPAID` 而非 `PAID` 的问题。
  - 为资金账户入账/回滚加回路径补齐 `Decimal(12,2)`（`9,999,999,999.99`）锁后余额上限校验：`src/lib/payment-allocation.ts`（`applyRolledBackSplits`）、`finance/route.ts`、`finance/orders/route.ts`、`finance/orders/[id]/route.ts`（PUT 与转账作废回滚）、`customers/[id]/collect/route.ts`、`sales/route.ts`、`sales/[id]/route.ts`、`sales/import/route.ts`、`purchases/returns/route.ts`。
  - `GET /api/finance/reconciliation` 对 `page` / `pageSize` 补齐 `Math.trunc`，防止小数分页参数导致 `totalPages` 与切片长度不一致。
- **Web 前端（4 项，修复 3 项具体缺陷与 1 处异步取消守卫）**：
  - `ProductEditor.tsx` 单规格编辑 `initialCost` 改为优先读取 `p.initialCost ?? p.costPrice`，避免误用加权成本覆盖期初成本；供应商下拉请求补齐 `AbortController` 卸载取消。
  - `ProductDetailView.tsx` 期初成本缺值保持 `null` 并渲染 `—`，不再回退渲染假 `0.00`。
  - `CustomersView.tsx`、`InventoryView.tsx`、`PurchaseReturnManager.tsx`（3 处）、`SalesOrderEditor.tsx` 统一改用 `res.json().catch(() => ({}))`，且 `SalesOrderEditor` 补齐 `res.ok` 校验。
  - 注：已记录 8 个管理/设置子面板（`IpDatabaseManager`、`DeviceSessionsManager`、`EmployeeAccountSecurityManager`、`RolePermissionsManager`、`InviteCodePanel`、`PlatformBackupSettings`、`TenantBackupPanel`、`PrintTemplatesManager`）的请求序号/中断守卫待后续按需收口。
- **移动端与原生（3 项）**：
  - `mobile/www/erp-mobile-bridge.js` 的 `captureTokens` 在 `/api/auth/logout` 前先校验 `epoch !== authContextEpoch`，并在登录/超管登录换取新 `mobileToken` 时递增 `authContextEpoch`，杜绝跨会话迟到响应覆盖或误清新会话。
  - Android `JHNativePlugin.java` 与 iOS `ServerStore.swift` / `JHNativePlugin.swift` 改为先同步持久化服务器地址再 `call.resolve(...)`，仅延迟 150ms 执行视图切换/重载。
  - `mobile/capacitor.config.json` 将 `loggingBehavior` 从 `debug` 改为 `production`。
- **桌面端与测试断言（5 项）**：
  - 同步更新 3 处因 v2.2.19 加固引发的 CI/单测静态断言：`mobile/tests/v2.1.94-b2-mobile-native.test.mjs:293`、`mobile/tests/v2.2.03-mobile-native.test.mjs:143`、`tests/v2.1.74-audit-regressions.test.mjs:35`（`node --test` 19/19 通过）。
  - `desktop/main.js` 4 处保存弹窗文件名校验统一补齐 ASCII 控制字符拦截 `\u0000-\u001f`。
  - `desktop/main.js` 的 `helloSupported` 校验 `rpId` 匹配 `/^[A-Za-z0-9.-]{1,253}$/`，与 `desktop/idle-lock.js` 保持一致（不再对 `[::1]` 放行注册后读取丢弃）。

## v2.2.19（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.19`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **后端 API 输入边界与精度校验（10 项）**：
  - `PUT /api/finance/orders/[id]` 为 `accountSplits` 补 `.max(20)`、`allocations` 补 `.max(500)`，与 `POST /api/finance/orders` 对齐。
  - `POST /api/inventory` 盘点接口为 `items` 补 `.max(500)`。
  - `POST /api/purchases` 与 `PUT /api/purchases/[id]` 为 `paidAmount` 补 `hasAtMostDecimalPlaces(v, 2)` 两位小数校验，为 `productName` 补 `.max(200)`，为 `items` 补 `.max(500)`。
  - `POST /api/purchases/returns` 为 `items` 补 `.max(500)`。
  - `PATCH /api/customers/[id]`（`src/lib/customer-patch.ts`）补齐 `name`(100)、`phone`(32)、`contact`(50)、`address`(200)、`paymentTerms`(50)、`remark`(500) 长度上限，与 `POST /api/customers` 对齐。
  - `POST /api/products/import` 为 `category`/`supplierName`/`origin`/`brand`(100)、`weight`(50)、`remark`(500) 补长度校验并写入 `rowErrors`。
  - `POST /api/sales/import` 为 `customerName`/`barcode`/`spec`/`skuCode`(100)、`orderRemark`(1000)、`salespersonName`/`unit`(50)、`productName`(200)、`itemRemark`(500) 补长度校验并写入 `parseErrors`。
  - `POST /api/auth/reauth` 与 `POST /api/settings/system-init/access` 在调用 `verifyPassword` 前补齐密码 128 字符上限与类型守卫。
- **核心库与备份脚本（4 项）**：
  - `src/lib/crypto-field.ts` 的 `encryptField` 不再仅凭 `enc:v1:` 前缀跳过加密，改为先用当前密钥验证解密成功才视为已加密密文，防止伪造/用户输入的 `enc:v1:` 明文绕过加密并损坏后续读取。
  - `backup/runtime-settings.sh` 的磁盘告警阈值解析强制使用十进制 `10#$result`，修复 `08`/`09` 触发 Bash 八进制解析错误回退默认 85% 的问题。
  - `backup/restore.sh` 在 `cmp -s` 前将 `.mac` 文件十六进制内容统一转小写，兼容合法的大写 HEX `.mac` 文件。
  - `src/lib/spreadsheet-text.ts` 的公式注入正则补齐前导换行符 `\n`。
- **Web 前端（6 项）**：
  - `SalesOrderListView.tsx` 高级查询下拉选项拉取补齐 `AbortController` 取消清理与 `r.ok` 校验。
  - `PurchasesView.tsx` 桌面端与移动端清空多规格选项时完整重置 `taxCode`、`unit`、`unitRate`、`unitOptions`、`basePurchasePrice`。
  - `PurchasesView.tsx` 与 `SalesOrderEditor.tsx` 桌面端/移动端切换单位时不再回退保留上一个单位的 `row.barcode`（改为 `option.barcode || ''`）。
  - `PrintOrderModal.tsx` 为 `desktopBridge.getPrinters()`/`getPrintOptions()` 补 `.catch()`、空值守卫与卸载 `cancelled` 标记，并把手动输入打印份数钳制在 `1..20`。
  - `SettingsView.tsx` 二次验证状态拉取补齐 `r.ok` 校验。
- **移动端原生（3 项）**：
  - `mobile/ios/App/App/JHNativePlugin.swift` 的 `getBiometricLoginCredential` 与 `shareFileInternal` 均改为先在主线程读取 `CAPPluginCall` 参数（`reason`/`base64`）再派发至后台队列（并改走 `decodeBase64OffMain`）。
  - `mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java` 与 `ServerStore.java` 局域网自签名健康检查不再跳过证书有效期与主机名校验（移除无条件返回 `true` 的 `HostnameVerifier`，并在 `checkServerTrusted` 内调用 `chain[0].checkValidity()`），与 `MainActivity.java` 策略一致。
- **桌面端打包脚本（1 项）**：
  - `desktop/打包Windows安装包.bat` 移除未使用的 `EnableDelayedExpansion`，避免含 `!` 路径被 `cmd.exe` 截断。

## v2.2.18（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.18`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **商品档案与导入成本/库存一致性修复**：`PATCH /api/products/[id]` 补齐 `variant.initialStock` 负库存校验（与 `POST /api/products` 对齐），在 `body.hasMultiSpec === true` 条件下再按入参规格重算父商品成本（防止省略 `hasMultiSpec` 时误用未保存规格覆盖主商品成本），并捕获并发软删 `P2025` 返回 404；`POST /api/products/import` 在 `ParsedMultiSpecRow` 保留 `rawCost` 供多规格更新写入 `initialCost`（允许显式填 `0` 清零而不回退为进货价）；`POST /api/products` 与 `POST /api/products/import` 的 4 处 `INIT` 期初库存流水 `unitCost` 统一按 `canManageCostPrice` / `canWriteCostPrice` 门控。
- **打印模板重名消歧与盘点序号保护**：`POST /api/print-templates/import` 重名时先按 `PRINT_TEMPLATE_NAME_MAX - suffix.length` 截断基础名再拼接 ` (导入)` 后缀并查重，消除满长名称截断回原名冲突；`POST /api/inventory` 将 `generateDocNo(tx, 'PDD', now)` 移至零差异校验之后，避免空/零差异盘点单白耗单号。
- **事务写接口数组与文本上限补齐**：`POST /api/sales`、`PUT /api/sales/[id]` 补齐 `items ≤ 500`、`productName ≤ 120`、`salespersonName ≤ 40`；`POST /api/finance/orders` 补齐 `accountSplits ≤ 20`、`allocations ≤ 500`；`POST /api/customers/[id]/collect` 补齐 `orderIds ≤ 500`。
- **多规格与辅单位条码/税码前端联动补齐**：`PurchasesView.tsx` 新增 `productTaxCode` 并在选商品/切规格时按 `variant?.taxCode || prod.taxCode` 解析税码、在详情页 `renderViewCell` 优先显示规格条码、在默认辅单位与切换单位时同步更新辅单位条码；`SalesOrderEditor.tsx` 默认辅单位选商品时优先带出 `defaultOption?.barcode`。
- **移动端经营分析局部错误态**：`mobile/app/src/pages/Analytics.tsx` 为其他收支与进货统计补齐 `otherError` / `purchaseError` / `purchaseLoading` 状态与 `<ErrorBox onRetry={load} />`，避免网络/服务异常被静默吞为 `0` 或「暂无数据」。

## v2.2.17（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.17`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- **销售开单/改单精度与零出库阻断**：`POST /api/sales`、`PUT /api/sales/[id]` 补齐 `unitRate`（最多 4 位小数）及 `qty`/`unitPrice`/`discountPercent`/`freightAmount`/`receivedAmount`（最多 2 位小数）的 `hasAtMostDecimalPlaces` 校验；`calculateOrderLineTotals`（`src/lib/order-units.ts`）拒绝超 2 位小数的单价/折扣并阻断 `baseQty = round2(qty * unitRate) <= 0` 的零库存变动行；`POST /api/sales` 统一以已规整的 `resolvedItems[idx].unitPrice` 与 `freightAmount` 参与低进货价校验和应收/毛利计算。
- **采购退货与销售导入零库存变动拦截**：`POST /api/purchases/returns` 校验 `basicQty = round2(qty * unitRate) > 0` 并复用至库存扣减，防止 `unitRate < 1` 时只冲账退款不扣库存；`POST /api/sales/import` 在 `validateSalesImportLine` / `validateSalesImportTotals` 补齐折扣最多 2 位小数校验，并对 `applyLedger && orderType !== QUOTE` 阻断 `baseQty <= 0`（及 `changeQty === 0`）的零库存变动行。
- **备份 Cron 逗号列表完整校验**：`backup/cron-matcher.sh` 的 `cron_field_matches` 拦截首尾逗号与连续双逗号（`,*`、`*,`、`*,,*`），并遍历校验逗号列表中的所有分片后再返回匹配结果，避免非法后段（如 `0,60,30`、`1,*/0`、`0,10-5`）因前段命中早退而被放行。
- **客户对账单多页打印修复**：`CustomersView.tsx` 移除对账单容器的 `id="erp-print-area"`（避免全局 `@media print` 的 `position: fixed` 截断第 2 页起的内容），改为 `handlePrintStatement()` 同步防重入 + `serializeElementWithComputedStyles` + 隔离打印 `iframe`（带 CSP nonce 与标题转义；移动端桥接走 AirPrint）。
- **多规格单据打印、详情与编辑一致化**：`PurchasesView.tsx` 的 `toPrintableOrder` 透传 `variantId` 修复多规格进货单打印/导出丢失规格税码与规格图；`SalesOrderDetailView.tsx`、`SalesOrderEditor.tsx`、`PurchasesView.tsx` 统一改用 `resolveLineTaxCode(it)` 与规格图优先回退主图。
- **商品档案输入上限对齐**：`PATCH /api/products/[id]` 补齐与 `POST /api/products` 一致的全部文本字段最大长度校验及规格文本长度校验，并在 `POST /api/products` 与 `PATCH /api/products/[id]` 统一限制 `variants.length <= 200`。
- **打印模板编辑器请求生命周期收敛**：`PrintTemplateEditor.tsx` 的 `/api/settings` 同步 `useEffect` 补 `AbortController`、`r.ok` 校验与卸载取消。
- **单测正则同步**：同步 `tests/purchase-variant-inventory.test.ts` 与 `tests/v2.1.93-batch3-backend-high-risk.test.ts` 中 3 处与 v2.2.16 进货变量抽取（`qty`/`unitPrice`/`baseQty`）对应的静态正则断言。

## v2.2.16（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.16`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 在 v2.2.15 基础上完成全仓 5 分区逐文件逐行复审（移动端与原生代码 0 缺陷），收口 **12 项**剩余缺陷（2 高危 + 4 中危 + 6 低危）：
  1. **[高危] Windows 一键打包脚本在 `if` 块内未转义右括号导致语法中止**（`desktop/打包Windows安装包.bat`）：第 14 行 `echo` 文本内的 `(24 LTS recommended)` 提前闭合 `if errorlevel 1 (` 块导致脚本在 `cmd.exe` 下直接报语法错退出。已转义为 `^(24 LTS recommended^)`。
  2. **[高危] Windows 客户端快速启动脚本在 `if` 块内未转义右括号导致每次启动异常**（`启动嘉恒进销存-Windows客户端.bat`）：第 32 行 `echo` 末尾的英文 `)` 提前闭合 `if "!ERP_URL!"=="" (` 块，导致已保存服务器地址时仍进入重输提示并报错。已改为全角中文括号。
  3. **[中危] 进货开单/改单数量与单价小数精度及四舍五入为 0 缺陷**（`src/app/api/purchases/route.ts`、`src/app/api/purchases/[id]/route.ts`）：为 `qty`（2 位）、`unitPrice`（2 位）、`unitRate`（4 位）补齐 `hasAtMostDecimalPlaces` 校验；构建明细时先规整 `qty`/`unitPrice` 再算行金额，并拦截 `qty <= 0` 或 `round2(qty * unitRate) <= 0` 的零库存入库覆盖进货价问题。
  4. **[中危] 商品搜索缓存遗漏税收编码导致按税收编码搜索返回空**（`src/lib/search-cache.ts`）：`toProductEntry` 将 `p.taxCode` 与 `v.taxCode` 纳入 `haystack`，与 `buildProductSearchWhere` 及商品列表搜索框提示对齐。
  5. **[中危] 收付款单桌面浏览器打印丢失全部 Tailwind 排版与印章定位**（`src/components/modules/FinanceOrderPrintModal.tsx`）：桌面端 `handlePrint()` 改用 `serializeElementWithComputedStyles(sheetRef.current)` 写入计算样式与 HTML，保留标题居中、三列信息网格、金额右对齐与右下角店铺印章覆盖定位。
  6. **[中危] 客户/供应商对账单桌面浏览器打印丢失 Tailwind 排版与对齐**（`src/components/modules/ReconciliationView.tsx`）：桌面端 `handlePrintStatement()` 改用 `serializeElementWithComputedStyles(printSheetRef.current)` 写入计算样式与 HTML，保留标题居中、表头行、金额右对齐及页尾签字栏排版。
  7. **[低危] 采购退货缺少 `finance.pay` 权限返回 HTTP 400 而非 403**（`src/app/api/purchases/returns/route.ts`）：新增 `PermissionDeniedError`，事务内缺权时抛出并在 `catch` 顶部直接返回 403。
  8. **[低危] 超管修改名称未限制长度可能导致会话 Cookie 超出 4096 字节上限**（`src/app/api/superadmin/security/route.ts`）：补齐 `name.length > 32` 返回 400，与 `POST /api/superadmin/setup` 口径一致。
  9. **[低危] 商品相关度排序双 `Infinity` 相减产生 `NaN` 跳过次级排序**（`src/lib/product-relevance.ts`）：将 `a.score - b.score` 改为 `if (a.score !== b.score) return a.score < b.score ? -1 : 1;`，确保无命中项稳定落入 `updatedAt`/`id` 排序。
  10. **[低危] `ip2region` 查询异常时未关闭并清理已缓存的文件句柄**（`src/lib/ip-location.ts`）：`lookupSource` 的 `catch` 分支先调用 `xdbSearchers.get(searcherKey)?.close?.()` 并删除缓存项，防止损坏 `.xdb` 泄漏文件描述符。
  11. **[低危] 桌面端 5 处保存对话框缺少 `mainWindow` 空值/销毁守卫**（`desktop/main.js`）：`export-pdf`、`save-image-png`、`save-image-png-bytes`、`save-image-zip-bytes`、`begin-image-zip-transfer` 在调用 `dialog.showSaveDialog(mainWindow, ...)` 前统一增加 `if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };`。
  12. **[低危] 文档中 `SuperAdminWorkspace.tsx` 路径误写为 `modules/SuperAdminWorkspace.tsx`**（`AI-AGENT-HANDOFF.md`、`CHANGELOG.md`）：修正为实际位置 `src/components/SuperAdminWorkspace.tsx`。

## v2.2.15（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.15`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 在 v2.2.14 基础上完成全仓 5 分区逐文件逐行复审，共收口 **17 项**剩余缺陷（2 高危 + 7 中危 + 8 低危）：
  1. **[高危] 全局确认弹窗在「取消」或关闭按钮聚焦时按回车误触发确认**（`src/components/AppDialogHost.tsx`）：容器 `onKeyDown` 的 `Enter` 分支新增 `!(event.target instanceof HTMLButtonElement)` 守卫（`Escape` 后立即 `return`），键盘导航到「取消」或右上角关闭按钮按回车时交由按钮自身触发取消，不再误执行删除/作废等危险操作。
  2. **[高危] 移动端桥接在途请求与 `clearAuthContext()` 竞态导致已退出令牌复活**（`mobile/www/erp-mobile-bridge.js`）：`window.fetch` 发请求前快照 `requestEpoch = authContextEpoch` 并透传给 `captureTokens` 与 `saveAuthContext`；`captureTokens` 在解析响应前后、`saveAuthContext` 在 `getAuthContext()` 完成后均校验代次，一旦期间发生过登出/401 清空即直接丢弃，不再把旧令牌写回内存或原生 Keychain/Keystore。
  3. **[中危] 同秒并发 Excel 导出文件名碰撞与元数据错配**（`src/app/api/export/excel/route.ts`）：`makeTimestamp()` 追加 8 位密码学随机十六进制后缀，`persistExportFile` 写入 `.xlsx` 与 `.meta.json` 统一使用 `{ flag: 'wx' }` 独占创建，杜绝同秒并发导出互相覆盖或把管理员敏感列文件配对到普通员工元数据。
  4. **[中危] 客户极小金额收款四舍五入为 0 仍写入空流水并消耗单号**（`src/app/api/customers/[id]/collect/route.ts`）：`const payAmount = round2(amount)` 后增加 `if (payAmount <= 0)` 校验直接返回 400，阻断 `(0, 0.005)` 金额写入 `¥0.00` 资金流水、消耗 `SKD` 单号与记录误导性审计日志。
  5. **[中危] 加密条件 `count({ skip, take })` 误入分批路径静默忽略分页参数**（`src/lib/prisma.ts`）：`canBatch` 将 `!(operation === 'aggregate' && ...)` 扩展为 `!((operation === 'count' || operation === 'aggregate') && (a.skip !== undefined || a.take !== undefined))`，与非分批回退路径口径一致。
  6. **[中危] 仅持有 `finance.collect` 或 `finance.pay` 权限的用户导出收付款单 PDF 返回 403**（`src/app/api/export/pdf/route.ts`）：`requireAnyPermission` 权限列表补齐 `'finance.collect'` 与 `'finance.pay'`。
  7. **[中危] 仅持有 `purchases.create` 权限的用户导出新建进货单 PDF 返回 403**（`src/app/api/export/pdf/route.ts`）：`requireAnyPermission` 权限列表补齐 `'purchases.create'`，并同步更新 `tests/v2.1.91-autocreate-snapshots-users-pdf.test.ts` 权限白名单断言。
  8. **[中危] 移动端图片桥接把已被 `clearImageBlobCache()` 撤销的 `blob:` URL 赋给 `<img>` 并卡死**（`mobile/www/erp-mobile-bridge.js`）：`processImage` 在 `blobPromise.then` 中校验 `imageBlobCache.get(key) === blobPromise`，若缓存已被清空/替换则清除 `jhMobileImageSource` 与 `internalImageSrc` 后返回，允许下次渲染重新拉取。
  9. **[中危] 纯 Docker 手动启动应用容器缺少 `--network-alias app` 导致备份告警回调失败**（`INSTALL.md`）：第 5 步 `docker run` 命令补齐 `--network-alias app`，使 `backup/backup.sh` 可正常解析 `http://app:3000/api/internal/backup-alert`。
  10. **[低危] 并发踢下线设备会话重复写审计日志并返回假 200**（`src/app/api/device-sessions/[id]/route.ts`）：`updateMany` 补齐 `expiresAt: { gt: new Date() }` 并校验 `revoked.count === 0` 时直接返回 404，不再重复写入 `DEVICE_SESSION_REVOKE` 审计日志。
  11. **[低危] 分块聚合仅请求 `_count: true` 时仍执行空字段分块查询**（`src/lib/encrypted-search.ts`）：`aggregateMatchedIds` 在确认无 `_sum`/`_min`/`_max`/对象型 `_count` 需求后直接返回 `result`，跳过无意义的 5000 条分块数据库查询。
  12. **[低危] 移动端开单样式启动回水可能覆盖用户在途切换的新样式**（`mobile/app/src/lib/app-prefs.ts`）：新增单调递增 `orderEntryStyleWriteEpoch`，`writeOrderEntryStyle()` 同步递增，`hydrateOrderEntryStyleFromNative()` 在读取原生偏好及迁移写入完成后校验代次未变再落盘/更新状态。
  13. **[低危] `README.md` 登录防爆破阈值与源码不一致**（`README.md`）：修正为「同一账号连续失败 5 次或单 IP 连续失败 20 次自动锁定 15 分钟」，与 `src/lib/auth.ts` 及 `INSTALL.md` 对齐。
  14. **[低危] `AI-AGENT-HANDOFF.md` 中 Tailwind/PostCSS 配置文件名与插件描述过时**（`AI-AGENT-HANDOFF.md`）：更新为 `tailwind.config.mjs` 与 `@tailwindcss/postcss`（Tailwind CSS 4 内置前缀处理）。
  15. **[低危] `AI-AGENT-HANDOFF.md` 仍列出已删除的 `modules/TenantManager.tsx`**（`AI-AGENT-HANDOFF.md`）：更新为实际组件 `src/components/SuperAdminWorkspace.tsx`。
  16. **[低危] `AI-AGENT-HANDOFF.md` 中 iOS Release 版本与 Prisma CLI 版本号过时**（`AI-AGENT-HANDOFF.md`）：更新为 `v2.1.53` Build 2（`ios-v2.1.53-2`）与 `Prisma 7 CLI`。
  17. **[低危] `README.md` Windows 打包输出示例文件名残留 `1.2.3`**（`README.md`）：替换为 `嘉恒进销存-安装版-<版本>.exe` 与 `嘉恒进销存-绿色免安装版-<版本>.exe`。

## v2.2.14（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.14`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 本版在 v2.2.13 全量收敛后继续开展新一轮全仓 5 分区逐文件逐行复审，共发现并收口 **7 项**真实缺陷（0 高危 + 3 中危 + 4 低危），覆盖加密层严格鉴权与空值过滤、加密分块聚合类型保真、Prisma 游标分页一致性、种子脚本密码长度上限、桌面端窗口生命周期安全及移动端 CI 文档口径。

### 一、中危（3 项）

1. **加密过滤 `collectWhereSelectInto` 跳过 `null` 简写条件导致 `OR`/`NOT` 误判**（`src/lib/crypto-field.ts`）：`val === null` 此前被 `continue` 跳过，导致加密 `OR`/`NOT` 中形如 `{ field: null }` 的列未纳入 `select`，行对象上读到 `undefined` 使 `scalarEquals(undefined, null)` 返回 `false`（`OR` 漏行、`NOT` 误含）。修复为仅跳过 `val === undefined`，标量 `null` 条件纳入 `select[key] = true`，关联 `null` 条件保留最小 `{ id: true }` 嵌套选择。
2. **加密分块聚合 `aggregateMatchedIds` 将 `_min`/`_max` 强转数字且未校验 `enabled === true`**（`src/lib/encrypted-search.ts`）：原实现用 `toNumber` + `Math.min`/`Math.max` 归并 `_min`/`_max`，会把 `Date` 退化成时间戳数字、把 `string` 变成 `null`，且直接遍历 `Object.keys` 未过滤 `false` 键。修复为 `pickAggregateSelection` 统一按 `enabled === true` 过滤，并新增 `toComparableExtreme` 与 `prisma.ts` 的 `pickExtreme` 保持一致，无损保留 `Date`、`string` 与数值极值。
3. **AES-256-GCM 解密未强制校验 IV 与认证标签长度**（`src/lib/crypto-field.ts`）：`decryptFieldUsingKey` 此前直接将解码后的 `iv` 与 `tag` 传入 `createDecipheriv('aes-256-gcm', key, iv)`，在 Node.js 默认配置下可能接受被截断的短认证标签。修复为解密前严格校验 `iv.length === 12 && tag.length === 16`，并显式传入 `{ authTagLength: 16 }`。

### 二、低危（4 项）

4. **Prisma 代理非分批 `count`/`aggregate` 路径缺少负数 `take` 游标与前向过滤游标补偿**（`src/lib/prisma.ts`）：此前该分支直接将 `a.cursor` 透传给扫描且未处理 `negativeTake` 或 `forwardCursorFilteredOut`，与 `findMany`/`findFirst` 分支口径不一致。修复为补齐唯一游标解析、命中集 `cursorIndex` 定位与 `effectiveSkip` 补偿。
5. **人工种子脚本 `prisma/seed.ts` 未拦截超过 72 字节 UTF-8 的 bcrypt 密码**（`prisma/seed.ts`）：此前仅校验 `length < 12` 并直接调用 `bcrypt.hash(..., 12)`，可能写入被 `verifyPassword()` 永久拒绝的超长密码。修复为在落库前校验 `Buffer.byteLength(..., 'utf8') <= 72` 并统一改用 `src/lib/password-hash.ts` 的 `hashPassword()`。
6. **Windows 桌面端主窗口关闭后未清空引用且部分处理器缺少 `isDestroyed()` 守卫**（`desktop/main.js`）：在 `createWindow()` 补充 `mainWindow.on('closed', () => { mainWindow = null; })`，并在 `resize`、F5 刷新菜单与 `get-printers` IPC 中补齐 `!mainWindow.isDestroyed()` 守卫。
7. **移动端说明文档与 `.github/workflows/ios.yml` 实际触发/Release 规则不一致**（`mobile/README-移动端.md`）：同步更新第 45 行说明，明确 `pull_request` 仅执行编译检查不发 Release、`workflow_dispatch` 手动构建会创建 `build-<run_number>` Release，并将文档内服务端版本号同步至 `v2.2.14`。

## v2.2.13（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.13`；Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 本版历经多轮全仓逐文件逐行审查，共收口 **97 项**真实代码与工程缺陷（前四轮 36 项 + 已删除账套备份锁账号修复 1 项 + 第五至九轮新增 60 项），同步修复 26 处静态回归测试断言与多处文档口径，覆盖前后端细粒度权限链路、`adminOnly` 权限读写与会话全链路收敛、CSP 合规底栏、销售单持锁重算进货价防竞态、缓存驱逐/溢出并发一致性、超管备份与安全表单竞态/校验、多规格/自定义属性回车事件恢复，以及移动端全量页面级权限守卫、防假 0、返回栈深度同步、冷启动锁屏拦截与深链动态回退。

### 一、高危（3 项）

1. **无 `sales.quickPrice.view` 的销售开单员在 Web 与移动端搜商品全部 403**（`src/app/api/products/quick-price/route.ts`、`src/components/modules/SalesOrderEditor.tsx`、`mobile/app/src/pages/SalesEditor.tsx`、`mobile/app/src/components/WebEntry.tsx`）：`/api/products/quick-price?mode=suggest` 放行 `sales.create` / `sales.edit` / `sales.return.create` / `sales.quote.create`，无 `sales.quickPrice.view` 时强制剥离 `customerId` 与 `productIds`（不返回客户历史价与最近成交价）；Web 切客刷新（`mode=refresh`）与客户联想搜索按 `sales.quickPrice.view` / `customers.view` 门控；移动端 `WebEntry` 补齐 `source === 'products'` 分支，`SalesEditor` 门控客户选择器与客户历史价传参。
2. **仅持有 `finance.account.manage` 的账号打不开账户列表**（`src/app/api/finance/accounts/route.ts`）：`GET /api/finance/accounts` 的权限列表补入 `finance.account.manage`，避免创建账户后回刷账户列表返回 403。
3. **仅持有 `purchases.create` 的账号无法在采购退货页加载来源采购单**（`src/app/api/purchases/returns/route.ts`）：`GET /api/purchases/returns?sourceOrders=1` 放行 `purchases.view` 或 `purchases.create`，保证无查看历史权限但有新建退货权限的账号可正常选单退货。

### 二、中危（6 项）

4. **销售单新增接口 `POST /api/sales` 低于进货价校验存在 TOCTOU 竞态**（`src/app/api/sales/route.ts`）：在事务内 `lockProducts` 与 `lockProductVariants` 持锁后，当 `postsLedger && orderType === 'SALE' && !canBelowPurchase` 时，按最新持锁行重读 `products.purchasePrice` 与 `product_variants.purchasePrice` 再跑一次 `firstBelowPurchaseLineNo`，防止预读到落库窗口内调高进货价导致绕过低价保护。
5. **搜索缓存 `ensureFresh` 在账套被驱逐后仍退回旧 `state` 导致死缓存**（`src/lib/search-cache.ts`）：`caches.get(schema)` 不存在时新建并注册全新 `emptyState` 替代已被驱逐的旧对象；最终 `fallback` 脱离副本也仅从当前已注册缓存克隆或新建空态，不再污染或复用已淘汰对象。
6. **订单索引溢出标记 `overflow` 在并发标记与确认间存在丢更新竞态**（`src/lib/order-index-dirty.ts`）：将溢出状态从布尔值改为与脏版本号共享的单调递增 `seq` 纪元，重入 `stateFor` 时吸收溢出纪元并置 `full=true`，`orderIndexDirtySnapshot` 返回 `overflowEpoch`，`ackOrderIndexDirty` 严格校验 `over[kind] === version` 才清零，彻底避免并发写入被误清。
7. **Web 首页仪表盘与资金页（`DashboardView` / `FinanceView` / `ErpWorkspace` / `FinanceOrderManager`）细粒度权限收口**：`DashboardView` 无看板五项任一查看权时跳过 `/api/dashboard` 保留快捷入口；`FinanceView` 与 `ErpWorkspace` 按子项权限过滤全部子标签、悬浮菜单、「查看流水」按钮、账户预加载及流水合计条；`FinanceOrderManager` 按 `customers.view`/`suppliers.view` 门控往来方加载，无 `finance.view` 时修改刚建单据复用内存对象、隐藏假 0 合计行。
8. **Web 进货/销售子模块空态文案与筛选区权限收口**（`PurchasesView`、`PurchaseReturnManager`、`SalesOrderListView`、`ErpWorkspace`）：无 `purchases.view` 时隐藏进货筛选区并给出准确空态引导；左侧导航与底部移动导航按销售/退货/报价各自权限过滤，避免把仅有退货或报价权的账号导进无权空表。
9. **移动端多处页面与导航权限门控收口**（`Home.tsx`、`Mine.tsx`、`ui.tsx`、`Analytics.tsx`、`Purchases.tsx`、`Finance.tsx`）：`Home`/`Mine`/`MessagesPage` 统一门控 `/api/dashboard` 与消息中心入口；底部 `TabBar` 与 `AnalyticsPage` 门控 `analytics.view`；`Purchases` 与 `Finance` 表单门控往来方选择器；`FinanceOrdersPage` / `DailyFinancePage` / `FundFlowsPage` / `AccountsPage` 补齐页面级权限守卫与回退路径。

### 三、低危（2 项）

10. **无操作权限时的空态引导文案误导**：`FinanceView`、`FinanceOrderManager`、`PurchasesView`、`PurchaseReturnManager`、`SalesOrderListView` 在既无查看权限又无新增权限时不再提示「可通过上方按钮新增」。
11. **移动端收付款/日常收支新建页 `backFallback` 写死为列表路由**：无 `finance.view` 的录入员点返回不再落进 403 列表页，自动回退首页 `/`。

### 四、二轮全仓逐行复审新增收口（16 项）

12. **`hasModuleAccess('purchases')` 遗漏 `purchases.create`**（`src/lib/permissions.ts`）：仅具采购开单权的员工不再丢失左侧「进货」导航入口。
13. **管理员专属权限在普通角色中暴露且给出空设置入口**（`src/lib/permissions.ts`、`src/components/modules/RolePermissionsManager.tsx`）：`settings.users.manage` 与 `settings.init.manage` 标记 `adminOnly: true` 并在普通角色权限矩阵中禁用，同时从 `hasModuleAccess('settings')` 移除 `settings.users.manage`。
14. **进货开单页在无 `suppliers.view` 时搜索/翻页供应商白发 403**（`src/components/modules/PurchasesView.tsx`）：`loadEditorSuppliers` 入口补 `canViewSuppliers` 守卫，无权时隐藏搜索框与翻页控件。
15. **进货单保存后及详情页点击「修改」在无 `purchases.view` 时白发 403**（`src/components/modules/PurchasesView.tsx`）：无 `purchases.view` 时跳过 `GET /api/purchases/[id]`，直接复用保存返回或内存中的单据对象。
16. **进货入库单与销售单列表在无查看权时底部显示假 `0.00` 合计行**（`PurchasesView.tsx`、`SalesOrderListView.tsx`）：`<tfoot>` 补 `canViewPurchases` / `canViewSales` 门控。
17. **供应商列表空态在无 `suppliers.manage` 时仍提示「点击左上角新增供应商」**（`PurchasesView.tsx`）：按 `canManageSuppliers` 区分空态文案。
18. **销售单编辑器编辑模式在无 `sales.view` 时白发 `GET /api/sales/[id]` 403**（`SalesOrderEditor.tsx`）：编辑回查门控补 `&& canViewSales`。
19. **收付款单详情页无 `finance.view` 时作废后状态未刷新**（`FinanceOrderManager.tsx`）：作废成功后原地更新 `detailOrder` 为已作废态。
20. **商品编辑表单捕获阶段 `stopPropagation()` 阻断多规格与自定义属性弹窗的回车新增**（`ProductEditor.tsx`）：移除 `event.stopPropagation()`，仅保留 `event.preventDefault()` 阻止表单隐式提交。
21. **移动端全量业务列表/详情/管理页补齐前置权限守卫与动态回退路径**（`SalesEditor.tsx`、`SalesList.tsx`、`SalesDetail.tsx`、`Purchases.tsx`、`Mine.tsx`、`Parties.tsx`、`Inventory.tsx`、`ProductEditor.tsx`）：覆盖 `PurchasesPage`、`PurchaseDetailPage`、`DevicesPage`、`SalesListPage`、`SalesDetailPage`、`CustomersPage`、`CustomerDetailPage`、`CustomerEditorPage`、`SuppliersPage`、`SupplierEditorPage`、`StockAlertsPage`，无权时跳过请求并展示「权限不足」；删除/放弃/返回路径按查看权动态回退 `/`；清理 `accounts/route.ts` 冗余权限键并同步 5 个单测文件断言。

### 五、三轮全仓逐行复审新增收口（5 项代码缺陷 + 4 处测试同步 + 2 处文档同步）

22. **`adminOnly` 权限边界前后端与角色编辑矩阵全链路收敛**（`src/lib/permissions.ts`、`src/lib/ui-permissions.ts`、`src/app/api/roles/route.ts`、`src/components/modules/RolePermissionsManager.tsx`）：新增 `ADMIN_ONLY_PERMISSION_KEYS` 与 `sanitizeRolePermissions()` 白名单归一化函数，`hasPermission`/`hasUserPermission` 对非 `ADMIN` 用户直接拒绝 `adminOnly` 权限键；`POST/PATCH /api/roles` 落库前按 `baseRole` 统一过滤未知键与非管理员 `adminOnly` 键（同步封堵 `ADMIN → STAFF` 降级残留）；`RolePermissionsManager` 的「全部勾选」、一级/二级联动复选框、`setPermsBatch` 及编辑初始化均过滤 `adminOnly` 项并禁用纯管理员子模块复选框。
23. **移动端首页看板未加载或失败时「销售额」显示假 `¥0.00` 且文案卡在「正在加载…」**（`mobile/app/src/pages/Home.tsx`）：`block === null` 时销售额渲染 `—`，加载失败且无缓存时间时底部显示「加载失败」。
24. **移动端操作日志页缺少前置权限门控，无权直达白发 403**（`mobile/app/src/pages/AuditLogs.tsx`）：增加 `can('settings.auditLogs.view')` 前置短路，无权时跳过 `/api/audit-logs` 请求直接展示权限不足态。
25. **移动端商品编辑页/详情页无 `products.view` 时早退分支硬编码回退 `/products`**（`mobile/app/src/pages/ProductEditor.tsx`、`mobile/app/src/pages/Products.tsx`）：统一按 `canViewProducts` 动态回退 `/`（详情页无权直接回退 `/`），避免深链返回二次命中无权列表页。
26. **移动端对账列表页 `usePagedList` 依赖数组遗漏权限状态**（`mobile/app/src/pages/Finance.tsx`）：`ReconciliationPage` 依赖数组补入 `tabOptions.length`，会话权限刷新后自动重载列表。
27. **同步 4 处静态回归测试断言与 2 处文档口径**：同步 `tests/product-editor-enter.test.ts`、`tests/v2.1.81-lock-order-and-guards.test.ts`、`tests/v2.1.91-print-debt-batch-accounts-views.test.ts`、`mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs`，并同步更新 `INSTALL.md` 与 `AI-AGENT-HANDOFF.md` 的 v2.2.13 版本概览。

### 六、四轮全仓逐行复审新增收口（4 项代码缺陷 + 1 处测试同步 + 3 处文档同步）

28. **角色读取与登录/会话下发未清洗历史脏 `adminOnly` 与未知权限键**（`src/app/api/roles/route.ts`、`src/app/api/auth/login/route.ts`、`src/lib/auth.ts`）：`GET /api/roles`、`POST /api/auth/login` 与 `getCurrentUser()` 统一经 `sanitizeRolePermissions(..., role)` 清洗返回，彻底隔离旧数据或旧备份恢复的脏权限键。
29. **`PATCH /api/roles` 误判 `accessChanged` 导致编辑内置管理员描述或仅改角色名时踢掉全部在线用户**（`src/app/api/roles/route.ts`）：改为对比清洗前后实际权限与 `baseRole` 差异，且内置管理员角色始终视为 `accessChanged = false`，避免保存描述即吊销全部管理员会话。
30. **Web 移动端底部导航栏残留内联 `style` 触发 CSP `style-src-attr 'none'` 违例，且空项时渲染空白底栏**（`src/components/ErpWorkspace.tsx`）：移除内联 `style`，改用 Tailwind `flex` + `flex-1 min-w-0` 等分布局，并在 `mobileNavItems.length === 0` 时不渲染底栏。
31. **移动端客户/供应商列表顶部统计栏判空错用 `=== undefined`，无敏感欠款权限员工永久看到假 `¥0.00`**（`mobile/app/src/pages/Parties.tsx`）：适配 `usePagedList` 的 `extra ?? null` 约定，改为 `totalDebt == null` 与 `totalPayable == null` 判空。
32. **同步 1 处移动端高危测试断言与 3 处文档版本口径**：同步 `mobile/tests/v2.1.93-high-risk-mobile.test.mjs` L62 的 `backFallback="/"` 断言，修正 `AI-AGENT-HANDOFF.md` L5 修复项描述与 L48 Next.js `16.5.2` 版本号，并同步 `mobile/README-移动端.md` 的服务端版本号至 `v2.2.13`。

### 七、五至九轮全仓逐行复审新增收口（61 项代码与工程缺陷 + 16 处测试同步 + 5 处文档同步）

33. **已删除账套最终备份恢复/删除持锁使用已删 schema 凭据必报 500**（`src/lib/tenant-backup.ts`）：`withTenantBackupLock` 改为统一使用 `public` 公共运行账号获取 PostgreSQL 会话级咨询锁，避免原账套删除后无法恢复或清理其最终备份；同步更新 `tests/v2.2.10-audit-fixes.test.ts` 的 `canViewSales` 计数断言（`3 → 5`）。
34. **超管删除账套备份缺少异常处理与并发删除 404 判定**（`src/app/api/superadmin/backups/route.ts`）：`action === 'delete'` 补 `try/catch`（经 `safeErrorMessage` 返回 `no-store` 500）并校验 `deleteTenantBackup` 返回值，并发重复删除返回 404 且不再误写删除审计日志。
35. **超管 IP 归属地库接口直接透出底层错误原文**（`src/app/api/superadmin/ip-databases/route.ts`）：下载与保存失败分支统一经 `safeErrorMessage` 清洗后再返回前端，完整错误记入服务端日志。
36. **超管二次确认弹窗回车提交绕过 `canSubmit` 门控**（`src/components/superadmin/SuperAdminReauthDialog.tsx`、`src/components/superadmin/TenantBackupPanel.tsx`）：`submit` 入口补 `!canSubmit` 拦截，且 `submitRestore` 在未选择目标账套时前置返回中文提示。
37. **超管租户成员快捷操作完成回刷可能重开已关闭弹窗或覆盖切换后的租户列表**（`src/components/SuperAdminWorkspace.tsx`）：新增 `inspectTenantIdRef` 跟踪当前打开的租户弹窗 ID，仅当弹窗仍停留在原目标租户时执行 `openTenantUsers` 回刷。
38. **超管安全页「修改密码」与「开关 2FA」共享同一 `totpCode` 输入态**（`src/components/SuperAdminWorkspace.tsx`）：拆出独立 `twoFaCode` 状态用于 2FA 开启/关闭输入框并统一 6 位纯数字清洗，避免两表单联动串值。
39. **移动端开单页返回箭头绕过未保存草稿确认且加载/错误态缺 `backFallback`**（`mobile/app/src/pages/SalesEditor.tsx`）：补齐 `handleBack`（`dirty` 时弹出放弃确认框）并在加载、错误、紧凑与经典模式 `<Page>` 统一透传 `backFallback={salesFallback}` 与 `onBack={handleBack}`。
40. **移动端 `navDepth` 在 401/403 失活、重复导航及系统物理返回后发生漂移**（`mobile/app/src/lib/app-context.tsx`）：401/403 与登出统一清零 `navDepth`，同 hash 导航直接跳过，新增 `pendingHashNav` 区分程序跳转与外部 `hashchange` 以同步扣减 `navDepth`。
41. **移动端销售与资金列表顶部汇总栏在加载中或请求报错时显示假 `¥0.00`**（`mobile/app/src/pages/SalesList.tsx`、`mobile/app/src/pages/Finance.tsx`）：5 处顶部统计条在 `summary` 为空时统一渲染 `—`。
42. **移动端对账单详情页 `backFallback` 硬编码 `/reconciliation`**（`mobile/app/src/pages/Finance.tsx`）：改为按 `canViewReconciliationList` 动态回退 `/reconciliation` 或 `/`，避免无对账列表权限的深链用户返回再撞权限不足页。
43. **移动端销售单与进货单详情页异步刷新缺少 `loadSeq` 防乱序覆盖**（`mobile/app/src/pages/SalesDetail.tsx`、`mobile/app/src/pages/Purchases.tsx`）：补 `loadSeq` 序号守卫并在组件卸载时自增作废在途请求。
44. **移动端生物识别冷启动检测遮罩期间未拦截 Android 物理返回键**（`mobile/app/src/components/BiometricGate.tsx`）：新增 `checkingRef` 与 `checking` 状态同步，`onBack` 在 `checkingRef.current` 或 `locked` 期间均拦截返回键；同步更新 `mobile/tests/v2.2.10-mobile-native.test.mjs`、`mobile/tests/v2.2.11-mobile-native.test.mjs` 断言与 `INSTALL.md`、`AI-AGENT-HANDOFF.md` 文档口径。
45. **系统初始化页「仅下载全量备份」按钮双击提前解锁 `initWorking`**（`src/components/modules/SettingsView.tsx`）：该按钮内联 `onClick` 补 `initWorkingRef` 同步互斥闩与 `try/finally` 复位，与 `executeSystemInit` 共用同一把锁，杜绝同 tick 双击提前解除禁用态。
46. **收付款单作废/附件/备注在途切换视图后按旧闭包强行拉回或覆盖详情态**（`src/components/modules/FinanceOrderManager.tsx`）：新增 `modeRef` 与 `detailOrderIdRef`，`handleVoid`、`uploadFiles` 与 `saveDetailRemark` 回调仅在当前视图仍停留在原单据详情页时更新详情态。
47. **进货单作废在途切换视图后按旧闭包强行踢回列表页**（`src/components/modules/PurchasesView.tsx`）：新增 `modeRef` 与 `viewingOrderIdRef`，`handleVoidOrder` 仅在当前仍处于该单据详情页时切回列表。
48. **仪表盘今日/本月销售汇总以 `now` 为上界导致每日上午 00:00–11:59（UTC+8）漏算全部当日单据**（`src/lib/analytics-summary.ts`）：`businessPeriodStarts` 新增 `endOfToday`（北京时间当日 `23:59:59.999+08:00`），`loadDashboardSalesSummary` 统一以 `endOfToday` 为上界，与按 `12:00:00+08:00` 落库的业务日期及 `/api/analytics` 口径对齐。
49. **账户转账未校验转入账户 `Decimal(12,2)` 上限导致溢出报 500**（`src/app/api/finance/transfers/route.ts`）：持锁后校验 `round2(toLocked.balance + amount) > 9_999_999_999.99`，超限时抛出 `TransferValidationError` 返回 400。
50. **超管邀请码修改接口并发删除时未捕获 Prisma `P2025` 报 500**（`src/app/api/superadmin/invites/route.ts`）：`PATCH` 更新分支补 `try/catch` 将 `P2025` 归一为 404，与同文件 `DELETE` 对齐。
51. **Web 销售开单「取挂单 → 载入开单」遗漏财务/物流/附件字段且导致旧表单串值**（`src/components/modules/SalesOrderEditor.tsx`）：改用 `applyOrderToForm(dr)` 完整回填并重置整单折扣、运费、实收、业务员、账户、物流收货信息与附件，并同步 `showDelivery` 状态；同步更新 `tests/v2.2.08-audit-fixes.test.ts` 与 `tests/sales-product-selection.test.ts` 断言。
52. **Web 销售开单 `resetForm()` 遗漏清空收货人、电话与地址导致跨客户串单**（`src/components/modules/SalesOrderEditor.tsx`）：补齐 `setDeliveryAddress('')`、`setReceiverName('')`、`setReceiverPhone('')` 与 `setShowDelivery(false)`。
53. **移动端 Android 硬件/手势返回键绕过编辑页未保存离开保护**（`mobile/app/src/components/ui.tsx`）：`Page` 组件通过 `useBackClose(() => { onBack?.(); }, Boolean(back && onBack))` 接入 `jh-mobile-back`，覆盖销售开单、商品编辑与店铺设置页。
54. **移动端销售开单页「查看历史单据」绕过 `dirty` 确认且 4 处字段修改漏标 `dirty`**（`mobile/app/src/pages/SalesEditor.tsx`）：「查看历史单据」在 `dirty` 时弹出离开确认，紧凑模式结算账户及经典模式全额收款/业务员/结算账户补 `setDirty(true)`；同步更新 `mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs` 断言。
55. **移动端盘点列表缺少双权限守卫且盘点编辑页 `backFallback` 硬编码**（`mobile/app/src/pages/Inventory.tsx`）：`StocktakeListPage` 在同时缺少 `inventory.view` 与 `inventory.stocktake` 时返回权限不足；`StocktakeEditorPage` 改为按 `inventory.view` 动态回退 `/stocktake` 或 `/`。
56. **Windows 原生打印 CI 冒烟脚本未传递 `-HashOut` / `-ExpectedCacheHash` 导致缓存 DLL 路径未覆盖**（`desktop/native/ci-print-test.ps1`）：首次运行写出 SHA-256 哈希文件，二次运行传入 `-ExpectedCacheHash` 并校验缓存文件修改时间未变。
57. **客户欠款重算未校验 `Decimal(12,2)` 上限导致溢出报 500**（`src/app/api/customers/recalc-debt/route.ts`）：写库前以 `exceedsDecimalLimit(row.after, MAX_DECIMAL_12_2)` 拦截超限金额并返回 400。
58. **打印模板修改接口省略 `isDefault` 时并发删除未捕获 `P2025` 报 500**（`src/app/api/print-templates/[id]/route.ts`）：`PATCH` 异常分支将 `P2025` 映射为 404。
59. **租户修改接口并发删除未捕获 `P2025` 报 500**（`src/app/api/tenants/route.ts`）：备注修改与启停分支均捕获 `P2025` 并返回 404。
60. **超管租户用户管理接口并发删除未捕获 `P2025` 报 500**（`src/app/api/tenants/[id]/users/route.ts`）：`reset_password`、`reset_2fa`、`toggle_active` 三个事务块统一捕获 `P2025` 并返回 404。
61. **供应商对账 Excel 总计行在无 `sensitive.purchasePrice` 权限时泄露货款总额**（`src/lib/reconciliation-export.ts`）：总计行金额列同步增加 `canExportUnitPrice` 门控。
62. **账套加密备份流发生写入错误且处于背压时未处理拒绝并挂死事务**（`src/lib/tenant-backup.ts`）：为 `pipeline` 预挂拒绝处理，`write()` 同步监听 `drain`/`error`/`close` 并及时解绑。
63. **业务日期 5 年上限按容器本地时区（UTC）而非东八区计算**（`src/lib/input-bounds.ts`）：改由 `formatBusinessDate(now)` 提取北京时间年月日计算上限。
64. **`round2` 在 `|n| >= 2` 与负数半入场景存在浮点精度偏差**（`src/lib/money.ts`）：改用符号分离与放大后相对 `Number.EPSILON` 修正，消除 `round2(35.855)=35.85` 与负数向零偏置。
65. **加密字段回退查询忽略 `count({ select })` 结构及 `aggregate` 排序分页参数**（`src/lib/prisma.ts`）：补齐 `count.select` 字段采集与返回形态，转发 `orderBy`/`cursor`/`distinct` 并应用 `sliceMatchPage`。
66. **销售开单自动建品前置条码校验误杀同单同商品多行与已有单规格复用**（`src/lib/sales-product-autocreate.ts`）：将条码去重与 `assertBarcodesAvailable` 下移至实际新建商品前执行。
67. **Web 销售开单 `resetForm()` 遗漏重置单据日期、业务员、账户、单据类型与客户搜索词**（`src/components/modules/SalesOrderEditor.tsx`）：补齐全部状态重置并消除清空后的误报未保存提示。
68. **Web 进货单新增入口未清理上次编辑残留的 409 冲突横幅与快照**（`src/components/modules/PurchasesView.tsx`）：`openCreateOrder()` 清空 `editingBaseUpdatedAt`、`conflictState`、`comparePhase` 与冲突快照。
69. **Web 进货单编辑时供应商超出首屏或无 `suppliers.view` 权限下拉框显示为空**（`src/components/modules/PurchasesView.tsx`）：`loadEditorBaseData` 补录当前编辑单供应商兜底项。
70. **Web 收付款编辑器 `handleSave` 依赖漏掉 `editingBaseUpdatedAt` 与 `partySearch` 导致加载最新版本后仍 409 死循环**（`src/components/modules/FinanceOrderManager.tsx`）：补全 `useCallback` 依赖数组。
71. **Web 销售开单保存完成后用旧闭包 `tabs` 覆盖并发打开/关闭的标签页**（`src/components/ErpWorkspace.tsx`）：改为函数式 `setTabs((prev) => ...)` 更新。
72. **Web 资金账户「新增账户」弹窗重复打开残留上次未保存输入**（`src/components/modules/FinanceView.tsx`）：打开弹窗时完整重置名称、类型、期初余额与默认勾选，创建成功后同步重置账户类型。
73. **移动端离线错误页 `error.html` 点击「切换服务器」被双端原生桥永久拦截**（`mobile/android/.../JHNativePlugin.java`、`mobile/ios/.../JHNativePlugin.swift`）：`openServerSettings` 放行本地源 `/error.html`，其余敏感桥接方法维持仅限 `/erp` / `/erp/*`。
74. **移动端 6 个编辑页缺少 `dirty` 追踪与未保存离开确认**（`mobile/app/src/pages/{Purchases,Parties,Inventory,Finance}.tsx`）：补齐进货单、客户、供应商、盘点、收付款、日常收支编辑页的返回与页内跳转离开确认；同步更新 `mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs`。
75. **移动端功能列表「账户」入口漏配 `finance.account.manage` 权限**（`mobile/app/src/pages/Functions.tsx`）：改为 `requiresAny: ['finance.view', 'finance.account.manage']` 与页面守卫对齐。
76. **移动端供应商编辑页只读模式下「期初应付」仍可编辑**（`mobile/app/src/pages/Parties.tsx`）：`readOnly` 时改为只读 `<Amount>` 展示，与客户编辑页对齐。
77. **桌面端 CI 与打包说明仍使用 Node.js 20 低于 `desktop/package-lock.json` 依赖要求的 Node `>=22.12.0`**（`.github/workflows/desktop.yml`、`desktop/打包Windows安装包.bat`、`README.md`）：桌面 CI 升至 Node 24 并同步本地打包提示。
78. **三个客户端 CI 工作流在 `pull_request` 阶段持有顶层 `contents: write` 过宽权限**（`.github/workflows/{desktop,android,ios}.yml`）：顶层收紧为 `contents: read`，仅在非 PR 的发布任务中授予 `contents: write`；同步修复 `tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts` 与 `tests/list-selection.test.ts` 断言以及 `README.md` / `启动嘉恒进销存-Windows客户端.bat` 过期配置说明。
79. **加密条件 `aggregate` 的 `_min`/`_max` 将 `NULL` 误算为 `0` 且大集展开易栈溢出**（`src/lib/prisma.ts`）：`_count`/`_sum`/`_min`/`_max` 改为校验 `enabled === true`，`_min`/`_max` 跳过 `null`/`undefined` 并以循环比较替代 `Math.min(...vals)` 展开。
80. **`encryptWriteData` 遗漏一对多嵌套 `update`/`updateMany`/数组 `upsert`/`connectOrCreate` 加密**（`src/lib/crypto-field.ts`）：统一递归加密 `{ where, data }`、`updateMany`、数组 `upsert` 与 `connectOrCreate.create` 中的密文字段。
81. **`!canBatch` 正向游标分页在游标行未命中密文条件时多跳过一条记录且回填缺 `IN` 分块**（`src/lib/prisma.ts`）：游标行被密文条件过滤时扣减一次 `skip`，详情回填按 `DETAIL_FETCH_CHUNK_SIZE` 分块查询。
82. **工作台关闭标签在 `setTabs` 更新器内调用 `setActiveKey` 且缺双击确认锁**（`src/components/ErpWorkspace.tsx`）：拆分纯函数更新器并引入 `closingTabsRef` 同步闩，防止并发渲染副作用与重复弹窗。
83. **盘点未保存离开提示在首次提交前始终失效**（`src/components/modules/InventoryView.tsx`）：选商品、切规格与扫码命中时同步初始化 `initialStocktakeProduct.current`。
84. **仅具 `sales.import` 权限的账号在移动端底部导航缺少「单据」入口**（`src/lib/permissions.ts`）：`hasModuleAccess('sales-list', ...)` 补入 `sales.import`，与桌面端对齐。
85. **收付款单与对账单 Excel 导出绕过移动端原生下载桥**（`src/components/modules/FinanceOrderManager.tsx`、`src/components/modules/ReconciliationView.tsx`）：改走 `openApiDownload(...)`。
86. **`AppDialogHost` 同 tick 连续触发可能吞掉排队中的下一个弹窗**（`src/components/AppDialogHost.tsx`）：引入 `settledRef`（`WeakSet`）防同一弹窗重复结算并按引用移除。
87. **移动端桥接在途 `getAuthContext()` 回调覆盖 `clearAuthContext()` 导致旧令牌复活**（`mobile/www/erp-mobile-bridge.js`）：新增 `authContextEpoch` 代次校验。
88. **移动端 `openServerSettings()` 忽略原生 `{ ok: false }` 拒绝结果**（`mobile/www/erp-mobile-bridge.js`）：改为返回 `!!(result && result.ok)`。
89. **Android `ServerStore.normalize()` 未校验端口范围 `1..65535` 且静默剥离 `:0`**（`mobile/android/.../ServerStore.java`）：补齐端口范围与非法空端口校验，与 Web/iOS 对齐。
90. **iOS `printHtmlInternal` 在插件释放时未结算 `CAPPluginCall`**（`mobile/ios/.../JHNativePlugin.swift`）：`guard let self` 失败分支补 `call.resolve(["ok": false, ...])`。
91. **移动端图片缩放组件双指距离为 0 时产生 `NaN` 污染缩放状态**（`mobile/app/src/components/ZoomViewer.tsx`）：增加 `state.distance > 0` 守卫。
92. **桌面端 CI 的 `build-windows` 任务在构建阶段持有 `contents: write`**（`.github/workflows/desktop.yml`）：将 GitHub Release 发布拆分为独立的 `publish-release` 任务并仅在该任务授予 `contents: write`。
93. **Android / iOS CI 工作流使用可变主版本标签引用第三方 Actions**（`.github/workflows/{android,ios}.yml`）：全部 Actions 固定至 40 位不可变提交 SHA。

## v2.2.12（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.12`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 本版收口 **8 项**全仓审查清单（高危 1 + 中危 5 + 低危 2），其中第 1 项是 v2.2.11 引入的回归。8 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.12-audit-fixes.test.ts` 11 项），并做了反向破坏验证（8 项共 9 处破坏点，逐处改回旧写法后对应用例全部转红、恢复即全绿；脚本 `rev-destroy.py`）。

### 一、高危（1 项）

1. **`SalesOrderListView` 把整条工具栏包进 `canViewSales`（v2.2.11 回归）**（`src/components/modules/SalesOrderListView.tsx` L669、L957-1029）：v2.2.11 为了不让无 `sales.view` 的账号看到「永远空着」的筛选区，把 `{canViewSales && (` 从筛选行扩大到包裹整个 `p-3` 容器——**工具栏跟着一起消失了**。只有 `sales.create`（或 `sales.import`）而没有查看权限的录入员，进销售单页面看不到「新增销售单」「导入销售单」，唯一的入口没了。现在 `canViewSales` 只包筛选行与高级查询面板（两项各自独立门控），外层容器改为 `canViewSales || canCreateCurrentType || canImportSales` 时渲染；工具栏里依赖列表数据的「批量操作」「导出明细 (.xlsx)」「导出记录」补 `canViewSales &&` 门控（无列表可批量/导出），「新增」「导入」不受查看权限限制。

### 二、中危（5 项）

2. **销售单导入的「低于进货价」校验在锁前算价，存在 TOCTOU 竞态**（`src/app/api/sales/import/route.ts` L860-905）：预加载（`product.purchasePrice` / `variant.purchasePrice`）到事务内持锁之间有一段窗口，别人把进货价调上去之后，没有 `sensitive.belowPurchase` 的账号仍会拿预加载时的低进货价通过校验，以低于现价开单落库。现在持锁重读商品时一并 `select: purchasePrice`，规格同样重读 `productVariant.purchasePrice`，并在写第一张单据之前，对 `applyLedger && !canBelowPurchase` 的每张 `OrderType.SALE` 单据用**持锁后的最新价**（多规格取 `variant.purchasePrice`、单规格取 `product.purchasePrice`）再跑一次 `firstBelowPurchaseLineNo`，命中即抛 `BelowPurchasePriceError`（回 403，只带 Excel 行号）。行号经 `prepared` 条目的 `lineRowNos`（Excel 行号）带出，不用明细下标。

3. **`search-cache.ts` 后台全量校正会盖掉排定后新起的前台刷新，且 `ensureFresh` 在刷新失效时仍返回旧 / 空状态**（`src/lib/search-cache.ts` L173-198、L299-460）：后台校正启动时只记了 `generation` 与水位，若之后前台刷新先提交、而这一轮没有变更（`generation` 不前进），旧的全量快照回来照样提交，把前台刚补的行盖回旧快照；另一半是 `ensureFresh` 无论刷新是否真的提交都 `return state`——账套被归档 / 分区重建（`invalidateSearchCache` 换了新 state）时，调用方拿到的是已不在服务流程里的旧 / 空索引，表现为「搜索永远空、列表漏行」。现在 `scheduleBackgroundReload` 入口记 `const scheduledBy = state.refreshing`，回调里 `state.refreshing !== null && state.refreshing !== scheduledBy` 直接丢弃；三份 `refreshProducts / refreshCustomers / refreshSuppliers` 返回 `Promise<boolean>`（提交 `return true`，`!current()` 的每处早退 `return false`），`CacheState.refreshing` 同步改为 `Promise<boolean>`；`ensureFresh` 在 `committed === false || caches.get(schema) !== state` 时针对**当前** `caches.get(schema)` 补刷一次（同一账套仍走单飞），仍未提交就回退到脱离副本（`cloneState` + `detachedStates`）刷新，本次调用拿到一致快照且绝不写回进程级缓存。

4. **`PurchasesView` 与 `PurchaseReturnManager` 未校验 `purchases.view`**（`src/components/modules/PurchasesView.tsx` L269、L290-301、L544-580、L627-629、L2241-2285；`src/components/modules/PurchaseReturnManager.tsx` L33-45、L86-105）：两个视图都只看具体动作权限，没有查看权限的账号进来照样请求 `/api/purchases` 与 `/api/purchases/returns`（严格校验 `purchases.view`），403 被渲染成错误提示或空列表，「进货入库单」「采购退货」子标签也都还在。现在两处都加 `canViewPurchases = hasUserPermission(currentUser, 'purchases.view')`；`PurchasesView` 初始 `subTab` 改为 `purchases.view ? 'orders' : suppliers.view ? 'suppliers' : 'orders'`，`loadOrders` 开头 `if (!canViewPurchases) return;`，两个单据子标签按 `canViewPurchases || canCreatePurchase` 显隐，`switchSubTab` 拦住无权的 orders / returns；`PurchaseReturnManager` 的 `loading` 初值改为 `canViewPurchases`，`loadList` 开头无权限时 `setLoading(false)` 并返回。

5. **`FinanceView` 与 `ErpWorkspace` 资金菜单未校验 `finance.view`**（`src/components/modules/FinanceView.tsx` L150-170、L235-255、L345-390、L470-500、L917-945；`src/components/ErpWorkspace.tsx` L243-249、L500-555）：`/api/finance`、`/api/finance/transfers`、`/api/finance/orders`、`/api/finance/reconciliation` 都按 `finance.view` 拦，而前端只看 `sensitive.customerDebt` / `sensitive.supplierDebt` 就放出「客户对账」「供应商对账」和「资金流水」入口，转账与流水两路查询也无条件发出。现在两处都加 `canViewFinance`；对账入口与渲染条件改为 `canViewFinance && canViewCustomerDebt` / `canViewFinance && canViewSupplierDebt`，「资金流水」入口只在 `canViewFinance` 时显示，`loadTransfers` 与 `loadFlows` 开头 `if (!canViewFinance) return;`，切栏时无权停在 `flows` 一律落回收款单；无 `finance.view` 时只隐藏流水查询筛选区，「新增账户转账」「新增其他收入 / 支出」（`finance.record`）与空态引导保留。

6. **`FinanceOrderManager` 未校验 `finance.view`**（`src/components/modules/FinanceOrderManager.tsx` L108-130、L279-320、L401-425、L967-983、L1086）：收付款单列表与详情接口都按 `finance.view` 拦，旧代码无权限照样 `loadList()` 与 `openDetail()`，页面顶部报错、表格空白，筛选条件还是照常可填。现在加 `canViewFinance`：`loadList` 与 `openDetail` 开头无权限直接返回；无 `finance.view` 时只隐藏列表筛选区，顶部工具栏的「新增收款单 / 付款单」仍按 `finance.collect` / `finance.pay` 显示，空态给出「当前账号无查看××权限，可通过上方按钮新增××」的引导。

### 三、低危（2 项）

7. **`customerNameRanks` 缓存版本键漏掉 `state.generation`**（`src/lib/search-cache.ts` L636-648）：版本键只有 `maxUpdatedAt / count / loadedAt / rows.size`。一次「改了行但 `updated_at` 与行数都没变」的提交会让 `generation` 前进而键不变（例如同毫秒更新、或 `invalidate` 后的重建），旧的客户名次被继续复用。现在版本键改为 `` `${state.generation}:${state.maxUpdatedAt}:${state.count}:${state.loadedAt}:${state.rows.size}` ``。

8. **客户批量导入全部批次失败时仍返回 HTTP 207**（`src/app/api/customers/import/route.ts` L333-430）：旧代码 `const partial = failedBatches.length > 0`——所有批次都失败、一家客户都没写进去时也回 207（部分成功），前端把它当「已经导入了一部分」。现在维护 `committedBatches`（每批新增 / 更新事务成功提交后递增），`const partial = failedBatches.length > 0 && committedBatches > 0;`、`const failedEntirely = failedBatches.length > 0 && committedBatches === 0;`，状态码 `partial ? 207 : failedEntirely ? 400 : 200`，全败提示改为「全部批次导入失败，未写入任何客户」。

### 四、本机验证

- `npm run typecheck`：0 错误（Prisma Client 7.10.1 生成正常）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 两处 `window.location.assign`，非本版引入）。
- TS 单测：241 个测试文件分 4 批、每批独立进程跑通，累计 **1468 项 = 1438 通过 + 30 跳过 + 0 失败**（本批新增 `tests/v2.2.12-audit-fixes.test.ts` 11 项）。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过 + 0 失败。
- 移动端单测：263 项全通过；`mobile` 的 `tsc -p app/tsconfig.json` 0 错误；`npm run build:mobile-ui` 成功（标识 `UI 2.2.12 · App 2.1.53`）。
- 生产构建：`npm run build`（Next.js 16.5.2）首次在本机跑通，standalone 产物已就绪（本机设置 `NODE_OPTIONS=--max-old-space-size=1536`）。
- 反向破坏验证：8 项共 9 处破坏点（第 3 项含后台校正与 `ensureFresh` 两处），全部「改回旧写法即转红、恢复即全绿」。
- 按新行为收紧的旧断言（均为「行为有意改变」）：`tests/v2.2.11-audit-fixes.test.ts`（三份 refresh 的早退改为 `return false`、筛选行门控收窄）、`tests/v2.1.93-medium-batch1-locks-masking-desktop.test.ts` 与 `tests/v2.2.08-audit-fixes.test.ts`（对账入口多一道 `canViewFinance`、`switchSubTab` 依赖变化）、`tests/purchase-list-filters.test.ts` 与 `tests/v2.2.07-audit-fixes.test.ts`（`loadOrders` 依赖多一个 `canViewPurchases`）、`tests/v2.1.58-mobile-version-policy.test.mjs`（服务端版本号 `2.2.12`）。
- 真库集成、E2E 与 Windows/iOS 实机仍未在本机执行；iOS 与 Android 原生代码本版无改动。

## v2.2.11（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.11`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更，无依赖升级。
- 本版收口 **10 项**全仓审查清单（高危 1 + 中危 9 + 低危 0），其中 1 项是 v2.2.10 引入的回归、2 项是前几版的收口残留。10 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.11-audit-fixes.test.ts` 10 项、`mobile/tests/v2.2.11-mobile-native.test.mjs` 8 项），并做了反向破坏验证（10 项 10 处破坏点，逐处改回旧写法后对应用例全部转红、恢复即全绿；脚本 `run-reverse-2211.py`）。

### 一、高危（1 项）

1. **移动端桥接层 `getAuthContext()` 负缓存全空凭证，`saveAuthContext()` 会把真实 Token 清成 null**（`mobile/www/erp-mobile-bridge.js` L57-90）：`getAuthContext()` 的 `.catch()` 里把 `authContext` 设成三个令牌全 `null` 的对象**并留在会话里**，`authContextPromise` 也不清空。于是原生侧**一次瞬时读取失败**（Keychain / Keystore 正在解锁、App 刚从后台回来）就变成整个页面生命周期的结论：之后每一次 `/api` 请求都不带 `Authorization`（用户看着像掉线，只能强制关 App 才好），而 `saveAuthContext()` 拿这份空基线做 `Object.assign` 再整份回写，登录/续期的令牌还没落盘就被 `null` 盖掉——`sessionToken` 被清空后连重启都救不回来。现在 `.catch()` 只 `authContextPromise = null`（下一次请求重新向原生侧读）并返回一份**临时**空对象供本次使用；`saveAuthContext()` 只在 `authContext` 确实读到过时做合并回写，读失败时退化为「只提交本次真正要改的字段」（原生侧 `saveAuthContext` 本来就是按键部分更新），登录 / 重新验证这些直接带新值的调用照常完整落盘。

### 二、中危（9 项）

2. **`OrderIndexStore.refresh()` 被并发的后台校正推进代次后提前返回，`ensure()` 仍报可用**（`src/lib/order-search-cache.ts` L525-545、L572-579、L670-712）：v2.2.08 把「每 30 分钟一次的全量校正」放到后台跑，v2.2.10 又给 `refresh()` 加了代次校验——两者叠在一起出现新窗口：后台校正（开始得更早、读的是旧快照）在前台刷新在途时回来，`generation` 校验不过（前台还没提交），于是照旧提交并 `stateGeneration += 1`；前台这一轮醒来发现代次变了**整轮放弃**（连 `dirty.ack` 都不销账），而 `ensure()` 只看「没有 `unavailableReason` 且未失效」，照样回报 `true`——刚写入的单据既不在索引里，索引还声称可用。现在 `scheduleBackgroundReload()` 回调多一道 `this.refreshing !== null && this.refreshing !== scheduledBy` 守卫（在途的是**另一轮**前台刷新就让路，自己那一轮不算），`refresh()` 改成 `Promise<boolean>`（`stale()` / 超上限 / 失败的早退一律 `return false`，提交才 `return true`），`ensure()` 以「这一轮确实提交了」为前提，并且在分区仍健康（未失效、未降级、未进冷却）时**受限重试一次**，补不上就如实回报 `false` 让路由退回精确路径。

3. **`search-cache.ts` 的事务内刷新污染进程级共享缓存，且缺归属 / 代次校验**（`src/lib/search-cache.ts` L151-183、L265-379、L555-575）：`ensureFresh()` 收到事务注入的 `client` 时，直接在 `caches.get(schema)` 这份**共享 state** 上跑 `refresh`。事务读到的行（含本事务刚写、随后回滚的行）与它看到的水位被留在全局解密索引上——回滚之后缓存里就多了一批「库里并不存在」的行，直到下一次全量重载才纠正；同时并发的非事务查询会读到只刷新了一半的共享状态。现在事务内先 `cloneState(state)` 复制一份**脱离副本**（`detachedStates` 标记，行 Map 也复制），刷新只作用于副本、结果随本次事务请求返回，绝不写回 `caches.get(schema)`，也不为它排后台全量校正；三份 `refreshProducts / refreshCustomers / refreshSuppliers` 增加登记表参数，入口与**每个 `await` 之后**都用 `stillCurrent()`（`caches.get(schema) === state && state.generation === generation`）复核，账套归档 / 分区重建 / 另一轮已提交时整轮放弃；`customerNameRanks()` 只在 `customerCaches.get(schema) === state` 时把排行写回 `customerRankCache`。

4. **多批次销售单导入在后置批次触发「低于进货价」时前序批次已落库且绕过审计日志**（`src/app/api/sales/import/route.ts` L484-560、L1055-1068）：v2.2.05 的权限闸门只在事务内逐单校验。超过一批（`SALES_IMPORT_BATCH_SIZE`）的表格，前面几批已经提交（库存、欠款、流水都已落地），后面那批碰到低价行才抛 `BelowPurchasePriceError` 并被外层整份 403——用户看到的是「整份导入被拒绝」，但已提交的批次既没有审计日志、也没有部分成功回报。现在写库前的 `preErrors` 预检循环里就把整个表格判完（`applyLedger && isSale && !canBelowPurchase` 时逐行 `firstBelowPurchaseLineNo`，换算率与整单折扣同口径），命中即在**任何事务之前**返回 403（一张单都不写，且优先于数据类 400）；事务内那道校验保留以防并发调价（TOCTOU），并把批次 `catch` 收窄为 `if (err instanceof BelowPurchasePriceError && committedBatches === 0) throw err;`——已有批次提交时必须走 `failedBatch` → 207 部分成功 + 审计日志。

5. **iOS `presentPrint` 缺少窗口可见性与模态占用守卫**（`mobile/ios/App/App/JHNativePlugin.swift` L1006-1062）：旧代码在 `isPrintingAvailable` 之后直接取 `UIPrintInteractionController.shared` 就 `present`。页面在后台 / App 刚被切走（`viewIfLoaded?.window == nil`）、或另一个模态（分享面板、生物识别遮罩、上一张打印面板）正开着时，`present` 无处可展示：iOS 只打一行控制台警告、`completion` 永不回调，离屏 WebView 与 `printNavigationGuard` 还留在引用上，JS 那句 Promise 永久挂起。现在先 `guard let presenter = self?.bridge?.viewController, presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil`，不满足时按实例释放 `ownedWebView` / `printNavigationGuard` / `pendingPrintHtmlCall` 并当场 `call.resolve([ok: false, ...])`；iPad 分支复用同一个 `presenter.view`。

6. **`BiometricGate` 与 `back-button.ts` 同在冒泡阶段，锁屏期间返回键仍会关掉遮罩下层弹层**（`mobile/app/src/components/BiometricGate.tsx` L70-90）：v2.2.10 给锁屏监听补了 `stopImmediatePropagation()`，但同一个 `window` 上的监听按**注册先后**执行，而弹层栈监听器是第一次 `useBackClose` 时装上的，往往比 `BiometricGate` 的 effect 早得多——它先跑、把遮罩下层的抽屉/预览关掉，`stopImmediatePropagation` 已经来不及。现在锁屏监听改注册在**捕获阶段**（`addEventListener('jh-mobile-back', onBack, true)` / `removeEventListener(..., true)`）：window 上的捕获监听先于同一目标上的所有冒泡监听执行，与注册顺序无关。

7. **移动端 `WebLineRows.byBarcode()` 入口未同步清理 `activeKey` 与 `suggestions`**（`mobile/app/src/components/WebEntry.tsx` L320-370）：扫码入口只清防抖定时器、回车待办与「搜索中」，上一件商品的候选列表、「没有匹配的商品」、搜索结果错误态与多规格面板（`variantOf`）一直挂在新行上，直到条码结果回来才被覆盖——条码没命中时用户看到的是一屏旧候选。现在入口同步 `setSuggestions([]); setSuggestError(null); setVariantOf(null); setActiveKey(null);`，只有命中 `multi-spec-parent` 时才展开目标行的规格面板。

8. **移动端退货单 / 报价单开单入口缺少 `sales.create` 门控**（`mobile/app/src/pages/SalesEditor.tsx` L47、`mobile/app/src/pages/SalesList.tsx` L119）：后端 `POST /api/sales` 对三种单据类型都先校验 `sales.create`、再叠 `sales.return.create` / `sales.quote.create`，而移动端只按细分权限过滤：只有退货或报价权限的账号能看到「开单」、进得了开单页、填完整个单子保存时才 403。现在 `allowedTypes` 以 `can('sales.create')` 为前提（`canAccessEditor` 随之收口），列表页的「开单」按钮同样先判 `sales.create`，与 Web 端 `SalesOrderEditor` 的 `canCreateAny` 同口径。

9. **`SalesOrderDetailView` 缺少 `sales.view` 门控**（`src/components/modules/SalesOrderDetailView.tsx` L64-92、L266-276）：详情页会拉 `GET /api/sales/[id]`（严格校验 `sales.view`），没有该权限的账号（例如只有 `sales.create` 的录入员刚开完单）旧代码照样发请求、403 被静默吞掉，还渲染着一个点了就 403 的「查看历史单据」。现在新增 `canViewSales`：只在其为真时拉详情，否则直接展示父层传入的 `initialOrder`；「查看历史单据」按钮同样按它显隐。

10. **`SalesOrderListView` 缺少 `sales.view` 门控**（`src/components/modules/SalesOrderListView.tsx` L108-112、L271-292、L341-344、L673-676、L1080）：列表数据全部来自 `GET /api/sales`（严格校验 `sales.view`），旧代码无权限也照样 `fetchOrders()` 与 `facets=1`，403 被渲染成「加载失败」，筛选区永远空着、看起来像「库里的单据全没了」。现在新增 `canViewSales`：无权限时 `fetchOrders()` 直接返回、高级查询不拉 facets、顶部筛选区不渲染，空态显示「当前账号无查看历史单据权限，可通过上方按钮新增单据」；有权限时空态文案不变。

### 三、本机验证

- `npm run typecheck`：0 错误（Prisma Client 7.10.1 生成正常）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 两处 `window.location.assign`，非本版引入）。
- TS 单测：240 个测试文件分 12 批单进程跑通，累计 **1457 项 = 1427 通过 + 30 跳过 + 0 失败**。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过 + 0 失败。
- 移动端单测：263 项全通过；`mobile` 的 `tsc -p app/tsconfig.json` 0 错误；`npm run build:mobile-ui` 成功（标识 `UI 2.2.11 · App 2.1.53`）。
- 反向破坏验证：10 项 10 处破坏点全部「改回旧写法即转红、恢复即全绿」。
- 按新行为收紧的旧断言（均为「行为有意改变」）：`tests/v2.2.03-audit-fixes.test.ts`（后台校正改用传入的登记表 `caches`）、`tests/v2.2.04-audit-fixes.test.ts`（事务内刷新不再回写共享缓存，改用登记基线与明细查询次数验证代次策略）、`tests/v2.2.05-audit-fixes.test.ts` 与 `tests/sales-import-bulk.test.ts`（批次 catch 收窄为 `committedBatches === 0`）、`tests/v2.2.07-audit-fixes.test.ts`（`fetchOrders` 依赖多一个 `canViewSales`）、`tests/supplier-search-cache.test.ts` 与 `tests/v2.1.80-cache-consistency.test.ts`（事务副本需显式登记共享基线才能验证增量判定）、`tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts`（移动端「开单」按钮多一道 `sales.create`）、`mobile/tests/v2.2.10-mobile-native.test.mjs`（锁屏监听改捕获阶段）、`tests/v2.1.58-mobile-version-policy.test.mjs`（服务端版本号 `2.2.11`）。
- iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）；移动端与原生修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。

## v2.2.10（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.10`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 由 `16.5.1` 升级到 `16.5.2`（补丁版，`package.json` 仍为精确版本，`eslint-config-next` 走 `^16.4.6` 范围无需改动）。
- 本版收口 **10 项**全仓审查清单（高危 1 + 中危 5 + 低危 4）。10 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.10-audit-fixes.test.ts` 12 项、`mobile/tests/v2.2.10-mobile-native.test.mjs` 4 项），并做了反向破坏验证（10 项共 12 处破坏点，逐处改回旧写法后对应用例全部转红、恢复即全绿；脚本 `run-reverse-2210.py`）。

### 一、高危（1 项）

1. **`GET /api/audit-logs` 在 `public` 主账套下泄露平台超管与跨租户审计日志**（`src/app/api/audit-logs/route.ts`，新增 `src/lib/audit-log-visibility.ts`）：`public` 主账套里混着平台控制台自己的日志——超管登录/改密/重置 2FA、建账套/删账套、邀请码增删改、平台设置变更（含平台开关、通知、运行参数）、无操作人的平台登出，以及 IP 库这类平台级维护动作。这些行的 `tenantSchema` 也是 `public`，旧代码只校验 `settings.auditLogs.view`，于是「系统初始化 → 操作日志」里拿到该权限的账套管理员能翻到平台超管与其他账套的操作人、来源 IP 与摘要（关键词搜索分支同样会捞出来）。现在在 `where.AND` 里显式排除：`SUPERADMIN_` / `TENANT_` / `INVITE_` / `PLATFORM_` / `IP_DB_` 五个前缀（`NOT: { action: { startsWith } }`，PGlite/Prisma 通用写法），再加两条组合条件 `NOT { action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' }`（平台设置与账套设置的 `SystemSetting` 区分开）与 `NOT { action: 'LOGOUT', userId: null }`（平台侧登出无操作人）。过滤并进同一个 `where`，关键词搜索与常规分页两条分支、以及 `count` 的总数口径完全一致；过滤排在「读账套人员补全操作人」之前。

### 二、中危（5 项）

2. **`OrderIndexStore.refresh()` 缺少代次/失效校验**（`src/lib/order-search-cache.ts`）：旧代码在 `await loader.fingerprint()/loadAll()/loadByIds()/loadSince()` 返回后不做任何校验就写 `rows`/`count`/`maxUpdatedAt`、清 `invalidatedFlag`、`dirty.ack()` 销账、排后台校正。加载期间若账套被销毁（`release()`）、加载失败降级（`fail()`）、分区被 LRU 淘汰（`markInvalidated()`）或另一轮刷新已提交，这一轮醒来仍会把**旧解密快照**灌回 `rows` 并清掉失效标记——已销毁/已停止同步的分区重新「看起来完整」，在途请求据此返回过期或跨账套的数据；`dirty.ack` 还会把一个早该作废的登记快照销账，那次写入永久丢失。现在 `refresh()` 入口记下 `const startGeneration = this.stateGeneration;`，每个 `await` 返回后、任何状态写入与 `dirty.ack` / `scheduleBackgroundReload` 之前校验代次，变了整轮放弃（本轮自己推进代次时同步换基线，避免把自己刚提交的结果当过期）；`ensure()` 末尾收紧为 `return this.unavailableReason === null && !this.invalidatedFlag;`，被 LRU 淘汰的分区不再报「可用」，路由走重试而不是相信一份停止维护的快照。

3. **工作台「快捷开单」与移动端底部「开单」入口缺少 `sales.create`**（`src/components/ErpWorkspace.tsx` L238-241，两处入口 L250、L578）：`canQuickCreateSales` 旧写法是 `hasAnyUserPermission(currentUser, ['sales.create', 'sales.return.create', 'sales.quote.create'])`，而这两个入口打开的都是**销售开单页**（`sales-new`）。只有退货或报价权限的员工也能看到「快捷开单/开单」，点进去填完保存时 `POST /api/sales` 才 403。现在改为 `hasUserPermission(currentUser, 'sales.create')`（与 `POST /api/sales` 的第一道校验、列表页 `canCreateCurrentType`、`SalesOrderEditor` 的 `canCreateAny` 同口径），并删掉不再使用的 `hasAnyUserPermission` 导入。

4. **`SettingsView` 在隐藏标签页下仍续期高危提权会话**（`src/components/modules/SettingsView.tsx` L236-291、L344-388，两处守卫在 L243、L351）：设置页是「打开过的标签页一直挂着、非活动时 `hidden`」的常驻面板，而系统初始化授权（`POST /api/settings/system-init/access/activity`）与账号安全二次验证（`POST /api/auth/reauth/activity`）两段活动监听都绑在 `window` 上：切到别的页面后只要动鼠标/敲键盘，隐藏的设置页照样每秒最多续期一次，1 分钟空闲过期与二次验证提权形同虚设。现在根容器挂 `containerRef`，两处 `onActivity` 开头统一加 `if (disposed || !containerRef.current || containerRef.current.closest('[hidden]')) return;`，只有这一页真的可见才续期（与 `PurchasesView`/`SalesOrderEditor`/`PrintTemplateEditor` 的 `[hidden]` 口径一致）。

5. **移动端 `WebEntry.byBarcode()` 与防抖搜索异步竞态**（`mobile/app/src/components/WebEntry.tsx` L320-362）：条码查询与「商品名搜索」共用 `seq` / `timer` / `pendingPick`，但旧 `byBarcode()` 入口不取新序号、也不清挂起的防抖：扫码后那个 220ms 防抖仍会发出去，回来时用旧关键词的候选覆盖刚展开的规格面板或条码结果；「搜索中」也可能一直挂着，回车时被当成「请求在途」而去 flush 一次多余搜索。现在入口统一清 `timer`、清 `pendingPick`、`setSearching(false)`、`const id = ++seq.current;` 并把当前行设为搜索行；`await resolveBarcode(...)` 返回后先 `if (id !== seq.current) return;` 再更新状态（catch 分支同样判序号，不给已作废的请求弹错误），多规格分支顺带 `setSuggestError(null)`。

6. **移动端生物识别锁屏期间按 Android 返回键仍静默关闭遮罩下层弹层**（`mobile/app/src/lib/back-button.ts`、`mobile/app/src/components/BiometricGate.tsx`）：锁屏遮罩只调了 `event.preventDefault()`——它只阻止桥做页面后退 / 退出 App，同一个 `window` 上后注册的 `useBackClose` 栈监听器照样把遮罩下层的抽屉、全屏预览关掉（用户看不见，解锁后弹层已不知去向）。现在锁屏拦截补 `event.stopImmediatePropagation()`（遮罩挂载时注册，先于任何弹层栈监听器），栈监听器开头再加 `if (event.defaultPrevented) return;`，已处理的事件不再往下关弹层。

### 三、低危（4 项）

7. **`GET /api/superadmin/security` 未限定 `entityType`**（`src/app/api/superadmin/security/route.ts` L62-96）：`SETTINGS_UPDATE` 是平台与账套共用的动作名（账套改系统设置用的也是它、实体类型为 `SystemSetting`），旧代码把它塞在 `action.in` 里，平台安全页「最近操作」会带出各账套的设置变更。现在拆出 `action.in` 数组，改用 `OR: [ { action: { in: [...] } }, { action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' } ]`（平台设置写入落的实体类型就是 `PlatformSetting`）。

8. **挂单占位客户欠款回填使用单一全局序号**（`src/components/modules/SalesOrderEditor.tsx` L206-247）：`customerDetailSeq` 原来是 `useRef(0)` 全局计数器。先取 A 单（客户甲，回填在途）、紧接着再取 B 单（客户乙）会把计数器顶上去，甲的响应回来时因「序号已不是最新」被静默丢弃——界面永久停在欠款「未知」，而客户其实欠着钱。现在改为 `useRef<Map<string, number>>(new Map())`，只对同一 `customerId` 的并发回填做最新覆盖，不同客户互不影响（卸载守卫保留）。

9. **销售开单页「取挂单」与「查看历史单据」按钮缺少 `sales.view` 门控**（`src/components/modules/SalesOrderEditor.tsx` L426、L1801-1818）：两个按钮拉的都是 `GET /api/sales`（挂单列表）与已有单据详情，后端在非「新建」场景一律 `requirePermission('sales.view')`。旧代码无条件渲染，没有 `sales.view` 的员工（例如只有 `sales.create` 的纯开单账号）点了只拿到 403 提示。现在新增 `const canViewSales = hasUserPermission(user, 'sales.view');`，两个按钮都只在 `canViewSales` 为真时渲染。

10. **移动端桥接层 `getServerUrl()` 失败或空读后永久负缓存**（`mobile/www/erp-mobile-bridge.js` L40-52）：旧代码把 `getServerUrl` 的 promise（含 `null` 结果与异常）缓存整个会话，用户在「我的 → 服务器设置」里填好地址并测试通过后，本页所有 `/api` 仍旧报「请先在 App 中设置并测试服务器地址」，只能强制关闭 App 才能恢复。现在只有拿到非空地址才缓存；空结果与异常分支把 `serverUrlPromise = null` 清空，下一次请求重新向原生侧读。

### 四、依赖升级

- **Next.js `16.5.1` → `16.5.2`**：`package.json` 仍是精确版本（`"next": "16.5.2"`），`package-lock.json` 同步（`npm install next@16.5.2 --save-exact`）；`eslint-config-next` 依赖范围 `^16.4.6` 已覆盖，`desktop/package.json` 不直接依赖 Next.js，无需改动。本版 `typecheck`、`lint`、全部单测、`mobile` 单测与 `tsc`、`npm run build:mobile-ui` 均在 `16.5.2` 上跑通。

### 五、本机验证

- `npm run typecheck`：0 错误（Prisma Client 7.10.1 生成正常）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 两处 `window.location.assign`，非本版引入）。
- TS 单测：239 个测试文件分 10 批单进程跑通，累计 **1447 项 = 1417 通过 + 30 跳过 + 0 失败**。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过 + 0 失败。
- 移动端单测：255 项全通过；`mobile` 的 `tsc -p app/tsconfig.json` 0 错误；`npm run build:mobile-ui` 成功（标识 `UI 2.2.10 · App 2.1.53`）。
- 反向破坏验证：10 项共 12 处破坏点全部「改回旧写法即转红、恢复即全绿」。
- 按新行为收紧了 3 处旧断言：`tests/v2.2.09-audit-fixes.test.ts`（欠款回填序号改为按客户维度）、`mobile/tests/v2.2.09-mobile-native.test.mjs`（多规格分支多了一个 `setSuggestError(null)`）、`tests/v2.1.58-mobile-version-policy.test.mjs`（服务端版本号 `2.2.10`）。
- 移动端修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。

## v2.2.09（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.09`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口 **9 项**全仓审查清单（高危 0 + 中危 5 + 低危 4）。9 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.09-audit-fixes.test.ts` 10 项、`mobile/tests/v2.2.09-mobile-native.test.mjs` 3 项），并做了反向破坏验证（9 项各拆破坏点，逐处改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、中危（5 项）

1. **进货单编辑页 `Alt+S` 永远无效：`containerRef` 绑错在列表视图**（`src/components/modules/PurchasesView.tsx`）：把 `ref={containerRef}` 从视图 C（进货管理主列表，原 L2236）移到视图 B（新增/修改进货单）的根 `<div>`（L1767）。根因：v2.2.08 加守卫时 `containerRef` 留在列表视图上，而编辑态渲染的是另一棵子树——`containerRef.current` 要么是 null（组件刚切到编辑态）要么指向已经不在树上的列表容器，`containerRef.current.closest('[hidden]')` 的判定与焦点无关，编辑页按 `Alt+S` 直接 return，快捷键等于失效。
2. **打印模板编辑器在后台标签页仍吃全局快捷键**（`src/components/print/PrintTemplateEditor.tsx`）：根 `<div data-print-template-editor>` 挂 `containerRef`，`onKeyDown` 开头增加 `if (!containerRef.current || containerRef.current.closest('[hidden]')) return;`。根因：`PersistentTabPanes` 用 `hidden={!active}` 保留挂载编辑器，编辑器在 `window` 上监听 `Delete` / `Backspace` / 方向键 / `Ctrl+Z` / `Ctrl+Y`，在别的标签页里删文字、按方向键都会打到隐藏的模板编辑器上（删元素、微调坐标、撤销）。
3. **退货单/报价单前端创建入口缺 `sales.create` 前置**（`src/components/modules/DashboardView.tsx`、`src/components/modules/SalesOrderEditor.tsx`）：`DashboardView` 的「快捷开单 (销售单)」改为只认 `sales.create`；`SalesOrderEditor` 新增 `canCreateAny = hasUserPermission(user, 'sales.create')`，`allowedOrderTypes` 过滤改为 `canCreateAny && hasUserPermission(user, createPermissionByType[t])`。根因：`POST /api/sales` 对三种单据类型都先 `requirePermission(auth.user, 'sales.create')`，再叠 `sales.return.create` / `sales.quote.create`；旧前端只校验了细分权限——只有退货权限的账号能选到退货单、录完明细保存才 403；`DashboardView` 的 `hasAnyUserPermission(['sales.create','sales.return.create','sales.quote.create'])` 则让只有退货/报价权限的人看到「快捷开单 (销售单)」按钮。
4. **`OrderIndexStore` 后台全量校正与 LRU 淘汰竞态，且不守内存上限**（`src/lib/order-search-cache.ts`）：`markInvalidated()` 增加 `this.stateGeneration += 1`；`scheduleBackgroundReload()` 的提交回调增加 `|| this.invalidatedFlag` 退出条件，并在提交前按 `entries` 统计行数与明细项数，超 `ORDER_INDEX_MAX_ORDERS` / `ORDER_INDEX_MAX_ITEMS` 时 `this.release(); this.unavailableReason = 'size-limit'; return;`。根因有三：(a) LRU 淘汰只置 `invalidatedFlag` 不推进代次，被淘汰分区若还有后台校正在飞，代次比对恰好相等、提交后还把失效标记清掉——分区已不在 LRU 表里、后续写入不再同步它，读到这份快照的请求会拿到「看起来完整但不再更新」的数据；(b) 同一次判定只看代次，`refresh()` 成功提交会清掉失效标记，代次是唯一还能认出这份快照已过期的依据；(c) `refresh()` 只在增量合并后守上限，后台校正这条路径把 `loadAll()` 结果直接 `put` 进 `rows`，加载期间涨过 500,000 单 / 1,200,000 明细也不降级，常驻行数会被周期校正一路带大。
5. **iOS 原生分享在视图未就绪或已有弹窗时静默失败**（`mobile/ios/App/App/JHNativePlugin.swift`）：在 `presentShareFile` 取到 presenter 之后、构造 `UIActivityViewController` 之前增加 `guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else { ... }`，条件不满足时立即 `removeItem(at: directory)` 并 `call.resolve(["ok": false, "error": "当前页面正忙，请稍后重试"])`。根因：`UIViewController.present(_:animated:)` 在视图未进窗口或已有 `presentedViewController` 时不会呈现，也不会回调 `completionWithItemsHandler`——JS 侧 `await` 永远挂着、按钮像卡死，临时目录还留在 `tmp/jh-share`。

### 二、低危（4 项）

6. **挂单取单补录的占位客户硬编码 `debtBalance: 0`**（`src/components/modules/SalesOrderEditor.tsx`）：两处占位对象（挂单取单、打开单据时客户不在首屏列表）改为 `debtBalance: undefined as unknown as number` 与 `creditLimit: undefined as unknown as number`，并新增 `backfillCustomerDetail(customerId)`：按 `/api/customers/[id]` 的 `{ customer }` 结构取 `debtBalance` / `creditLimit`，用 `customerDetailSeq` 序号 + `customerDetailMounted` 卸载标记防竞态后回填（`customers.view` 无权限时不发请求）。根因：占位对象没有真实值却写了 0，界面显示「累计欠款 ¥0.00」、打印把累计欠款印成 `¥0.00`，对一个其实有欠款的客户是假数字；而且客户一旦取单就停在这个假值上（列表里的真实客户对象不会被再次拉取）。
7. **移动端网页同款开单：同一行重聚焦或扫码时 `blurTimer` 未取消**（`mobile/app/src/components/WebEntry.tsx`）：`search()`、`flushSearch()` 开头与 `byBarcode()` 入口统一调用 `clearBlurTimer()`。根因：`onBlur` 排的 180ms 关闭定时器没有在「点回同一个框」「点扫码按钮」时取消——重新聚焦后 `search()` 刚设好 `activeKey` 与防抖，那一枪照样打出去把 `activeKey` / 防抖 / 候选一起清掉（刚点回搜索框就搜不动），多规格商品扫码后刚展开的「选择型号」也会立刻被折回去。
8. **移动端 `WebPartyCombo` 失焦定时器未托管**（`mobile/app/src/components/WebEntry.tsx`）：新增 `blurTimer` ref 与 `clearBlurTimer()`，在 `onFocus`、`onChange`、选中项回调、重新 `onBlur` 与卸载清理中先取消旧定时器，`onBlur` 改为把 id 存进 ref（回调里再置空）。根因：旧写法每次 `onBlur` 裸排一个 150ms `setTimeout`，id 不落地——关下拉前点回同一个框或继续输入时，那一枪仍会关掉刚重新展开的下拉；组件卸载后也照样改 state。
9. **代理层超管越权 403 与鉴权/二次验证守卫缺 `Cache-Control: no-store`**（`src/proxy.ts`、`src/lib/permissions.ts`、`src/lib/superadmin-reauth.ts`）：`proxy.ts` 的「平台超级管理员不得访问普通账套业务 API」403 补 `headers: { 'Cache-Control': 'no-store' }`；`permissions.ts` 的 `requirePermission` / `requireAnyPermission` 与 `superadmin-reauth.ts` 的 5 个返回分支（账号停用 403、锁定 429、缺密码/缺口令 400、密码或口令错误 401）全部从裸 `NextResponse.json(...)` 改为 `noStoreJson(...)`。根因：同一路径的其他分支都写了 `no-store`，只剩拒绝分支裸返回——中间代理/浏览器可能把 403、429、401 存下来，同一路径换账号访问时拿到缓存里的拒绝结果（或缓存住的 403 让人怎么重试都进不去）；`superadmin/backups` 等调用方直接透传守卫响应，这里漏了就没有别处补。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `window.location.assign` 警告）；**238 个 TS 测试文件逐个单进程跑通（累计 1435 项 = 1405 通过 + 30 跳过、0 失败）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 251 项全通过、`mobile` `tsc` 0 错误、`npm run build:mobile-ui` 成功；反向破坏验证 12/12 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 取舍：iOS 原生修复本机无 Xcode，只有源码级审查与静态断言，要等下一次打 App 包才生效；移动端 Web/JS 修复随下次 App 包生效，服务端与 Web 端修复随 2.2.09 部署生效。`SalesOrderEditor` 里「打开单据时客户不在首屏列表」的同一处占位客户也一并按新口径修（原文只点了挂单取单那处，缺陷同源）。`ErpWorkspace` 的「开单」标签页仍按 `hasAnyUserPermission(['sales.create','sales.return.create','sales.quote.create'])` 显示——它打开的是编辑器本身，编辑器已按类型过滤，只有退货权限的账号进去得到的是退货单，不是假入口；`DashboardView` 的按钮文案写死「销售单」，所以按 `sales.create` 收紧。无表结构、环境变量与移动端构建号变化。

## v2.2.08（2026-12-17）
- 服务端与 Windows 客户端升至 `2.2.08`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口 **16 项**全仓审查清单（高危 1 + 中危 11 + 低危 4）。16 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.08-audit-fixes.test.ts` 9 项、`mobile/tests/v2.2.08-mobile-native.test.mjs` 10 项），并做了反向破坏验证（16 项各拆 1 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、高危（1 项）

1. **`PersistentTabPanes` 隐藏标签页被全局 `Alt+S` / `Alt+D` 并发提交**（`src/components/modules/SalesOrderEditor.tsx`、`src/components/modules/PurchasesView.tsx`、`src/components/modules/FinanceOrderManager.tsx`）：三个编辑器根容器挂 `containerRef`，`keydown` 回调入口加 `if (!containerRef.current || containerRef.current.closest('[hidden]')) return;`。根因：`PersistentTabPanes` 用 `hidden={!active}` 把后台标签页保留挂载，旧写法每个已打开的编辑器实例都在 `window` 上监听同一组快捷键——按一次 `Alt+S` 所有后台开单页一起保存（`Alt+D` 还会一起保存并打印）。

### 二、中危（11 项）

2. **Android `handleOnDestroy()` 关闭 `io` 后主线程队列 `io.execute(...)` 抛 `RejectedExecutionException`**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：新增 `runIo(PluginCall call, Runnable task)`，`io.isShutdown()` 或捕获 `RejectedExecutionException` 时调用 `resolveError(call, "当前界面不可用，请重试")`，替换全部 8 处 `io.execute(...)`。根因：v2.2.07 在插件销毁时 `io.shutdown()`，此后任何原生方法再提交任务都会在主线程抛出未捕获的 `RejectedExecutionException` 直接崩掉应用。
3. **Android `printHtml` 的 `onPageFinished` 未校验 `printWebView == view`**（同上）：改为 `if (started || printWebView != view) return;`。根因：旧离屏 WebView 迟到的加载完成回调可能把已废弃的页面交给 `startPrint`，抢先弹出一个错单据的打印面板。
4. **iOS `printHtmlInternal` 调用 `stopLoading()` 前未解绑旧代理与 `onSettled`，且 `onSettled` 缺实例校验**（`mobile/ios/App/App/JHNativePlugin.swift`）：在 `stopLoading()` 前先置空 `self.printNavigationGuard?.onSettled = nil` 与 `self.printWebView?.navigationDelegate = nil`，并在 `onSettled` 的 `guard` 中补齐 `self.printWebView === webView`。根因：停掉旧页面时旧导航守卫仍可能回调旧 `onSettled`，在覆盖引用之后弹出旧的打印任务。
5. **iOS `presentPrint` 忽略 `UIPrintInteractionController.present(...)` 返回值**（同上）：接收 `presented`（分别覆盖 iPad 的 `present(from:in:animated:completionHandler:)` 与普通 `present(animated:completionHandler:)`），当 `!presented` 时按 `self?.printWebView === owned` 清理 `printWebView`、`printNavigationGuard` 与 `pendingPrintHtmlCall`，并立即 `call.resolve(["ok": false, "error": "无法打开系统打印面板"])`。根因：`present` 返回 `false` 时 completion 不会回调，JS 侧 `await` 永远挂着、离屏 WebView 也留在引用上。
6. **移动端 `WebEntry` 跨行切焦点时 `closeSearch` 陈旧闭包误杀新行搜索与规格面板**（`mobile/app/src/components/WebEntry.tsx`）：用 `activeKeyRef` 同步追踪当前聚焦行 `key`（`search` / `flushSearch` / 扫码展开规格面板都同步写入），`blurTimer` 统一托管并卸载清理 `onBlur` 定时器；`closeSearch(key)` 中仅当 `activeKeyRef.current === key` 时取消当前搜索、关闭 `activeKey` 并折叠 `variantOf`，仅当 `pendingPick.current?.key === key` 时清空 `pendingPick.current`。根因：A 行失焦的 180ms 定时器回调捕获了旧渲染的 `activeKey`，A 行失焦后已聚焦 B 行时，A 的定时器仍会清掉 B 行的防抖/撤销在途请求并把 B 行的规格面板折回去。
7. **移动端多规格商品全规格停用时扫码路径绕过拦截**（`mobile/app/src/lib/scan.ts`、`LineItems.tsx`、`pickers.tsx`、`WebEntry.tsx`）：`BarcodeResolution` 新增 `{ kind: 'no-active-variant'; code: string; product: P }`，`matchBarcode`（`findExactBarcodeMatch` 对全停用多规格会回退成 `product`）与 `matchUnitBarcode` 遇到多规格无启用子规格时返回该分支；三处调用方提示「该多规格商品暂无可用规格」并阻止落行。根因：旧扫码路径跳过停用规格后把父条码当普通单规格商品落进单据，库存/价格对不上任何规格。
8. **移动端盘点页弹窗扫辅单位条码未按换算率折算主单位数量**（`mobile/app/src/pages/Inventory.tsx`）：`onPick` 改为 `(product, variant, code, unit) => addFromLine(scan.make(product, variant, unit), Boolean(code))`。根因：弹窗内扫码命中辅单位条码时旧代码既不传 `unit` 也不标 `fromScan`，1 箱只记成 +1 主单位。
9. **移动端 `QuickPrice` 切客户或搜索词后请求在途/失败时残留上一客户价格**（`mobile/app/src/pages/QuickPrice.tsx`）：发起新请求前以及 `.catch`（`id === seq.current`）时同步执行 `setItems([]); setHighlight(null);`。根因：旧结果要等新请求成功回来才替换，在途与失败期间仍显示上一客户的上次成交价/专属价。
10. **Web 端 `SalesOrderEditor` 常驻挂载 `PrintOrderModal`，切单未重置 `tip` 与 `copies`**（`src/components/PrintOrderModal.tsx`、`src/components/modules/SalesOrderEditor.tsx`）：`PrintOrderModal` 的加载模板 `useEffect` 开头重置 `setTip(''); setCopies(1);`，`SalesOrderEditor` 改为 `{printOrder && <PrintOrderModal key={printOrder.id} ... />}`。根因：弹窗常驻挂载，上一单留下的提示文案与份数带到下一单。
11. **Web 端 `SalesOrderListView` 工具栏「新增」按钮缺少创建权限门控**（`src/components/modules/SalesOrderListView.tsx`）：按当前 `fixedOrderType` 计算 `canCreateCurrentType`（`sales.create` 且退货/报价分别满足 `sales.return.create` / `sales.quote.create`），并门控「新增」按钮。根因：无对应权限的员工能看到并点击按钮，进去后才被后端 403 拦下。
12. **后端 `requireAdmin()` 未拦截平台超级管理员**（`src/lib/auth.ts`）：在 `requireAdmin()` 中增加 `if (auth.user.isSuperAdmin) return { user: null, error: noStoreJson({ error: '平台超级管理员不能执行业务账套管理员操作' }, { status: 403 }) };`，一次性收口 `requireAdmin` / `requireElevatedAdmin` / `requireSystemInitAccess` 等路由。根因：平台超级管理员的会话落在 `public`，旧写法只看 `role === ADMIN`，可能让它以管理员身份进入账套业务操作。

### 三、低危（4 项）

13. **`src/lib/order-search-cache.ts` 定期全量校正触发时机错误**：将定期全量校正触发逻辑移到 `this.options.dirty?.ack(dirty);` 之后。根因：旧代码在快照登记前就排后台全量重载，重载推进 `stateGeneration` 后会把这次刚提交的快照当成过期而销账失败。
14. **缺失 `Cache-Control: no-store` 的公共辅助与 5 个路由**：`src/lib/auth.ts` 6 处与 `src/lib/request-json.ts` 的 `invalidJsonBodyResponse` 统一改用 `noStoreJson(...)`；`src/app/api/users/route.ts`（全部分支含错误映射与 POST/PATCH/DELETE）、`src/app/api/notifications/tenant/test/route.ts`、`src/app/api/superadmin/notifications/test/route.ts`、`src/app/api/superadmin/runtime-settings/route.ts`、`src/app/api/tenants/register/route.ts` 中剩余的 `NextResponse.json(...)` 全部替换为 `noStoreJson(...)`。
15. **`src/components/modules/PurchasesView.tsx` 供应商入口无权限门控**：用 `{canViewSuppliers && (...)}` 门控「供应商管理」子标签和「管理供应商」按钮，并在 `switchSubTab` 中拦截 `next === 'suppliers' && !canViewSuppliers`。
16. **`src/components/modules/SalesOrderEditor.tsx` 载入挂单时挂单客户可能不在首屏客户列表**：在 `onClick` 里 `changeCustomerId(dr.customerId)` 之前参照首屏补录逻辑，按 id 去重把挂单客户补录进 `customers`。

### 四、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `window.location.assign` 警告）；**237 个 TS 测试文件逐个单进程跑通（累计 1425 项 = 1395 通过 + 30 跳过、0 失败）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 248 项全通过、`mobile` `tsc` 0 错误；反向破坏验证 16/16 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧旧断言：`mobile/tests/v2.1.93-high-risk-mobile.test.mjs`、`v2.1.94-mobile-native.test.mjs`、`v2.1.96-mobile-native-locks.test.mjs`（Android `io.execute` 改为 `runIo(call, ...)`）；`mobile/tests/v2.2.06-mobile-native.test.mjs`（`onBlur` 改走 `blurTimer` 的切片终点）、`mobile/tests/v2.2.07-mobile-native.test.mjs`（`closeSearch` 改用 `activeKeyRef.current === key`）；`tests/v2.1.91-print-line-tax-finance-perms-views.test.ts`（员工列表返回走 `noStoreJson`）、`tests/v2.1.91-reconciliation-sort-received-stocktake-barcode.test.ts`（盘点弹窗 `onPick` 传 `Boolean(code)`）。
- 取舍：Android 与 iOS 原生修复本机无 Xcode/Android SDK，只有源码级审查与静态断言，要等下一次打 App 包才生效；移动端 Web/JS 修复随下次 App 包生效，服务端与 Web 端修复随 2.2.08 部署生效。无表结构、环境变量与移动端构建号变化。

## v2.2.07（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.07`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口 **15 项**全仓审查清单（高危 0 + 中危 8 + 低危 7）。15 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.07-audit-fixes.test.ts` 9 项、`mobile/tests/v2.2.07-mobile-native.test.mjs` 10 项），并做了反向破坏验证（15 项各拆 1 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、中危（8 项）

1. **账套设置接口对平台超级管理员完全敞开（GET 还会往 public 写一行）**（`src/app/api/settings/route.ts`）：`GET` 与 `PATCH` 在 `auth.error` 之后立刻 `if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能访问或修改业务账套设置' }, { status: 403 });`；`PATCH` 里 `isAdmin` 改为 `auth.user.role === UserRole.ADMIN && !auth.user.isSuperAdmin`。根因：平台超级管理员的会话 schema 是 `public`（见 `lib/auth.ts` 的 `getCurrentUser`），而这两条路由都没有权限键兜底——`GET` 会 `prisma.systemSetting.upsert({ id: 1 })`，拿 `public` 去建/写账套设置表；`PATCH` 的 `settingsPatchPermissionGap` 只看 `role === ADMIN`，等于把「主账号身份类字段只有老板能改」这一条对超级管理员放开。
2. **两个打印模板 GET 不拦平台超级管理员**（`src/app/api/print-templates/route.ts`、`src/app/api/print-templates/[id]/route.ts`）：两处 `GET` 在 `if (auth.error) return auth.error;` 之后增加 `if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能访问账套打印模板' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });`。根因：写操作走 `settings.print.manage`，而 `hasPermission` 对超级管理员恒为 `false`，写侧本来就被挡住；读侧没有权限校验，超管会话会拿 `public` 去跑补缺事务（`printTemplate.createMany`）与模板列表查询。
3. **销售单保存成功后仍弹「未保存内容将丢失」，而且弹两次**（`src/components/ErpWorkspace.tsx`）：`onSaved` 里改成 `forceCloseTab(tab.key);` 与 `if (editedId) forceCloseTab(sales-view-${editedId})`。根因：`closeTab` 会看标签页的 `hasUnsavedChanges`，而保存成功的这一刻子组件还没把 dirty 报回 `false`（详情页同理），于是「已保存」之后连弹两个确认框；`forceCloseTab` 本来就是「保存成功或主动放弃后直接关闭」的那条路径，旧写法用错了函数。
4. **销售单列表：底部「商品明细」抽屉永远显示点行那一刻的旧快照**（`src/components/modules/SalesOrderListView.tsx`）：`fetchOrders` 落地时先取 `const nextItems: SalesOrderRow[] = data?.items || []`，`setItems(nextItems)` 之后 `setSelectedOrder((prev) => (prev ? nextItems.find((x) => x.id === prev.id) ?? null : null))`；`toggleInvoice` 成功后同样按 id 同步 `invoiceStatus`。根因：`selectedOrder` 只在行点击时赋值，刷新 / 翻页 / 重新筛选后它还是旧对象——抽屉里的行数、数量与「打印此单」打出来的都是改单前的数据（例如刚改过数量、刚作废），行内切换开票状态时表格显示「已开票」而抽屉仍显示未开票。
5. **进货单列表：同一个抽屉问题**（`src/components/modules/PurchasesView.tsx`）：`loadOrders` 落地时同样先取 `nextItems` 再按 id 同步 `selectedOrder`。根因同上：改单、作废、付款后抽屉里的数量/金额/付款状态都停在旧值。
6. **移动端网页同款开单：搜索框关掉后那次请求照样回来写候选**（`mobile/app/src/components/WebEntry.tsx`）：`closeSearch(key)` 增加提前作废——当 `activeKey === key || pendingPick.current?.key === key` 时清 `timer.current`、`seq.current += 1`、`pendingPick.current = null`、`setSearching(false)`。根因：旧写法只关 `activeKey`，220ms 防抖里的那次搜索（或已经在途的请求）仍会 `setSuggestions` + `setSearching(true)`，已关闭的行挂着候选；失焦/删行后再聚焦或敲回车时，上一行的候选可能被落到别的行上。
7. **Android：连续两次 printHtml，第一次的调用永远不会回调**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：新增 `private PluginCall pendingPrintHtmlCall;`，创建 `printView` 时赋值、`onPageFinished` 调 `startPrint` 前清零；`releaseAnyPrintWebView()` 在拆 WebView 之前先 `resolveError(orphaned, "cancelled")`。根因：`releaseAnyPrintWebView()` 会 `destroy()` 上一张离屏 WebView，被 destroy 的 WebView 不再触发 `onPageFinished`，而那次 `printHtml` 的 `PluginCall` 只在那里才被结算——Web 层的 `await` 一直挂着（打印按钮像卡死）。
8. **iOS：同样的覆盖问题，另加废弃页面照样加载**（`mobile/ios/App/App/JHNativePlugin.swift`）：新增 `private var pendingPrintHtmlCall: CAPPluginCall?`，覆盖前 `superseded.resolve(["ok": false, "error": "cancelled"])` 再赋新值；`installOfflineContentRules` 的 `then` 改成内联闭包并 `guard let webView, self?.printWebView === webView else { return }`；`onSettled` 与失败回调里按调用身份清理 `pendingPrintHtmlCall`（失败回调只结算仍属于自己的那次）。根因：旧写法覆盖 `printWebView` 前只 `stopLoading()`，上一次的 `CAPPluginCall` 既不出席也不再 settle；而规则表编译是异步的，回来时若已被换掉，旧写法仍会用废弃的 WebView `loadHTMLString`（白占内存，加载完还可能再弹一个打印面板）。

### 二、低危（7 项）

9. **员工列表 GET 不拦平台超级管理员**（`src/app/api/users/route.ts`）：`GET` 在 `auth.error` 之后增加超管 403（附 `Cache-Control: no-store`）。根因：`options=1` 分支连权限都不判，超管会话会拿 `public` 读 `users` 表（员工姓名、账号、手机号），完整列表分支虽然有 `requireElevatedAdmin`，但账号相关字段本身属于账套数据。
10. **枚举型查询参数的 400 没有 no-store**（`src/app/api/export/excel/route.ts`，并推广到 `sales` / `finance` / `print-templates`）：改为 `if (badEnum) return withNoStore(badEnum);`。根因：`invalidEnumQuery` 返回的是裸 `NextResponse.json(..., 400)`，改造后 400 也会被中间层/浏览器缓存——参数改对了却还拿到上一次的 400。
11. **移动端操作日志的搜索框可能用上一次渲染的 draft**（`mobile/app/src/pages/AuditLogs.tsx`）：`<SearchBar value={draft} onChange={setDraft} onSubmit={setQ} />`。根因：`onSubmit={() => setQ(draft.trim())}` 捕获的是本次渲染的 `draft`，而 `SearchBar` 自己已经在提交与清空按钮里传了 trim 后的值（其他七个页面都是 `onSubmit={setQ}`），两边口径不一致。
12. **移动端网页同款开单：关键词前后空格让「回车选第一项」失效**（`mobile/app/src/components/WebEntry.tsx`）：`search()` 入口 `const keyword = text.trim()`，防抖延迟（`keyword ? 220 : 0`）与请求参数都用它；`timer.current = window.setTimeout(() => { timer.current = null; void runSearch(key, keyword, id); }, ...)`。根因：`runSearch` 收到的原始 `text` 与 `pendingPick.text`（回车时取的是 trim 后）永远不相等，输入「轴承 」再回车就选不到第一项；另一方面回调执行后 `timer.current` 仍留着旧 id，回车分支 `if (timer.current) flushSearch(...)` 把早就发过的防抖又发一次。
13. **Android：打印面板拉不起来的那条路径不回收离屏 WebView**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：`startPrint` 的 `activity == null || activity.isFinishing()` 早退分支在 `resolveError` 之前补 `if (ownedPrintView != null) releasePrintWebView(ownedPrintView);`。根因：这条路径只回报错误，WebView 与它加载的整张单据 HTML 一直挂在引用上（旋转/返回键时最容易命中）。
14. **iOS：`isPrintingAvailable` 为 false 时不清理打印上下文**（`mobile/ios/App/App/JHNativePlugin.swift`）：同一早退分支里按实例 `printWebView = nil` 与 `printNavigationGuard = nil`。根因同上，旧写法只 resolve 错误。
15. **Android：插件销毁时的收尾排到销毁之后，IO 线程池不关**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：`handleOnDestroy` 改为主线程直接 `releaseAnyPrintWebView()`（不在主线程才 `main.post(this::releaseAnyPrintWebView)`），并调用 `io.shutdown()`。根因：`main.post` 在 Activity 已经走完 `onDestroy` 之后才执行 `destroy()`；`Executors.newSingleThreadExecutor()` 没有关闭入口，插件实例重建一次就多留一个线程。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**236 个 TS 测试文件逐个单进程跑通（累计 1386 项用例通过、0 失败）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 238 项全通过、`mobile` `tsc` 0 错误；反向破坏验证 15/15 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧 6 处旧断言：`mobile/tests/v2.1.94-b2-mobile-native.test.mjs`（内联 `then` 闭包 + 失败回调的调用身份校验）、`mobile/tests/v2.2.04-mobile-native.test.mjs` 与 `v2.2.05-mobile-native.test.mjs`（`handleOnDestroy` 改为主线程同步 + `io.shutdown()`；`startPrint` 的按实例释放从 3 处变 4 处；`presentPrint` 的失败切片改用内联 `then`）、`mobile/tests/v2.2.06-mobile-native.test.mjs`（防抖回调里多了 `timer.current = null` 与 `keyword`）、`tests/sales-list-filters.test.ts`（成功路径窗口 300 → 700 字符）、`tests/v2.1.30-hardening.test.mjs`（`badEnum` 现在走 `withNoStore`）。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。Android 与 iOS 原生打印修复本机无 Xcode/Android SDK，只有源码级审查与静态断言，要等下一次打 App 包才生效；移动端 Web 两项随下次 App 包生效，服务端与 Web 端的 10 项随 2.2.07 部署生效。无表结构、环境变量与移动端构建号变化。
- 另一处同模式风险未在本批清单内、本次一并补上（已在上文第 10 项说明）：`sales` / `finance` / `print-templates` 三个列表接口的 `badEnum` 400 之前同样没有 `no-store`。

## v2.2.06（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.06`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口 **6 项**全仓审查清单（高危 0 + 中危 3 + 低危 3）。6 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.06-audit-fixes.test.ts` 8 项、`mobile/tests/v2.2.06-mobile-native.test.mjs` 7 项），并做了反向破坏验证（6 项各拆 1 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、中危（3 项）

1. **销售单列表：任何人点「开票状态」那一格都会发请求，作废单与报价单也能点**（`src/components/modules/SalesOrderListView.tsx`）：`toggleInvoice` 入口加 `if (!canInvoiceSales || order.status === 'VOIDED' || order.orderType === 'QUOTE') return;`；行内开票单元格改成三个分支——`canInvoiceSales && !isVoided && o.orderType !== 'QUOTE'` 才渲染可点按钮（并 `stopPropagation`），报价单显示静态 `—`，无权限或已作废显示静态文本且**整格不再拦冒泡**。根因：旧写法只有一个 `<button>`，既不判权限也不判单据状态与类型，服务端 `PATCH /api/sales/[id]` 的 `sales.invoice` / 作废 / 报价单校验成了唯一防线——点下去回来一句「修改开票状态失败」，看上去像系统出错；更糟的是这一格无条件 `stopPropagation`，没有开票权限的员工点开票列既改不了状态、也进不去单据详情（那一行本来是可点开详情的）。
2. **移动端销售开单页：没有权限也照发三个拉取请求，还停在加载中**（`mobile/app/src/pages/SalesEditor.tsx`）：新增 `canAccessEditor = editId ? can('sales.edit') && can('sales.view') : allowedTypes.length > 0`，账户/业务员、默认零售客户、编辑页拉单三个 `useEffect` 开头统一 `if (!canAccessEditor) return;`；拉默认零售客户前再判 `can('customers.view')`；渲染前的「权限不足」判定改为同一口径。根因：三个 effect 都不看权限——`GET /api/sales/[id]` 要 `sales.view`、`PUT` 要 `sales.edit`、`GET /api/customers` 要 `customers.view`；只有 `sales.edit` 而没有 `sales.view` 的员工打开改单页会先吃一个 403，然后停在「加载中」永不结束（旧渲染判定只看 `sales.edit`，连「权限不足」都不给）。
3. **移动端网页同款开单：回车选中上一个关键词的商品**（`mobile/app/src/components/WebEntry.tsx`）：`search()` 在 220ms 防抖**之前**同步 `setSuggestions([])` + `setSearching(true)` + 清 `pendingPick`；回车分支改为——空输入直接返回、`searching` 时记下 `pendingPick` 并立即 `flushSearch()`（取消未发出的防抖、递增序号、立刻发请求，结果回来后在 `runSearch` 里落到第一项）、搜完才 `pickFirst()`；抽出 `pickFirst()` 承载 v2.1.93 的「多规格先展开规格、规格全停用只提示」；补卸载 cleanup（清 `timer.current`、递增 `seq.current`、清 `pendingPick`）。根因：旧写法候选要等 220ms 后的回调才更新，`onKeyDown` 却直接拿 `suggestions[0]`——员工输完「轴承」立刻回车，落进单据的是上一个关键词（甚至是焦点进入时那次列表搜索）的第一件商品，单价、库存、条码全对不上；空输入时回车也会把目录里第一件商品开进单据。

### 二、低危（3 项）

4. **注册邀请码：拿不到可信 IP 时所有人共用一行锁定计数**（`src/lib/registration-invite.ts`）：`inviteLockKey()` 改为返回 `string | null`，对 `''` / `unknown` / `untrusted-peer` 返回 `null`；`checkInviteLockout()` 遇 `null` 直接返回未锁定、不查库，`recordInviteFailure()` 遇 `null` 直接返回、不写计数。根因：`invite-ip:${ip || 'unknown'}` 把这些占位值折成同一个键，而 `untrusted-peer` 正是反代未配置可信来源时所有公网访客的取值——任何人连错 10 次邀请码就能让全部注册访客被锁 15 分钟（与 v1.36 登录侧 `lockoutKeys` 已经修过的同一类问题）。分钟级限流（`enforceAuthRateLimit`）不受影响。
5. **进货单列表「商品明细」抽屉把进货价与金额明文印给无权限账号**（`src/components/modules/PurchasesView.tsx`）：抽屉的「进货价」「金额」两列改为 `{canSeePurchasePrice && it.unitPrice != null ? `¥${fmtMoney(it.unitPrice)}` : '***'}` 与 `{canSeePurchasePrice && it.amount != null ? `¥${fmtMoney(it.amount)}` : '***'}`。根因：列表主表与改单入口都已按 `sensitive.purchasePrice` 脱敏（无权限不进改单），唯独这个抽屉是明细行直出 `¥{fmtMoney(...)}`——仓管点开「商品明细」就能看到每一款的进货价与进货金额。
6. **进货开单页的供应商搜索没有中止句柄，离开编辑页后迟到的响应仍会写回**（`src/components/modules/PurchasesView.tsx`）：新增 `editorSupplierAbortRef`，`loadEditorSuppliers()` 发起前 `abort()` 上一路、`fetch` 接 `signal`、`AbortError` 静默退出、`finally` 只在句柄仍指向本次控制器时置空；`invalidateOrderDetail()`（返回列表 / 切子标签 / 卸载）与 `loadEditorBaseData()` 递增 `editorSupplierSeq.current` 并中止在途搜索。根因：旧写法只有序号没有 abort——请求照样跑完，离开编辑页后迟到的响应虽被序号挡住写回，但网络与解析白做，失败分支还会在已经离开的页面上弹一个「供应商列表加载失败」；`loadEditorBaseData` 把全量供应商列表写回时也没有作废在途的搜索结果，两者谁后到就谁生效。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**235 个 TS 测试文件逐个单进程跑通（累计 1377 项用例通过、0 失败）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 228 项全通过、`mobile` `tsc` 0 错误；反向破坏验证 6/6 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧 1 处旧断言：`mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs` 的「回车直选多规格」不再内联在 `onKeyDown` 里，改成断言抽出来的 `pickFirst()`。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。移动端两处修复（`SalesEditor` 权限闸门、`WebEntry` 搜索竞态）要等下一次打 App 包才生效，Web 与桌面端 4 项随 2.2.06 部署生效。无表结构、环境变量与移动端构建号变化。

## v2.2.05（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.05`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口全仓最后一批 **5 项**审查清单（高危 0 + 中危 3 + 低危 2）。5 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.05-audit-fixes.test.ts` 6 项、`mobile/tests/v2.2.05-mobile-native.test.mjs` 6 项），并做了反向破坏验证（5 项拆成 9 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、中危（3 项）

1. **销售单 Excel 导入：只有 `sales.import` 权限就能批量建销售单、扣库存、挂欠款，还绕开了低于进货价的闸门**（`src/app/api/sales/import/route.ts`）：`ProductImportInfo` 带上 `purchasePrice`（多规格取 `variant.purchasePrice`、单规格取 `product.purchasePrice`，本批新建档的商品按 0），逐行进货价与 Excel 行号按并列数组 `linePurchasePrices` / `lineRowNos` 收集（与 `resolvedItems` 同下标，不加进那个最终整份交给 `salesOrderItem.create` 的对象，否则 Prisma 会报 Unknown argument）；`applyLedger === '1'`（勾选「同步扣库存/欠款」）时，先按单据编号前缀集合核 `sales.create`（其余）/ `sales.return.create`（`XST`）/ `sales.quote.create`（`BJD`），缺权限直接 403；再在事务内对 `SALE` 单在没有 `sensitive.belowPurchase` 时逐行核「折后基础单位成交价 = 单价 × 行折扣% × 整单折扣% ÷ 换算率」（复用 `src/lib/below-purchase-guard.ts` 的 `firstBelowPurchaseLineNo`），违规抛 `BelowPurchasePriceError` 并在外层回 403，文案只带 Excel 行号、不回传进货价。根因：导入路由自始至终只查 `sales.import`——这份权限通常发给做数据迁移的操作员，他们却有了一条绕过开单/改单权限与本版 v2.2.04 新增的低价闸门的批量通道（一份 Excel 就能生成任意金额的销售单并直接动库存、欠款与资金流水）。批次 `catch` 也把这个错误 `throw` 出去而不是记成 `failedBatch`（重传同一份文件结果不会变，不该提示「修复后重传」）；重复单号与空单先跳过，重传历史文件不因为单据类型要求额外权限。纯历史归档（`applyLedger = false`，不扣库存、不加欠款）保持原口径。
2. **Android 连续打印：PDF 打印收尾会把 HTML 打印正在用的离屏 WebView 拆掉**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：把「按实例释放」与「无条件释放」拆开——新增 `releaseAnyPrintWebView()`，只给 `printHtmlInternal` 创建新 WebView 之前与 `handleOnDestroy()` 用；`releasePrintWebView(WebView target)` 改为 `target == null || printWebView != target` 直接返回；`startPrint` 的三处收尾（`manager == null`、`onFinish` 延迟回调、`catch`）只在 `ownedPrintView != null` 时按实例回收。根因：v2.2.04 的按实例校验只挡住了「另一个实例」，`target == null` 仍走「释放当时那份」——`printPdfInternal` 传的就是 `null`，一张 PDF 打完的收尾会把此刻正在打印的 HTML 单据的 WebView `destroy()` 掉。
3. **iOS 打印面板关闭时会摘掉另一张单据正在使用的 WebView 引用**（`mobile/ios/App/App/JHNativePlugin.swift`）：`presentPrint` 增加 `ownedWebView: WKWebView?` 参数（`printPdfInternal` 传 `nil`，`printHtmlInternal` 传自己的 `webView`），`completion` 与 `installOfflineContentRules` 失败回调里只在 `ownedWebView != nil && printWebView === ownedWebView` 时才置空 `printWebView` 与 `printNavigationGuard`；`printHtmlInternal` 覆盖 `self.printWebView` 之前先 `stopLoading()` 上一份。根因：面板关闭 / 规则表失败回调无条件 `printWebView = nil`——PDF 打印一收尾，同一时刻正在排版的 HTML 打印就丢了唯一强引用（面板还开着，WebView 被回收，打印出来是空白或失败）。

### 二、低危（2 项）

4. **平台审计日志的时间列按 UTC 显示**（`src/components/SuperAdminWorkspace.tsx`）：新增 `formatAuditLogTime()`，走 `formatBusinessDateTime()`（UTC+8），解析不了的值回退到原来的 `slice(0, 16).replace('T', ' ')`。根因：旧写法直接切 ISO 字符串，北京时间 00:00–07:59 的操作会显示成前一天的 16:00–23:59，翻日志查「今天早上谁改的」会找错天；与邀请码、导出文件名等其它业务时间口径不一致。
5. **Android 打印时 Activity 已销毁会 NPE，调用方永远等不到回调**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：`printHtmlInternal` 的 `main.post` 块开头与 `startPrint` 开头统一 `Activity activity = getActivity();`，`null || isFinishing()` 时 `resolveError(call, "当前界面不可用，无法打印")` 并返回，后续一律用这个局部变量（`new WebView(activity)`、`activity.getSystemService(Context.PRINT_SERVICE)`）。根因：`main.post` 是排队执行，排队期间 Activity 可能已经进入销毁流程（旋转 / 返回键 / 进程重建），`getActivity()` 为 `null` 时旧代码当场 NPE，`PluginCall` 既不 resolve 也不 reject，前端一直停在「打印中」。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**234 个 TS 测试文件逐个单进程跑通（每批 40 个文件，累计 1369 项用例通过、0 失败）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 221 项全通过、`mobile` `tsc` 0 错误；反向破坏验证 9/9 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧 6 处旧断言：`tests/sales-import-bulk.test.ts`（批次 `catch` 先放行 `BelowPurchasePriceError`）、`tests/targeted-regressions.test.ts`（导入路由的 permissions 导入改为 `{ hasPermission, requirePermission }`）、`mobile/tests/v2.2.03-mobile-native.test.mjs` 与 `mobile/tests/v2.2.04-mobile-native.test.mjs`（`releaseAnyPrintWebView()` 与 `new WebView(activity)`、三处收尾的空值判断）、`mobile/tests/v2.1.94-b2-mobile-native.test.mjs`（失败回调 / completion 的按实例置空）、`mobile/tests/v2.1.97-mobile-native-locks.test.mjs` 与 `mobile/tests/v2.1.98-mobile-native-locks.test.mjs`（`presentPrint(... ownedWebView: nil)`）。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。导入的低于进货价判定仍按**基本单位**比价（比的是导入行所选单位单价 ÷ 换算率后的值），与前端红字预警（按所选单位单价粗比）口径不同，以后端为准；进货价未设置（`purchase_price <= 0`）的行不参与校验，与开单/改单一致；`applyLedger = false` 的历史归档与 `RETURN` / `QUOTE` 单不适用该闸门。Android / iOS 原生打印修复要等下一次打 App 包才生效；其余 2 项随 2.2.05 部署生效。无表结构、环境变量与移动端构建号变化。

## v2.2.04（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.04`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **8 项**全仓审查清单（高危 0 + 中危 5 + 低危 3）。8 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.04-audit-fixes.test.ts` 12 项、`mobile/tests/v2.2.04-mobile-native.test.mjs` 3 项），并做了反向破坏验证（8 项拆成 10 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、中危（5 项）

1. **搜索缓存每次查询都推进 `generation`，下游按代次做的记忆化全部失效（v2.2.03 回归）**（`src/lib/search-cache.ts`，`refreshProducts` / `refreshCustomers` / `refreshSuppliers`）：新增 `incremental` / `changed` 判定，`state.generation += 1` 只在真的写了缓存（进入 `if (needFull)` 或增量分支）时执行，无变更查询保持代次不变；同时把「每 `FULL_RELOAD_MS` 一次的定期全量校正」的 `scheduleBackgroundReload(...)` 调度从前台增量**之前**挪到 `maxUpdatedAt` / `count` / `generation` 提交**之后**。根因：v2.2.03 把 `generation += 1` 放在三处刷新函数的末尾无条件执行——没有任何数据变化时每查一次也把代次往前推，按代次记忆化的结果（客户排行缓存等）每次轮询都失效、等于全量重算；而后台校正又在前台提交之前启动，快照回来时被自己这一步推进的代次判为过期整份丢弃，定期校正长期空转。
2. **低于进货价开单权限（`sensitive.belowPurchase`）只在界面上勾选、接口层完全不校验**（`src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`，新增 `src/lib/below-purchase-guard.ts`）：`POST /api/sales` 与 `PUT /api/sales/[id]` 在明细解析完成后，对 `SALE` 单逐行核算**折后基础单位成交价** `unitPrice × 行折扣% × 单据折扣% ÷ 单位换算率`，商品或规格档案 `purchase_price > 0` 且该值 `< purchasePrice - 1e-4` 时，无 `sensitive.belowPurchase` 权限直接返回 `403`，文案只带行号（「第 N 行折后单价低于进货价，您没有低于进货价开单权限」），不回传进货价数值（进货价属 `sensitive.purchasePrice`）。换算是必须的：按箱开单（rate=12）时按基本单位比价，否则会被误判 12 倍。`RETURN` 退货单与 `QUOTE` 报价单不涉及销售毛利、不改库存与欠款，沿用原口径豁免。根因：权限键早在 `src/lib/permissions.ts` 定义、角色页可勾选，但接口从未读过它，只有前端 `SalesOrderEditor` 按 `warnBelowPurchasePrice` 显示红字——直接调接口或改前端即可用任意低价开单、改单。
3. **资金流水页把「方向」筛选带给其他收支两栏**（`src/components/modules/FinanceView.tsx`，`loadFlows`）：`direction` 只在 `section === 'flows'` 时附加（`if (section === 'flows' && submittedFlowFilters.direction) sp.set('direction', ...)`）。旧写法无条件附加，从「资金流水」带着方向切到「其他收入 / 其他支出」时，两栏的合计收入 / 支出被方向再筛一遍，凭空少掉一半流水。
4. **切栏后仍显示上一栏的流水与合计**（`src/components/modules/FinanceView.tsx`，`loadFlows` 与顶部子导航）：发起 `/api/finance` 流水请求前，以及切换 `section` 时，同步 `setFlows([]); setFlowTotal(0); setFlowTotalPages(1); setFlowSummary({ totalIn: 0, totalOut: 0, netAmount: 0 })`。旧写法只在新响应回来时才覆盖，切到「其他支出」后、新结果回来之前（或请求失败时）把「资金流水」的列表与合计原样挂在错的一栏下。
5. **平台运行与备份设置在读取失败时仍可保存，会把内置默认值覆盖到生产配置**（`src/components/superadmin/PlatformBackupSettings.tsx`）：新增 `loaded` 状态（初始 `false`，仅 `load()` 成功写入 `data.settings` 后置 `true`，`catch` 分支不动），`save()` 入口与保存按钮同时校验 `!loaded`，未读取时在表单顶部展示提示与「重新读取」按钮。旧写法读取失败后 `loading` 变 `false`、只显示一条错误，表单照样渲染 `DEFAULT_SETTINGS`（白名单 `192.168.0.0/16,…`、PDF 并发 / 队列、清理间隔等），超管顺手点保存就把默认值写进生产。

### 二、低危（3 项）

6. **对账明细把「打印」「分享账单」按钮带到欠款单据页签**（`src/components/modules/ReconciliationView.tsx`）：两个按钮收进 `detailTab === 'ledger'` 条件（`printSheetRef` 只在流水对账分支渲染），切到「欠款单据」时同时 `setShareOpen(false)` 关掉仍挂着的分享弹窗。旧写法切页签后按钮仍在，点下去拿到的是空的打印节点。
7. **纸型打印分配读取失败仍可保存，会把已有分配洗空**（`src/components/print/PaperPrinterSettings.tsx`）：新增 `loaded` 状态（仅 `refresh()` 成功取回打印机列表与分配后置 `true`），`save()` 入口与保存按钮同时校验 `!loaded`。旧写法读取失败时 `mappings` 还是 `EMPTY_MAPPINGS`（四项全空）且保存可用，保存一次就把本机四类纸张的打印机分配全部清成「不指定」，打印时静默落到 Windows 默认打印机。
8. **Android 连续打印时前一张的 `onFinish` 会拆掉后一张正在打印的离屏 WebView**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：`releasePrintWebView(WebView target)` 改为按实例校验（`target != null && printWebView != target` 直接返回），`startPrint(...)` 增加 `WebView ownedPrintView` 参数（`printHtmlInternal` 的 `onPageFinished` 传当前 `view`，`printPdfInternal` 传 `null`），`manager == null` / `onFinish` / `catch` 三处都按实例回收；新增 `handleOnDestroy()` 覆盖，在主线程 `releasePrintWebView(null)` 收尾并 `super.handleOnDestroy()`。旧写法 v2.2.03 的 `releasePrintWebView()` 不区分实例：A、B 两次 `printHtml` 连续发起时，A 的 `onFinish` 会把 B 正在打印的 WebView `destroy()` 掉（B 打印到一半白屏 / 报错），插件销毁时也无人回收。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**233 个 TS 测试文件逐个单进程跑通（每批 40 个文件）**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 215 项全通过、`mobile` `tsc` 0 错误、`mobile` UI 构建正常；反向破坏验证 10/10 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧 2 处旧断言：`tests/v2.2.03-audit-fixes.test.ts`（第 3 项由「每次都递增」改为「只在 `changed` 时递增，水位 / 行数在其后提交」）、`mobile/tests/v2.2.03-mobile-native.test.mjs`（第 9 项改为按实例回收的 `releasePrintWebView(WebView)` 签名与调用点）。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。低于进货价的判断按**基本单位**比价，与前端「低于进货价」红字预警（按所选单位单价粗比）口径不同，以后端为准；进货价未设置（`purchase_price <= 0`）的行不参与校验，与前端一致。Android 原生打印修复要等下一次打 App 包才生效；其余 7 项随 2.2.04 部署生效。无表结构、环境变量与移动端构建号变化。

## v2.2.03（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.03`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **9 项**全仓审查清单（高危 1 + 中危 4 + 低危 4）。9 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.03-audit-fixes.test.ts` 6 项、`mobile/tests/v2.2.03-mobile-native.test.mjs` 5 项），并做了反向破坏验证（9 项拆成 11 个破坏点，逐一改回旧写法后对应用例全部转红、恢复即全绿）。

### 一、高危（1 项）

1. **移动端图片桥接把桥接自己写入的占位图 / blobUrl 当成外部地址清掉来源标记（v2.2.02 回归）**（`mobile/www/erp-mobile-bridge.js`）：新增 `internalImageSrc = new WeakMap()` 记录 `setImageSrcNative` 写入的 src（透明占位图与 `blobUrl`），`processImage` 入口若 `internalImageSrc.get(image) === raw` 直接 `return false` 跳过清理；仅在外部业务代码真正改写为非 `/api/uploads/*` 地址或 URL 解析失败时才同时执行 `delete image.dataset.jhMobileImageSource` 与 `internalImageSrc.delete(image)`。根因：`setImageSrcNative` 写占位图 / blob URL 会触发 `src` 属性的 MutationObserver 再进 `processImage`，v2.2.02 的清理把来源标记删掉，blob 加载完成时 `dataset.jhMobileImageSource === key` 不成立，图片永远停在透明占位图上。

### 二、中危（4 项）

2. **移动端单据分享换模板后旧任务的 loading 预览残留**（`mobile/app/src/components/DocumentActions.tsx`）：抽出 `clearStaleLoading(key)`——模板已切换丢弃结果时（等帧后、渲染 / PDF 阶段写回时、外层 catch）同步 `delete jobs.current[key]` 并从 `previews` 移除仍处于 `status === 'loading'` 的对应 `key`。旧写法只在等帧处摘 jobs，渲染 / PDF 阶段被 `write()` 静默丢弃时 previews 留下 loading 条目，切回该模板不再触发生成、永远卡在「正在生成」。
3. **搜索缓存后台全量校正无代次守卫、可重复启动**（`src/lib/search-cache.ts`）：参照 `OrderIndexStore.scheduleBackgroundReload()`，`CacheState<T>` 增加 `generation` 与 `backgroundReload`；三处前台提交与 `invalidateSearchCache` 均递增 `generation`；后台重载启动前检查 `!state.backgroundReload` 并捕获 `generation` 与 `startWatermark`，`.then()` 仅在 `generation === state.generation && caches.get(schema) === state` 时更新 `rows`、`count`、`maxUpdatedAt` 并递增 `generation`，`.finally()` 置空 `backgroundReload`。旧写法后台快照无守卫，加载期间的前台增量 / 重载或 invalidate 会被旧快照覆盖，且每次查询都可能叠加一份全表解密。
4. **库存页切标签 / 返回流水时残留上一标签的数据**（`src/components/modules/InventoryView.tsx`）：切标签（`logs` / `alerts`，仅真正切换时）、从盘点单返回「库存流水」及 `loadData` 发起 `/api/inventory` 请求前同步 `setItems([]); setTotal(0); setTotalPages(1);`。旧写法切到预警页时仍按流水列渲染上一页的流水行（字段对不上），加载期间也保留旧总数 / 分页。
5. **快速查价切客户 / 关闭时残留上一客户的结果**（`src/components/QuickPriceModal.tsx`）：客户下拉 `onChange` 递增 `searchSeq.current`、中止 `searchAbortRef.current` 并清空 `items`、`error`、`hasQueried`（置 `setLoading(false)`）；`if (!open)` 清理 effect 同步清空 `items`、`error`、`hasQueried`。旧写法切客户不作废在途查询，慢响应回来会把上一个客户的价格显示在新客户名下。

### 三、低危（4 项）

6. **对账页切 kind 不清往来方下拉、档案请求无中止**（`src/components/modules/ReconciliationView.tsx`）：`kind` 变化 effect 同步 `setAllParties([])`；档案下拉的 effect 改用 `AbortController` + `cancelled` 标志，cleanup 中 `cancelled = true; controller.abort();`。旧写法切到供应商时先显示上一类客户名单，且在途响应无守卫会覆盖新下拉。
7. **iOS 生物识别直登校验失败不清失效凭据**（`mobile/ios/App/App/JHNativePlugin.swift`，`getBiometricLoginCredential`）：校验失败进入 `else` 分支时，清理条件扩展为 `status == errSecSuccess || status == errSecItemNotFound || status == errSecDecode` 才调用 `clearBiometricLoginCredential()`（`errSecSuccess` 但字段缺失 / 服务器地址不一致 / 反序列化失败说明存的是损坏或失效凭据）。旧写法只清 notFound / decode，失效凭据永远留在 Keychain 里每次重试。
8. **iOS `shareFileInternal` 不回收过期 ZIP 分享目录**（`mobile/ios/App/App/JHNativePlugin.swift`）：在 `zipTransferQueue.async` 块开头（`guard let self` 之后、解码前）调用 `self.cleanupExpiredZipShareTransfers()`。旧写法只在 `beginShareZipTransferInternal` 清理，普通文件分享永远不会回收过期临时目录。
9. **Android 离屏打印 WebView 只置空不销毁**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：新增主线程辅助方法 `releasePrintWebView()`（`stopLoading()`、`destroy()` 并置 `null`），在创建新 `printWebView` 前、`onFinish()` 回调中以及 `startPrint` 的 `manager == null` / `catch` 错误分支统一调用。旧写法直接覆写引用或置 null，WebView 持续泄漏，多次打印后内存上涨。

### 四、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**232 个 TS 测试文件逐个单进程跑通（每批 40 个文件），累计 1351 项用例通过、0 失败**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 212 项全通过（新增 5 项）、`mobile` `tsc` 0 错误；反向破坏验证 11/11 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧 2 处旧断言：`mobile/tests/v2.2.02-mobile-native.test.mjs`（`write()` 改为模板不一致走 `clearStaleLoading()`、代次不一致仍直接丢弃；`processImage` 解析失败分支同时清 `internalImageSrc`）、`mobile/tests/v2.1.95-mobile-locks-race.test.mjs`（`DocumentActions` 的预览写入现在分布在 `write()` 与 `clearStaleLoading()` 两处）。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。`search-cache.ts` 后台校正的 `count` 按快照行数 `entries.length` 提交、水位回退到加载开始前，下一次查询用指纹增量补齐加载期间的修改；无表结构、环境变量与移动端构建号变化。移动端与原生 4 项（第 1、2、7–9 项）要等下一次打 App 包才生效；Web 侧修复（第 4–6 项）与第 3 项服务端修复随 2.2.03 部署生效。iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）。

## v2.2.02（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.02`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **9 项**全仓审查清单（高危 0 + 中危 6 + 低危 3）。9 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.02-index-and-list-reset.test.ts` 6 项、`mobile/tests/v2.2.02-mobile-native.test.mjs` 8 项），并做了反向破坏验证（9/9 处改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、中危（6 项）

1. **订单搜索索引的增量判定漏了三种「增量读不到」的情形**（`src/lib/order-search-cache.ts`，`OrderIndexStore.refresh()`）：`needFull` 补齐与 `src/lib/search-cache.ts` 的 `needFullReload()` 一致的判定——① 索引为空（`count === 0`）但库里已有单据；② 指纹的最大 `updated_at` **比水位更旧**（全量备份导入、初始化回填把旧时间戳写回库），行数还可能不降反升；③ 行数变多但最大 `updated_at` 没有前进（补录旧日期的单据）。这三种情形下增量路径一条都读不到：`loadSince` 只在 `maxUpdatedAt > 0` 且 `fp.maxUpdatedAt` **严格大于**水位时才发，`gte` 也读不全「不新于水位」的新行。结果就是索引长期停在旧内容（空索引时甚至一单都搜不到），直到下一次全量校正。现在三种情形一律全量重载；正常新增（`updated_at` 前进）仍走增量，不回到全表解密。
2. **超管「主账号用户」弹窗残留上一个主账号的成员列表**（`src/components/SuperAdminWorkspace.tsx`）：`openTenantUsers` 开头与 `closeTenantUsersModal` 都补 `setTenantUsers([])`。旧代码只在请求成功后 `setTenantUsers`，切换主账号（或新主账号的请求失败）时弹窗里先显示上一个主账号的用户名/角色/2FA 状态，看起来像这些账号属于当前主账号——误点「强制改密 / 解锁 / 停用」就作用到别家账号上。
3. **收付款「待核销单据」弹窗残留上一个往来方的欠款单**（`src/components/modules/FinanceOrderManager.tsx`）：`openUnpaidPicker` 与 `closeUnpaidPicker` 同步 `setUnpaidDocs([])`。旧代码在请求返回前弹窗里还挂着上一次打开的客户/供应商的单据，切换往来方后一眼看过去像「这个客户欠这几单」，勾选确认就把核销金额挂到了别人的单上。
4. **移动端单据分享：等渲染期间换模板，旧模板的画面被写进新模板的预览**（`mobile/app/src/components/DocumentActions.tsx`）：新增 `activeTemplateIdRef` 在渲染期记下当前 `template?.id`（离屏 `PrintRenderer` 用的就是它），`generate` 里 `write()` 除了比对 `contextGen` 还比对模板 id，并在 `await waitForRender()` 之后、读 `shareRef.current` 之前再校验一次；不一致就 `delete jobs.current[key]` 后中止。旧代码只按「调用时的模板」分 key，两帧里一换模板，`shareRef.current` 里已经是另一套版式，结果按旧模板的 key 写回——图片页签显示的不是当前模板，分享出去的版式也是错的；而如果只丢弃不摘 key，切回该模板时命中的是一个早已放弃的 Promise，预览永远等不到写入。
5. **移动端分页列表换筛选条件时残留上一组的总数与分页信息**（`mobile/app/src/components/ui.tsx`，`usePagedList`）：`fetchPage` 在 `reset === true` 时同步 `setItems([])` / `setTotal(0)` / `setPage(0)` / `setTotalPages(1)` / `setExtra(null)`，依赖变更的 `useEffect` 不再单独清 `items`。旧代码只清 `items`，新请求在飞时标题仍显示上一次命中的总数与合计，且 `hasMore = page < totalPages` 仍为真——滚动到底会拿旧的 `page + 1` 去请求，把上一组条件的第二页拼到新列表后面。
6. **移动端收付款编辑页把待核销单据的加载失败吞成「没有未结清的单据」**（`mobile/app/src/pages/Finance.tsx`）：新增 `unpaidError`，请求抽成 `loadUnpaid`（保留序号守卫）并在 `catch` 里记错误，卡片内渲染 `<ErrorBox error={unpaidError} onRetry={loadUnpaid} />`，有错误时不再显示「没有未结清的单据」。旧代码 `catch(() => setOrders([]))`——断网或 403 时员工会以为这个客户真的没欠款，不勾单直接冲总欠款，按单核销被静默绕过。

### 二、低危（3 项）

7. **移动端图片桥接：非 uploads 地址不清来源标记**（`mobile/www/erp-mobile-bridge.js`，`processImage`）：`new URL()` 抛错的分支与「非同源 / 非 `/api/uploads`」分支在 `return false` 前都执行 `delete image.dataset.jhMobileImageSource`。旧写法直接 `return false`，标记还停在上一张 uploads 图的 URL 上，同一张图后来又设回同一个 `src` 时命中 `jhMobileImageSource === target.href` 直接 `return true`，图片再也不重新拉取。
8. **移动端对账页缺 `finance.view` 门控**（`mobile/app/src/pages/Finance.tsx`）：`ReconciliationPage` 的 `tabOptions` 改为 `can('finance.view') && can('sensitive.customerDebt' / 'sensitive.supplierDebt')`（两个权限同时成立才出 Tab）；`ReconciliationDetailPage` 新增 `allowed = finance.view && 对应敏感权限`，缺任一直接显示「权限不足」、`load` 在 `try` 之前 `if (!allowed) return;` 不发请求，导出入口同样按 `allowed` 收敛。旧代码只看敏感权限，只有 `sensitive.*` 而没有 `finance.view` 的员工进来能看到 Tab，点进去每个都是 403。
9. **移动端把局部查询失败折叠成空列表**（`mobile/app/src/pages/Parties.tsx`、`mobile/app/src/pages/Products.tsx`、`mobile/app/src/components/WebEntry.tsx`）：客户详情「最近单据」补 `ordersError`、商品详情「库存流水」补 `logsError`，都在对应卡片里渲染 `ErrorBox` + 重试，有错误时不再说「暂无单据 / 暂无库存流水」；`ProductDetailPage` 的 `load` 同时补 `loadSeq` 序号守卫（详情与流水两路响应回来都先比对序号，换商品/重试时旧响应不再覆盖新状态）；网页同款开单的客户/供应商下拉与商品联想各补 `error` / `suggestError` 状态，就地给「重试」，错误时不再显示「没有匹配客户 / 没有匹配的商品」。旧代码一律 `catch { setX([]) }`——断网或 403 时员工以为客户没建档、商品没录入或确实没有变动记录，进而新建重名客户/商品或误判库存。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**231 个 TS 测试文件逐个单进程跑通（每批 40 个文件），累计 1345 项用例通过、0 失败**；Node `.mjs` 179 项 = 178 通过 + 1 跳过；`mobile` 单测 207 项全通过、`mobile` `tsc` 0 错误；反向破坏验证 9/9 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 按新行为收紧了 5 处被替换掉的旧断言：`tests/order-search-cache.test.ts` 的「只改明细」夹具（原来把父表 `updated_at` 改小到 1500，与注释「父表 updated_at 不变」相反，新判定下会正确走全量重载）、`tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts` 的移动端对账导出按钮（新增 `allowed` 门控）、`mobile/tests/v2.1.14-features.test.mjs`（流水请求前先 `setLogs(null)`）、`mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs`（待核销单据改 await + 序号；对账单 `if (!allowed) return;`）、`mobile/tests/v2.1.95-mobile-locks-race.test.mjs`（销售单失败兜底改判代次后记 `ordersError`；`write()` 里多比对一个模板 id）。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。第 1 项新增的「水位回退即全量重载」与商品/客户索引同口径：备份导入后第一次查询要多读一次全表（上限 500,000 单 / 1,200,000 明细），换来的是不会长期停在旧内容；数据库角色 schema、环境变量与移动端构建号均未变。

## v2.2.01（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.01`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口全仓最后 **3 项** Web 前端异步请求生命周期清理与错误态隔离（高危 0 + 中危 2 + 低危 1）。3 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.01-async-lifecycle.test.ts` 13 项），并做了反向破坏验证（3/3 处改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、中危（2 项）

1. **采购退货：新建表单错误态与列表错误态混用，且新建来源数据加载没有中止与序号**（`src/components/modules/PurchaseReturnManager.tsx`）：`error` 拆为 `error`（列表）与 `createError`（新建表单），列表页只看 `error`、新建表单只看 `createError`（旧代码共用一份 state：来源数据加载失败后切回列表会看到一句与列表无关的错误，列表的加载失败也会顶在新建表单顶部）。`startCreate()` 增加 `createAbortRef` / `createSeqRef`：进入表单先中止上一轮、取序号并把 signal 透传给 `/api/suppliers` 与 `/api/purchases/returns?sourceOrders=1` 两个请求，写状态前比对序号，`AbortError` 静默退出。新增 `closeCreate()`：「返回列表」按钮、创建成功后的退出都走它——先递增 `createSeqRef` / `supplierSequenceRef`，再中止 `createAbortRef` / `supplierRequestRef` 并置空，最后清 `createError` 与 `setCreating(false)`（旧代码只 `setCreating(false)`，在途响应回来仍会写供应商/账户/错误态，下次进来看到上一轮残留的错误与半份数据）。
2. **多视图卸载 / 切栏未作废在途请求**（一律「先递增序号 → 再 `abort()` → 再置空句柄」）：
   - `CustomersView.tsx`：卸载 cleanup 补主列表 `listSeq` / `listAbortRef`（此前只作废收款弹窗、客户详情、对账单三路）。
   - `ProductsView.tsx`：`productListSeq` / `productListAbortRef` 补卸载 cleanup（此前一个都没有）。
   - `PurchasesView.tsx`：卸载 cleanup 补 `orderListAbortRef`、`supplierListAbortRef`、`editorSupplierSeq`、`searchAbortRef` / `searchTimerRef`（顺手清掉待发的 150ms 联想定时器）；新增 `switchSubTab()`，三个子标签按钮与「管理供应商」入口统一走它，切子标签时作废前一个子页的在途列表请求与单据详情。
   - `AnalyticsView.tsx`：补 `loadAbortRef` 中止句柄与卸载 cleanup，`AbortError` 与过期响应一并静默丢弃（`fetchJson` 会把 AbortError 收成 `ok:false`，因此先判 `controller.signal.aborted` 再提示错误）。
   - `FinanceView.tsx`：`loadAccounts`（此前既无中止也无序号）、`loadTransfers`、`loadFlows` 三路都补 `AbortController` + 序号守卫；卸载 cleanup 作废三路，切栏 cleanup 作废转账与流水两路。账户列表故意不参与切栏作废：它是全局数据、切栏后仍有效，而挂载时只加载一次，若在途时被 abort，结果被序号丢弃后不会重拉，新增收款/付款的账户下拉框会永久空着。
   - `AuditLogsView.tsx`：`loadSeq` / `loadAbortRef` 补卸载 cleanup。
   - `SalesOrderListView.tsx`：主列表 `listSeq` / `listAbortRef` 补卸载 cleanup。

### 二、低危（1 项）

3. **采购退货两处卸载 cleanup 未递增序号、未置空句柄**（`src/components/modules/PurchaseReturnManager.tsx`）：列表（并入新建表单）与供应商两处 `useEffect(..., [])` 改为先递增 `listSequenceRef` / `createSeqRef` / `supplierSequenceRef`，再 `?.controller.abort()`（供应商为 `?.abort()`）并把句柄置为 `null`。旧代码只 abort：abort 后迟到的 `catch` / `finally` 仍按「序号未变」写回已卸载的组件。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**229 个 TS 测试文件逐个单进程跑通（每批 20 个文件），累计 1339 项用例通过、0 失败**；Node `.mjs` 单测、`mobile` 单测与 `tsc` 全通过；反向破坏验证 3/3 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 取舍：真实 PostgreSQL 多进程并发压测、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）；本批全是前端请求生命周期与错误态，未触及服务端与数据库，`schema`、环境变量与移动端构建号均未变。

## v2.2.00（2026-12-16）
- 服务端与 Windows 客户端升至 `2.2.00`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **10 项**全仓审查清单（高危 1 + 中危 6 + 低危 3）。10 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.2.00-audit-fixes.test.ts` 11 项、`mobile/tests/v2.2.00-mobile-native-locks.test.mjs` 1 项），并做了反向破坏验证（10/10 处改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、高危（1 项）

1. **对账页 `selectedPartyId` 分支写反（v2.1.99 回归）**（`src/components/modules/ReconciliationView.tsx`）：监听 `selectedPartyId` 与 `loadSummary` 的 effect 改回仅在 `!selectedPartyId`（对账汇总页）时清理明细状态并 `void loadSummary()`，选中往来方时直接 `return`、由明细 effect 加载明细。v2.1.99 改成了 `if (selectedPartyId) { loadSummary(); return; }`——选中客户/供应商时反而去查汇总，返回汇总页时不再加载汇总，列表停在旧数据/空白，在途明细也不再作废。

### 二、中危（6 项）

2. **金额大写因浮点截断少 1 分 / 出现「负零元整」**（`src/lib/types.ts`）：`toChineseMoney(n)` 先 `if (!Number.isFinite(n)) return '零元整';` 兜底，再统一 `const cents = Math.round(Math.abs(n) * 100);`，`cents === 0` 直接返回 `'零元整'`（`-0.001` 不再输出「负零元整」），并用整数运算拆分 `jiao = Math.floor(cents / 10) % 10`、`fen = cents % 10`、`yuan = Math.floor(cents / 100)`。旧写法 `Math.floor(num * 10 * Math.pow(10, i)) % 10` 受 IEEE-754 误差影响，`19.99` 会输出成 `壹拾玖元玖角捌分`（19.98，少 1 分），修复后为 `壹拾玖元玖角玖分`。
3. **对账页卸载清理未作废序号**（`src/components/modules/ReconciliationView.tsx`）：卸载 cleanup 先递增 `summarySequenceRef.current` 与 `detailSequenceRef.current`，再中止并置空 `summaryRequestRef`、`detailRequestRef` 的 `AbortController`。
4. **库存页卸载清理未作废序号、未置空句柄**（`src/components/modules/InventoryView.tsx`）：卸载 cleanup 改为 `listSequenceRef.current += 1; listRequestRef.current?.controller.abort(); listRequestRef.current = null;`。
5. **进货开单/改单基础数据加载不接中止与序号**（`src/components/modules/PurchasesView.tsx`）：`loadEditorBaseData` 增加 `signal: AbortSignal` 与 `seq: number` 参数并透传给两个 `fetch`；写入 state 前增加 `if (seq !== orderDetailSeq.current) return;`，`AbortError` 时静默退出；开单、改单与新建供应商后重拉基础数据 3 处调用同步传入当前 controller 的 signal 与序号（已离开编辑页则不再写回）。
6. **快速查价卸载时未注册 cleanup**（`src/components/QuickPriceModal.tsx`）：把监听 `!open` 的关闭复位与卸载 cleanup 拆为两个独立 `useEffect`；卸载 `useEffect(..., [])` 始终注册 cleanup，递增 `searchSeq.current`、中止并置空 `searchAbortRef.current`、复位 `setLoading(false)`。旧写法把 cleanup 写在 `if (open) return;` 之后，弹窗打开期间卸载时不会注册。
7. **打印与 PDF/图片导出处理器可重入（3 处同源）**：`PrintOrderModal.tsx`（`handlePrint` / `handleCopyImage` / `handleExportImage` / `handleExportPdf`）、`FinanceOrderPrintModal.tsx`（`handlePrint` / `handleExportPdf` / `handleCopyImage` / `handleSaveImage`）、`ReconciliationView.tsx`（`handlePrintStatement` / `handleCopyShareImage` / `handleSaveShareImage` / `handleExportPdf`）分别增加 `actionBusyRef = useRef(false)`，各处理器入口同步判锁并上锁、`finally` 中复位（原有 busy state 是异步的，同一 tick 连点会并发跑两遍导出）。

### 三、低危（3 项）

8. **客户对账单「高清图片发微信」无防重入、失败无提示**（`src/components/modules/CustomersView.tsx`）：抽离为独立 `handleShareStatementImage`，新增 `statementShareBusyRef` 同步闩 + `try/catch/finally`，失败时经 `appAlert` 提示错误。
9. **销售单导出记录关闭弹窗后不中止在途请求**（`src/components/modules/SalesOrderListView.tsx`）：新增 `exportHistoryAbortRef` 与 `closeExportHistory()`（递增 `exportHistorySeq.current`、中止请求并置空句柄、复位 `exportHistoryLoading` 并关闭弹窗），`openExportHistory` 的 fetch 带 `signal` 且 `AbortError` 静默退出，关闭按钮与组件卸载 cleanup 统一调用 `closeExportHistory`。
10. **移动端扫码按钮可重入**（`mobile/app/src/components/ui.tsx`）：`ScanButton` 增加 `busyRef = useRef(false)`，`onClick` 入口同步判锁并置为 `true`，`finally` 中复位为 `false`（不再用异步 `busy` state 判定）。

### 四、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**229 个 TS 测试文件逐个单进程跑通（每批 20 个文件），累计 1326 项用例通过、0 失败**；Node `.mjs` 单测 179 项 = 178 通过 + 1 跳过、0 失败；mobile 单测 199 项全通过；mobile `tsc` 0 错误；反向破坏验证 10/10 处改回旧写法后对应用例逐一转红、恢复即全绿。
- 同时按新行为收紧了被替换掉的旧断言：`tests/v2.1.99-audit-fixes.test.ts` 的 QuickPriceModal 卸载 cleanup 与 ReconciliationView `selectedPartyId` 分支（v2.1.99 写反的断言改为要求正确分支）、`tests/v2.1.97-backend-web-locks.test.ts` 的 `loadEditorBaseData` 调用参数、`tests/purchase-inventory-precision.test.ts` 与 `tests/v2.1.91-print-debt-batch-accounts-views.test.ts` 中两处 `fetch` 字面量（补 `{ signal }`），只改被修复行为替换掉的那几行匹配，不放宽其它约束。
- 版本号按要求采用 `2.2.00`：仓库内 `tests/unified-version.test.ts` 只校验 `/^\d+\.\d+\.\d+$/`，`parseAppVersion` 按 `\d{1,4}` 分段转数字，`2.2.00` 可通过；未发现仓库内严格 semver 校验阻止 `2.2.00`。
- 取舍：真库集成（`TEST_DATABASE_URL` 未设置时自动跳过）、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）；移动端修复要等下一次打 App 包才生效。

## v2.1.99（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.99`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **12 项**全仓审查清单（高危 0 + 中危 5 + 低危 7）。12 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.1.99-audit-fixes.test.ts` 11 项、`mobile/tests/v2.1.99-mobile-native-locks.test.mjs` 3 项），并做了反向破坏验证（12/12 处改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、中危（5 项）

1. **桌面客户端服务器地址可被服务器页面改写**（`desktop/main.js`）：新增 `assertSetupPage(event)`，要求 `event.senderFrame === event.sender.mainFrame` 且 `isSetupFileUrl(event.senderFrame.url, setupFilePath)`；`save-server-url` 由 `assertTrusted(event)` 改为 `assertSetupPage(event)`。旧代码只判 `assertTrusted`，而它把当前服务器页面也算可信——服务器页面被注入/被劫持时能自己把 `serverUrl` 改到任意主机，客户端下次启动就加载那个源。菜单「切换服务器地址」打开的仍是本机 `setup.html`，是唯一合法调用方。
2. **多规格父商品成本把负库存规格也加权**（`src/app/api/purchases/route.ts`、`src/app/api/purchases/[id]/route.ts`、`src/lib/product-cost.ts`）：4 处父商品 `costPrice` 计算（进货开单 1 处、进货改单回滚与重新入库、作废回滚各 1 处）统一改走 `product-cost` 里抽出的 `weightedVariantCost(variants, fallback, decimals)`——只对 `stockQty > 0` 的规格加权，全部无正库存时回退到调用方给定值（`unitBasePrice` / `posting.weightedCost` / `0`）。对外仍是 2 位的 `calculateWeightedVariantCost` 与新增 4 位的 `calculateWeightedVariantCost4`，`VariantCostInput` 放宽到可直接接收 Prisma `Decimal`。负库存规格进入分母会把父商品成本算成负数或暴涨（`totalValue / totalStock` 分母趋近 0）。
3. **SMTP 主机名方括号语义不一致**（`src/lib/notifications.ts`、`src/lib/notification-mail.ts`）：`validateMailHost` 改为先 `isIP(host)`，带 `[...]` 时严格要求 `isIP(host) === 6`，非 IP 域名再禁冒号；`normalizeSmtpHost` 同步补 `if (hasOpen && isIP(stripped) !== 6) throw new SmtpConfigError('SMTP 主机地址的方括号仅用于 IPv6 字面量')`。旧代码 `/[\s/:?#@]/` 在 `isIP` 之前就把带冒号的 IPv6 一律拒掉（合法 `[2001:4860:4860::8888]` 永远存不进去），而 `[1.2.3.4]`、`[smtp.example.com]` 剥括号后又和裸 IPv4/域名无法区分——校验的与连接用的不是同一个语义。
4. **客户对账单请求关闭后不中止**（`src/components/modules/CustomersView.tsx`）：新增 `stmtAbortRef` 与 `closeStatement()`（递增 `stmtSeq`、abort 并清空 `stmtAbortRef`、清 `statementCustomer` 与 `stmtData`），`loadStatement` 带 `signal`，右上角 × 改走 `closeStatement`，卸载 cleanup 同步作废。旧代码只有序号没有 abort，关窗后在途请求照样跑完占连接，失败时还会把已关闭的弹窗重新打开。
5. **Windows 打印设置写操作可重入、打印模式回写乱序**（`src/components/print/PaperPrinterSettings.tsx`）：`save` 与 `testNativePrint` 补 `saveBusyRef` / `nativeTestBusyRef` 同步闩并在 `finally` 释放（双击保存会写两遍分配、原生测试页会打两张）；`savePrintOptions` 补 `printOptionsSeqRef` 丢弃过期响应，并在失败且仍为最新序号时回滚到保存前的 `printOptions`（旧代码慢的旧保存先回会把新选的选项盖回去）。

### 二、低危（7 项）

6. **收付款单据待核销弹窗关闭后不中止**（`src/components/modules/FinanceOrderManager.tsx`）：新增 `closeUnpaidPicker()`（递增 `unpaidSeq`、abort 并清空 `unpaidAbortRef`、复位 `pickerLoading` 与 `pickerOpen`），右上角 ×、取消与「已选择」确认后都走它；卸载 cleanup 一并作废并中止 `detailAbortRef` / `listAbortRef` / `unpaidAbortRef` / `partiesAbortRef` 四路在途请求。
7. **快速查价关闭后 `loading` 卡住**（`src/components/QuickPriceModal.tsx`）：新增 `useEffect`，在 `!open` 与 cleanup 时递增 `searchSeq`、abort `searchAbortRef` 并 `setLoading(false)`。
8. **主账号用户弹窗关闭后不中止**（`src/components/SuperAdminWorkspace.tsx`）：新增 `closeTenantUsersModal()`（递增 `tenantUsersSeq`、abort `tenantUsersAbortRef`、复位 `loadingUsers`、关闭弹窗并清 `resetTarget`），右上角 × 改走它；卸载 `useEffect` 中止在途请求。
9. **对账明细返回汇总后残留与 loading 卡住**（`src/components/modules/ReconciliationView.tsx`）：监听 `selectedPartyId` 与 `kind` 的逻辑在 `!selectedPartyId` 时递增 `detailSequenceRef`、abort `detailRequestRef.controller`、清 `detail` 并 `setDetailLoading(false)`；`loadDetail('')` 也走同一收口而不是裸 `return`。
10. **销售单导出记录把失败显示成空列表**（`src/components/modules/SalesOrderListView.tsx`）：`openExportHistory` 改 `res.json().catch(() => ({}))` + `res.ok` 校验 + 请求序号守卫，新增 `exportHistoryLoading` / `exportHistoryError`，弹窗内显示「加载中…」与失败原因并经 `appAlert` 提示（403/500 不再显示成「暂无导出记录」）。
11. **移动端生物识别设置可重入**（`mobile/app/src/pages/Mine.tsx`）：`BiometricSettings` 与 `BiometricLoginSettings` 各补 `busyRef` 同步闩，`toggle` / `setGrace` / `enable` / `disable` 统一加锁并在 `finally` 复位，宽限时间按钮补 `disabled={busy}`（同 tick 连点会弹两次系统验证、写两次设置）。
12. **移动端对账单导出可重入**（`mobile/app/src/pages/Finance.tsx`）：新增 `exportingRef` 与 `exporting` 状态，`exportExcel()` 同步加锁、`finally` 释放，右上角「导出」按钮 `disabled={exporting}` 并显示「导出中…」。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**228 个 TS 测试文件逐个单进程跑通，累计 1315 项用例通过、0 失败**（`scripts-local/run-ts-tests.sh`；单批次超过约 40 个文件时本机 `RLIMIT_DATA` 2GB 会让内核杀掉 esbuild 服务、出现大面积 `pass 0` 假失败，本次按每批 20 个文件跑）；Node `.mjs` 单测 179 项 = 178 通过 + 1 跳过、0 失败；mobile 单测 198 项全通过；mobile `app/tsconfig` 的 `tsc` 0 错误；反向破坏验证 12/12 处转红。
- 同时按新行为收紧了被替换掉的旧断言（`tests/v2.1.93-batch3-backend-high-risk.test.ts` 的 SMTP 方括号用例、`tests/v2.1.91-reconciliation-sort-received-stocktake-barcode.test.ts` 的空 id 用例、`tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts` 的移动端导出按钮、`tests/v2.1.98-limits-locks.test.ts` 的卸载 cleanup 正则、`tests/purchase-variant-inventory.test.ts` 的进货开单成本口径），只改被修复行为替换掉的那几行匹配，不放宽其它约束。
- 取舍：真库集成（`TEST_DATABASE_URL` 未设置时自动跳过）、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）；移动端修复要等下一次打 App 包才生效。

## v2.1.98（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.98`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **15 项**全仓审查清单（高危 0 + 中危 10 + 低危 5）。15 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.1.98-limits-locks.test.ts` 12 项、`mobile/tests/v2.1.98-mobile-native-locks.test.mjs` 5 项），并做了反向破坏验证（15/15 处改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、中危（10 项）

1. **iOS 打印面板回调线程不安全**（`mobile/ios/App/App/JHNativePlugin.swift`）：`printPdfInternal` 改为在主线程先取出 `jobName` 与 `base64`，后台 `DispatchQueue.global(qos: .userInitiated)` 只把纯 Swift 字符串交给新增的 `decodeBase64OffMain(_:)` 做 Base64 解码与 64MB 上限校验，并在后台校验 `%PDF-` 文件头；`@MainActor` 的 `UIPrintInteractionController.canPrint(data)` 移回 `DispatchQueue.main.async` 闭包内，`guard let self` 失败时也按 `["ok": false, "error": ...]` 收口 `call.resolve`（不再悬空）。旧代码把 `CAPPluginCall` 参数读取与 `canPrint` 都放在后台队列，既可能并发读调用对象，也违反主线程隔离。
2. **销售导入不拦单据总数量与入库后库存**（`src/app/api/sales/import/route.ts`）：`totalQty` 计算后补 `assertQtyWithinLimit(totalQty, '销售单总数量')`；多规格与单规格分支算出 `afterQty` 后各补 `exceedsDecimalLimit(afterQty, MAX_DECIMAL_12_2)`，超限抛含商品/规格名的中文错误（不再到 `salesOrder.create` / `productVariant.update` 才 PostgreSQL 22003 → 500）。
3. **进货开单与改单/作废不拦库存与成本上限**（`src/app/api/purchases/route.ts`、`src/app/api/purchases/[id]/route.ts`、`src/lib/purchase-inventory.ts`）：新增 `assertPurchasePostingWithinLimit` 在写库前统一校验 `afterQty`、`unitBasePrice` 与 `weightedCost`（按 schema 列 `Decimal(12,2)` / `Decimal(14,4)` 同为 10 位整数的上限 `MAX_DECIMAL_12_2`），并在各分支补多规格 `totalStock` 校验；改单回滚/重新入库与作废回滚的 `afterQty`、`totalStock` 一并拦截，错误信息带商品名。换算率可小至 `0.0001`，原价与数量各自合规时折算单价、加权成本与汇总库存仍可能溢出。
4. **销售开单/改单/作废、采购退货与基准成交价不拦写入上限**（`src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/returns/route.ts`、`src/app/api/purchases/returns/[id]/route.ts`、`src/lib/customer-price.ts`）：销售开单的规格/单规格 `afterQty` 与多规格汇总库存、销售改单回滚/应用与作废的变体/单规格/汇总库存、采购退货与作废的 `afterQty` 与多规格汇总库存都在写库前按 `MAX_DECIMAL_12_2` 拦截；`toBaseUnitPrice` 对「成交单价 ÷ 单位换算率」折算后的基准成交价校验上限，避免写入 `CustomerPrice`（`Decimal(14,4)`）时溢出。
5. **附件上传可重入且回写旧列表**（`src/components/AttachmentUploader.tsx`）：新增同步 `uploadingRef` 在入口判锁、`finally` 释放，并用 `urlsRef` 始终读取最新附件列表，上传完成基于最新列表拼接回写（上传期间删掉的附件不会再被写回，拖拽与粘贴并发也不会丢文件）。
6. **规格图片上传可重入且回写旧数组**（`src/components/ProductMultiSpecEditor.tsx`）：`handleUploadSpecImage` 新增同步 `uploadingRef`，并维护 `variantsRef.current = variants`，上传完成后基于最新规格数组写入 `image`（不再覆盖上传期间对其它规格的修改）。
7. **客户详情弹窗关闭后慢响应仍写回**（`src/components/modules/CustomersView.tsx`）：参照 `closeCollect()` 新增 `closeCustomerView()`，统一递增 `viewSeq`、中止并清空 `viewAbortRef`，同时重置 `viewCustomerLoading` / `viewCustomer` / `viewCustomerError`；右上角 × 与底部关闭都走它，卸载 cleanup 也递增序号并 abort 在途请求。
8. **收付款单据离开详情后慢响应仍写回**（`src/components/modules/FinanceOrderManager.tsx`）：新增 `invalidateDetail()` 统一递增 `detailSeq`、中止并清空 `detailAbortRef`，在 `openCreateForm()`、两处「返回列表」、保存后回列表及卸载 effect 中调用。
9. **进货单离开详情/切换子标签后慢响应仍写回**（`src/components/modules/PurchasesView.tsx`）：新增 `invalidateOrderDetail()`（递增 `orderDetailSeq`、中止并清空 `orderDetailAbortRef`），查看/开单/改单页的「返回列表」、供应商与采购退货子标签切换（含列表工具栏的「管理供应商」）及卸载 cleanup 统一调用。
10. **桌面闲置锁写操作可重入**（`src/components/DesktopIdleLockGate.tsx`、`src/components/modules/DesktopIdleLockSettings.tsx`）：解锁组件新增 `busyRef`，`handleUnlock` 入口判锁并同步上锁、`finally` 释放；设置组件新增共享 `busyRef`，`saveSettings` / `handleSetPin` / `handleRegisterHello` / `handleClearHello` 入口判锁并上锁、`finally` 释放（表单校验早退在上锁之前，不会把锁留在 `true`）。

### 二、低危（5 项）

11. **打印净化漏掉无空白 `@import"..."`**（双端 `JHNativePlugin`）：Swift 与 Android 的 `@import\s+` 改为 `@import(?:\s+|(?=['"]))`，覆盖 `@import"https://..."` 与 `@import'...'` 这种引号前无空白的写法。
12. **打印模板图片上传可重入且覆盖画布修改**（`src/components/print/PrintTemplateEditor.tsx`）：新增同步 `uploadBusyRef` 入口判锁、`finally` 复位，并维护 `elementsRef.current = elements`，上传完成基于最新画布元素回写 `imageUrl`。
13. **移动端单据打印/分享可重入**（`mobile/app/src/components/DocumentActions.tsx`）：新增 `printingRef` / `sharingRef`，打印与分享入口同步判锁并上锁、`finally` 释放（不再靠异步 state 拦同 tick 连点）。
14. **移动端登录与设备恢复可重入**（`mobile/app/src/pages/Login.tsx`）：新增 `loginBusyRef` 由 `submit` 与 `useBiometricLogin` 共用（表单校验早退在上锁前），`revokeRecoverySession` 新增 `revokeBusyRef`，均在 `finally` 复位。
15. **移动端客户启用/停用静默失败且可重入**（`mobile/app/src/pages/Parties.tsx`）：`CustomersPage` 从 `useApp()` 解构 `toast`，新增同步 `togglingRef` 防重，失败时显示 `toast(describeError(err, '操作失败'))`，并保留 `list.reload()` 刷新。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**227 个 TS 测试文件逐个单进程跑通，累计 1304 项用例通过、0 失败**（`scripts-local/run-ts-tests.sh`；单进程批量跑完时本机 `RLIMIT_DATA` 2GB 会让内核杀掉 esbuild 服务造成假失败，所以按文件隔离跑）；Node `.mjs` 单测 179 项 = 178 通过 + 1 跳过、0 失败；mobile 单测 195 项全通过；mobile `app/tsconfig` 的 `tsc` 0 错误；反向破坏验证 15/15 处转红。
- 同时更新了既有用例里与旧写法绑定的断言（`tests/v2.1.97-backend-web-locks.test.ts` 的客户弹窗卸载清理正则与销售导入 import 列表，`mobile/tests/v2.1.97-mobile-native-locks.test.mjs` 的 iOS 打印断言按 v2.1.98 修正后的线程归属重写），只改被修复行为替换掉的那几行匹配，不放宽其它约束。
- 取舍：iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）；移动端修复要等下一次打 App 包才生效。真库集成（`TEST_DATABASE_URL` 未设置时自动跳过）、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。

## v2.1.97（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.97`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **19 项**全仓审查清单（高危 0 + 中危 8 + 低危 11）。19 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.1.97-backend-web-locks.test.ts` 16 项、`mobile/tests/v2.1.97-mobile-native-locks.test.mjs` 5 项），并做了反向破坏验证（改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、中危（8 项）

1. **设备会话会被账套备份复活**（`src/lib/tenant-backup.ts`）：`device_sessions` 加入 `TENANT_BACKUP_EXCLUDED_TABLES`，恢复步骤 4 改为「把目标账套里所有未撤销的会话置为撤销」——用未过滤的 `allTables` 判断该表是否存在（它本身就在排除名单里，只看过滤后的 `current` 永远拿不到），并先查列名。旧代码把这个表当普通表处理：备份时把当时的设备会话写进 `.jhbak`，恢复时整表清空再写回，等于用旧备份把已经撤销/已过期、甚至已踢下线的手机与电脑会话重新放回登录状态——绑在会话 id 上的设备令牌又继续有效。与步骤 4 既有的 `session_version + 1` 同口径：恢复后所有端必须重新登录。
2. **销售开单的「商品已停用」提示会漏出密文**（`src/app/api/sales/route.ts`）：持锁查询走 `$queryRaw`，绕过 Prisma 扩展的字段解密，拿回来的 `products.name` 是 `enc:v1:…`。旧代码把它直接拼进错误提示，前端弹窗就显示密文。改为先 `decryptResultDeep(lockedProds)[0]`，停用判断与后续库存读取都改用解密后的对象（与同文件 `lockedCustomers`、`inventory/route.ts`、`purchases/route.ts` 的写法一致）。
3. **Excel 商品导入只拦正向溢出，库存调整流水不拦差值**（`src/app/api/products/import/route.ts`）：`num()` 的上限判定改为 `exceedsDecimalLimit(n, max)`（绝对值），并说明上限按绝对值算；`min = -Infinity` 的库存列原来能接受 `-1e20`；单规格覆盖更新与多规格覆盖更新的库存调整差值在写 `InventoryLog.changeQty` 之前各拦一道，超限直接 400 并指出商品与规格。旧代码差值到 `createMany` 才由 PostgreSQL 抛 `22003`，整份导入 500 且不说是哪一行。
4. **进货开单/查看/改单的详情请求互相覆盖**（`src/components/modules/PurchasesView.tsx`）：三者共用 `orderDetailSeq` + `orderDetailAbortRef`，入口递增序号并中止上一次请求，每次 `await` 之后比对序号；查看与改单的 `fetch` 带上 `signal`。旧代码裸 `fetch`：快速连点「查看 A → 查看 B」时 A 的慢响应会把 B 的单据盖掉（标题是 B、明细是 A，改完保存就写到 A 上），点完开单再点查看也会被开单的基础数据加载改回「开单」模式。
5. **客户收款弹窗的待核销单与账户列表会串位**（`src/components/modules/CustomersView.tsx`）：`openCollect` 新增 `collectSeq` + `collectAbortRef`，两个请求都带 `signal`，写回前比对序号；新增 `closeCollect()` 在作废在途请求后再关弹窗，取消、右上角 ×、核销成功三处都改走它，卸载时也作废。旧代码点 A 客户收款还没回来就关掉去点 B，A 的慢响应会把 B 的待核销单与账户列表写成 A 的——「按单核销」就可能把 B 的收款核销到 A 的单据上。
6. **收付款单的附件上传与详情备注补同步闩**（`src/components/modules/FinanceOrderManager.tsx`）：新增 `uploadBusyRef` 与 `detailRemarkBusyRef`，入口同步判锁、`finally` 复位，额度不足的早退也把锁放回。旧代码只判 `uploading` / `savingDetailRemark` state：拖两批文件或拖拽与粘贴同时触发会并行上传，各自的 PATCH 又都用自己那份旧 `attachments`，后写的那次把先写的文件丢掉；备注则回车连发会白写一次。
7. **IP 归属地库的删除/下载/上传补同步闩**（`src/components/modules/IpDatabaseManager.tsx`）：新增 `busyRef`，`call()` 增加 `alreadyLocked` 参数，删除按钮在 `appConfirm` **之前**拿锁并在 `finally` 释放，`upload()` 入口同样同步拿锁。旧代码只判 `busy` state：双击删除会在确认框里连弹两个框、两个都确认就是两次 DELETE（后一次拿到 404 并覆盖成功提示）；删除与上传并行时后到的响应又把列表改回去。
8. **账号与安全的 5 处写操作补同步闩**（`src/components/modules/SettingsView.tsx`）：`handleReauthSubmit`、`handleSystemInitReauthSubmit`、`handleToggle2fa`、`handlePasswordChange`、`downloadSystemBackup` 各加一个 `useRef(false)` 锁并在 `finally` 复位（改密码的「两次不一致」分支同样释放）。旧代码只判 `reauthSubmitting` / `totpSaving` / `passwordSaving` / `backupWorking` 这些异步 state：回车连发会重复提交二次验证、让双重验证开关发两遍（开/关来回跳）、改密码发两遍（第一遍就已把全部设备登出），全量备份则并发打包两份整库文件。

### 二、低危（11 项）

9. **商品档案多规格分支写流水前不拦差值上限**（`src/app/api/products/[id]/route.ts`）：参照同文件单规格分支，多规格改库存的 `InventoryLog.changeQty` 与新建规格的期初库存都先按 `Decimal(12,2)` 拦上限（新建规格的判定放在 `productVariant.create` 之前）。
10. **盘点写入前不拦盘盈亏与父库存汇总**（`src/app/api/inventory/route.ts`）：`diffQty`、`actualQty` 与多规格父档案的 `parentStockQty` 三处补上限校验。单个规格合规、合计仍可能溢出；旧代码到 `product.update` / `inventoryLog.create` 才 22003，整张盘点单回滚、接口 500。
11. **销售导入的行级成本/毛利与出入库数量不拦上限**（`src/app/api/sales/import/route.ts`）：复用 `@/lib/order-amount-limits`——行级 `costAmount` / `grossProfit`、单据级 `totalCost` / `grossProfit`（`assertDocumentAmountWithinLimit`）、`changeQty` 与多规格 `parentQty` 都在落库前拦；本地常量 `SALES_IMPORT_MAX_DECIMAL` 改为复用 `MAX_DECIMAL_12_2`。
12. **取整后的应收金额没有二次校验**（`src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`）：`applyRoundingRule(...)` 之后对 `receivableAmount` 再 `assertDocumentAmountWithinLimit` 一次。取整规则会把应收再挪一次（进位可超过原值），只拦原值仍可能溢出 `Decimal(12,2)`。
13. **iOS 打印大 PDF 卡住主线程**（`mobile/ios/App/App/JHNativePlugin.swift`）：`printPdfInternal` 把 base64 解码（上限 64MB，解码后还要再拷一份）与 `UIPrintInteractionController.canPrint` 派发到 `DispatchQueue.global(qos: .userInitiated)`，解码通过后才切回主线程调起打印面板；新增不回调的 `decodeFileDataOffMain(_:) -> Result<Data, String>`，`decodeFile` 委派给它并保留原来的失败 `resolve` 语义（其他调用方行为不变）。
14. **登录页的提交与设备恢复补同步闩**（`src/app/login/page.tsx`）：`submitBusyRef` 覆盖登录、超管初始化、超管登录、注册四个入口，`recoveryBusyRef` 覆盖设备恢复按钮，均 `finally` 复位。旧代码只判 `loading` / `recoveryActionId` state：密码错时白试两次（直接推高失败计数，五连错锁号）、正确时并发建两个会话（占两个设备名额），注册连发会在邀请码校验与账套名唯一性上互相踩。
15. **超管控制台的平台开关与账套备注补同步闩**（`src/components/SuperAdminWorkspace.tsx`）：`savePlatformSwitch` 与 `editTenantRemark` 复用 `superAdminBusyRef`，备注的锁在 `appPrompt` **之前**拿。旧代码连点两个开关会发两遍 PATCH（后一次以旧值为准，界面与库不一致），备注则会弹出第二个 prompt、两次写入互相覆盖。
16. **通知中心 / 平台设置 / 商品字段配置的保存补同步锁**：`NotificationCenterPanel` 的 `save()` 与 `test()` 分别用 `saveBusyRef` / `testBusyRef`，`PlatformBackupSettings.save()` 用 `savingBusyRef`，`ProductEditor.saveFieldConfig()` 用 `savingCfgRef`。旧代码只判 state：两次 PATCH 各自提交自己那份旧值，后写的把前一次刚改的字段静默覆盖回去（刚填的密钥可能被抹掉），测试则向同一渠道发两条消息。
17. **移动端图片上传的额度没算在途张数**（`mobile/app/src/components/ImageUploader.tsx`）：新增 `uploadingRef` 同步累加/递减在途文件数，剩余额度改为 `max - urlsRef.current.length - uploadingRef.current`，计数改成 `count + files.length` 增量更新。旧代码同一批还没传完再选图，额度只扣了已有张数、两批加起来会超出 `max`；`setUploading(files.length)` 又直接赋值，第二批写上去会把第一批的计数冲掉（「上传中…」占位与额度一起算错）。
18. **移动端店铺信息保存补同步闩**（`mobile/app/src/pages/ShopEdit.tsx`）：`save()` 改用 `savingRef`，校验早退（未填名称 / 无改动）放在上锁之前，`finally` 复位。旧代码只判 `saving` state，双击「保存」会在同一 tick 内进两次。
19. **移动端单据详情的开票与作废补同步闩**（`mobile/app/src/pages/SalesDetail.tsx`）：新增 `actionBusyRef` 由 `toggleInvoice()` 与 `voidOrder()` 共用。旧代码只判 `actionLoading` state，连点会在 setState 生效前同时进入两个分支（开票标记发两次 PATCH，或确认作废与开票交叉发出）。

### 三、验证与取舍

- 本机实跑：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有的 `window.location.assign` 警告）；**226 个 TS 测试文件逐个单进程跑通，累计 1292 项用例通过、0 失败**（`scripts-local/run-ts-tests.sh`；单进程批量跑完时本机 `RLIMIT_DATA` 2GB 会让内核杀掉 esbuild 服务造成假失败，所以按文件隔离跑）；Node `.mjs` 单测 179 项 = 178 通过 + 1 跳过、0 失败；mobile 单测 190 项全通过；mobile `apps/tsconfig` 的 `tsc` 0 错误。
- 同时更新了 5 个既有用例里与旧写法绑定的断言（`tests/v2.1.96-backend-web-locks.test.ts`、`tests/v2.1.95-web-locks-race.test.ts`、`tests/product-import-update-preserve.test.ts`、`tests/v2.1.91-print-debt-batch-accounts-views.test.ts`、`tests/v2.1.93-high-risk-desktop-orders-masking.test.ts`、`mobile/tests/v2.1.96-mobile-native-locks.test.mjs`），只改被修复行为替换掉的那几行匹配，不放宽其它约束。
- 取舍：iOS 的改动只做了源码级与 `swift` 语法审查（本机没有 Xcode，未编译、未上真机）；移动端的其余三项要等下一次打 App 包才生效。真库集成（`TEST_DATABASE_URL` 未设置时自动跳过）、E2E 与生产构建仍不在本机执行（`RLIMIT_DATA` 2GB 会在 `next build` 阶段 OOM）。

## v2.1.96（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.96`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 **21 项**全仓审查清单（高危 1 + 中危 14 + 低危 6）。21 项逐条先对源码核实，均成立、无跳项；修完补了回归单测（`tests/v2.1.96-backend-web-locks.test.ts` 21 项、`mobile/tests/v2.1.96-mobile-native-locks.test.mjs` 11 项），并做了 9 处反向破坏验证（改回旧写法后对应用例逐一转红、恢复即全绿）。

### 一、高危（1 项）

1. **明文 HTTP 来源白名单会被一条手误放大成「全放行」**（`src/lib/access-guard.ts`）：`parseCidrList` 先判分段数（`parts.length > 2` 直接跳过）并校验前缀必须是 1–3 位纯十进制（`/^\d{1,3}$/`），`isValidCidrList` 同口径。旧写法直接把 `item.split('/')` 的第二段交给 `Number()`：`10.0.0.0/` 的第二段是空串而 `Number('') === 0`，`0x0`、`1e1` 也都能过 `Number.isInteger`——管理员在「允许明文 HTTP 的来源」里写 `10.0.0.0/`（想只放行一台），保存后实际变成 `/0`，整段网络（含公网）都能走明文；保存时的 `isValidCidrList` 也只查分段数，拦不住。

### 二、中危（14 项）

2. **销售开单持锁后复查商品停用与规格停用**（`src/app/api/sales/route.ts`）：锁定行的 `SELECT` 补读 `is_active`，非退货单在持锁后 `is_active !== true` 直接拒绝；规格的 `is_disabled` 同样在持锁后复查。事务外那段校验看的是打开表单时的快照，中间另一位员工把商品软删除或停用某个规格，旧代码照样出库、写流水、记客户历史价，货就挂在一个已删除的档案上。退货单不拦（只进库存）。
3. **商品档案的汇总库存与调账差值拦 `Decimal(12,2)` 上限**（`src/app/api/products/[id]/route.ts`）：引入 `MAX_DECIMAL_12_2` / `exceedsDecimalLimit`，在事务外的预估汇总（`sumStock`，回 400）、持锁后重算（`totalVariantStock`）与写 `InventoryLog.changeQty` 之前（调账差值）各拦一道。单规格库存各自合规、合计却能溢出（几十个规格都填接近上限的值），旧代码到 `product.update` 才由 PostgreSQL 抛 `22003`，整个事务回滚、接口 500，前端只说「保存失败」。
4. **Excel 商品导入按列上限校验**（`src/app/api/products/import/route.ts`）：`num()` 增加 `max = MAX_DECIMAL_12_2` 参数（超限行写进 `rowErrors`，与其它行错误一起回 400 并指出行号与列名），`parseRate()` 限制不超过 `MAX_DECIMAL_12_4`，多规格汇总库存按组校验两次——入库前按 `multiSpecGroups` 汇总写进 `rowErrors`，事务内 `totalStock` / 覆盖更新的 `remainingStock` 再兜一道。旧写法只判「有限、非负」，表格里写 11 位数能一路带到 `product.create` 才 22003，整份导入 500 且不说是哪一行。
5. **账套备份删除与轮换的并发语义**（`src/lib/tenant-backup.ts`）：`deleteTenantBackup` 锁内改用 `deleteMany({ where: { id } })` 并在 `count === 0`（另一实例/另一请求刚删过同一行）时返回 `null`，不再抛 P2025 变 500；`rotateAutoBackups` 只统计 `deleteTenantBackup` 返回非 `null` 的次数；`runDueTenantBackups` 给轮换单独加 `try/catch`，一个账套轮换失败（锁被占满、磁盘只读）不再冲出 for 循环、拖垮同一轮后面所有账套的备份。
6. **双端 `unescapeCssEscapes` 处理「反斜杠 + 非十六进制」并在清洗前剥离 CSS 注释**（`mobile/android/.../JHNativePlugin.java`、`mobile/ios/App/App/JHNativePlugin.swift`）：`digits == 0` 分支改为丢掉反斜杠、输出它后面那个字面字符（换行是 CSS 续行符，整对丢掉）；`sanitizePrintHtmlPass` 在转义还原之后、标签/URL 规则之前先 `replaceAll("(?s)/\\*.*?\\*/", "")`。CSS 里反斜杠可以转义任意字符、注释等同于不存在——`ur\l(`、`u/**/rl(` 在浏览器里都是 `url(`，而旧代码按字面匹配 `url(`，这两类写法能整段绕过打印净化的外链拦截。
7. **超管二次验证弹窗补同步闩**（`src/components/superadmin/SuperAdminReauthDialog.tsx`）：新增 `busyRef`，入口先判 ref，校验通过后立刻置 `true`，`finally` 复位。旧代码只靠 `busy` state，回车连发或双击「确认」能在同一个 tick 里进两次，同一组密码发两遍（删除账套、恢复/删除备份、重设密码这类操作就重了）。
8. **收付款单据详情/编辑、待核销弹窗与往来单位列表补竞态守卫**（`src/components/modules/FinanceOrderManager.tsx`）：`openDetail` 与 `openEditForm` 共用 `detailSeq` + `detailAbortRef`（含 `AbortError` 分支），`fetchUnpaidDocs` 用 `unpaidSeq` + `unpaidAbortRef`，`loadParties` 用 `partiesSeq` + `partiesAbortRef`，只有最新请求能写回数据、错误与 loading。旧代码三处都是裸 `fetch`：列表里先点 A 再点 B，A 的慢响应后回来会把面板写成 A——编辑 B 时改的其实是 A 的单据。
9. **采购退货作废补同步闩**（`src/components/modules/PurchaseReturnManager.tsx`）：`voidReturn` 新增 `voidingRef`，在 `appConfirm` 之前上锁、`finally` 释放。旧代码只判 `voidingId` state，双击「作废」或确认框开着再点一次，同一个 tick 里两次都能过——作废两轮，库存与欠款抵扣回滚两遍。
10. **进货页的供应商建档/修改/删除补同步闩**（`src/components/modules/PurchasesView.tsx`）：新增 `supplierBusyRef`，`handleSaveSupplier` 与 `handleDeleteSupplier`（`appConfirm` 之前）入口加锁、`finally` 释放。旧代码判的是 `savingSupplier` / `deletingSupplierId` state，而且删除是「先 await 确认、回来才上锁」——双击保存会建出两个同名供应商，确认框开着时还能再弹一个。
11. **账套备份面板的保存策略与立即备份补同步闩**（`src/components/superadmin/TenantBackupPanel.tsx`）：新增 `busyTenantRef`，`savePolicy`（`appConfirm` 之前）与 `runNow` 入口加锁、`finally` 释放。手动备份是整库导出+打包的重操作，双击会跑两遍、多生成副本；保存策略连点则会把保留份数改两次并触发两次立即删除。
12. **客户建/改/删/停用与欠款重算补同步锁**（`src/components/modules/CustomersView.tsx`）：`createCustomerBusyRef` / `editCustomerBusyRef` / `deleteCustomerBusyRef` / `toggleCustomerBusyRef` / `recalcDebtBusyRef`，删除与停用的锁放在 `appConfirm` 之前。旧代码五处判的都是 state（删除/停用还是「先 await 确认、回来才 set」），双击保存会建出两家同名客户、两个都确认的确认框会发两次 DELETE/PATCH，欠款重算则会把校准跑两遍。
13. **员工账号停用/重设密码补同步闩**（`src/components/modules/EmployeeAccountSecurityManager.tsx`）：新增 `actionBusyRef`，`toggleActive` 在 `appConfirm` 之前上锁，`resetPassword` 在校验通过后上锁，`finally` 复位。旧代码只判 `savingId` state，双击「停用」发两次 PATCH（撤销两次设备会话），重设密码同理。
14. **移动端客户编辑页补加载序号**（`mobile/app/src/pages/Parties.tsx`）：新增 `loadSeq`，卸载时自增作废在途请求，`load()` 入口立即 `setLoaded(false)` + `setLoadError(null)`，表单、错误与 `setLoaded(true)` 三处都比对序号。旧代码卸载后异步回来照样 setState，`id` 变了也不作废旧请求——A 的档案晚回来会盖掉 B 的表单，保存一次就把 A 的字段写到 B 上。
15. **移动端五个开单/建档页补同步 `savingRef`**（`SalesEditor.tsx`、`Purchases.tsx`、`Finance.tsx`（收付款单与「记一笔」各一个）、`ProductEditor.tsx`、`Parties.tsx`（客户与供应商））：入口改判 ref 并在 `finally` 复位。旧代码只判 `saving` state，双击「保存」或回车连发能在同一 tick 里进两次——开单会 POST 两遍（库存与欠款各扣/加一次）、建品会建出两个同名商品。

### 三、低危（6 项）

16. **双端打印内联图片白名单收窄到位图**（`JHNativePlugin.java` / `JHNativePlugin.swift`）：`data:image/` 前缀改为 `data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,]`（三条 URL 属性/`url()` 规则与直接判定函数一起改，Java 用前缀表 `isInlineBitmapDataUrl`、Swift 同样；导航代理与 `allowInlinePrintResource` 都改判位图）。`data:image/` 前缀仍然包含 `data:image/svg+xml`——SVG 是带脚本的文档（可写 `<script>` 与 `on*`），按前缀放行等于把一段可执行内容递给离屏 WebView。
17. **Android `shareFile` 与 `printPdf` 的 base64 解码移入 io 队列**（`JHNativePlugin.java`）：两处都在 `io.execute(...)` 里解码（`printPdfInternal` 连 `%PDF-` 头校验一起搬过去），完成后再回主线程调起分享/打印面板。旧代码在调用线程（主线程）上同步解码最大 64 MiB 的 base64，分享一张大图或打印一份 PDF 就足以把整个界面卡住。
18. **邀请码新建与行操作补同步闩**（`src/components/superadmin/InviteCodePanel.tsx`）：`createBusyRef`（新建）、`rowBusyRef`（补发/停用/删除共用），删除的锁在 `appConfirm` 之前拿。旧代码只判 `creating` / `busyId` state，连点两次能生成两个邀请码，确认框开着时还能再弹一个并删两次。
19. **Web 其余写操作补同步 `useRef(false)` 锁**：商品删除（`ProductsView.tsx`，锁在 `appConfirm` 之前）、销售单编辑器快速建客户（`SalesOrderEditor.tsx`）、打印模板设为默认与删除（`PrintTemplatesManager.tsx`，删除的锁在确认框之前）、超管控制台四处写操作（`SuperAdminWorkspace.tsx`：强制改密、主账号快捷操作（锁在确认框之前）、改自己的密码、开关 2FA）、设备会话管理（`DeviceSessionsManager.tsx`：保存限额与踢下线，并给「确认踢下线」按钮同步绑定 `disabled`）。旧代码这些都是 state 判定，其中 `setDefault` / `revoke` / `handleUserQuickAction` 连判定都没有或判定在确认框之后。
20. **移动端客户/供应商保存成功后按权限跳转**（`mobile/app/src/pages/Parties.tsx`）：保存成功后先判 `can('customers.view')` / `can('suppliers.view')`，无查看权时 `back('/')` 而不是跳详情/列表页。保存走 `customers.create|edit`、`customers.manage` 这类写权限，而详情与列表要读 `GET /api/customers/:id`、`GET /api/suppliers`（要 `*.view`）——只有写权限的员工旧代码一律被送到 403，看起来像「没保存上」。
21. **移动端图片上传按最新列表合并**（`mobile/app/src/components/ImageUploader.tsx`）：新增 `urlsRef`（每次渲染同步 props），剩余额度与上传完成后的合并都读 `urlsRef.current`，合并后回写 ref。旧代码闭包里拿的是点击那一刻的 `urls`，上传期间用户删掉一张图，完成时 `onChange([...urls, ...added])` 会把删掉的图又写回去。

### 四、验证（v2.1.96 本机实跑）

- `npm run typecheck`：0 错误（`tsc --noEmit -p .`）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 的 `window.location.assign`，本版未触碰）。
- 全品 TS 单测：**225 个测试文件逐个单进程**跑通（本机 `RLIMIT_DATA` 2 GB，整批跑会被内核杀掉 esbuild 服务而出现大面积假失败，故分四批、每文件单独成进程），累计 **1276 项用例通过、0 失败**；新增 `tests/v2.1.96-backend-web-locks.test.ts`（21 项）覆盖第 1–5、7、8、11、12、13、18、19 项，其中第 1 项是运行时断言（`parseCidrList` / `isValidCidrList` 对 `/`、`/0x0`、`/1e1`、`/+8`、`/ 8`、`::1/` 六类写法一律解析不出 CIDR、保存时被拒，而 `10.0.0.0/24`、`::1/128`、显式 `/0` 与空串照旧合法）。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过，0 失败（`tests/v2.1.58-mobile-version-policy.test.mjs` 的版本轨道对齐到 2.1.96 / App 2.1.53）。
- `mobile` 单测：**185 项全通过**；新增 `mobile/tests/v2.1.96-mobile-native-locks.test.mjs`（11 项）覆盖第 6、14–17、20、21 项。第 6、16 项从 Java 源码抽出真正随包发布的清理规则、用同一套语义（转义还原 → 剥注释 → 规则链，循环到不动点）跑攻击字符串：`ur\l(https://…)`、`u/**/rl(https://…)`、`\75rl(https://…)` 里的地址全部删净，`data:image/png|jpeg|webp|bmp[;,]` 保留、`data:image/svg+xml` 清空、页内锚点保留。`mobile` `tsc -p app/tsconfig.json` 0 错误。
- **反向破坏验证（9 处）**：把 9 处修复逐处改回旧写法——去掉 `parseCidrList` 的十进制前缀校验、销售开单去掉 `is_active` 复查、商品汇总库存的上限判断改成 `Number.MAX_VALUE`、备份删除改回 `delete`、超管二次验证去掉 ref 判定、客户新增改回 `createSubmitting` state 判定、Android 反斜杠分支改回原样输出、iOS 导航代理改回 `hasPrefix("data:image/")`、移动端客户编辑页去掉 `loadSeq` ——对应用例逐一转红（web 6 处、mobile 3 处），恢复后 web 21 项与 mobile 11 项全绿。
- 因为改了断言对象，同步更新了 6 处旧回归：`v2.1.93-medium-batch1` 的邀请码 `creating` → `createBusyRef.current`、`v2.1.55-superadmin-2fa` 的 `setTotpCode('')` 与 `setSavingSelf(false)` 之间容许 `superAdminBusyRef` 复位、`v2.1.93-high-risk-mobile` 与 `v2.1.93-batch3-print-sanitize` 与 `v2.1.94-b2-mobile-native` 的 iOS 导航代理断言改成 `isInlineBitmapDataUrl`、`v2.1.93-medium-batch2` 的五处保存防重入与客户编辑页 `catch`/`finally` 断言、`v2.1.94-mobile-native` 的供应商 `savingRef` 断言。
- **未在本机执行**：真机（Android/iOS）、Windows 客户端实机、E2E、真实 PostgreSQL 多进程并发压测、生产构建（本机 `RLIMIT_DATA` 2 GB 仍会 OOM）。移动端的修复要等下一次打 App 包才在设备上生效（App 版本仍是 2.1.53 Build 2）。

## v2.1.95（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.95`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版收口新一批 31 项审查清单剩下的 **15 项**（第 1–11 项 Web/移动端中危 + 4 项低危）。15 项逐条先对源码核实，均成立、无跳项，修完补了回归单测（`tests/v2.1.95-web-locks-race.test.ts` 12 项、`mobile/tests/v2.1.95-mobile-locks-race.test.mjs` 8 项）并做了反向破坏验证。

### 一、11 项 Web / 移动端中危

1. **备份恢复补同步防重入**（`src/components/modules/SettingsView.tsx`）：`importSystemBackup` 新增 `restoreWorkingRef = useRef(false)`，入口判 ref 并同步上锁、`finally` 复位。旧代码只靠 `restoreWorking` state，`setState` 要等下一次渲染才生效——双击「确认恢复」或回车连发能在同一个 tick 里进两次，同一份备份被并发导入两遍。
2. **四处资金写入补同步防重入**（`src/components/modules/CustomersView.tsx`、`src/components/modules/FinanceView.tsx`）：客户收款核销（`collectBusyRef`）、新增资金账户（`createAccountBusyRef`）、内部转账（`createTransferBusyRef`）、其他收支（`createOtherFlowBusyRef`）入口改判同步 ref 并在 `finally` 复位。旧写法只判 `collectSubmitting` / `creating*` 这类 state，同一 tick 内能重复核销客户欠款、建两个账户、转两笔账、多记一笔收支。
3. **销售单导入与单笔/批量状态变更补锁**（`src/components/modules/SalesOrderListView.tsx`）：`handleImportSales` 改判 `importBusyRef`（旧代码只判 `importing` state，同一文件能被导入两遍）；`runBatchInvoice` / `runBatchVoid` 共用 `batchBusyRef`、`toggleInvoice` / `handleVoid` 共用 `rowBusyRef`，两者都在 `appConfirm` **之前**上锁、`finally` 释放。旧写法先 `await appConfirm` 再上锁，确认框还开着时能弹出第二个框，两个都确认就是两轮批量作废（库存与客户欠款回滚两遍）。
4. **三处确认型写操作同样在确认前上锁**（`src/components/modules/FinanceOrderManager.tsx` 收付款单作废、`src/components/modules/PurchasesView.tsx` 进货单作废、`src/components/modules/InventoryView.tsx` 库存盘点提交）：分别新增 `voidingRef` / `voidingOrderRef` / `submitStocktakeRef`，`appConfirm` 之前同步上锁，`finally` 复位。旧代码都是「先 `await appConfirm`、回来才 `setVoidingId(...)`」，确认框开着时的重复触发拦不住。
5. **邀请码自定义截止时间改按东八区解析**（`src/components/superadmin/InviteCodePanel.tsx`、`src/lib/business-date.ts`）：新增 `parseBusinessDateTimeLocal()`，对 `<input type="datetime-local">` 的 `YYYY-MM-DDTHH:mm[:ss]` 显式拼 `+08:00` 解析，非法值（空、格式不对、2 月 30 日、25:00）返回 `null` 并提示「截止时间格式不正确，请重新选择」。旧写法 `new Date(form.customEnd).toISOString()` 按**浏览器本地时区**解释：海外电脑或被改成 UTC 的机器上，东八区 18:00 会被当成 18:00Z（北京次日 02:00），截止时间差八小时。
6. **超管主账号用户列表防串台**（`src/components/SuperAdminWorkspace.tsx`）：`openTenantUsers` 加 `tenantUsersSeq` 递增序号 + `AbortController`，仅最新请求能写 `tenantUsers` 与结束 `loadingUsers`（错误提示也一样丢）。旧代码连点两个主账号时，先发的慢响应后回来会把「B 的主账号」面板写成 A 的用户列表。
7. **10 处 Web 列表与弹窗异步查询竞态守卫**（`CustomersView` 列表/客户详情/对账单、`SalesOrderListView` 列表、`FinanceOrderManager` 收付款单据列表、`FinanceView` 转账记录、`PurchasesView` 进货列表/供应商列表/开单供应商搜索、`ProductsView` 商品列表、`QuickPriceModal` 快速查价、`AuditLogsView` 操作日志）：统一 `AbortController` + 递增 `useRef` 序号，仅当序号匹配时写回结果、错误与 loading。旧代码切页/改筛选/连续回车时，先发出的慢响应后回来会覆盖新条件的数据（`QuickPriceModal` 里表现为「看到的商品对不上输入框的关键词」，`FinanceOrderManager` 里表现为合计与新页对不上）。
8. **二次密码验证补网络异常提示**（`src/components/modules/SettingsView.tsx`）：`handleReauthSubmit` 在 `finally` 前补 `catch { setReauthError('无法连接服务器，身份验证失败'); }`。旧代码没有 catch，fetch 抛错只留下一个未处理的 Promise，界面上失败原因一个字都不显示。
9. **移动端启动会话探测的 401/403 分支补全清理**（`mobile/app/src/lib/app-context.tsx`）：`refreshSession()` 在 `status === 401 || status === 403` 时除 `setUser(null)` 外补齐 `setSettings(null)`、`resetSessionCaches()` 与 `bridge()?.clearAuthContext?.()`，与 `logout()` / `onUnauthorized` 同一套清理。旧代码只置空 user：设备被下线、令牌已被服务端吊销时，账套设置、模块级缓存与原生层 `mobileToken` / `elevatedToken`、旧账号图片 blob 缓存全部留在手机上。
10. **确认框与盘点提交补同步防重入**（`mobile/app/src/components/ui.tsx`、`mobile/app/src/pages/Inventory.tsx`）：`ConfirmSheet` 新增 `busyRef = useRef(false)`，确定按钮入口先判 ref 再上锁，关闭入口（遮罩/✕/Android 返回键）也看 ref；`StocktakeEditorPage.submit()` 顶部补 `submitRef` 守卫。旧代码只靠 `busy` / `saving` state，同一 tick 连点两下「确定」能发两次——盘点会被调两遍库存。
11. **收付款单与日常收支保存后的跳转按权限**（`mobile/app/src/pages/Finance.tsx`）：保存成功后判断 `can('finance.view')`，有权限才跳列表页，否则 `back('/')`。保存走的是 `finance.collect` / `finance.pay`（日常收支是 `finance.record`），而列表页要读 `GET /api/finance/orders`、`GET /api/finance`（要 `finance.view`）：只有收付款权限的员工旧代码一律被跳到列表页，落地就是一片 403，看起来像「单没保存上」。

### 二、4 项 Web / 移动端低危

12. **打印模板、商品、员工与角色的写操作补同步闩**（`src/components/print/PrintTemplateEditor.tsx`、`src/components/modules/ProductEditor.tsx`、`src/components/modules/RolePermissionsManager.tsx`）：三处各加 `savingRef`；`RolePermissionsManager` 的停用/启用、删除用户、删除自定义角色三处把锁放在 `appConfirm` 之前。旧代码都是 `if (saving) return` 这类 state 判定（`toggleUserActive` / `deleteUser` / `handleDeleteRole` 干脆没有任何判定），连点会建出两份同名模板、两个商品、两次删除请求。
13. **移动端往来单位页的取消与序号**（`mobile/app/src/pages/Parties.tsx`）：`SupplierEditorPage` 的加载 effect 补 `alive` 取消标志、卸载时置 false，并在 `id` 变更时重置 `loaded` / `loadError`；`CustomerDetailPage` 的 `load` 补 `loadSeq` 序号（详情、最近单据、错误兜底三处都比对）。旧代码卸载后异步回来照样 setState，`id` 变了也不重置 `loaded`——旧供应商的档案表单一直挂着，保存一次就把 A 的字段写到 B 上；客户详情则可能把 A 的欠款与单据显示成 B 的。
14. **单据分享预览按内容代次丢弃在途结果**（`mobile/app/src/components/DocumentActions.tsx`）：引入 `contextGen = useRef(0)`，`context` 变化时自增并清空 `previews` / `jobs`，`generate()` 开始时记下代次，所有写回 `previews` 都走 `write()` 校验代次（失败分支删 `jobs` 也要校验，不能误删新一代的任务）。旧代码只清 state 与 jobs 表，在途的生成任务（等好几帧、或服务器 PDF 没回来）仍会把**上一张单据**的预览图写回——新单据的图片页签显示的是上一张单。
15. **商品分类弹窗先判权限再请求**（`mobile/app/src/pages/ProductEditor.tsx`）：`CategorySheet` 的 effect 顶部补 `if (!canViewProducts) return undefined;`（分类列表是从 `GET /api/products` 汇总的，要 `products.view`），依赖里带权限。旧代码不看权限直接请求，只有 `products.create` / `products.edit` 的员工一打开分类弹窗就是一个 403。

### 三、验证（v2.1.95 本机实跑）

- `npm run typecheck`：0 错误（`tsc --noEmit -p .`）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 的 `window.location.assign`，本版未触碰）。
- 全品 TS 单测：224 个测试文件**逐个单进程**跑通（本机 `RLIMIT_DATA` 2 GB，整批跑会被内核杀掉 esbuild 服务而出现大面积假失败，故分四批、每文件单独成进程），累计 **1255 项用例通过，0 失败**；新增 `tests/v2.1.95-web-locks-race.test.ts`（12 项）覆盖第 1–8、12 项，其中 `parseBusinessDateTimeLocal` 的真跑断言把测试进程时区钉在 UTC，覆盖东八区偏移、跳年边界与 7 类非法值。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过，0 失败（`tests/v2.1.58-mobile-version-policy.test.mjs` 的版本轨道对齐到 2.1.95 / App 2.1.53）。
- `mobile` 单测：174 项全通过（新增 `mobile/tests/v2.1.95-mobile-locks-race.test.mjs` 8 项，覆盖第 9–11、13–15 项）；`mobile` `tsc -p app/tsconfig.json` 0 错误。
- **反向破坏验证**：把 5 处修复逐处改回旧写法（备份恢复去掉同步闩、截止时间回到按本地时区解析、批量作废的锁移到 `appConfirm` 之后、移动端 401/403 分支只置空 user、预览写回去掉代次比对），对应用例逐一转红；改回后 web 12 项与 mobile 8 项全绿。
- 因为改了断言对象，同步更新了 6 处旧回归：`purchase-list-filters` 的 `fetch` 断言加 `signal`、`v2.1.84-lock-order-and-return-guards` 的 `loadSuppliers` 只在失败分支后找 `return`、`v2.1.91-idle-lock-audit-inventory-detail-permissions` 的操作日志 `catch` 断言容许序号守卫、`v2.1.93-medium-batch1-locks-masking-desktop` 与 `v2.1.93-permissions-masking-limits` 的防重入断言改 `savingRef`、`v2.1.94-low-risk-19` 的邀请码 import 断言与 `v2.1.94-mobile-native` 的供应商 `catch` / `ConfirmSheet.close` 断言。
- **未在本机执行**：真机（Android/iOS）、Windows 客户端实机、E2E、真实 PostgreSQL 多进程并发压测、生产构建（本机 `RLIMIT_DATA` 2 GB 仍会 OOM）。移动端的修复要等下一次打 App 包才在设备上生效（App 版本仍是 2.1.53 Build 2）。

## v2.1.94（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.94`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。
- 本版分两批：先收口全仓 35 项审查清单里最后的 **19 项**（见下一行），随后在同一版本内收口新一批 31 项清单的**第一批 16 项**（2 项高危 + 第 3–11 项后端/核心库/原生中危 + 5 项后端/桌面/原生低危，见第五节）。两批都逐条先对着源码核实、再改、再补回归单测，并做了反向破坏验证。
- 第一批 19 项为：第 17–24 项（移动端 5 + Android/iOS 原生 3 中危）与全部 **11 项低危**（19 项全部成立，无跳项）。

### 一、移动端中危（第 17–21 项）

17. **「盘点」入口可见性只由 `requiresAny` 决定**（`mobile/app/src/pages/Functions.tsx`）：主权限由 `inventory.stocktake` 改为空字符串，`requiresAny: ['inventory.stocktake', 'inventory.view']`。旧写法主权限钉在 `inventory.stocktake` 上，只有「查看库存」权限的员工（能看历史盘点单、不能新建）在功能列表里看不到盘点入口，`canSeeEntry` 的 `requiresAny` 形同虚设。
18. **经营分析按权限门控请求、进货金额脱敏**（`mobile/app/src/pages/Analytics.tsx`）：其他收支读 `GET /api/finance`（要 `finance.view`）、进货统计读 `GET /api/purchases`（要 `purchases.view`），旧代码每次切区间都无条件发这两个请求，没权限的员工吃两个 403；进货金额属供应商应付口径，缺 `sensitive.supplierDebt` 时只显示单数、金额显示 `***`。无 `finance.view` 时「总收入/总支出」的说明改为「销售额/销售成本（无查看资金权限，未含其他收支）」，不再把不含其他收支的销售额标成「销售额 + 其他收入」。
19. **切换统计区间不再跨区间混算利润**（`mobile/app/src/pages/Analytics.tsx`）：`load()` 开头**同步**执行 `setOther(null); setPurchase(null);`（旧代码只在请求失败时清），并让 analytics / finance / purchases 三路并行发出、统一受最新请求序号约束。旧代码财务路要等 analytics 回来才发、`OTHER_OUT → OTHER_IN` 还串行，且新销售额会与旧区间的其他收支相加——利润卡的分子分母来自两个区间。
20. **会话失效与超管退出统一清原生上下文**（`mobile/app/src/lib/app-context.tsx`、`mobile/app/src/App.tsx`）：401 回调与超管「退出」按钮的 `.finally()` 都调用 `bridge()?.clearAuthContext?.()`。桥内的 `clearAuthContext` 同时清 `imageBlobCache`，而旧代码只有 `logout()` 走这条路：设备被下线或令牌过期后，原生层保存的 `mobileToken`/`elevatedToken` 与旧账号的图片 blob 缓存留在手机上。
21. **供应商编辑页对齐客户编辑页**（`mobile/app/src/pages/Parties.tsx`）：新增 `loadError` 状态，加载失败（网络/403）或按列表检索 20 页仍找不到记录时，用 `<ErrorBox>` 阻断表单渲染并给出「该供应商不存在或已被删除」；`save()` 入口在防重入之后立刻 `if (readOnly) return;`。旧代码失败只 toast 一下、`loaded` 永远不置 true（页面卡在 Loading）或直接渲染空白表单，保存一次就把空值写成供应商名称。

### 二、Android / iOS 原生中危（第 22–24 项）

22. **WebView 证书错误严格判定**（`mobile/android/app/src/main/java/com/jherp/mobile/MainActivity.java`）：`onReceivedSslError` 改为 `error.hasError(SSL_UNTRUSTED) && !hasError(SSL_EXPIRED|SSL_IDMISMATCH|SSL_NOTYETVALID|SSL_DATE_INVALID|SSL_INVALID)` 才可能放行，并对 `error.getUrl()` 判空（空 URL 直接 cancel）。旧写法只看 `getPrimaryError() == SSL_UNTRUSTED`，证书过期/域名不匹配/尚未生效的「混合错误」里 primaryError 可能仍是 UNTRUSTED，于是内网地址上的过期或不匹配证书被一并放行。
23. **双端不再把数字主机名当内网**（`mobile/android/app/src/main/java/com/jherp/mobile/ServerStore.java`、`mobile/ios/App/App/ServerStore.swift`）：`isLocalNetworkHost` 的「无点主机名」分支排除纯十进制 `^\d+$` 与十六进制 `^0x[0-9a-f]+$`。`2130706433`、`0x7f000001` 是 `127.0.0.1` 的另一种写法，`Uri.parse` / Foundation `URL` 都不归一化；旧代码一律当局域网主机，明文 http 与自签证书豁免因此能落到实际指向公网的数字主机名上（JS 侧 `new URL()` 会归一化，故 `server-url.js` 不需改）。
24. **分享文件与 ZIP 会话并发安全**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：`shareFile` 的 `cleanupOldShares()` 与文件写盘整体迁入 `io.execute(...)`，`zipShareTransfers` 改用 `ConcurrentHashMap`。旧代码在调用线程上同步清理并按 64 MiB 上限写盘（一次分享卡住整个页面），而 `cleanupOldShares` 会淘汰空闲 ZIP 会话并删其临时目录——与 io 线程上的分块写入/完成校验并发，可能删掉另一个正在写的 ZIP。

### 三、低危 11 项（第 25–35 项）

25. **7 个接口的成功与全部早退错误响应统一 `Cache-Control: no-store`**（`src/app/api/settings/system-init/access/activity`、`export/excel`、`export/pdf`、`finance/orders/export`、`settings/backup`、`settings/backup/import`、`uploads/[filename]`）：共 53 处响应点改走 `noStoreJson(...)` / `withNoStore(auth.error)`，不再有裸 `NextResponse.json`；PDF 导出另有 5 个 499（客户端已断开）空响应显式补 `Cache-Control: no-store`。旧代码只给成功的大文件响应写头，401/403/404/413 的正文（含账套信息、权限缺口说明、备份文件限制）可被浏览器或中间代理缓存给下一个使用者。
26. **跨账套恢复同时锁源账套与目标账套**（`src/lib/tenant-backup.ts`）：新增 `withTenantBackupLocks(schemas, fn)`，账套列表去重后按**字典序**取 advisory lock（A→B 与 B→A 同时发起不会互相等成死锁），进程内串行化也按整张列表排队，取锁失败时把已拿到的锁反序全部释放。`restoreTenantBackup` 在跨账套时锁 `[目标, 源]`。旧代码只锁目标账套：恢复期间对源账套删除备份或定时备份触发的 `garbageCollectAttachments` 会删掉正在被拷贝的附件，恢复出一份缺附件的账套。同账套恢复退化为单锁，行为不变。
27. **邀请码面板补失败提示 + 北京时间**（`src/components/superadmin/InviteCodePanel.tsx`、`src/lib/business-date.ts`）：`load()` 在 `!res.ok` 时清空列表并提示「读取邀请码列表失败（HTTP xxx）」（旧代码只在 `res.ok` 时写列表，失败静默，看着像「邀请码全没了」）；有效期改用新增的 `formatBusinessDateTime`（UTC+8 拼 `YYYY-MM-DD HH:mm`），不再用浏览器本地时区的 `getFullYear()/getHours()`。
28. **Web 4 处异步提交补同步防重入锁**：`SalesOrderDetailView`（开票状态切换、作废共用一个 `orderBusyRef`）、`ProductsView` 与 `CustomersView`（导入各一个 `importBusyRef`）、`SuperAdminWorkspace`（新建主账号、启用/停用一个 `tenantBusyRef`）。这些函数原来只靠 `useState` 的 busy 标志，`setState` 要等下一次渲染才生效，双击或回车连发能在同一个 tick 里再进一次——重复建号会多建一套数据库空间，重复导入会让商品/客户重复建档。
29. **Web 两处列表加载丢过期响应**（`src/components/modules/AnalyticsView.tsx`、`src/components/modules/FinanceView.tsx`）：分别加 `loadSeq` / `flowSeq` 自增序号，落状态前比对，过期响应连错误提示一起丢弃。旧代码连续改区间或切页时，先发出的慢响应后回来会覆盖新数据。
30. **打印合计行不再印 `¥***`**（`src/components/print/PrintRenderer.tsx`）：新增 `yuanText()`，脱敏值 `***` 不前置 `¥`。旧代码在 `receivable_amount` 为空、合计金额因权限被剔除（NaN）时输出 `¥***`。
31. **商品编辑页先判权限再请求**（`mobile/app/src/pages/ProductEditor.tsx`）：`useEffect` 在 `!id || !can('products.view')` 时直接返回；保存后只有 `products.view` 才跳商品详情/列表（无权限时新增后回首页、编辑后留在原页）；条码查重（读 `/api/products`）与「条码已存在」确认框的「打开该商品」同样按权限短路；权限判断整体挪到 `!loaded` 之前，避免无权限时永久卡在 Loading 或发一个注定 403 的详情请求。
32. **紧凑开单「存并打印」要求 `sales.print` + `sales.view`**（`mobile/app/src/pages/SalesEditor.tsx`）：该按钮保存后要跳 `/sales/:id?print=1`（读销售详情），只有打印权限、没有销售查看权限的员工点下去会先建单再吃 403。
33. **确认框提交中不可关闭 + 设备下线防重入**（`mobile/app/src/components/ui.tsx`、`mobile/app/src/pages/Mine.tsx`）：`ConfirmSheet` 在 `busy` 时拦截遮罩点击、右上角关闭与 Android 返回键（`Sheet` 的三个关闭入口统一走 `close()`），取消按钮同时禁用；在线设备「强制下线」补 `kickBusyRef` 同步锁。
34. **核销超额提示不再泄露金额**（`mobile/app/src/pages/Finance.tsx`）：`hideAmounts` 为真时提示里不带 `¥xxx` 具体数字。旧代码在「隐藏金额」打开后仍把勾选单据的未结金额拼进 toast。
35. **桌面打印设置写入补锁定态校验**（`desktop/main.js`）：`save-print-options` 与 `save-printer-mappings` 在 `assertTrusted(event)` 之后再 `assertClientUnlocked()`。旧的闲置锁只挡住了界面，解锁遮罩下的主窗口仍可通过预加载桥发 IPC 改写打印选项与打印机映射。

### 四、验证（v2.1.94 本机实跑）

- `npm run typecheck`：0 错误（`tsc --noEmit -p .`，Prisma Client 重新生成）。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 的 `window.location.assign`，本版未触碰）。
- 全量 TS 单测：221 个测试文件**逐个单进程**跑通（本机 `RLIMIT_DATA` 2 GB，整批跑会被内核杀掉 esbuild 服务而出现大面积假失败，故按批拆分并每文件单独成进程），**0 失败**；新增 `tests/v2.1.94-low-risk-19.test.ts`（10 项）覆盖第 25–30、35 项，其中 `formatBusinessDateTime` 与多账套取锁语义是真跑逻辑断言。
- Node `.mjs` 单测：179 项 = 178 通过 + 1 跳过，0 失败（含 `tests/v2.1.58-mobile-version-policy.test.mjs` 的版本轨道对齐到 2.1.94 / App 2.1.53）。
- `mobile` 单测：156 项全通过（新增 `mobile/tests/v2.1.94-mobile-native.test.mjs` 12 项，覆盖第 17–24、31–34 项）；`mobile` `tsc -p app/tsconfig.json` 0 错误。
- **反向破坏验证**：把 5 处修复逐处改回旧写法（activity 路由裸 `NextResponse.json`、打印合计 `¥${...}`、跨账套只锁目标账套、盘点入口旧 `permission`、`zipShareTransfers` 回 `HashMap`），对应用例逐一转红；改回后全绿。
- 因为改了断言对象，同步更新了 5 处 v2.1.93 旧回归（Swift 无点主机名分支、盘点入口 `permission`、`SupplierEditorPage` 保存首行、`MainActivity` 的 `primaryError` 判定、`tenant-backup` 的 `release.assertLockAlive`）与 2 处 no-store 断言（`excel-export-route`、`item-master-filters`）。
- **未在本机执行**：真机（Android/iOS）、Windows 客户端实机、E2E、真实 PostgreSQL 多进程并发压测、生产构建（本机 `RLIMIT_DATA` 2 GB 仍会 OOM）。移动端的修复要等下一次打 App 包才在设备上生效（App 版本仍是 2.1.53 Build 2）。
### 五、31 项清单第一批 16 项（2 项高危 + 14 项中低危）

#### 高危 2 项

1. **八进制前导零 IPv4 绕过内网判定**（`mobile/android/app/src/main/java/com/jherp/mobile/ServerStore.java`、`mobile/ios/App/App/ServerStore.swift`）：IPv4 每段改为 `0` 或 `1`–`999`（不带前导零）；iOS 的 `guard` 增加 `!(part.count > 1 && part.hasPrefix("0"))`。`0192.168.1.1` 我们按十进制读成 `192.168.1.1`（判为私网、给明文 http 与自签证书豁免），系统解析器按八进制读成 `130.168.1.1`（公网）——同一串地址两边指向不同主机。`mobile/www/server-url.js` 的 `isPrivateIPv4` 与「无点主机名」分支同步同口径（设置页的明文警告也一致）。
2. **商品编辑页在只有 `products.edit` 时可渲染空表单并覆盖清空原商品**（`mobile/app/src/pages/ProductEditor.tsx`）：编辑态改为 `!can('products.edit') || !canViewProducts` 才提示权限不足，加载退回 `if (!loaded)`。详情接口 `GET /api/products/:id` 要 `products.view`，旧代码在缺该权限时跳过请求（`loaded` 永远 false）却已越过 `<Loading />`，渲染出一张全空表单，点保存就把原商品的名称/价格/库存写成空值。

#### 中危 9 项（第 3–11 项）

3. **收付款单金额超限返回 400**（`src/app/api/finance/orders/route.ts`）：`assertDocumentAmountWithinLimit` 在事务 `try` 之外抛 `Error`，路由的 `catch` 接不到 → 接口 500。改为 `exceedsDecimalLimit` 判定后直接回 400，措辞与上限文案（`MAX_DECIMAL_12_2_TEXT` 由 `src/lib/order-amount-limits.ts` 导出）不变。
4. **经营分析默认区间漏当天单据**（`src/app/api/analytics/route.ts`）：默认 `endDate` 由 `now` 改为东八区当日 `23:59:59.999`。业务日期落库是当日 `12:00+08:00`，每天 00:00–11:59 用 `now` 作上界时，今天已开的单据比 `now` 还「晚」，全部被排除。
5. **多规格父级库存汇总口径与溢出**（`src/app/api/products/route.ts`）：汇总改用 `v.initialStock ?? v.stockQty ?? 0`（旧 `||` 把「显式填 0」当缺失，静默用规格现存量顶替）；汇总后的 `initialStock` / `stockQty` 在写库前按 `MAX_DECIMAL_12_2` 校验，超限回 400（旧代码只校验单行金额，汇总溢出时 PostgreSQL 抛 22003、事务回滚成 500）。
6. **资金流接口不再重复读请求体**（`src/app/api/finance/route.ts`）：删掉 `req.clone()` 只为取 `flowType` 做鉴权的那次读取，改为 `readJsonBody` + `createFlowSchema.safeParse` 之后按 `parsed.data.flowType` 执行 `requirePermission`；鉴权仍在任何租户上下文与事务之前，且不再绕开 `readJsonBody` 的大小/格式限制。
7. **恢复备份的 TOCTOU**（`src/lib/tenant-backup.ts`）：锁外只查 `backup.schemaName` 算锁清单，拿到 `withTenantBackupLocks` 后在锁内重读记录（不存在即报「已被删除」、归属变化即拒绝）并解密 `.jhbak`。旧代码锁前就把记录与文件读完，取锁期间被 `deleteTenantBackup` / 定时备份轮转删掉的备份仍会被拿来覆盖目标库，或读到一半的文件。
8. **备份锁连接断开未标「锁已丢」**（`src/lib/tenant-backup.ts`）：`acquireTenantBackupDbLock` 增加 `releasing` 标志与 `client.on('end', ...)`，非主动关闭时置 `lockLostError`，所有主动结束统一走 `closeClient()`（先置 `releasing` 再 `end`）。旧代码只挂 `error`，被服务端/防火墙关闭时只有 `end` 事件，`assertLockAlive` 仍认为锁在手里。
9. **schema-provisioner 独占连接不接连接错误**（`scripts/schema-provisioner.mjs`）：`withClient` 参照 `prisma-migrator.ts` 开 `keepAlive`、挂 `c.on('error')` 记录异常，并在 `fn(c)` 前后 `assertConnected()`。`pg.Client` 是 `EventEmitter`，空闲被断开时没有监听器会升级成 `ERR_UNHANDLED_ERROR` 把整个 provisioner 进程带走。
10. **登录密码被写进 localStorage**（`src/lib/login-credentials.ts`、`src/app/login/page.tsx`）：`TenantLoginCredentials` 去掉 `password`，「记住账号」只存 `account` + `username`；`loadSavedTenantLogin` 读到带 `password` 的旧记录时返回前就地改写成只剩两个字段（旧密码从存储里抹掉）。同机任何脚本、扩展或下一位使用者打开 devtools 就能读到那份明文密码。
11. **打印净化与 iOS 内容规则表的 Fail-Open**（`mobile/ios/App/App/JHNativePlugin.swift`、`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`）：
    - `installOfflineContentRules` 改为 Fail-Closed：`WKContentRuleListStore.default()` 为空或规则编译失败时经 `onFailure` 直接回错误并清掉打印上下文，不再继续 `load()`（旧写法等于把「没有任何子资源拦截」的页面拿去排版）。
    - `PrintNavigationGuard.isAllowed` 的 `data:` 收紧为 `data:image/`（`data:text/html`、`data:image/svg+xml` 不再被放行）。
    - 双端 `sanitizePrintHtmlPass` 补 `<object\b[^>]*/?>`（自闭合/未闭合）、`data=` 属性、`srcset` 直接清空、`@import` 尾分号可选、`image-set(...)`；并把 CSS 十六进制转义先还原再匹配——`\75rl(...)` 就是 `url(...)`，旧规则按字面 `url(` 匹配会被绕过。

#### 低危 5 项

12. **9 个敏感接口补全 `Cache-Control: no-store`**（`settings/system-init`、`settings/system-init/access`、`device-sessions`、`device-sessions/[id]`、`uploads`、`auth/desktop-unlock`、`auth/verify-biometric-login`、`auth/device-recovery`、`superadmin/backups`）：全部响应（含 `auth.error`、权限失败、参数错误、413/500）统一改走 `noStoreJson` / `withNoStore`，需要写 cookie 的分支先造禁缓存响应再 `setSystemInitCookie`。
13. **原生打印不再按 PATH 找 PowerShell**（`desktop/native-print.js`）：改用 `path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')`。当前目录或被改写的 PATH 里的同名程序会先于系统目录被找到。
14. **只有成功才记新编译 DLL 的锚点 + 同目录串行**（`desktop/native-print.js`）：`rememberCompiledHash()` 只在子进程 `code === 0` 且 ps1 报成功时调用（旧代码在超时/被杀/报错分支也调用，把一次没说清结果的编译当成可信缓存）；`runNativePrint` 按缓存目录（`gdi-<源码哈希>`）串行化，前一次失败也继续排队。并发打印两张单时旧代码会让两个子进程同时编译同一个 `JhGdiPrint.dll`，并互相删掉对方正在读的 `job-*.json`。
15. **IPv6 ULA/链路本地前缀收紧**（双端 `ServerStore`）：改为完整 4 位首组加冒号 `^f[cd][0-9a-f]{2}:` 与 `^fe[89ab][0-9a-f]:`。旧写法 `startsWith("fd")` 会把 `fdzz::1` 这类非地址当成局域网，又漏掉 `fe90::`/`fea0::`/`feb0::`（同属链路本地 `fe80::/10`）。
16. **打印上下文与分享临时文件**（`mobile/ios/App/App/JHNativePlugin.swift`）：`presentPrint` 的完成回调里置空 `printWebView` 与 `printNavigationGuard`（旧代码一直挂着，切到后台也不释放）；`shareFileInternal` 的 Base64 解码与写盘移入 `zipTransferQueue`，写盘失败时把刚建的临时目录一起删掉。旧代码在 Capacitor 调用线程上解最大 64 MB 的 Base64 并写盘。

### 六、验证（v2.1.94 第二批本机实跑）

- `npm run typecheck`（`tsc --noEmit -p .`）：0 错误。
- `npm run lint`：0 错误，2 条既有 warning（`SettingsView.tsx` 的 `window.location.assign`，本批未触碰）。
- 全量 TS 单测：**223 个文件逐个单进程跑通，0 失败**（本机 `RLIMIT_DATA` 2 GB，按批拆分、每文件单独成进程）。新增 `tests/v2.1.94-b2-backend.test.ts`（9 项，第 3–10、12 项）与 `tests/v2.1.94-b2-desktop-native-print.test.ts`（4 项，第 13–14 项，含并发串行与「失败不记锚点」的真跑断言）。
- Node `.mjs` 单测：179 项全通过，0 失败。
- `mobile` 单测：166 项全通过（新增 `mobile/tests/v2.1.94-b2-mobile-native.test.mjs` 10 项，覆盖第 1、2、11、15、16 项；其中 IPv4/IPv6 正则从 Java 源码里抽出来在 JS 里真跑，打印净化规则按 Java 的 `replaceAll` 语义跑攻击字符串）；`mobile` `tsc -p app/tsconfig.json` 0 错误。
- **反向破坏验证 18 处**：把每处修复逐条改回旧写法（前导零 `\d{1,3}`、编辑页旧权限判断、`assertDocumentAmountWithinLimit` 回 try 外、`endDate: now`、`||` 汇总、`req.clone()`、恢复锁外解密、`const releasing`、去掉 `keepAlive`、`JSON.stringify(credentials)`、删 srcset 规则、`data:` 全放行、裸 `NextResponse.json`、`spawn('powershell.exe')`、失败也记锚点、去掉串行化、`^fe80`、去掉 WebView 释放），对应用例 18/18 全部转红，改回后全绿。
- 因为改了断言对象，同步更新 14 个测试文件里的旧回归断言：ProductEditor 权限分支（2 处）、Swift `PrintNavigationGuard` 的 `data:` 放行（3 处）、ServerStore IPv6 前缀（1 处）、`device-recovery` / `system-init-access` / `verify-biometric-login` 的 no-store 断言（3 处）、`desktop-unlock` 的 `auth.error`、`v2.1.13` 的密码保存与提示文案、`finance/orders` 的金额上限断言、`tenant-backup` 的锁清单字段、`native-print` 的 `powershell.exe`。
- **未在本机执行**：真机（Android/iOS）、Windows 客户端实机、E2E、真实 PostgreSQL 多进程并发压测、生产构建（本机 `RLIMIT_DATA` 2 GB 仍会 OOM）。移动端与原生修复要等下一次打 App 包才在设备上生效（App 版本仍是 2.1.53 Build 2）。

## v2.1.93（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.93`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。本版先收口 v2.1.92 复核后确认成立的 **12 项**问题（6 项权限脱敏/缓存 + 6 项实锤问题），随后又在同一版本内收口全仓审查清单里的 **13 项高危**（见第九节），再接着收口同一清单里**中危的前 16 项**（后端 6 + Web 6 + Electron 4，见第十一节）、**中危第二批 13 项**（见第十二节）与**低危最后 11 项**（见第十三节），随后又接住审查方新出的 35 项清单，收口其中**5 项高危 + 11 项后端/Web 中危**（见第十四节）；全部先按源码逐条核实、再改、再补回归单测。

### 一、权限与脱敏

1. **客户「校准欠款」入口前后端同口径**（`CustomersView.tsx`）：旧代码入口只判 `customers.recalcDebt`，而 `POST /api/customers/recalc-debt` 除该校准权限外还要求 `sensitive.customerDebt`（dry-run 会返回每家客户的改前/改后欠款）——只有校准权限的员工看得到按钮、点进去直接 403。现在前端按 `ADMIN || (customers.recalcDebt && sensitive.customerDebt)` 控制，与紧邻的「导出」按钮同一口径。
2. **收付款单详情附件上传**（`FinanceOrderManager.tsx`）：上传入口原来只判「未作废」，只有 `finance.view` 的只读用户也能看到；`uploadFiles(files, 'detail')` 自身不拦，若通过拖拽/粘贴触发，文件会先落到上传目录、写回 `PATCH /api/finance/orders/[id]` 才 403，留下没人引用的孤儿文件。现在入口补 `canMutate`（`finance.collect`/`finance.pay`），`uploadFiles` 对 `target === 'detail' && !canMutate` 直接早退并提示，不再发起上传请求。
3. **移动端消息中心「今日经营」**（`mobile/.../Mine.tsx`）：整张卡片按 `sales.view || analytics.view` 显隐；`unpaidAmount` 在无 `sensitive.unpaidAmount` 时被 `serializeForRole` 整字段剔除，旧代码把它传给 `<Amount>`（`Number(undefined ?? 0)`）渲染成假的 `¥0.00`，现在缺字段显示 `***`。
4. **移动端首页「最近单据」**（`mobile/.../Home.tsx`）：列表本身仍允许 `analytics.view` 查看，但「全部 ›」与单据卡片跳转需要 `sales.view`；旧代码一律可点，只有经营分析权限的用户点进去就是 403。现在无 `sales.view` 时不渲染「全部 ›」，单据项改为不可点击的展示块。
5. **移动端网页风格进货录入**（`mobile/.../Purchases.tsx`）：宽屏分支的「本单应付」用的是 `money(total)`，隐藏金额后仍印真实金额；改为 `<Amount value={total} hide={hideAmounts} />`，与同文件紧凑分支一致（同时移除不再使用的 `money` 导入）。
6. **Web 销售单详情「本单待收」**（`SalesOrderDetailView.tsx`）：按 `hasUserPermission(currentUser, 'sensitive.unpaidAmount') && order.unpaidAmount != null` 判断，无权限或字段缺失显示 `***`，不再把 `undefined` 传给 `fmtMoney`。
7. **客户对账单弹窗与打印区**（`CustomersView.tsx`）：期初欠款/期末欠款卡片、结算口径公式（含「客户当前累计欠款」提示）、表尾「欠款增减/期末结余」以及每行「欠款增减」全部按 `canSeeCustomerDebt` 门控；无权限时统一显示 `—` 并给出「欠款余额字段需『查看客户欠款』权限」的说明，不再出现 `期初 ¥0.00 … ＝ 期末 ¥0.00` 这种自相矛盾的假公式（新增 `stmtDebtText` 统一取值）。

### 二、导出响应缓存

8. **对账单导出错误分支禁缓存**（`src/app/api/finance/reconciliation/export/route.ts`）：成功的大文件响应本来就有 `Cache-Control: no-store`，但 `auth.error`、`finance.export` 权限失败、欠款权限失败与内层对账接口失败这 4 个分支是裸返回。现在统一 `withNoStore(...)`，与仓库 `src/lib/api-cache.ts` 的口径一致。

### 三、金额与数量上限

9. **金额/数量装不进列的问题**：新增 `src/lib/order-amount-limits.ts`，按 prisma 列定义给出 `MAX_DECIMAL_12_2 = 9_999_999_999.99`（`qty`/`amount`/`unitPrice`/单据金额）与 `MAX_DECIMAL_12_4 = 99_999_999.9999`（`unitRate`），以及 `assertLineAmountWithinLimit` / `assertDocumentAmountWithinLimit` / `assertQtyWithinLimit` / `assertUnitRateWithinLimit`。
   - `src/lib/order-units.ts` 的 `calculateOrderLineTotals`（销售建单/改单共用）在算钱处断言数量、换算率、「数量 × 换算率」与行金额，`lineNo` 由调用方传入，提示里带真实行号。
   - `sales/route.ts`、`sales/[id]/route.ts`、`purchases/route.ts`、`purchases/[id]/route.ts` 的 `qty` 补 `.finite().max(9_999_999_999.99)`、`unitRate` 补 `.finite().max(99_999_999.9999)`；进货建单/改单的行金额与单据应付合计、销售建单/改单的商品金额/折后金额/应收金额在写库前断言。
   - `purchases/returns/route.ts` 的退货数量补上限、退货金额合计断言；`products/route.ts` 的 `multiUnits.rate` 与 `variants.subPrices.rate` 补有限值与上限，`products/[id]/route.ts` 改商品时也校验辅助单位换算率（原来只校验了价格，`rate` 可传 `"abc"`/0/Infinity 进多单位 JSON）。
   - 超限一律 400 + 中文原因（`safeErrorMessage` 原样透出），不再让 PostgreSQL 抛 `22003 numeric field overflow` 变成 500。

### 四、文本字段长度上限

10. **单据文本字段长度上限**：新增 `src/lib/order-text-limits.ts`（明细备注 500、主表备注 1000——与销售单原有 `.max(1000)` 对齐、收货地址 300、物流公司/运单号/规格/货号/条码 100、单位/收货人/收货电话 50），在销售与进货的建单/改单 schema 里逐字段补齐；改前先核对过现有单测与 E2E 夹具，没有被上限误伤的合法输入。

### 五、前端健壮性（员工与角色保存）

11. **员工与角色保存**（`RolePermissionsManager.tsx`）：`handleSaveUser` 与 `handleSaveRole` 入口补 `if (saving) return;`（旧代码只有按钮 disabled，回车连按/慢网重复提交仍会发两个请求，创建用户会撞 username 唯一键），响应解析改为 `await res.json().catch(() => ({}))`（网关返回 HTML 错误页时不再直接抛出、连提示都没有），并补 `catch (err)` 弹 `appAlert`（对齐 `handleDeleteRole`）。

### 六、打印模板范围

12. **新建/导入/编辑共用一个字段范围**：新增 `src/lib/print-template-limits.ts`（`name ≤ 80`、`widthMm 20–600`、`heightMm 20–1000`、`marginTop/Bottom/Left/Right 0–150`、`footerHeightMm 0–150`）与 `src/lib/print-template-schema.ts`（`printTemplateFieldsSchema`），`print-templates/route.ts`、`print-templates/import/route.ts` 用 `.extend()` 各自补 `isDefault`/`layoutJson`，`print-templates/[id]/route.ts` 的 `toSafeNum` 也改用同一组常量；同名后缀截断由 `slice(0, 60)` 改为 `slice(0, PRINT_TEMPLATE_NAME_MAX)`。旧代码导入侧更严（name≤60、width 30–500、height≤600、margin≤50、footer≤80），导致「本系统导出的模板导不回来」。

### 七、测试与验证（本机实跑）

- 新增回归单测：`tests/v2.1.93-permissions-masking-limits.test.ts`（14 项，覆盖第 1、2、6、7、8、9、10、11、12 项，含 `calculateOrderLineTotals` 与上限断言函数的实测行为、`printTemplateFieldsSchema` 对「导出极值」的接收与边界外拒绝）与 `mobile/tests/v2.1.93-permissions-masking.test.mjs`（3 项，覆盖第 3、4、5 项）。
- **旧代码对照**：把源码 stash 回 v2.1.92 后重跑新单测，TS 侧 14 项中 12 项失败（仅"常量与 prisma 列定义一致"这类纯常量断言通过）、mobile 侧 3 项全失败，确认断言真的钉住了旧行为；恢复后全绿。
- 被本次修复改变形态的旧断言（语义不变，逐条核对新源码）：`tests/v2.1.91-list-summary-variant-analytics-permissions.test.ts`（校准欠款双重权限）、`tests/v2.1.91-print-debt-batch-accounts-views.test.ts`（附件入口带 `canMutate`）、`tests/purchase-variant-inventory.test.ts`（进货行金额先落局部变量再断言）、`tests/v2.1.58-mobile-version-policy.test.mjs`（版本号 2.1.93）。
- 数字：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `SettingsView.tsx` 警告）；TS 单测 **1192 项 = 1162 通过 + 30 跳过，0 失败**（分 5 批 `--test-concurrency=1` 跑，避开容器 `RLIMIT_DATA` 2GB）；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**；`mobile` 下 `node --test tests/*.test.mjs` **110 项全通过**；`mobile` 的 `tsc -p app/tsconfig.json` 仍有 1 处**既有**未使用变量告警（`Analytics.tsx` 的 `clearAnalyticsDailyCache`，本版未触碰）。

### 八、已知边界

- 真库集成、E2E、Windows/iOS 实机与生产构建未在本机执行（与 v2.1.92 相同：容器 `RLIMIT_DATA` 2GB 让 `next build` OOM）。
- 本版的金额上限是「列定义上限」而非业务建议值：单行金额接近 `¥9,999,999,999.99` 时仍会放行，只是不再出现 500。

### 九、13 项高危收口（同一版本续修，不改版本号）

在上一批 12 项之上，又把一份 53 项全仓审查清单里的 **13 项高危**逐条核实并修完，全部补了回归单测。

1. **Windows 客户端打包缺 `print-sandbox.js`**（`desktop/package.json`）：`main.js` 启动第 8 行就 `require('./print-sandbox')`，但 `build.files` 没有这一项——`npm run build:win` 出来的安装包一启动就崩（开发态因为文件就在目录里，看不出问题）。现补进 `build.files`，并新增一条「`main.js` 的每个本地 `require` 都必须在打包清单里」的回归断言，防止下一个模块重犯。
2. **无进货价权限改单把整单单价清零**（`PurchasesView.tsx` + `PUT /api/purchases/[id]`）：接口按 `sensitive.purchasePrice` 把明细 `unitPrice` / `amount` 整个剔除，前端 `String(undefined)` 进表单、保存时 `Number('') || 0` 落库——一张 ¥1,000 的进货单被改成 ¥0，应付与库存成本一起被清空。前端：编辑入口改为 `purchases.edit && sensitive.purchasePrice`（`openEditOrder` 自身也拦），两处 `String(it.unitPrice)` 改判空；后端：按「商品+规格+单位+换算率」沿用原单单价，新增行或改了单位（无法确定原价）直接 400 拒绝，并为无权用户保留原备注的同一套思路。
3. **销售改单切客户的回滚绕过软删除闸门**（`PUT /api/sales/[id]`）：切客户时原单欠款要从**原**客户账上回滚，旧代码只校验新客户 `isActive`，原客户已软删除时余额被写回一份列表与对账都看不见的档案。现在 `lockCustomers` 之后重读原客户，按回滚方向（退货单相反）调 `editPartyBalanceBlockReason('customer', oldCust, ±rollbackDebt)`。
4. **进货改单切供应商的同类问题**（`PUT /api/purchases/[id]`）：`lockSuppliers` 后重读原供应商，`oldUnpaid > 0` 时按 `-oldUnpaid` 拦。
5. **商品导入多规格覆盖更新漏了备注权限**（`src/app/api/products/import/route.ts`）：单规格分支早已判 `sensitive.customerAddress`，多规格分组更新那一行漏了，无权限的员工导入就能把既有隐藏备注覆盖掉。现对齐。
6. **进货录入 Alt+S 重复入库**（`PurchasesView.tsx`）：快捷键直接调 `handleSavePurchase`，绕过了按钮的 `disabled`，请求返回前再按一次就是两张进货单、两倍库存与应付。加同步 `savingRef` 锁（入口判、开始时置、`finally` 复位）。
7. **收付款单保存/附件的错误被吞**（`FinanceOrderManager.tsx`）：`handleSave` 只有 `finally` 没有 `catch`，网络中断时表单停在原处、按钮恢复，用户以为没保存成功、其实请求可能已入库；`uploadFiles` 同样。现补齐 `catch` 弹 `formError` / `appAlert`，并给 `handleSave` 加 `savingRef` 防重入（Alt+S / Alt+D 同一条路径）。
8. **移动端「库存查询」入口与页面权限不一致**（`mobile/.../Home.tsx`、`Functions.tsx`、`Products.tsx`）：该页实际读 `GET /api/products`（要 `products.view`），入口却按 `inventory.view` 放行——只有库存权限的员工点进去就是一串 403。入口改按 `products.view`，页面与商品详情页在无权限时直接给提示、不发请求；列表行/扫码/更多菜单的详情跳转统一走 `openProductDetail`。
9. **移动端经营分析的 403 风暴**（`mobile/.../Analytics.tsx`）：趋势图逐日汇总要 `sales.view`，无权限时旧代码仍发 2×7 或 2×30 个 `/api/sales` 请求，每个都 403。现在无 `sales.view` 时不调用 `loadDailySales`，卡片显示「没有查看销售权限」而不是一直转圈。
10. **移动端单据文字/打印把「看不到」印成 `¥0.00`**（`order-summary.ts`、`documents.ts`、`DocumentActions.tsx`、`Purchases.tsx`、`SalesDetail.tsx`、`src/lib/print-geometry.ts`、`src/components/print/PrintRenderer.tsx`）：`orderTextSummary` 与 `purchaseToPrintable` 收下 `canSeeUnitPrice` / `canSeePayable` / `canSeeUnpaid`，被权限剔除或无权时单价、行金额、应付、实付、未付统一输出 `***`（打印侧沿用 v2.1.91 的「未知印 —」口径）；`printCellText` 对非有限金额输出 `***`，小计/合计也不再印 `¥0.00`。有值时输出与旧版逐字一致。
11. **Android `printHtml` 加固**（`JHNativePlugin.java`）：HTML 长度上限 1,000,000 字符 + 净化（去 `script`/`iframe`/`frame`/`object`/`embed`/`meta`/`link`/`base`、`on*` 内联事件、`javascript:`/`vbscript:` 与所有非 `data:image/` 的 `src`/`href`/`url()`），WebView 侧 `setBlockNetworkLoads(true)`、`setBlockNetworkImage(true)`、`setAllowFileAccess(false)`、`setAllowContentAccess(false)`，并覆写两个 `shouldInterceptRequest` 只放行 `data:image/` 与 `about:blank`（其余返回空响应）。
12. **Android 8 个敏感原生方法补来源校验**（同文件）：`openServerSettings`、`shareFile`、`beginShareZipTransfer`、`appendShareZipChunk`、`completeShareZipTransfer`、`cancelShareZipTransfer`、`printPdf`、`printHtml` 全部先过 `requireBundledPage`（仅 `https://localhost/erp/…`），不再是「谁调用都干活」。
13. **iOS 同一批 8 个方法 + `printHtml` 净化**（`JHNativePlugin.swift`）：同样先过 `requireBundledPage`，`printHtml` 加长度上限与同一套标签/外链净化后再交给 `UIMarkupTextPrintFormatter`。

**测试与验证（本机实跑）**

- 新增回归单测：`tests/v2.1.93-high-risk-desktop-orders-masking.test.ts`（10 项：打包清单反查、进货价权限、改单两侧闸门、导入备注、两处前端防重入与补 `catch`，以及 `printCellText` / `printMoneyText` 的行为断言）与 `mobile/tests/v2.1.93-high-risk-mobile.test.mjs`（9 项：移动端权限门控、`orderTextSummary` 的金额脱敏行为断言、Android/iOS 原生源码断言）。
- 被本次修复改变形态的旧断言（语义不变，逐条核对新源码）：`tests/v2.1.91-logout-cookie-image-cache-invites.test.ts`（`DocumentActions` 多传脱敏 prop，断言改成邻接匹配）、`tests/v2.1.93-permissions-masking-limits.test.ts`（进货改单先解析 `unitPrice` 再算行金额）。
- 数字：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `SettingsView.tsx` 警告）；TS 单测 **1202 项 = 1172 通过 + 30 跳过，0 失败**（分两批 `--test-concurrency=1` 跑）；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**；`mobile` 下 `node --test tests/*.test.mjs` **119 项全通过**；`mobile` 的 `tsc -p app/tsconfig.json` 本版 0 错误（顺手去掉 `Analytics.tsx` 里既有的未使用导入）。

### 十、本批已知边界

- Android / iOS 原生改动只有**源码断言**单测：本机没有 Android SDK 与 Xcode，`javac` / `gradlew` / `xcodebuild` 均未执行，真机打印与分享路径要等下一次打包验证。
- 移动端 DOM 断言覆盖了入口门控与打印/文字脱敏的取值逻辑，但没有在真机上跑 React 渲染快照。

### 十一、中危第一批 16 项（后端 6 + Web 6 + Electron 4，同一版本续修）

53 项全仓审查清单里「中危」的前 16 项逐条对着源码核实后修完，均补回归单测。版本号仍为 `2.1.93`，无表结构/环境变量变化。

**后端（并发与错误出口）**

1. **客户 PATCH 的两处竞态**（`src/app/api/customers/[id]/route.ts`）：
   - 只要请求带非空 `name`（= 要改名），事务第一句就先取 `jh-erp:customer-name-unique` 咨询锁，再按**锁后**全量名称查重。旧代码用事务外的 `existing.name` 决定「要不要取锁」——并发改名时快照说没变就不取锁，两次改名各自写入，重名检查完全失效。
   - 持锁重读后，`locked.isActive !== true && softDeleteChange !== 'restore'` 一律 400（`CUSTOMER_INACTIVE`）。旧代码只在「本次就是删除」时校验，改电话/改专属价会顺手写进一个已软删除的档案，之后「恢复档案」会带出一份来历不明的数据。
2. **商品 PATCH 的软删除闸门**（`src/app/api/products/[id]/route.ts`）：事务内那条 `FOR UPDATE` 现在同时读 `is_active`，`!lockedProduct?.isActive && body.isActive !== true` 直接 400（`PRODUCT_INACTIVE`）。旧代码只看事务外快照，并发删除之后这次保存仍会改库存、改价格、加规格并写库存流水。
3. **商品导入的锁前快照 TOCTOU**（`src/app/api/products/import/route.ts`）：形态/软删除闸门改为 `lockProducts` 之后按锁定 ID 重新读 `isActive` 与 `hasMultiSpec` 再判定；`currentProducts` 只继续用于身份/条码查重。
4. **销售单开票/打印标记的事务化**（`src/app/api/sales/[id]/route.ts`）：非作废分支改为事务内先 `SELECT ... FOR UPDATE`，持锁重读状态/类型后只写状态字段，`updatedAt` 取**锁定行自己的值**。旧代码在事务外读 `existing` 再把旧 `updatedAt` 回写：期间单据被作废时标记照样写进作废单，`updatedAt` 被改回旧值还会让改单的并发冲突检测失效。
5. **原始 `err.message` 不再直出**：`superadmin/backups`（备份/恢复两处）、`products/import`、`sales/import` 的兜底错误统一走 `safeErrorMessage(err, …)`——内部异常（连接串、SQL、绝对路径）只留服务端日志。
6. **账套备份/恢复的跨进程互斥**（`src/lib/tenant-backup.ts`）：进程内队列挂到 `globalThis`（Next.js 多 chunk 各持一份模块实例的老问题），再叠加一条独立连接上的会话级咨询锁 `pg_try_advisory_lock(hashtext('jh-erp:tenant-backup:<schema>'))`；`runDueTenantBackups` 用非阻塞模式取锁（拿不到就跳过），**取到锁后重查 `isBackupDue`** 再真正备份，避免多实例重复备份/重复轮换；轮换放在锁外，避免与 `deleteTenantBackup` 的锁嵌套。

**Web 前端**

7. **进货单打印的脱敏金额**（`print-geometry.ts` / `print-template.ts` / `print-native-layout.ts` / `PrintRenderer.tsx`）：新增 `sumKnownAmounts`，任一行 `amount` 缺失（权限剔除）时本页小计/整单合计为「未知」，HTML 与 Windows 原生 GDI 两条打印路径都印 `***`；`printCellText` 的单价/金额改走 `printMoneyText`（`Number(null)` 是 0，旧写法把脱敏的 `null` 印成 `0.00`）。
8. **导航与资金悬浮菜单**（`ErpWorkspace.tsx`）：手机底部导航改走 `hasModuleAccess` 过滤；「收款 +」「付款 +」「客户对账」「供应商对账」分别按 `finance.collect` / `finance.pay` / `sensitive.customerDebt` / `sensitive.supplierDebt` 显隐（旧代码对能进资金页的人都显示，点下去才 403）。`FinanceOrderManager` 无建单权限时不再初始化为空白表单（`initialView === 'create' && canMutate`）。
9. **资金单据「修改备注」**（`FinanceOrderManager.tsx`）：入口补 `sensitive.customerAddress`（服务端 `PATCH /api/finance/orders/[id]` 本来就 403，前端却让人点进去看空值、保存一次就把真实备注清空）。
10. **采购退货的供应商加载**（`PurchaseReturnManager.tsx` + `GET /api/purchases/returns`）：有 `suppliers.view` 才拉 `/api/suppliers`；没有时改用 `?sourceOrders=1&supplierOptions=1` 返回的「有已完成采购单的供应商」最小选项（只有 id 与名称）。`chooseSupplier` 补 `AbortController` + 请求序号，快速换供应商时旧响应不会覆盖新供应商的可退单列表。
11. **工作台**（`DashboardView.tsx`）：今日/本月销售与毛利卡片按 `sales.view || analytics.view` 展示（两者都没有时接口返回的是全 0 空汇总，旧代码渲染「今日销售额 ¥0.00」等于谎报今天没卖东西）；客户电话按 `sensitive.customerPhone`，无权限显示 `—` 而不是「未留电话」。
12. **异步写操作的 catch 与防重入**：`SettingsView`（`saveSettings` + `executeSystemInit`，初始化是不可逆写操作且旧代码没有 `catch`）、`PrintTemplatesManager`（导入模板）、`TenantBackupPanel`（读列表/存策略/立即备份）、`InviteCodePanel`（新建邀请码 + 读列表）、`RolePermissionsManager`（重设密码）、`ProductEditor`（`handleSave`）、`SalesOrderListView`（`handleImportSales`）统一补 `catch` 弹窗提示（含 `res.json().catch(() => ({}))`）与 `savingRef`/`importingRef` 之类的同步防重入锁。

**Electron 桌面端**

13. **锁定态拦截**（`desktop/main.js`）：新增 `assertClientUnlocked()`，`get-printers`、`print-html`、`print-native`、`export-pdf`、四个剪贴板/图片保存、四个分块 ZIP 共 13 个 IPC 入口在锁定态直接抛错；`desktop-idle-auth-context` 改用 `trustedServerDetails(event)`（只认当前账套页面，本地 setup 页不算）并拒绝锁定态调用——旧代码锁屏时也能把这台客户端要校验的账套账号改掉。
14. **默认 session 权限默认拒绝**：`app.whenReady()` 里给 `session.defaultSession` 装 `setPermissionRequestHandler` + `setPermissionCheckHandler`，只放行 `clipboard-sanitized-write` / `fullscreen`，其余（摄像头、麦克风、定位、通知、剪贴板读取）一律拒绝。
15. **解锁校验禁止重定向**：`verifyDesktopAccountPassword` 的 `fetch` 补 `redirect: 'error'`——307/308 会把 POST 的明文密码与 Cookie 原样转发到新地址。
16. **锁定态进加密存储**：`idleLockLocked` / `idleLockPinFailures` / `idleLockPinLockUntil` 迁进 `idleLockConfigEncrypted`（safeStorage，`desktop/idle-lock.js` 的 `normalizeIdleLockConfig` 增加 `locked` / `pinFailures` / `pinLockUntil` 并做范围校验）；升级时清掉旧明文键。解密失败、密文与明文 `idleLockEnabled` 不一致都按**锁定态**处理。

**测试与验证（本机实跑）**

- 新增 `tests/v2.1.93-medium-batch1-locks-masking-desktop.test.ts`（16 项，一项对应一条）：打印金额取值为**行为断言**（`printCellText` / `sumKnownAmounts` / `paginatePrintTemplate` 的本页小计 NaN / 原生版面不含 `¥NaN` 且含 `***`），`normalizeIdleLockConfig` 的锁定态与计数钳位也是行为断言；其余为源码契约断言。
- **反向破坏验证（先红后绿）**：临时去掉客户 `CUSTOMER_INACTIVE` 闸门、把 `printCellText` 的判空改回 `Number.isFinite(Number(...))`、删掉 `print-html` 的 `assertClientUnlocked()`、去掉定时备份的 `isBackupDue` 重查，对应 4 项立即变红；恢复后 16/16 全绿。
- 被本次修复改变形态的旧断言（语义不变，逐条核对新源码）：`tests/v2.1.25-security-fixes.test.ts` 与 `tests/v2.1.91-edit-guards-desktop-and-rename.test.ts`（客户 PATCH 锁后闸门位置）、`tests/v2.1.90-analytics-dashboard-date-security.test.ts`（导入闸门改为持锁后重读）、`tests/v2.1.81-lock-order-and-guards.test.ts`（`sales_orders` 主单据锁由 2 条变 3 条，新增开票/打印标记那条）、`tests/v2.1.91-list-summary-variant-analytics-permissions.test.ts`（开票/打印标记改为锁后判定 + 错误码映射）、`tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts`（毛利卡片多一个 `canSeeSalesData`）、`tests/v2.1.91-print-debt-batch-accounts-views.test.ts`（`saveSettings` 的 finally 多一行 `savingRef`）。
- 数字：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `SettingsView.tsx` 警告）；TS 单测按 6 批 `--test-concurrency=1` 跑，**1173 通过 + 30 跳过、0 代码级失败**；唯一未在批内跑完的 `tests/v2.1.93-permissions-masking-limits.test.ts`（14 项）因容器线程/内存限制（`fatal error: newosproc` → esbuild 服务退出）单独重跑 **14/14 全绿**；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**。

**本批已知边界**

- 账套备份的**跨进程**咨询锁只做了代码级验证：本机没有可多连接的真实 PostgreSQL（PGlite 的 socket 服务把所有连接复用一个会话，会话级咨询锁在同一会话里可重入，因此验证不出互斥效果）。同 `TOPIC` 里记录的老问题——多进程真实 PostgreSQL 并发压测仍未做。
- 桌面端 13 个 IPC 的锁定拦截、默认 session 权限、`redirect: 'error'` 都只有源码断言；本机没有 Windows/Electron 运行环境，真机锁屏行为待打包验证。

### 十二、中危第二批 13 项（移动端 9 + Android/iOS 原生 4，同一版本续修）

53 项全仓审查清单里中危的剩下 13 项（移动端 9 + 原生 4），逐条按源码核实后修完并补回归单测。版本号仍为 `2.1.93`，移动端仍 `2.1.53`；无表结构、无环境变量变化。

**移动端：入口与权限**

1. **对账入口与按钮补欠款权限**（`Home.tsx`、`Functions.tsx`、`Parties.tsx`）：`GET /api/finance/reconciliation` 除 `finance.view` 外还要 `sensitive.customerDebt`（或 `sensitive.supplierDebt`）。旧代码的入口模型只有一个 `permission` 字段，对账只按 `finance.view` 放行，无欠款权限的员工点进去就是 403。新增 `mobile/app/src/lib/entries.ts` 的 `canSeeEntry`：入口可以声明 `requiresAny`（任一权限即可），首页宫格与功能列表统一走它；客户列表「对账单」、客户详情「对账」、供应商「对账」三处按钮改成 `finance.view && 对应欠款权限`。
2. **盘点入口与列表**（`Functions.tsx`、`Inventory.tsx`）：盘点列表读 `GET /api/inventory?tab=stocktakes`（要 `inventory.view`），新建盘点 `POST /api/inventory` 只要 `inventory.stocktake`。入口改为「库存查看或盘点任一」，列表页无 `inventory.view` 时**不发请求**并说明「仍可新建盘点」；新建页的「选择商品 / 扫码盘点」走的是 `GET /api/products`（`products.view`），无权限时整条工具条换成提示，`ProductPicker` 也不再渲染。
3. **跨模块快捷跳转补目标页面权限**：销售详情的客户名（`customers.view`）、销售开单「查看历史单据」与保存后的详情跳转（`sales.view`，无权限时新单清空/改单回首页）、进货紧凑样式「返回列表」与保存后的详情跳转（`purchases.view`，无权限时回首页）、商品查价结果行（`products.view`，统一走 `openProduct`）、库存预警行（统一走 `openProductDetail`）、消息中心提醒卡片（按目标页面权限决定可点/不可点）、商品编辑的供应商选择器（`suppliers.view`）。

**移动端：健壮性与口径**

4. **经营分析失败态**（`Analytics.tsx`）：旧写法 `{!data && !error ? <Loading/> : (KPI)}` 在接口 403/失败时回退渲染一套 `¥0.00` 的假 KPI；改为 `{!data ? (error ? null : <Loading/>) : (KPI)}`，错误只由 `ErrorBox` 表达。
5. **金额脱敏补全**（`SalesEditor.tsx`、`LineItems.tsx`、`WebEntry.tsx`）：「折后金额」「本单应收」「商品金额」「整单优惠」「全额收款」「本单欠款」与三种样式的行金额全部换成 `<Amount value={...} hide={hideAmounts} />`——旧代码用 `money()` 直接印，首页「隐藏金额」打开后这些位置仍是真实数字。
6. **进货合计与后端同口径**（`Purchases.tsx`、`lib/order-lines.ts`）：新增 `purchaseOrderTotal`，逐行 `round2(数量 × 单价)` 后累加再 `round2`，与 `POST/PUT /api/purchases` 的 `payableAmount`（每行 `round2(qty * unitPrice)` 再求和）一致；旧的「整单未取整求和再取整」在分位单价上会差 0.01 元。
7. **多规格商品规格全停用**（`WebEntry.tsx`）：`hasMultiSpec && active.length > 0` 的旧条件在「规格全部停用」时落进单规格分支，以 `variantId: null` 把这种商品塞进明细行。现在只要 `hasMultiSpec` 就走多规格分支，`active.length === 0` 时在联想列表里显示「该多规格商品暂无可用规格」、回车直选给出 toast 并拦住。
8. **防重入与防竞态**：5 处保存函数首行加 `if (saving) return;`（进货新建、收付款新建、日常收支「记一笔」、客户编辑、供应商编辑）；3 处异步查询改用请求序号，旧慢响应不再覆盖新状态——收付款切换往来单位拉未结单据（`unpaidSeq`）、对账单切月份（`loadSeq`）、经营分析切时间范围（`loadSeq`，含其他收支与进货汇总两个附加请求）。
9. **客户编辑页加载失败**（`Parties.tsx`）：旧代码失败时只 toast 一下、`loaded` 永不置 true，页面永久卡在 `<Loading />`；改为 `load` 回调 + `loadError`，失败渲染 `<ErrorBox error={loadError} onRetry={load} />` 并可重试。

**Android（10、11）**

10. **关闭自动备份**（`AndroidManifest.xml` + 新增 `res/xml/data_extraction_rules.xml`、`res/xml/backup_rules.xml`）：`android:allowBackup="false"`，并按 Android 12+ 与 11 及更早两套规则排除全部域（WebView 缓存 `app_webview/`、`jh_app_prefs`、令牌与生物识别凭据所在的 sharedpref/database）——旧配置把服务器地址、登录令牌与 WebView 缓存一起交给云备份/换机迁移。
11. **明文与证书**：移除冗余的 `android:usesCleartextTraffic="true"`；`network_security_config.xml` 的 base-config 只保留系统 CA（旧配置无条件信任用户安装的 CA，等于任何装过用户 CA 的手机都能解开全部公网 HTTPS），用户 CA 只保留在可静态声明的局域网域名（`localhost`/`127.0.0.1`/`::1`/`*.local`）；新增 `ServerStore.blockedCleartextRequest` 与 `MainActivity.LocalNetworkWebViewClient`（继承 Capacitor 的 `BridgeWebViewClient`）：非局域网 `http://` 的子资源返回空响应、顶层跳转直接拒绝，`onReceivedSslError` 只对局域网地址的 `SSL_UNTRUSTED`（自签名）放行；`testServer` 对局域网自签名 HTTPS 用 `ServerStore.localSelfSignedSocketFactory()` 兜底重试一次（公网地址不会进入该分支）。

**iOS（12、13）**

12. **生物识别直登不再阻塞主线程**（`JHNativePlugin.swift` 的 `getBiometricLoginCredential`）：`SecItemCopyMatching` + `kSecUseOperationPrompt` 会同步等到用户完成指纹/人脸验证，主线程上等就是 Watchdog（0x8badf00d）。现在 URL 校验（`requireBundledPage` + 已保存服务器地址）仍在主线程先做完，Keychain 读取与验证派发到 `DispatchQueue.global(qos: .userInitiated)`，结果用同一个 `call` 回报。
13. **分享 ZIP 的临时文件与并发**（同文件 `beginShareZipTransfer`）：临时文件创建时带 `attributes: [.protectionKey: FileProtectionType.complete]`（与 `shareFile` 的 `.completeFileProtection` 同口径，锁屏后读不到整张单据/对账单）；并发会话上限 2 个（`maxConcurrentZipTransfers`），超限明确报错，先清理过期会话再判上限。

**此外：修掉一个挡住本批校验的问题**

- `cf914d8` 给 `src/lib/print-template.ts` 加了 `import { sumKnownAmounts } from './print-geometry'`（无扩展名）。Next.js 打包没问题，但 Node 直接运行解析不了，`mobile/tests` 下 3 个 import 到 print-template 的单测文件（v2.1.14 / v2.1.15 / v2.1.16，共 35 项）在 `node --test` 下整体报 `ERR_MODULE_NOT_FOUND`。现在把 `MASKED_MONEY_TEXT` / `isKnownAmount` / `sumKnownAmounts` 抽到纯 JS 的 `src/lib/print-amounts.mjs`（附 `print-amounts.d.mts` 类型声明），`print-geometry.ts` 再导出保持既有导入路径不变，`print-template.ts` 只从 `.mjs` 取值——实现仍然只有一份。

**测试与验证（本机实跑）**

- 新增回归单测：`mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs`（18 项，一项对应一条并含行为断言：`canSeeEntry` 的四种组合、`purchaseOrderTotal` 的 0.125×3=0.39 尾差口径、`sumKnownAmounts` 的 NaN 语义）与 `tests/v2.1.93-print-amounts-module.test.ts`（4 项：金额判定的行为断言 + `print-template.ts` 不再有 Node 解析不了的导入）。
- **反向破坏验证（先红后绿）**：把进货合计改回旧的整单取整、去掉供应商「对账」的欠款权限、把 `allowBackup` 改回 `true`、去掉 ZIP 临时文件的 `.completeFileProtection`，对应 4 项断言立即变红；恢复后全绿。
- 数字：`mobile` 下 `node --test tests/*.test.mjs` **137 项全通过**（本批 +18；此前 119 项因上面那条导入问题只能跑到 110 项）；`mobile` 的 `tsc -p app/tsconfig.json` **0 错误**；`npm run typecheck` **0 错误**；`npm run lint` **0 错误**（2 条既有 `SettingsView.tsx` 警告）；TS 单测按 4 批 `--test-concurrency=1` 跑，**1222 项 = 1192 通过 + 30 跳过，0 失败**；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**。

**本批已知边界**

- Java 与 Swift 侧只做了源码级验证：本机容器没有 JDK 与 Xcode，编译、真机与打包验证要等下一次出包（与历次相同）。移动端的修复同样要等下一次打 App 包才生效。
- Android 收紧用户 CA 之后，**局域网私有 IP + 自签名 HTTPS** 这个组合依赖两层兜底：WebView 主框架走 `onReceivedSslError` 放行、「测试连接」走局域网专用 SSL 工厂。WebView 对子资源证书错误的上报行为在各版本上并不一致，若该组合下接口请求整片失败，请改用 `http`（局域网明文仍受支持）、`.local` 主机名，或把该 CA 装成系统 CA——这一点已写进 `network_security_config.xml` 的注释。用户 CA 对公网 HTTPS 的信任确实不再有，是有意的收紧。

### 十三、低危最后 11 项收口（53 项全仓审查清单收尾，同一版本续修）

53 项全仓审查清单里最后的 11 项低危逐条按源码核实并修完（前 42 项 = 13 高危 + 16 中危第一批 + 13 中危第二批已在同一 `2.1.93` 内收口）。版本号仍为 `2.1.93`，移动端仍 `2.1.53`；无表结构、无环境变量变化，备份镜像新增 `python3` 运行依赖（见第 4 项）。

1. **多规格商品导入更新默认单位**（`src/app/api/products/import/route.ts`）：分组覆盖更新原先写 `groupDefaults.defaultSalesUnit ?? first.primaryUnit`，默认单位为空时被回填成主单位，改主单位后默认单位就过期；现在直接写解析结果（可为 `null`），与单规格更新 `hasValue ? { defaultSalesUnit } : {}` 同口径。
2. **敏感认证接口统一禁缓存**（`auth/2fa`、`auth/password`、`auth/reauth`、`auth/reauth/activity` 4 条路由）：所有错误、状态分支（含 `auth.error`、`readJsonBody` 失败响应）统一改走 `noStoreJson(...)` / `withNoStore(...)`，响应头统一为 `private, no-store, max-age=0`，不再有裸 `NextResponse.json` 漏掉 `no-store`。
3. **Webhook / SMTP 公网地址判定复用 128-bit CIDR 二进制校验**（`src/lib/access-guard.ts` 新增 `isPublicUnicastIp`，`notifications.ts` 与 `notification-mail.ts` 复用）：修掉 IPv6 文本前缀 `/^[23]/` 放行压缩写法 `2::1` / `3::1`（实际落在 `0000::/8`）的绕过；IPv4 补齐文档保留段 `192.0.2.0/24`（TEST-NET-1）与 `192.88.99.0/24`（6to4 中继任播）；SMTP 的 `resolvePublicSmtpAddresses` 改为先 `isIP(normalized)` 判 IP 字面量、再做域名保留后缀检查，IPv6 字面量不再因不含「.」被误杀。
4. **备份/恢复 HMAC 密钥不再进 argv**（`backup/backup.sh`、`restore.sh`、新增 `backup/hmac-sha256.py`、`backup/Dockerfile` 安装 `python3`）：告警签名（`-hmac "$secret"`）与备份 MAC（`-macopt hexkey:$MAC_KEY`）改为 python3 helper 从环境变量 `BACKUP_ALERT_SECRET` / `BACKUP_ENCRYPTION_KEY` 读取密钥、stdin 或文件传数据，密钥不再出现在 `/proc/<pid>/cmdline` 与命令审计日志；派生密钥算法与输出格式不变，旧备份的 `.mac` 仍可校验。**部署提示：需重建 backup 镜像（新增 python3）。**
5. **默认日期、快捷区间与展示统一走 Asia/Shanghai 业务日期**（`FinanceOrderManager.tsx`、`FinanceView.tsx`、`ReconciliationView.tsx`、`CustomersView.tsx`、`ConflictResolutionModal.tsx`、`TenantBackupPanel.tsx`）：当天默认值用 `formatBusinessDate(new Date())`，月度/对账快捷区间用 `currentBusinessMonth()`，对账单默认区间为「业务当月 1 日 → 业务今天」，冲突时间与备份时间用 `timeZone: 'Asia/Shanghai'` 展示，不再受浏览器/容器本地时区影响。
6. **移动端图片加载失败后可重试**（`mobile/www/erp-mobile-bridge.js`）：`catch` 块移除 `src` 后同时 `delete image.dataset.jhMobileImageSource`，同一个 `<img>` 再次设置同一地址时会重新拉取（旧代码命中来源标记直接 `return true`，图片永久空白）。
7. **打印沙箱加固**（`desktop/print-sandbox.js`、`desktop/main.js`）：`style` 属性改为按属性边界匹配 `(?:^|[\s"'/])style\s*=`，堵住 `<div/style=...>`、`<div"style=...>` 这类无空白分隔绕过；`printWin` 与 `pdfWin` 创建后统一调用 `hardenOffscreenWindow`，加 `setWindowOpenHandler(() => ({ action: 'deny' }))` 与 `will-navigate` 一律 `preventDefault()`。
8. **Windows Hello 挑战与公钥核对**（`desktop/main.js`、`desktop/idle-lock.js`）：`assertPendingHelloChallenge` 取出挑战即 `helloChallenge = null`（验证失败也不保留旧挑战，不能重放）；注册时新增精简 CBOR 解码，直接从 `authenticatorData` 的 attestedCredentialData 解析 COSE 公钥（EC P-256 / RSA）转 SPKI，与上传的 `publicKey` 逐字节 `timingSafeEqual` 核对，不一致直接拒绝。
9. **原生打印缓存复用前校验 SHA-256**（`desktop/native-print.js`、`desktop/native/jh-gdi-print.ps1`）：缓存目录里的 `.ps1`/`.cs` 与随包源码逐文件比对 SHA-256，不匹配删除重写；编译缓存的 `JhGdiPrint.dll` 在 PowerShell 侧先核对哈希再 `Add-Type`，不匹配删除并重新编译。（本项当时把锚点写在同目录 `.sha256` 里，已由第十四节第 4 条改为 safeStorage 锚点 + `-ExpectedCacheHash`。）
10. **Android ZIP 分享会话回收与并发上限**（`JHNativePlugin.java`）：`cleanupOldShares` 先按 5 分钟空闲超时淘汰内存 `zipShareTransfers`（调用 `removeZipShareTransfer` 同步删临时目录），磁盘清理跳过仍在进行的会话目录；新建 ZIP 会话前先回收过期会话，再限制同时进行的会话最多 2 个，超限明确报错。
11. **iOS 局域网/公网明文 HTTP 策略**（`ServerStore.swift`、`JHNativePlugin.swift`）：补齐 `isLocalNetworkHost`（私网 IPv4 段、`localhost`/`.local`/无点主机名、IPv6 ULA/链路本地）与 `cleartextPolicyError`，`saveServerUrl` 与 `testServer` 在 `requireLocalPage` 之前拦截公网 `http://`，与 Android `ServerStore.cleartextPolicyError` 口径一致。

**测试与验证（本机实跑）**

- 新增回归单测：`tests/v2.1.93-low-risk-11.test.ts`（8 项，覆盖第 1–5、7–9 项，含公网 IP 判定、备份 HMAC helper 与 openssl 同口径对比、`formatConflictTime` 跨时区行为、打印沙箱 `<div/style=...>` 行为、COSE 公钥不一致拒绝、原生打印缓存篡改后重建的行为断言）与 `mobile/tests/v2.1.93-low-risk-mobile-native.test.mjs`（3 项，覆盖第 6、10、11 项）；并在既有测试中补了「同一 img 失败后重试」行为断言与 COSE 公钥注册夹具。
- **反向破坏验证（先红后绿）**：对 11 项逐项做最小回退（回填主单位、去掉 `withNoStore`、删掉 192.0.2.0/24、把 HMAC 改回 `-hmac "$secret"`、去掉 `currentBusinessMonth`、删掉 `delete image.dataset...`、把 style 正则改回 `\sstyle\s*=`、删掉 challenge 清零、缓存校验改成恒复用、Android 并发上限改 99、去掉 iOS `cleartextPolicyError` 调用），**11/11 均使对应新单测立即变红**；恢复后全绿。
- 同步更新被本次修复改变形态的旧断言（语义不变）：`tests/backup-script.test.mjs`（HMAC helper 与真实 MAC 夹具）、`tests/v2.1.61-hark-backup-retry-reuse.test.mjs`、`tests/v2.1.90-analytics-dashboard-date-security.test.ts`（对账单默认区间改业务日期、reauth 成功分支走 `noStoreJson`）、`tests/v2.1.91-mobile-bridge-pdf-and-dates.test.ts`、`tests/desktop-idle-lock.test.mjs`（注册认证数据补 COSE 公钥）。
- 数字：`npm run typecheck` **0 错误**；`npm run lint` **0 错误**（2 条既有 `SettingsView.tsx` 警告）；TS 单测按 4 批 `--test-concurrency=1` 跑，**1231 项 = 1201 通过 + 30 跳过，0 失败**；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**；`mobile` 下 `node --test tests/*.test.mjs` **140 项全通过**；`mobile` 的 `tsc -p app/tsconfig.json --noEmit` **0 错误**。

**本批已知边界**

- Java 与 Swift 侧只做了源码级验证：本机容器没有 JDK 与 Xcode，编译、真机与打包验证要等下一次出 App 包；移动端修复同样要等下一次打 App 包才生效。
- 备份镜像新增 `python3`（Alpine 包），部署更新时需要重建 backup 镜像；`hmac-sha256.py` 的派生密钥与输出格式与旧 openssl 实现完全一致，历史 `.mac` 无需重算。
- 原生打印的 `.dll.sha256` 戳由 PowerShell 在编译成功后写入，用于发现缓存 DLL 被改写或损坏；本机无法运行 Windows PowerShell，ps1 仅做源码/ASCII 断言与 Node 侧缓存校验的行为测试。

### 十四、新一批 35 项审查清单的第一批 16 项（5 项高危 + 11 项后端/Web 中危，同一版本续修）

上一批 53 项收口后，审查方又出了一份 35 项全仓清单。本次先把**全部 5 项高危**与**第 6–16 项后端/核心库/Web 中危**共 16 项逐条对着源码核实后修完，每项补回归单测。版本号仍为 `2.1.93`（移动端仍 `2.1.53`），无表结构、无环境变量、无依赖变化。

**高危**

1. **商品 PATCH 的软删除并发复活**（`src/app/api/products/[id]/route.ts`）：只有「本次请求确实在切换软删除状态」**且**通过了 `products.delete` 校验，才记下 `softDeleteChange` 并 `updateData.isActive`；事务内持有行锁后的放行条件改为 `!isRestoreIntent`。旧代码用事务外快照决定要不要校验权限、事务内却按裸 `body.isActive === true` 放行——档案在快照之后被并发删除时，没有 `products.delete` 权限的员工提交任意一次普通保存就能把已软删除的商品复活，并继续往上看不见的档案里写库存、价格与规格。
2. **进货改单沿用原单价按行对应**（`src/app/api/purchases/[id]/route.ts`）：`existingUnitPriceByLine` 由 `Map<string, number>` 改为 `Map<string, number[]>`，按出现顺序保存每一行原单价；同一 key（商品+规格+单位+换算率）在原单里出现多行且单价不同时，新明细必须与原单行数一一对应、逐行消费，行数不匹配或有缺口一律 400 拒绝改单。旧实现只留第一行价格并给所有对应行复用，无 `sensitive.purchasePrice` 权限的员工改单后行金额与应付会被静默改写。
3. **桌面端闲置锁被密文损坏绕过**（`desktop/main.js`）：`readIdleLockConfig()` 的 `catch` 分支补 `idleLockEnabled = idleLockConfig.enabled;`。旧代码漏了这一句，模块级开关停在旧值（启动时是 `false`），密文损坏/被篡改后 `app.whenReady` 算出 `isIdleLocked=false`、闲置定时器也直接 return，整条开机闲置锁失效——「解不开就当开着」的处理只写进了 `idleLockConfig` 而没生效。
4. **原生打印缓存锚点移出用户可写目录**（`desktop/native-print.js`、`desktop/native/jh-gdi-print.ps1`、`desktop/main.js`）：期望哈希不再写在 `userData` 里与 DLL 同目录的 `JhGdiPrint.dll.sha256`（能换 DLL 的人也能把戳改成匹配值，校验等于没有），改为由主进程存进 `safeStorage`（DPAPI，绑当前 Windows 账户，字段 `nativePrintTrustEncrypted`，键是随包源码哈希），通过 `-ExpectedCacheHash` 传给 PowerShell：缓存 DLL 必须同时满足「磁盘哈希 == 安全存储锚点」才 `Add-Type`，没有有效锚点一律删除重建；编译成功后 ps1 把新哈希经 `-HashOut` 交回主进程，主进程只在与磁盘实际哈希一致时写入安全存储。旧版遗留的 `.sha256` 戳顺手清掉。
5. **移动端打印 HTML 净化补全 + iOS 改为离屏 WKWebView**（`mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java`、`mobile/ios/App/App/JHNativePlugin.swift`）：
   - 双端净化补 `srcset|background|poster|action|formaction` 与**无引号属性值**分支（旧正则只处理带引号的 `src="…"`，`src=https://evil/x.png` 完全没碰）、补 CSS `@import` 清理，事件属性边界由 `\son[a-z]+` 改为 `(?<![\w-])on[a-z]+`（`"onerror=`、`/onerror=` 也能命中，且不误伤 `donation=`），整轮清理**循环到不动点**（单次替换挡不住 `<sv<script>g onload=…>` 这类删掉内层标签后重新拼出的构造）。
   - iOS `printHtmlInternal` 不再用会自行决定加载外链的 `UIMarkupTextPrintFormatter`，改离屏 `WKWebView`：关 JavaScript、`nonPersistent` 数据仓、`WKContentRuleList` 拦截所有 `scheme://` 子资源、`WKNavigationDelegate` 只放行 `about:`/`data:`，排版完成后把 `viewPrintFormatter()` 交给 `UIPrintInteractionController`。

**后端 / 核心库 / Web（中危）**

6. **作废采购退货的形态校验**（`src/app/api/purchases/returns/[id]/route.ts`）：`FOR UPDATE` 之后补读 `products.has_multi_spec` 与 `product_variants.product_id`，多规格商品的历史明细没有规格编号、或规格已不属于该商品时拒绝作废。旧代码只锁行不验形态，商品之后被改成多规格（或规格被挪走）时会把基础数量直接加回商品级库存，规格与商品库存从此对不上、流水也记错对象。
7. **Decimal(12,2) 溢出校验补齐 3 处**：销售开单/改单的行「成本金额」「毛利」、单据「总数量」「成本金额合计」「毛利合计」（`sales/route.ts`、`sales/[id]/route.ts`，毛利改为先算一次再复用）；进货开单/改单按 `unitRate` 换算后的入库数量 `round2(qty × unitRate)`（`purchases/route.ts`、`purchases/[id]/route.ts`）；收付款单账户拆分累加后的「实收/实付金额」与「结算金额合计」（`finance/orders/route.ts`、`finance/orders/[id]/route.ts`）。这些值都是 `Decimal(12,2)` 列，单行合规也可能合计溢出，旧代码要到 `INSERT` 才由 PostgreSQL 抛 `22003` 变成 500。
8. **独占连接的空闲断链击穿进程**（`src/lib/tenant-backup.ts`、`src/lib/prisma-migrator.ts`）：两处 `pg.Client` 都开 `keepAlive: true`、在 `connect()` 之前挂 `client.on('error', …)` 记录错误并置位（`pg.Client` 是 EventEmitter，空闲被断开时没有监听器就是 `ERR_UNHANDLED_ERROR`，直接结束进程而不是抛进 catch）；备份锁连接另加 `assertLockAlive()`，在真正执行备份/恢复前与结束后各复查一次，锁已丢时本次操作以错误结束、不把「其实没有锁保护」的结果当成功写回；已断开时也不再发 `pg_advisory_unlock`。
9. **SMTP 主机方括号与 IP 判定**（`src/lib/notifications.ts`、`src/lib/notification-mail.ts`）：先校验方括号**成对**并剥离外层 `[...]`，优先 `isIP(host)` 放行合法 IPv4/IPv6，再对域名分支做字符集正则；连接侧统一用去括号后的地址（新增导出的 `normalizeSmtpHost`），与 DNS 校验、钉住的目标是同一个字符串。旧代码 `replace(/^\[|\]$/g, '')` 会单独剥掉开头或结尾括号，`[1.2.3.4`、`1.2.3.4]` 都能过校验，而真正连的是没去括号的原串。
10. **首屏设置漏下发 `salesPriceHintFields`**（`src/app/page.tsx`）：`initialSettings` 改由 `serializeSystemSettingsForClient(dbSettings)` 生成，删掉手写的 30 多字段清单。服务端存了、设置页也能改，但首屏拿不到「销售开单价提示列」，要等用户手动进设置页保存一次才生效。
11. **设置页禁用态按权限分组**（`src/components/modules/SettingsView.tsx`）：严格按 `src/lib/settings-patch-permissions.ts` 的分组，门店信息与往来/单据偏好绑 `!canEditSettings`，商品字段显示与商品类开关（默认单位、条码前缀、多单位、多规格、默认库存预警、价格提示列）绑 `!canEditProductSettings`，系统级开关（负库存、小数位、扫码合并、自动建品）保留 `!canEditAnySettings`。旧代码一律 `!canEditAnySettings`：只有 `products.settings.edit` 的员工能改店铺名称、单据偏好等字段，保存时被 `saveSettings` 按权限剔除却照样提示「配置已保存并立即生效」。
12. **新建单据默认日期改业务日**（`PurchasesView.tsx`、`SalesOrderEditor.tsx`）：3 处 `localDateInputValue()` 换成 `formatBusinessDate(new Date())`。前者取浏览器本地时区，设备时区不是东八区时凌晨开单会默认成「前一天」，与服务端按北京时间解析 `orderDate` 的口径不一致。
13. **用户与角色列表加载失败**（`RolePermissionsManager.tsx`）：`loadAll` 包 `try/catch`、校验 `uRes.ok && rRes.ok`、非数组响应抛错，失败时展示错误条并提供「重试」按钮。旧代码直接 `await res.json()`：503/403 的 HTML 会当场抛出（未捕获），或返回非数组被静默吞掉，页面停在 0 个用户/角色，看起来像「系统里没有任何账号」。
14. **采购退货列表与新建**（`PurchaseReturnManager.tsx`）：`startCreate()` 补 `setAccountId('')`（旧代码漏了这一项，下一张退货会带着上一单选的退款账户直接提交）；列表加载加 `AbortController` + 请求序号；提交成功后第 1 页直接重拉、不在第 1 页只 `setPage(1)` 交给 effect（旧写法无条件 `setPage(1) + loadList()`，并发两次请求且后到的可能覆盖旧页码数据）。
15. **对账页汇总/明细竞态与欠款合计**（`ReconciliationView.tsx`）：`loadSummary` / `loadDetail` 各加 `AbortController` + 序号守卫；欠款单据表尾在任一行 `unpaidAmount` 为 `undefined/null`（权限剔除）时整格显示 `***`，不再用 `Number(u.unpaidAmount ?? 0)` 把脱敏行算成 `¥0.00`。
16. **库存页列表守卫与盘点权限**（`InventoryView.tsx`）：列表与商品搜索加 `AbortController` + 序号守卫；盘点页只在具备 `products.view` 时拉 `/api/products`，否则给出「盘点需要先能查看商品」的明确提示。旧代码只有 `inventory.stocktake` 的账号每次进盘点页都发一次注定 403 的请求，弹个错又只剩空下拉。

**测试与验证（本机实跑）**

- 新增 `tests/v2.1.93-batch3-backend-high-risk.test.ts`（12 项，覆盖第 1、2、3、6、7、8、9 项）、`tests/v2.1.93-batch3-web-settings.test.ts`（7 项，覆盖第 10–16 项）、`mobile/tests/v2.1.93-batch3-print-sanitize.test.mjs`（4 项）：其中第 7 项的三个上限函数、第 9 项的方括号/`isPublicSmtpAddress`/DNS 解析次数、第 10 项的 `serializeSystemSettingsForClient` 白名单与默认值是**行为断言**；第 5 项把 Java/Swift 源码里真正随包的清理规则**抽出来**跑攻击字符串（无引号 `src=`、`srcset`、`background`、`poster`、`@import`、引号/斜杠后的事件属性、嵌套 `<script>`、`donation=` 不误伤、`data:image/` 与 `#anchor` 保留），并断言两端分支覆盖一致、循环到不动点、iOS 用离屏 `WKWebView` + 导航代理 + 内容规则表。第 4 项的缓存锚点行为断言重写了 `tests/v2.1.93-low-risk-11.test.ts` 第 9 项（攻击者同时改写 DLL 与旧 stamp 也会被删除重建；锚点匹配才复用；不注入安全存储时永不复用）。
- **反向破坏验证（先红后绿）**：9 处最小回退（商品 `!isRestoreIntent` 改回 `body.isActive !== true`、`takeExistingUnitPrice(row, idx)` 改成取队列第一项、`idleLockEnabled` 赋值删掉、`anchorFor` 改为空锚点、销售 `assertQtyWithinLimit(totalQty)` 删掉、备份连接 `keepAlive` 删掉、设置页店铺名称改回 `!canEditAnySettings`、库存页 `if (!canViewProducts) return;` 删掉、Java 无引号 URL 规则删掉）**9/9 均使对应新单测立即变红**；恢复后全绿。
- 被本次修复改变形态的旧断言（语义不变，逐条核对新源码）：`tests/v2.1.25-security-fixes.test.ts`（商品 PATCH 的条码释放跟随意图）、`tests/v2.1.93-medium-batch1-locks-masking-desktop.test.ts`（`PRODUCT_INACTIVE` 放行条件）、`tests/v2.1.93-high-risk-desktop-orders-masking.test.ts`（进货改单整列原单价与逐行取回）、`tests/v2.1.93-high-risk-mobile.test.mjs`（iOS 打印改离屏 WebView）、`tests/v2.1.90-analytics-dashboard-date-security.test.ts` 与 `tests/v2.1.91-unpaid-perms-dates-product-price-customer-price.test.ts`（新建单据默认日期改业务日）。
- 数字：`npm run typecheck` **0 错误**；`npm run lint` **0 错误**（2 条既有 `SettingsView.tsx` 警告）；TS 单测按 4 批 `--test-concurrency=1` 跑，**1250 项 = 1220 通过 + 30 跳过，0 失败**；Node `.mjs` 单测 **179 项 = 178 通过 + 1 跳过，0 失败**；`mobile` 下 `node --test tests/*.test.mjs` **144 项全通过**；`mobile` 的 `tsc -p app/tsconfig.json` **0 错误**。

**本批已知边界**

- 本机是 Linux 容器：Java/Swift 只做源码级与「抽出正则跑真实字符串」的行为验证，编译、真机与打包要等下一次出 App 包；移动端修复同样要等下次打包才生效。
- 原生打印的缓存锚点依赖 Windows `safeStorage`（DPAPI）。`safeStorage.isEncryptionAvailable()` 不可用时（非 Windows 或系统存储异常）一律不复用缓存、每次重新编译，只慢一点，不会退回「信任用户可写目录里的哈希」。
- 备份/恢复的独占连接在锁丢失时会以错误结束，需用户重新触发；这是有意取舍——宁可重跑一次，也不把没有锁保护的结果当成功写回。

## v2.1.92（2026-12-16）
- 服务端与 Windows 客户端升至 `2.1.92`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。本版是一份 **137 项**「查缺补漏」审查清单的集中收口（清单基于 v2.1.91 交付，版本号随本次发布递增为 `2.1.92`），覆盖后端并发与写入闸门、权限口径、响应缓存头、导出安全、前端与移动端交互、桌面端与 iOS 桥接。

### 一、137 项按主题收口

**① 权限门禁：从「仅管理员」改为真实权限键（占比最大的一类）**
- Web 与移动端大量按钮/入口/接口由 `role === 'ADMIN'` 改为真实权限键（`sensitive.purchasePrice` / `costPrice` / `grossProfit` / `customerDebt` / `supplierDebt` / `unpaidAmount`、`sales.create|edit|void|invoice|print|import|quickPrice.view`、`purchases.*`、`customers.*`、`finance.*`、`inventory.stocktake`、`products.create|edit|settings.edit`、`settings.edit|auditLogs.view|print.manage|users.manage`、`suppliers.manage`），无权限时一律不返回、不渲染「¥0.00」假金额，改显示 `***` 或 `—`（销售/进货/对账/财务/打印/仪表盘/移动端合计 30 余处）。
- **移动端 `can()` 整体失效修复（高危）**：`GET /api/auth/me` 与账套登录响应补回 `permissions` 与 `roleLabel`，移动端 `can()` 改为缺 `permissions` 时默认拒绝（ADMIN 仍先行放行），Web 壳 `MobileBootstrap` 同步受益。
- 商品批量导入、商品编辑与移动端商品编辑的进货价/成本价改按 `sensitive.purchasePrice` / `sensitive.costPrice` 分别判定；系统设置保存按分区权限过滤提交字段（非管理员剔除 `orgAccount` / `orgEmail`）。
- `GET /api/customers/recalc-debt` 入口补 `sensitive.customerDebt`（`dryRun` 与正式执行同时收紧）；快捷查价 `limit` 未传/空白/非数字回退 15 并保持 5–30 钳位。

**② 并发、锁序与写入闸门**
- `PUT /api/finance/accounts` 行锁提前到读目标之前（advisory lock 保持最前、与 POST 同序）。
- 盘点、销售/进货改单拦停用规格（原单已有放行、`RETURN` 豁免）；进货新建规格名先解密再报错/写明细，避免密文落库。
- `PATCH /api/settings` 先写全局注册表再写账套事务，唯一约束冲突 409 / 格式错误 400，账套事务失败按写入前值补偿回滚。
- `finance/unpaid-orders` 加 `fundFlow` 非作废与往来方核对，`unpaidAmount` 钳制 `[0, totalAmount]`；删员工审计只对原生 SQL 路径解密（该函数非幂等）。

**③ 敏感响应的缓存头与错误映射**
- `auth/login` 22 处响应、审计日志/角色/设置/账套/通知（超管与账套）统一 `noStoreJson` / `withNoStore`；备份、销售 CSV、Excel 导出补 `no-store`（CSV 另加 `nosniff`），三处导入模板下载补安全头。

**④ 导出安全：公式注入与数值边界**
- 新增 `src/lib/spreadsheet-text.ts`（`sanitizeSpreadsheetText` / `sanitizeSpreadsheetRow`）：Excel 导出、对账导出汇总与明细、销售 CSV 统一转义（`=` `+` `-` `@`、制表符或回车开头的文本加单引号前缀），数值列保持数值类型。
- 8 处写接口的金额/单价/运费/优惠/预收抵扣补 `.finite()` 与 `.max(9_999_999_999.99)`；销售/进货单价 schema 补 `.finite()`；客户导入小数位校验改 `hasAtMostDecimalPlaces(n,2)`；销售导入行级与合计金额补上限；新建客户 `debtBalance` 补有限值/两位小数并统一 `round2`；进货/退货/盘点备注与供应商电话/联系人/地址/备注补长度上限；超管新建账套初始密码改用统一密码策略。

**⑤ 前端与移动端健壮性**
- 30 余处补 `res.json().catch()`、`res.ok` 校验与 `try-catch`，失败提示带 HTTP 状态码；成对补防重复提交锁与按钮禁用（商品删除、客户删除/停用/校准、采购作废、收付款单提交/作废、邀请码、账套备份、超管二次验证等）。
- 打印不再「吞错误伪造已打印」：`markPrinted` 返回是否保存成功，失败提示「已打印标记保存失败」；打印模板写操作按 `settings.print.manage` 门控；多规格明细按 `variantId` 取规格税码与图片；打印「此前欠款/累计欠款」缺值印 `—`（真 0 照印 `0.00`），`PrintOrderModal` 的 `unpaidAmount` 改可选、缺失整列隐藏。
- 业务日期统一 `formatBusinessDate`（Asia/Shanghai）：销售列表日期快捷预设、操作日志、设备会话、收付款单打印制单时间、IP 库构建日期、登录踢出弹窗、移动端登录时间、导出历史等；截止日期补 `.999`。
- 移动端：功能列表/首页按权限过滤、客户与供应商菜单门控、开单页单据类型按 `sales.create` / `return.create` / `quote.create` 过滤、盘点/进货/财务各新建页入口校验、待核销与对账双 Tab 按欠款权限构建、金额统一走 `<Amount>` 脱敏、保存并打印按 `sales.print`。

**⑥ 桌面端与 iOS**
- `desktop/print-sandbox.js` 改 `fileURLToPath` + `path.win32` + 大小写不敏感比对（恢复 Windows 打印/PDF）；`print-html` / `print-native` 的 `lastPrinter` 移到打印成功回调之后写入。
- `desktop/main.js` 的 `will-redirect` 与 `will-navigate` 同口径拒绝跨源重定向；iOS `JHNativePlugin.swift` 的 `testServer` 绑定禁重定向 delegate。
- 登录防爆破 `lockKey` 归一化为 `${accountCode.toLowerCase()}:${username.toLowerCase()}`（主账号与绑定邮箱共用同一计数桶），桌面解锁同步；计数事务 `maxWait 10s / timeout 15s` 包在重试里，繁忙统一映射 503。

**⑦ 其它**
- 系统初始化清空并重插默认打印模板时把 `printThirdSeededAt` 置 `null`，让三等分模板回到「未补建」状态、由既有种子逻辑补建。
- 删除死代码 `TenantManager`；对账分页补有限数校验回退。

### 二、测试资产适配（断言语义不变，逐条核对新源码）

`tests/document-creation-navigation.test.ts`（保存失败提示带 HTTP 状态码）、`tests/mobile-business-integration.test.ts`（`markPrinted` 返回布尔）、`tests/product-import-update-preserve.test.ts`、`tests/v2.1.72-product-import-subunit-prices.test.ts`、`tests/product-structured-cache.test.ts`、`tests/settings-tenant-registry-sync.test.ts`、`tests/v2.0.8-input-bounds.test.ts`、`tests/v2.1.23-customer-ops-and-disable.test.ts`、`tests/v2.1.35-smtp-usability.test.ts`、`tests/v2.1.55-login-empty-body.test.ts`、`tests/v2.1.58-login-attempt-retry.test.ts`、`tests/v2.1.58-mobile-version-policy.test.mjs`（版本号 2.1.92）、`tests/v2.1.74-audit-regressions.test.mjs`、`tests/v2.1.75-sensitive-export-permissions.test.mjs`。

### 三、验证（本机实跑）

| 项目 | 结果 |
|---|---|
| `npm run typecheck` | **0 错误**（TS 7.0.2 + Prisma 生成）。首次运行报 1 处 `src/components/modules/FinanceView.tsx:378` 类型错误（新增的按权限过滤标签经 `.filter()` 后 `key` 被推断为 `string`），改为先按 `FinanceSection` 注解数组再过滤，纯类型修正、行为不变 |
| `npm run lint` | **0 错误**；2 条既有警告（`SettingsView` 的 `window.location.assign`，非本版引入） |
| TS 单测（`--test-concurrency=1`，213 个文件） | **1178 项 = 1148 通过 + 30 跳过 + 0 失败**（分 3 批执行；单批一次跑完时本机 `RLIMIT_DATA` 2GB 会让 esbuild 服务被杀、个别文件整文件报错，单独或分批复跑均 0 失败） |
| Node `.mjs` 单测 | **179 项 = 178 通过 + 1 跳过 + 0 失败** |
| 真库集成 | **未在本机执行**：容器内只有 PostgreSQL 客户端、无服务端；跳过的 30 项正是需要 `TEST_DATABASE_URL` 的集成用例，建议在集成环境中整轮回归 |
| Windows 桌面 / iOS App | **未实机验证**：`desktop/print-sandbox.js` 已用 node 跑 win32/posix 放行与拒绝用例；iOS Swift 改动未经 Xcode 编译 |
| `npm run build` | 未执行（本机 `RLIMIT_DATA` 2GB，上一版已记录 webpack 编译阶段 OOM），请在 ≥4GB 可用内存的机器上执行 `npm ci && npm run build` |

### 四、已知边界
1. 本版由第三方交付的修复包直接并入：`typecheck` 与全量单测由本次发布补齐并修正（见上表），E2E、真机、Windows/iOS 构建仍需在隔离环境与实机复核。
2. 修复包「清单外发现（只记录未修）」仍然存在，本版未扩围处理：对账导出 lib 层错误响应无 `no-store`、`FinanceOrderManager` 详情核销表仍有脱敏假 0、移动端若干 `hideAmounts` 残留、Web 少数入口仍缺细分门控等。
3. 权限口径继续收紧：内置销售员/仓管若需要看进货价、成本、毛利、客户/供应商欠款或待收金额，需在角色里勾选对应敏感权限，否则金额不返回、界面显示 `—`/`***`。

## v2.1.91（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.91`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。本版共 **102 项**修复，横跨后端并发/权限、报表口径、前端与移动端交互、桌面端加固与打印输出。
- **权限模型的一次集中收口**：多处「只认 `role === 'ADMIN'`」改为按真实权限键判定（`sensitive.purchasePrice` / `sensitive.costPrice` / `sensitive.grossProfit` / `sensitive.customerDebt` / `sensitive.supplierDebt` / `sensitive.unpaidAmount` / `sales.edit` / `sales.void` / `purchases.*` / `customers.*` / `finance.*` / `inventory.stocktake` / `suppliers.manage` / `products.create|edit`），接口与界面的显隐、脱敏、403 判定三处对齐；无对应权限时一律不返回、不渲染「¥0.00」这种假金额。

### 一、102 项修复清单（按项号）

**后端：软删除 / 并发 / 锁序**
1. [高] 移动端 0% 折扣被 `Number(...) || 100` 吞成全额；抽出 `resolveDiscountPercent`，`null`/空串回退 100、合法 `0` 保留（`mobile/app/src/lib/order-lines.ts`、`SalesEditor.tsx`）。
2. [中] `POST /api/customers/import` 锁后重读 `isActive`，批次内命中已删客户直接回滚。
3. [低] `PATCH /api/users` 改名补 `purchase_returns` 锁，严格 `sales_orders → purchase_orders → purchase_returns → fund_flows`。
4. [高] 收付款单建单/改单/快捷收款拦截软删除往来方（`payment-allocation.ts`、`finance/route.ts`、`customers/[id]/collect`、`finance/orders/[id]`）。
5. [中] 通知配置局部 PATCH 用 `effectiveWebhookEnabled`，防绕过 DNS/SSRF 校验。
10. [高] 销售/进货改单拦截「当前往来方已软删且本单造成余额净变动」（含草稿转正挂账）。
11. [中] 销售/进货改单拦截本次**新增**的已软删除商品（历史行不误拦）。
14. [中] `PATCH /api/customers/[id]` 快照、咨询锁、行锁、锁后重读 `nameChanged` 与 404 全搬进事务。
16. [高] 账套备份排除 `device_sessions`，恢复后统一吊销历史设备会话。
18. [中] `POST /api/sales` 锁后复核 `products.is_active` 与 `product_variants.is_disabled`。
22. [高] 条码查重 4 段 SQL 过滤 `is_active`，商品从回收站恢复时重新校验条码。
23. [中] 账套备份改为 `RepeatableRead` 一致性快照事务。
31. [高] 超管运行时设置防自锁判定与 `src/proxy.ts` 对齐（白名单为空即视为守卫开启）。
33. [中] 打印模板 `DELETE` 取 `docType` 咨询锁并锁后重读；`PATCH` 禁取消唯一默认模板。
34. [低] `PATCH /api/roles` 读取与字段计算全部移入事务 `FOR UPDATE` 之后。
37. [中] `PUT /api/finance/accounts` 禁设停用账户为默认、禁直接取消唯一默认账户。
38. [低] `PATCH /api/suppliers` 锁后重读 `isActive`。
39. [低] 删除未挂载遗留组件 `src/components/modules/TenantManager.tsx`（死代码）。
55. [中] 销售自动建品条码归一化、单内去重、持锁查全库唯一。
56. [中] 商品快照 `barcodeChange` / `skuCodeChange` 只更新 `variantId: null` 的行，不再覆写多规格明细。
57. [中] `DELETE /api/users` 移入事务 `FOR UPDATE` 并统一错误映射（P2025 → 404）。
88. [高] 销售导入预加载与批内重查全部过滤 `isActive: true`（客户/商品），杜绝挂账到回收站档案或被停用商品占条码。
102. [低] 客户专属价 upsert 前校验客户/商品 `isActive` 与规格归属，保存后写 `CUSTOMER_PRICE_UPDATE` 审计。

**后端：权限 / 脱敏 / 缓存头**
7. [中] 服务端 PDF 清洗器放行合法 `?w=<width>` 图片变体参数。
19. [中] `finance/route.ts` 先 `readJsonBody` 再按 `flowType` 判权限（去掉无上限 `req.clone().json()`）。
20. [中] `auth/login` 三个响应补 `private, no-store, max-age=0`，租户登录清 `elevated` Cookie。
21. [中] `settings/backup` 与 `export/excel` 敏感下载补 `no-store`。
24. [中] 销售导入批内刷新客户按 `normalizeUniqueName` 匹配（+ 第 88 项的 `isActive` 条件）。
25. [低] 删除商品改档事务外的密文 `name` 全表扫描预检。
27. [高] `GET/POST /api/purchases/returns` 补齐 `returnAmount` / `supplierName` / `sourceOrderNo` / `totalQty` 展示字段。
29. [中] `sensitive.purchasePrice` 把明细行 `amount` 一并脱敏（防 `amount/qty` 反推单价），对账导出同步。
32. [中] 打印模板 4 个写接口改用 `settings.print.manage`。
41. [中] 超管初始化、桌面解锁、设备会话、账套用户 4 处接口统一 `no-store`。
42. [中] `POST /api/internal/backup-alert` 改流式 4096 字节限长（先体积、再配置、再验签）。
43. [中] `quick-price` 的 `limit` 非数字回退 15；盘点 `actualQty` 补非负、两位小数与 `Decimal(12,2)` 上限。
45. [中] `PATCH /api/finance/orders/[id]` 行内备注补 `sensitive.customerAddress` 写保护与事务错误映射。
46. [中] `createProductSchema` 的 `variants[].initialStock/initialCost` 去掉 `.default(0)`，回落到 `stockQty` / `purchasePrice`。
47. [中] `GET /api/purchases/returns` 汇总排除 `VOIDED`；`POST` 通知补 `debtOffset`。
48. [中] `POST /api/products/import` 备注按 `sensitive.customerAddress` 保护；默认单位保留 `null`。
49. [低] `GET /api/products` 与商品列表的进货价区间筛选改 `sensitive.purchasePrice`。
53. [中] `customers/recalc-debt` 与 `PATCH /api/settings` 改按 `customers.recalcDebt` / `settings.edit` / `products.settings.edit` 分字段授权。
54. [低] `PATCH /api/sales/[id]` 开票/打印状态拦截 `VOIDED`、报价单拒改开票并写审计。
58. [中] `POST /api/export/pdf` 放行打印与导出模块权限（`sales.pdf`/`sales.print`/`finance.export`/`finance.view`/`customers.statement`/`purchases.view`）。
83. [中] `auth/logout`、`auth/password`、`auth/2fa`（关闭分支）清会话时一并清 `elevated` 与 `system-init` Cookie。
87. [低] 超管邀请码 `POST/PATCH/DELETE` 全部 `no-store`，`P2002` → 409、`P2025` → 404。
92. [低] 打印明细 `taxCode` 走 `resolveLineTaxCode`（规格优先）、`imageUrl` 优先规格图；`order_date` 走 `formatBusinessDate`（sales/purchases 查询补 `variants.image` / `taxCode`）。
97. [低] `GET /api/users` 选项模式与完整列表统一 `Cache-Control: no-store`。
98. [中] `GET /api/customers/[id]` 的 `unpaidOrders` 追加 `sensitive.unpaidAmount`。
99. [中] `GET /api/finance/unpaid-orders` 校验 `sensitive.unpaidAmount`，前端无权限隐藏按单核销入口。
101. [中] 商品新建/编辑的进货价与成本价改按 `sensitive.purchasePrice` / `sensitive.costPrice`（含辅单位、规格、期初成本、盘点流水成本），编辑器透传权限布尔值。

**数据口径：报表 / 日期 / 汇总**
8. [中] 对账与客户对账单默认月度区间改用 UTC+8。
17. [中] 进货原生 SQL 解密 `product_variants.spec_name`，不再透出密文。
28. [高] Web 端整单 0% 折扣被 `|| 100` 吞成全价（统一 `resolveDiscountPercent`）。
30. [中] 采购退货与财务视图 ISO 日期改东八区格式化。
35. [高] 对账单明细 `totals` 对退货单按 `-1` 计入（与应收/欠款口径一致）。
36. [中] 客户对账单加载校验 `res.ok`，失败不再白屏。
50. [高] 销售/进货列表表尾汇总口径：销售只算已完成、混合视图排除报价单、退货取负；进货固定排除作废。
51. [中] 销售列表/详情按 `variantId` 同步条码、货号、规格名（不再被主商品覆盖）。
52. [中] 分析与仪表盘的毛利/成本字段按 `sensitive.grossProfit` / `sensitive.costPrice`。
59. [中] 对账明细进入/切换往来方自动加载；对账与收付款单表头排序进已提交筛选并回第 1 页。
63. [高] 打印「此前欠款 / 累计欠款」改用接口返回的本单后实时欠款并冻结快照；`prevDebt` 只在已完成单据反推，预收款负数不抹零；`rounding_amount` / `account_name` 不再写死（新增 `src/lib/print-debt.ts`，电脑端与移动端共用）。
89. [中] 进货打印明细条码按规格优先；进货单 4 处业务日期改 `formatBusinessDate`。
100. [中] 开单页/销售列表/客户页 8 处 `orderDate.slice(0, 10)` 改 `formatBusinessDate`。

**前端：权限门禁与交互**
12. [中] 桌面端 `print-html` / `export-pdf` 隐藏窗口加严格 CSP 与网络拦截（`desktop/print-sandbox.js`）。
13. [中] 桌面端 `will-navigate` 改用 `isSetupFileUrl`（Windows 路径大小写/URI 编码）。
15. [低] 供应商与店铺改名区分「查重归一」与「精确改名同步」。
26. [低] 移动端客户详情对已停用客户隐藏「开单」。
40. [中] 移动端模块级缓存登出/401 清空（`session-cache.ts`），分析页趋势改 `SALE − RETURN` 净额（`daily-sales.ts`）。
44. [低] 移动端快捷价格页与「我的」页金额按 `hideAmounts` 遮盖。
60. [中] 移动端清空「本次实收」按 0 记账，不再回弹全额。
61. [中] 移动端盘点扫辅单位条码按 `unitRate` 换算主单位累加（新增 `stocktakeScanDelta`）。
62. [中] 商品自动生成条码防死循环（前缀截 11 位、重试封顶 1000 次、用尽抛错），设置页与校验同步收紧到 11 位（新增 `src/lib/barcode-generate.ts`）。
64. [中] 销售列表批量开票/作废逐条校验 `res.ok`、汇总失败明细、成功的移出勾选。
65. [中] 资金账户「查看流水」同步已提交筛选并立即重查。
66. [中] 移动端选品拦截规格全停用的多规格商品。
67. [低] 仪表盘无 `sensitive.customerDebt` 时不渲染假「¥0.00」欠款卡片。
68. [高] 结算账户接口放宽为单据权限可读（无 `finance.view` 只给 `id/name/type/isDefault`），开单页/进货页/客户收款/移动端均改走 `/api/finance/accounts?options=1`，内置销售员与仓管不再拉不到账户。
69. [中] 移动端登录手改账号/用户名/密码即清生物识别凭据与 TOTP 态。
70. [中] `SettingsView.saveSettings` 补 `try/catch/finally`，网络异常也能复位保存按钮。
71. [中] 商品「清空」同步重置已应用条件/页码/勾选；`export/excel` 商品导出支持 `ids` 过滤，勾选导出真正生效。
72. [低] 收付款单详情附件保存校验 `res.ok` 并提示，已作废单据隐藏上传入口。
73. [中] 桌面锁屏状态变更后重拉 `getIdleLockStatus`，按最新 `hasPin/hasHello` 校正解锁方式。
74. [中] 操作日志「重置」同步已提交筛选与页码，`load()` 补 `catch`。
75. [中] 盘点详情时间走东八区格式化；低库存预警补查并展示条码/货号。
76. [中] 销售单详情「修改/作废/标记已开票」按 `sales.edit` / `sales.void` 显示，接口失败有提示，单据日期走业务日期。
77. [中] 商品详情进货价/成本/复制/编辑按对应权限（新增 `src/lib/ui-permissions.ts`，与服务端 `hasPermission` 同口径）。
78. [中] 上传孤儿清理改为「一次只读查询批量差集 + 仅疑似孤儿终审」，`.trash/` 到期清理独立、租户轮转游标。
79. [中] 快速查价输入框回车即查询，进货价列按 `sensitive.purchasePrice`。
80. [中] 移动端收款/付款、记一笔、新建盘点、去进货、进货、开单与对账导出按各自权限显示。
81. [中] 收付款单打印补 `catch` 提示，单据/核销明细日期走业务日期。
82. [低] 开单页进货价参考与低于进货价预警、仪表盘毛利卡片按敏感权限。
84. [中] PDF 导出内联图片按 `url.href` 去重缓存，重复引用不重复拉取、不重复计 16MB 上限。
85. [中] 移动端进货单打印权限与服务端 `export/pdf` 放行清单对齐。
86. [中] 移动端进货/销售详情单价走 `<Amount>`，脱敏为 `undefined` 时显示 `—` 而不是假 `¥0.00`。
90. [中] 进货页新增/修改/作废/供应商维护按权限，应付欠款与进货价按敏感权限隐藏或显示 `—`。
91. [中] 客户页新增/导入/收款/对账/修改/删除按权限，创建客户失败弹错，欠款相关金额按 `sensitive.customerDebt` 隐藏。
93. [中] 资金页收款/付款/转账/账户/其他收支按钮按权限显示。
94. [中] 收付款单新增/修改/作废按 `finance.collect` / `finance.pay`，7 处业务日期改 `formatBusinessDate`。
95. [中] 对账导出改为「`finance.export` + 对应往来方欠款敏感权限」，快捷收款/付款按 `finance.collect` / `finance.pay`。
96. [中] 库存盘点调账标签页与提交表单按 `inventory.stocktake`（工作区透传当前用户）。
6. [中] 移动端桥接层 `imageBlobCache` 清理与失败自愈（`revokeObjectURL` + 失败删除缓存项）。
9. [低] 打印模板导入补 `docType` 咨询锁，避免并发产生多个默认模板。

### 二、验证（全部实跑）

| 项目 | 结果 |
|---|---|
| `npm run typecheck` | 0 错误（TS 7.0.2 + Prisma 生成） |
| `npm run lint` | 0 错误；2 条既有警告（`SettingsView` 的 `window.location.assign`，非本版引入） |
| TS 单测（`--test-concurrency=1`，213 个文件） | **1178 项 = 1148 通过 + 30 跳过 + 0 失败**（跳过的 30 项是需要真库 `TEST_DATABASE_URL` 的集成用例，见下一行） |
| Node `.mjs` 单测 | **179 项 = 178 通过 + 1 跳过 + 0 失败**（跳过项需 `/usr/bin/unzip`） |
| PGlite 真库集成（全新库，PostgreSQL 19 / PGlite 0.6.1 WASM） | **27 个集成文件 / 30 个用例全部通过，0 跳过 0 失败**；跑完经 socket 直查 14 张核心表全部 0 残留，临时库目录删除 |
| 反向破坏验证 | 本轮新增/修改的每一组用例都做过「改回旧写法 → 对应用例必须失败 → 恢复 → 全绿」：第 59–62（7 处）、63–72（12 处）、73–77（6 处）、78–82（8 处）、83–87（5 处）、92–97（7 处）、98–102（6 处） |
| `npm run build` | **本机容器未能完成**：容器 `RLIMIT_DATA` 上限 2GB，webpack 服务端编译阶段反复 OOM（`NewSpace::EnsureCurrentCapacity` / Rust `std::bad_alloc` / 8KB 分配失败）。已试过 `--max-old-space-size`（1024–2560）、`--max-semi-space-size`（1/4/8/16）、`MALLOC_ARENA_MAX=1`、`RAYON_NUM_THREADS=1`、`UV_THREADPOOL_SIZE=1`、关闭 webpack 独立 worker 与 `webpackMemoryOptimizations`，均在约 0.6–1.0GB RSS 处被杀；未改动任何源码，`next.config.ts` 保持与 `main` 一致。构建请在有 ≥4GB 可用内存的机器上执行 `npm ci && npm run build` |

### 三、已知边界（本版明确取舍）
1. `barcodePrefix` 服务端上限由 32 收紧到 11：**已存超长前缀的账套**下次保存系统设置会被校验拒绝，需先把前缀改短（`ProductEditor` 与移动端生成器本来就会截断，历史条码不受影响）。
2. 11 位前缀下 13 位条码只剩 2 位随机位（100 个候选）：单个表单内空条码超过 100 个时「自动生成」会提示「编码已用尽，请缩短前缀或手动填写」，不再卡死。
3. 权限口径由「管理员独占」改为「ADMIN 或对应敏感权限」：内置销售员/仓管若需要看进货价、成本、毛利、客户/供应商欠款或待收金额，需在角色里勾选相应敏感权限；否则相关金额一律不返回/显示 `—`/`***`。
4. 未结销售单（客户详情）与待核销单据（收付款单「选择欠款单据」）现在都要求 `sensitive.unpaidAmount`；没有该权限的员工会看到空列表/看不到入口，这是有意收紧（否则可用「应收 − 实收」反推欠款）。
5. 打印「此前欠款」在**没有**实时欠款可用的极少数路径下按 `-unpaidAmount`（退货）反推，可能与真实历史欠款有偏差；正常保存后打印均由接口回传实时欠款。
6. 上传孤儿清理改为批量差集后，若账套缺表（老库结构异常）整轮跳过不清，宁可少清也不误删；`.trash/` 仍按保留期独立清理。
7. 邀请码 `P2002/P2025` 映射依赖 Prisma 错误类型，已在真库上验证两码确实抛出。
8. 生产构建未在本机完成（见上表），其余校验均基于当前工作区源码。

## v2.1.90（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.90`；本版没有移动端功能版本变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`（移动端仅修正 0% 折扣处理，随下次 App 包发布生效）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更；Next.js 固定为 `16.5.1`。本版共 30 项修复，全部在 PGlite（PostgreSQL 19.0 / PGlite 0.6.1 WASM）全新库上做过真库集成回归与反向破坏验证。

- **高危：分析 Top 15 榜单在毛销售阶段提前 `take: 15` 截断，净额、排序与负额全错**（`src/app/api/analytics/route.ts`、新增 `src/lib/analytics-summary.ts`）
  - 旧代码先对**销售明细** `groupBy(productId)` 加 `take: 15`，再单独取退货明细去扣减：毛销售第 16 名之后、但净额更高的商品永远进不了榜；退货多于销售（净额为负）的商品整条消失；前 15 名里发生大额退货被第 16 名反超时也换不上来。客户榜同病（先对单据 `groupBy(customerId)` 加 `take: 15`）。
  - 现在口径抽到 `src/lib/analytics-summary.ts`：`loadTopProductSales` / `loadTopCustomerSales` 先**全量**聚合 → `SALE − RETURN` 算净额 → 按净额降序（并列看数量、再按 id）→ 最后才截前 15；名称反查只针对最终入选的 15 个 id（加密字段不能按名称分组/排序）。
  - 真库用例（18 商品 / 18 客户）：毛销售第 16 名（销售 ¥900、无退货 → 净 ¥900）必须进前 15；毛销售第 1 名（销售 ¥100,000、退货 ¥99,950 → 净 ¥50）被挤出；退货多于销售的商品（销售 ¥200、退货 ¥500）如实为 −¥300。同文件里用旧写法（销售聚合提前 `take: 15`）在同一批数据上复现「漏掉净额 900、留下净额 50、看不到负额」。
- **中危：仪表盘今日/本月销售与毛利不扣退货**（`src/app/api/dashboard/route.ts`、`src/lib/analytics-summary.ts`）
  - 旧代码只聚合 `orderType: SALE`：当天开单 ¥10,000 再退货 ¥10,000，仪表盘仍显示销售额 ¥10,000、毛利 ¥4,000。现在今日/本月都用 `loadSalesTotals`（`SALE − RETURN` 净额，与 analytics `overview` 同一口径），并在响应里补 `returnOrderCount`，`orderCount` 仍是「已完成销售单笔数」（前端与移动端文案是「N 单销售」）。真库用例：净销售与净毛利归零、净实收 −¥5,000、本月还含昨天的 ¥3,000；旧聚合仍给 ¥10,000 / ¥4,000。
- **中危：导出与对账业务日期用 UTC 切片，凌晨单据早一天**（`src/lib/business-date.ts`、`src/lib/customer-statement.ts`、`src/app/api/export/excel/route.ts`、`src/app/api/finance/orders/export/route.ts`、`src/app/api/finance/reconciliation/route.ts`、`src/lib/supplier-reconciliation.ts`、`src/app/api/sales/route.ts`）
  - 新增 `formatBusinessDate`（UTC+8 取日）、`parseBusinessDate`（`YYYY-MM-DD` → 北京时间中午 12:00，完整 ISO 原样）、`localDateInputValue`（浏览器本地年月日）；`statementBusinessDate` 保留为别名。一次性替换 5 个文件共 12 处 `.toISOString().slice(0, 10)`（Excel 单据日期、收付款导出与文件名、客户/供应商对账明细与未结单据、销售 CSV）。
  - 前端 4 处默认业务日期（`CustomersView` 对账结束日、`PurchasesView` 两处、`SalesOrderEditor`）改用 `localDateInputValue()`：凌晨 00:00–07:59 打开页面不再默认成昨天，月初也不会出现「开始日 > 结束日」。
  - 客户快捷收款 `POST /api/customers/[id]/collect` 的 `bizDate` 改走 `parseBusinessDate`（北京时间中午），与全库单据口径一致。
- **中危：作废历史单据会把余额写回已软删除的客户/供应商**（`src/lib/party-document-guards.ts`、`src/app/api/finance/orders/[id]/route.ts`、`src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/[id]/route.ts`、`src/app/api/purchases/returns/[id]/route.ts`）
  - 4 条作废链路在事务内锁住往来方后重读 `isActive`：**只有本次作废确实会改动 `debtBalance` / `payableBalance`（|变动| > 0.005）且往来方已删除**时才返回 400「客户/供应商已删除，请先恢复档案后再作废相关单据」；已结清、全额现金结算等不改余额的单据照常作废（闸门不误拦）。
- **高危：商品导入覆盖更新可改写软删除商品、单/多规格跨形态互踩**（`src/app/api/products/import/route.ts`、`src/app/api/customers/import/route.ts`）
  - 两处查重查询补回 `isActive`；`mode = update` 命中软删除商品直接拒绝（不改价格/库存、不新增规格、不写库存流水）；单规格行命中 `hasMultiSpec` 商品、多规格分组命中单规格商品都在锁齐 `products` / `product_variants` 之后、任何写入之前整批拒绝（事务回滚）。客户导入更新模式命中软删除客户同样拒绝。
- **中危：用户改名锁序/漏表与角色分配 TOCTOU**（`src/app/api/users/route.ts`）
  - 改名级联改为在事务内、改 `users` 行之前按 `id` 升序锁齐 `sales_orders` → `purchase_orders` → `fund_flows`，并补同步 `PurchaseReturn.operatorName` 与 `CustomerOpeningDebt.operatorName`；不再先改 `users` 再 `Promise.all` 无序扫 7 张表。
  - 建号与改角色的 `roleDefinition` 查询、权限判定移入事务，按 `roles FOR UPDATE → users FOR UPDATE` 读最新 `baseRole` / `role` / `name`；角色被并发删除返回 400、用户名并发重复返回 409，不再把外键/唯一键异常报成 500。
- **低中危：默认资金账户切换锁序与 `PUT` 缺 404**（`src/app/api/finance/accounts/route.ts`）
  - `POST` / `PUT` 在 `isDefault: true` 时先按 `id` 升序 `lockFundAccounts` 锁齐全部账户再取消旧默认；`PUT` 事务内先校验目标账户，不存在返回 404（旧代码抛 P2025 → 500）。
- **中危：超管安全中心漏 `no-store`、改密/关 2FA 不吊销会话**（`src/app/api/superadmin/security/route.ts`、`src/components/SuperAdminWorkspace.tsx`）
  - `GET` / `PATCH` / `POST`（含鉴权失败、敏感凭据锁定等全部分支）响应统一 `Cache-Control: no-store`——`GET` 在 2FA 未开启时返回可离线算口令的 `totpSetup.secret` 与二维码，绝不能进缓存。
  - 改密与关闭 2FA 放进同一事务：递增 `sessionVersion` 的同时把该超管全部未撤销的 `platform_admin_sessions` 标记撤销，随后 `clearSessionCookie` + `clearElevatedCookie`；前端收到 `requireRelogin` 后回登录页。
  - `POST /api/auth/reauth` 与 `POST /api/settings/system-init/access` 的成功响应（含移动端 `mobileElevatedToken` / `mobileSystemInitToken`）补 `no-store`。
- **中危：`GET /api/auth/me` 整行返回解密后的 `SystemSetting`**（`src/app/api/auth/me/route.ts`）
  - 旧代码 `findUnique({ where: { id: 1 } })` 把 SMTP / Webhook / Telegram 凭据、投递目标、设备上限等一起下发给任何登录用户；现在与 `GET /api/settings` 同口径：`select: SYSTEM_SETTINGS_PUBLIC_SELECT` + `serializeSystemSettingsForClient`，未查到返回 `null`。
- **高危：采购退货退款检查不存在的权限键**（`src/app/api/purchases/returns/route.ts`）
  - `requirePermission(auth.user, 'finance.create')` 对未知键一律拒绝，等于「退款超过供应商应付」的采购退货对所有人 403。改为真实存在的 `finance.pay`（与 `POST /api/finance` 的供应商付款一致）。
- **高危：采购退货可退给软删除供应商、软删除/形态变化商品**（`src/app/api/purchases/returns/route.ts`）
  - 锁 `suppliers` 时一并读 `is_active`，已删除直接 400；锁 `products` 时一并读 `is_active` 与 `has_multi_spec`，命中软删除商品、或规格形态与 `line.source.variantId` 不一致（多规格但原明细无规格号 / 单规格却有规格号）都在建单与库存回滚之前拒绝。
- **中危：非管理员可清空或伪造辅单位/规格辅单位进货价，规格盘点流水成本记成 0**（新增 `src/lib/product-purchase-prices.ts`、`src/app/api/products/route.ts`、`src/app/api/products/[id]/route.ts`）
  - 新建商品：非管理员提交的 `multiUnits[].purchasePrice`、`variants[].subPrices[].purchasePrice` 一律剔除。
  - 改档：辅单位与规格辅单位进货价按单位名合并——非管理员一律保留既有值（前端拿到的是脱敏空值），管理员只接受请求里显式给出的值，漏传不清零；请求没带 `subPrices` 时保留既有值（旧代码写 `JsonNull`）。
  - 非管理员调整规格库存写 `STOCKTAKE` 流水时，`unitCost` 回退到该规格既有 `initialCost || purchasePrice`（旧代码 `|| 0` 把成本记成 0）。
- **中危：`PurchaseReturn` / `PurchaseReturnItem` / `CustomerOpeningDebt` 未进字段级加密白名单**（`src/lib/crypto-field.ts`、`src/lib/encryption-key-binding.ts`）
  - 采购退货的 `remark` / `operatorName` / `ipAddress`、退货明细的 `productName` / `spec`、客户期初欠款的 `operatorName` / `remark` 现在密文落库（`enc:v1:`）；`RELATION_MODEL_MAP` 补齐 `PurchaseReturn` / `PurchaseReturnItem` / `CustomerOpeningDebt` 的关联（嵌套 `items.create` 自动递归加密）。真库用例校验 Prisma 读回自动解密、裸 SQL 看到的是密文、按加密列筛选仍能命中。
- **中危：`PATCH /api/suppliers` 存在性判定在事务外、删除后报 500；`POST /api/products` 多规格 `initialStock` 被吞成 0**（`src/app/api/suppliers/route.ts`、`src/app/api/products/route.ts`）
  - 供应商改档：事务内先读快照判「疑似改名」，按「咨询锁 → 历史进货单 → suppliers」取锁后重读，快照与锁定后不一致（并发改名）返回 409 让客户端重试；供应商不存在返回 404，不再 P2025 → 500。
  - `createProductSchema.variants[].stockQty` 去掉 `.default(0)` 改 `.optional()`，让 `v.stockQty ?? v.initialStock ?? 0` 真正生效（只填「期初库存」的规格库存不再变 0）。
- **高危：4 个编辑接口无权限时清空/篡改隐藏的备注、地址、电话**（`src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/[id]/route.ts`、`src/app/api/finance/orders/[id]/route.ts`、`src/app/api/products/[id]/route.ts`）
  - 无 `sensitive.customerAddress`：忽略客户端传入的主单备注/配送地址与明细行备注，保留数据库旧值（新增明细行置 null，原有行按「商品 + 规格」依次匹配原备注）。
  - 无 `sensitive.customerPhone`：忽略客户端传入的收货电话，保留 `oldOrder.receiverPhone`。
- **高危：上传孤儿清理不认 `?w=<width>` 图片变体，误删仍被引用的图片**（`src/lib/product-image-orphan-cleanup.ts`）
  - `removeUploadIfUnreferenced` 用 `getUploadReferenceCandidates(url, 'attachment')` 生成全部合法地址形式，`uploadReferenceSql` 改为 `"images" && $1::text[]`、`"image" = ANY($1::text[])`、`"attachments" && $1::text[]`、`"shop_logo_url" = ANY($1::text[]) OR "shop_stamp_url" = ANY($1::text[])`（`print_templates` 仍用 `strpos(layout_json::text, $2)`）；`parseOwnedUploadUrl` 复用 `normalizeUploadReference`（兼容 `?w=`，仍校验 `isSafeUploadFilename`）。
- **中危：`platform_admin_sessions` / `rate_limits` / `backup_alert_nonces` 混进账套备份**（`src/lib/tenant-backup.ts`）
  - 三张平台级表补入 `TENANT_BACKUP_EXCLUDED_TABLES`：备份不再写入当前超管会话（恢复时不会清空在线会话或复活已撤销的历史会话），限流计数与告警 nonce 也不会被旧值覆盖。
- **高：移动端 Capacitor App 的采购退货预检被 CORS 拦掉**（`src/lib/mobile-client.ts`）
  - `MOBILE_CORS_HEADERS` 补 `idempotency-key`（`POST /api/purchases/returns` 带该头），预检仍是精确白名单、不放宽成 `*`。
- **中危：设备会话过期后仍能免校验续期**（`src/lib/device-sessions.ts`）
  - `reusableId` 的 `updateMany` 条件补 `expiresAt: { gt: now }`：已过期记录必须重新走 `current >= limit` 的并发设备上限检查。
- **中危：超管注册开关返回整行 `PlatformSetting`；打印模板并发写出多条默认模板、非法 `paperType` 报 500**（`src/app/api/tenants/route.ts`、`src/app/api/print-templates/route.ts`、`src/app/api/print-templates/[id]/route.ts`）
  - 注册开关 `upsert` 加 `select: { allowPublicRegistration: true, requireInviteCode: true }`，不再下发通知凭据。
  - 两处「设默认」在事务开头按 `jh-erp:print-template-default:${docType}` 取 `pg_advisory_xact_lock`，同一 `docType` 不会并发留下多条默认模板；`PATCH` 对 `paperType` 做枚举白名单校验（非法值 400）；两处 500 改用 `safeErrorMessage`，不再回显原始 `err.message`。
- **中危：默认客户改名分两条语句锁历史单据**（`src/lib/row-locks.ts`、`src/app/api/settings/route.ts`）
  - 新增 `lockSalesOrdersOfCustomers`：单条 `WHERE customer_id IN (...) ORDER BY id FOR UPDATE` 按全局 id 升序一次锁齐；`settings` 同时改默认零售/批发客户名时一次传入全部客户 ID（旧写法按客户逐条锁，并发顺序相反会 AB/BA 死锁）。
- **低危：桌面端分块 ZIP 导出跨卷失败**（`desktop/main.js`）
  - `finish-image-zip-transfer` 捕获 `renameSync` 的 `EXDEV` 并降级 `copyFileSync`（临时目录由 `cleanupZipTransferSession` 清理），非 EXDEV 仍抛出。
- **低危：打印对账单 `<title>` 未转义**（`src/lib/html-escape.ts`、`src/components/modules/ReconciliationView.tsx`、`src/components/modules/FinanceOrderPrintModal.tsx`）
  - 往来方名称、单号写入 `<title>` 前做 HTML 转义（`& < > " '`），名称含 `</title>` 或 `<` 不再破坏文档结构。
- **中危：移动端开单把 0% 折扣吞成 100%**（`mobile/app/src/lib/order-lines.ts`、`mobile/app/src/pages/SalesEditor.tsx`）
  - 全部 `|| 100` 改为 `Number.isFinite(...)` 判断（缺省才用 100），合法的 0% 行折扣与整单 0% 折扣都能保留；随下次 App 包发布。

- 测试（单测）：新增 `tests/v2.1.90-analytics-dashboard-date-security.test.ts`（33 项，0 跳过）——UTC+8 日期与解析、12 处业务日期替换、作废闸门阈值（0.005）、四条作废链路调用位置、商品改档级联（含 helper 源码与进货规格限定）、快捷收款日期、分析/仪表盘 helper 结构（不允许聚合阶段 `take`）、超管安全中心（no-store 计数、事务内会话吊销、清 Cookie 顺序）、reauth/系统初始化的 `no-store`、商品导入闸门顺序、客户导入软删除、用户改名锁序与补同步表、建号/改角色的 `roles → users` 锁序与 409/400 映射、资金账户默认锁序与 404、采购退货权限键与供应商/商品闸门、非管理员进货价合并（纯函数行为）、加密白名单与 `isEncryptedField`、供应商 404 与锁序、备份排除表、移动端 CORS 预检（带 `Idempotency-Key` 放行、未知头拒绝）、桌面端 EXDEV 降级、前端本地默认日期、打印标题转义、4 个编辑接口的敏感字段写保护、上传孤儿清理的 `?w=` 候选、移动端 0% 折扣（纯函数行为）。
- 测试（真库）：新增 `tests/v2.1.90-analytics-dashboard-void-integration.test.ts`（2 项）——PGlite（PostgreSQL 19.0 / PGlite 0.6.1 WASM）全新库、`prisma db push` 建齐 schema，跑的是生产代码 `src/lib/analytics-summary.ts` / `business-date.ts` / `party-document-guards.ts` / `product-item-snapshots.ts`：① 18 商品 / 18 客户榜单净额与 Top 15（第 16 名净额 900 进榜、大额退货后净额 50 被挤出、净额 −300 如实为负），并用旧写法在同一批数据上复现错误；② 仪表盘今日 ¥10,000 销售 + ¥10,000 退货归零、本月含昨日 ¥3,000，旧聚合仍显示 ¥10,000 / ¥4,000；③ 北京时间 00:30 的单据（UTC 前一天 16:30）格式化为当天、旧切片给前一天；④ 四条作废链路按路由锁序在真库上复现（软删除客户/供应商拒绝、启用中与已结清放行、余额未被写回）；⑤ 商品改档级联（旧写法确实覆盖多规格专属规格与盘点规格后缀，生产 helper 不覆盖）；⑥ 采购退货/期初欠款备注、经办人、IP、商品名、规格密文落库且 Prisma 读回自动解密、按加密列筛选可命中、退货闸门。跑完 14 张表残留全 0。
- 真库回归：5 个全新 PGlite 库（每库 `prisma db push` 建齐 schema）顺序跑本版新增用例 + 既有 16 个集成测试文件（`v2.1.89-statement-and-ledger-guards`、`v2.1.88-sales-autocreate-and-soft-delete-guards`、`v2.1.87-supplier-reconciliation`、`v2.1.86-purchase-return-offset-guard`、`v2.1.85-admin-and-soft-delete`、`v2.1.84-purchase-return-lock-retry`、`v2.1.83-payment-balance-recheck`、`v2.1.82-allocation-lock-order`、`v2.1.81-order-edit-guards`、`crypto-field-transaction`、`item-master-filters-integration`、`prisma-transaction-guard-integration`、`v2.1.23-shared-rate-limit`、`v2.1.80-cache-consistency`、`encrypted-search-integration`、`order-search-integration`），**38 项＝37 通过 + 1 跳过、0 失败**（跳过的是 `v2.1.23` 里需要 `JH_TEST_DATABASE_URL` 双连接池的那 1 项，既有规则）；每个用例自身校验残留为 0。
- 反向破坏验证：一次性把 20 处修复改回旧写法（业务日期 UTC 切片、销售聚合提前 `take: 15`、汇总不扣退货、作废闸门恒放行、进货规格同步不限定 `variantId`、关 2FA 不清 elevated cookie、快捷收款退回 `new Date()`、商品导入去掉软删除闸门、`auth/me` 整行返回、退款权限退回 `finance.create`、去掉采购退货加密白名单、孤儿清理只比对规范地址、移动端折扣退回 `|| 100`、打印标题不转义、设备会话不判有效期、打印模板去掉咨询锁、默认客户逐条锁、用户改名不锁单据、资金账户不取行锁、供应商不存在返回 400），本版单测 **33 项里 17 项失败**、真库 2 项全失败（含「采购退货备注必须密文落库」）；`tar` 备份还原后 61 个文件 `sha256` 逐一致，单测恢复 33/33 通过。
- 验证命令与结果：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `SettingsView` 的 `no-location-assign` 警告）；`npm run test:unit` TypeScript 批次 **1041 项＝1022 通过 + 19 跳过、0 失败**，Node.js 批次在容器并行执行时 7 项 socket/seed 用例互相抢端口（单文件或 `--test-concurrency=1` 串行 **179 项＝178 通过 + 1 跳过、0 失败**，与本版改动无关，属既有并行 flake）；`npm run build` 成功（standalone 产物就绪）。
- 未做/边界：① 本版**不改表结构**：`PurchaseReturn` / `PurchaseReturnItem` / `CustomerOpeningDebt` 只是加入字段级加密白名单，历史明文行保持可读（`decryptField` 对非 `enc:v1:` 值原样返回），新写入才加密；需要「把历史明文回填成密文」的账套仍要单独做一次数据迁移。② 真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，未做双连接并发压测；锁序与闸门正确性以「源码契约 + 真库可执行性 + 整笔回滚断言」为依据（与 v2.1.81~v2.1.89 同一口径）。③ `analytics` 的 Top 15 现在先全量聚合再排序，单账套商品/客户数量级（十万级 SKU）下内存占用是「一个商品一行」的聚合结果，未做分页流式；若将来商品数到百万级需要改成 SQL 端 `ORDER BY net DESC LIMIT 15`（先扣退货再排序的子查询）。④ 前端默认日期改为本地时区，服务端仍以 UTC+8 作为唯一业务时区；跨时区出差使用时前端默认值按设备本地日期。⑤ 移动端 `0%` 折扣与 `Idempotency-Key` 预检的改动在 `mobile/` 源码内，需随下一次 App 打包才会到用户手机上。
## v2.1.89（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.89`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App 仍为 `2.1.38`。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引变更；Next.js 固定 `16.5.1`。
- **高危：客户欠款对账单漏算抹零、预收抵扣与退货现金退款，永远对不上客户欠款余额**（`src/app/api/customers/[id]/statement/route.ts`、新增 `src/lib/customer-statement.ts`、`src/components/modules/CustomersView.tsx`）
  - 旧代码：`GET /api/customers/[id]/statement` 的流水查询是 `flowType in (CUSTOMER_RECEIPT, SALE_RECEIPT) && direction = IN && amount > 0`，三种真实收付款在对账单上**整行消失**：① 全额抹零（`amount = 0, discount_amount = 50`）——钱没进账户但欠款确实少了 50；② 纯预收抵扣（`amount = 0, prepay_deduct = 100`）——同上；③ 销售退货的现金退款（`SALE_REFUND`，`direction = OUT`）——被 `direction = IN` 直接排除。`periodReceived` 只累加 `amount`，折让与预抵也不算。于是「本期收款」比 `finance/reconciliation` 少算，客户拿对账单来问，账上就是差一截；退货单的应收冲减在账上出现，退出去的钱却没出现，期末被虚减。
  - 现在口径抽到 `src/lib/customer-statement.ts`（`loadCustomerStatement` 查库、`buildCustomerStatement` 纯计算、`statementSettledAmount` 已结算金额），与 `finance/reconciliation`、`rollbackFlowEffects` 同一套结算规则：**已结算 = `amount + discount_amount + prepay_deduct`**；收款（`CUSTOMER_RECEIPT` / `SALE_RECEIPT`）→ 欠款 −已结算；退货现金退款（`SALE_REFUND`）→ 欠款 +已结算，并在明细里单独一行标注「退货现金退款」；只保留「金额 + 抹零 + 预收抵扣 > 0」的流水（三者全为 0 的流水没有账务影响）。
  - 期初/期末不再靠猜：**期末 = 客户当前欠款 − 期末之后发生的一切变动**，**期初 = 期末 − 本期**，因此任意区间都恒等于 `customers.debt_balance` 在区间末的值，明细逐行结余从期初一路滚到期末；区间内的期初欠款单（`customer_opening_debts`）也作为一行「期初欠款单」进入明细（旧对账单完全没读过它）。
  - 明细改成一张统一流水账（`entries`）：销售单 / 销售退货单 / 收款单 / 退货现金退款 / 期初欠款单，每行字段分开写清「应收（销售 +、退货 −）、实收现金、抹零、预收抵扣、现金退款、欠款增减、结余」，不再把抹零与预收揉进「实收」。`summary` 新增 `openingDebt / periodDebt / closingDebt / periodReceivedCash / periodDiscount / periodPrepayDeduct / periodCashRefund / periodOpeningDoc / totals`；旧的 `periodSales / periodReturns / periodReceived / currentDebtBalance` 与 `orders` / `receipts` 字段保持兼容。
  - `CustomersView` 的对账单弹窗、打印与「高清图片发微信」同步改成这张账：顶部 8 块（期初、本期销售、本期退货、本期收款含抹零/预收、其中抹零、其中预收抵扣、本期现金退款、期末），下面一行结算口径公式，再下面是带逐行结余与合计行的明细表；旧响应缺字段时前端自动回退（`entries` 不存在就走原来的订单表）。
  - 权限边界不放宽：`openingDebt / periodDebt / closingDebt / cumulativeDebt` 与旧字段 `currentDebtBalance` 同口径，未授予 `sensitive.customerDebt` 的员工在返回层同样被剔除（路由用 `serializeForRole` 的 `fieldPermissions` 声明），单据金额照旧可见。
  - 顺带修好日期：明细的 `bizDate` 按 UTC+8 取（`statementBusinessDate`），凌晨 0–8 点的单据不再被 `toISOString().slice(0, 10)` 记成前一天。
- **中危：自动建品撞库命中已软删除商品被静默复用**（`src/lib/sales-product-autocreate.ts`，销售开单与改单共用）
  - 旧代码候选查询不读 `is_active`，而商品名索引（`findProductIdsByExactName`）本身包含已删除档案：手填一个同名同规格的商品名，就会「命中」那份 `is_active = false` 的档案并直接复用，新单据的明细、库存与成本全挂到一份在商品列表、开单选择器、对账单里都看不到的空档案上；多规格商品同理。
  - 现在候选查询补回 `isActive`，单规格命中与多规格规格命中两条路径命中已删除档案都直接报错「第 N 行商品“X”已停用或删除，请先在商品档案中恢复后再使用」，既不静默复用、也不顺手新建重复档案；启用中的同名商品照常复用（成本仍取已有档案）。
- **中危：销售导入与库房盘点可以写入已软删除往来方 / 商品**（`src/app/api/sales/import/route.ts`、`src/app/api/inventory/route.ts`、新增 `src/lib/master-data-write-guards.ts`）
  - `POST /api/sales/import`：`applyLedger = true`（同步扣库存与客户欠款）意味着这批单据会真的动库存与 `customers.debt_balance`，但旧代码按客户名/商品名命中档案后不看 `is_active`，于是欠款与库存记在一份「已经不存在」的档案上，列表与对账单都拉不出来。现在按全库锁序锁完客户与商品（`lockCustomers` → `lockProducts` → `lockProductVariants` → `lockFundAccounts`）后**持锁重读 `is_active`**，命中已删除客户或商品直接 400 并提示先恢复档案；`applyLedger = false` 的纯历史归档保持兼容（它正是用来把老系统已停用/已删除品项的历史单据搬进来）。
  - `POST /api/inventory`：盘点 `SELECT ... FOR UPDATE` 一并读 `is_active`，已删除商品直接 400（旧代码只看商品存不存在，能给空档案盘盈盘亏，库存流水记了却无处可查）。三条判定收进 `src/lib/master-data-write-guards.ts`（`ledgerCustomerBlockReason` / `ledgerProductBlockReason` / `stocktakeProductBlockReason`），文案统一提示「请先在商品档案中恢复」。
- 测试（单测）：新增 `tests/v2.1.89-statement-caliber-and-ledger-guards.test.ts`（18 项，0 跳过）——① 三类流水都在取数范围、已结算口径与 `supplier-reconciliation.settledPaymentAmount` 逐项一致、业务日期按 UTC+8；② 全额抹零 / 纯预收抵扣 / 退货 ¥300 现金退 ¥300 三个场景的单行数字；③ 组合场景（期初欠款单在区间前 + 销售 + 退货 + 现金 + 抹零 + 预收 + 退款）恒等闭合、逐行结余滚到期末、旧口径少算 ¥150 且恒等式不成立；④ 区间之后还有单据时期末反推、期初欠款单落在区间内时多出一项也闭合、`settled = 0` 的流水不进明细；⑤ 路由不再按 `direction`/`amount > 0` 过滤、调共享口径，前端按 `entries` 渲染；⑥ 余额字段仍受 `sensitive.customerDebt` 约束（`serializeForRole` 实测剔除）；⑦ 撞库命中软删除单规格 / 多规格都报错且不建重复档案、启用中商品照常复用；⑧ 三条闸门文案与「导入只在 `applyLedger` 时判、且在锁后」的源码契约、盘点 `FOR UPDATE` 读 `is_active`。
- 测试（真库）：新增 `tests/v2.1.89-statement-and-ledger-guards-integration.test.ts`——PGlite（PostgreSQL 17.5 WASM）全新库、跑的是生产代码（`loadCustomerStatement` / `resolveSalesOrderProductIds` / 三个闸门 / `row-locks`），客户欠款按路由的 `increment`/`decrement` 累加：① 十二月对账单明细 6 行（销售 2000、收款 800、退货 −300、现金退款 +300、抹零 50、预收 100），逐行结余 `2400 → 1600 → 1300 → 1600 → 1550 → 1450`，期初 400 / 本期 1050 / 期末 1450、恒等式成立、`totals` 与合计行一致；② 反向对照：旧口径同一批真实数据只剩 1 行收款（800），本期收款少算 ¥150，恒等式不成立；③ 十一月对账单只有一行期初欠款单（期初 0 / 本期 400 / 期末 400）；④ 全区间对账单期末 = `customers.debt_balance`（1950）一分不差；⑤ 撞库命中软删除单规格 / 多规格在真库上都拒、档案与规格行原样未动、启用中商品照常复用；⑥ 按导入路由同序（两把咨询锁 → 锁客户 → 锁商品 → 锁规格 → 锁账户 → 持锁读 `is_active`）复现：`applyLedger = true` 拒已删除客户、拒已删除商品，均不多出单据，`applyLedger = false` 可导入已删除品项，启用在册的照常导入；⑦ 盘点 `FOR UPDATE` 读到 `is_active = false` 即拒、库存未变；反向对照：不读 `is_active` 的旧写法在同一库上确实把已删除商品库存改成 9。跑完 11 张表（另含 `fund_flows`/`fund_accounts`/`customer_opening_debts`/`payment_allocations`）残留全 0。
- 真库回归：5 个全新 PGlite 库（每个 `prisma db push` 建齐 schema）顺序跑本版新增用例 + 既有 13 个集成测试文件（`v2.1.23-shared-rate-limit`、`v2.1.80-cache-consistency`、`v2.1.81-order-edit-guards`、`v2.1.82-allocation-lock-order`、`v2.1.83-payment-balance-recheck`、`v2.1.84-purchase-return-lock-retry`、`v2.1.85-admin-and-soft-delete`、`v2.1.86-purchase-return-offset-guard`、`v2.1.87-supplier-reconciliation`、`crypto-field-transaction`、`item-master-filters`、`order-search`、`encrypted-search`、`prisma-transaction-guard`），**35 项＝34 通过 + 1 跳过、0 失败**（跳过的是 `v2.1.80` 里需要 `JH_TEST_DATABASE_URL` 双连接池的那 1 项，既有规则）；每库跑完经 socket 直查 19 张表残留 **0**，临时数据目录逐个删除。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 error（`SettingsView` 2 条既有 warning）；`npm run test:unit` TypeScript **1006 项＝989 通过 + 17 跳过、0 失败**，Node **179 项＝178 通过 + 1 跳过、0 失败**（Node 批次单独跑；两项连跑时本容器仍出现 7 项子进程被杀的既有环境假失败——`v2.1.55` 请求体守卫 6 项、`v2.1.25` N10 1 项，单独跑各 6/6、7/7 全绿，与本次改动无关）；`npm run build` 生产构建通过，`.next/standalone/package.json` = `2.1.89`。
- 反向破坏验证（先红后绿）：① 把对账单口径改回旧写法（去掉 `SALE_REFUND`、已结算只看 `amount`、退款不加回）→ 新增单测 18 项里 **7 项失败**（三类流水口径、抹零、预收、退款、组合场景、区间之后、路由契约），真库用例失败在「明细一行都不能少」；② 把撞库 `is_active` 判定与导入/盘点闸门一起改回旧写法 → 新增单测 **5 项失败**（软删除单规格、多规格、helper 源码、导入闸门、盘点闸门），真库用例失败在「软删除的单规格商品不能被静默复用」；恢复后 7 个源文件 `sha256` 与备份逐一一致、18/18 与真库 1/1 全部复跑通过。
- 未做/边界：① 本版**不清洗已有历史差错**——旧版本已经把抹零/预收/退款算漏的对账单是「当时打印出去的那张」，本版只保证重新生成的对账单口径正确；若某客户 `customers.debt_balance` 与「期初 + 有效单据 − 已结算收款」本身不符（历史直改、旧版本遗留），对账单会把它吸收进期初，需要人工核对后用「校准欠款」处理。② 对账单的 `SALE_RECEIPT`（随单收款）与 `SALE_REFUND`（随单退款）按流水逐行展示，不回填到单据行的「实收」栏——同一笔钱只出现一次，单据行只记应收。③ 销售**导入**（`POST /api/sales/import`）自己的商品/客户建档路径仍按 `productByIdentity` 缓存与名称匹配，本版只加了「勾选同步账务时拒软删除档案」，未改它的查重口径。④ 真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，**未做双连接并发压测**——本版改动都是单事务内的读判定与纯计算，并发正确性沿用「源码契约 + 真库可执行性」的口径（与 v2.1.81~v2.1.88 一致）。⑤ 盘点闸门只拦「已删除」（`is_active = false`），`isDisabled` 的规格停用规则不变。

## v2.1.88（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.88`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`；数据库角色 schema 仍为 `8`，无新增环境变量、无表结构与索引变更，Next.js 固定 `16.5.1`。
- **高危：`PUT /api/sales/[id]` 的「自动新建商品」没有任何保护**（`src/app/api/sales/[id]/route.ts`、`src/app/api/sales/route.ts`、新增 `src/lib/sales-product-autocreate.ts`）
  - 旧代码：改单对明细里没有 `productId` 的行直接 `tx.product.create(...)`。后果四条：① 不取 `jh-erp:product-identity-unique` 咨询锁，与商品建档 / 商品导入 / 销售开单的「咨询锁 → 行锁」顺序相反，同一商品一边被改单引用、一边被建档或导入时是 AB/BA 死锁；② 不查重名与多规格冲突，撞库同名同规格的已有商品会照建一份重复档案；③ 同一张单里同一个新商品写两行就建两个档案（真库反向对照：旧写法 2 个，新写法 1 个）；④ 不拦「新商品带 `variantId`」，规格 ID 会挂到刚建的单规格商品上。
  - 现在开单与改单共用 `src/lib/sales-product-autocreate.ts` 的 `resolveSalesOrderProductIds(tx, { schema, items, autoCreate })`，口径只写一处：`variantId` 守卫 → 未开启自动建档报错 → 新商品 1:1 单位换算 → 同单按 `productIdentityKey`（名称+规格+货号+品牌）去重 → 撞库走 `findProductIdsByExactName`（已解密名称索引，不触发密文全表扫描）：同名同规格的单规格商品直接复用（成本按已有档案带出）、同名且命中多规格商品的某个规格时报错要求先选规格 → 其余才建档。两个路由里的裸 `tx.product.create` 已删除。
  - 咨询锁：`PUT` 事务的第一句是 `if (hasNewProductRows(d.items)) await acquireProductIdentityLock(tx);`，早于 `SELECT id FROM sales_orders ... FOR UPDATE`；判断只看请求里有没有 `!productId` 的行，**不看 `settings`**——设置是在主单据行锁之后才读的，等到读完再取锁就变成「行锁 → 咨询锁」。`POST` 同样改为只看请求（原先绑在 `autoCreate` 上）。
  - 改单里的建品/复用排在「锁客户 → 读客户闸门」之后、`lockProducts` 之前，与开单同一顺序。
- **中危：可以向已软删除（`is_active = false`）的客户 / 供应商写入单据**（新增 `src/lib/party-document-guards.ts`、`src/app/api/sales/route.ts`、`src/app/api/sales/[id]/route.ts`、`src/app/api/purchases/[id]/route.ts`）
  - 旧代码把「已删除」与「已停用」合成一个判断：`POST /api/sales` 用 `d.orderType !== 'RETURN' && !lockedCustomers[0].is_active`，于是**销售退货单可以开给已删除客户**——应收冲减挂在一份已删除的档案上，恢复档案前既对不上账也没人会去看；`PUT /api/sales/[id]` 用 `(isEnabled === false || isActive === false) && orderType !== 'RETURN'`，退货单换客户时同样放行；`PUT /api/purchases/[id]` 换供应商只校验「存在」。
  - 现在拆成两个判定并收进 `src/lib/party-document-guards.ts`：已删除 → **任何单据类型一律拒绝**（含退货单，提示先恢复客户/供应商档案）；已停用 → 保留 v2.1.23 的 `RETURN` 豁免（新开单：非退货单拒绝；改单：只有原单本身是退货单才允许换到停用客户）；进货改单切到已停用/已删除供应商一律 400。
  - 客户/供应商不变时改单不拦，历史单据仍可继续编辑。
- 测试（单测）：新增 `tests/v2.1.88-sales-autocreate-and-soft-delete-guards.test.ts`（12 项，0 跳过）——① 两个路由都不再有裸 `product.create`、`PUT` 的咨询锁在 `sales_orders FOR UPDATE` 之前且取锁判断不依赖 `settings`/`autoCreateProduct`；② helper 的 `variantId` 守卫、同单去重、同名同规格复用、多规格冲突拦截、未开自动建档、1:1 单位六个分支逐个断言（假事务客户端）；③ 三个闸门函数的软删除/停用/豁免矩阵与文案；④ 咨询锁语句参数化（锁名只来自常量）。
- 测试（真库）：新增 `tests/v2.1.88-sales-autocreate-and-soft-delete-integration.test.ts`——PGlite（PostgreSQL 17.5 WASM）全新库、跑的是生产代码（`resolveSalesOrderProductIds` + 三个闸门函数 + `row-locks`）：① `pg_locks` 实测咨询锁在事务内被持有、取完 `sales_orders FOR UPDATE` 后仍在、提交后归零；② 改单同单两行同一个新商品只建 1 个档案、两行挂同一个商品；③ 撞库同名同规格复用已有商品且不新增档案（成本 6 带入）；④ 撞库同名多规格、异常 `variantId` 被拒且不留档案；⑤ 软删除客户开退货单被拒（退货单数不变）；⑥ 停用客户的退货单仍可开；⑦ 改单换到软删除客户（SALE 与 RETURN 两种原单）被拒，换到停用客户时只有原退货单放行；⑧ 进货改单换到软删除供应商被拒、换到启用中的供应商放行；⑨ 反向对照：旧写法（逐行 `product.create`）在同一库上确实建出 2 个同名同规格商品，旧判定 `orderType !== 'RETURN' && !is_active` 对退货单确实不拦。
- 真库回归：3 个全新 PGlite 库（每个 `prisma db push` 建齐 schema）顺序跑本版新增用例 + 既有 13 个集成测试文件（`v2.1.23-shared-rate-limit`、`v2.1.80-cache-consistency`、`v2.1.81-order-edit-guards`、`v2.1.82-allocation-lock-order`、`v2.1.83-payment-balance-recheck`、`v2.1.84-purchase-return-lock-retry`、`v2.1.85-admin-and-soft-delete`、`v2.1.86-purchase-return-offset-guard`、`v2.1.87-supplier-reconciliation`、`crypto-field-transaction`、`item-master-filters`、`order-search`、`encrypted-search`、`prisma-transaction-guard`），**30 项＝29 通过 + 1 跳过、0 失败**（跳过的是 `v2.1.80` 里需要 `JH_TEST_DATABASE_URL` 双连接池的那 1 项，既有规则）；每库跑完经 socket 直查 19 张表残留 **0**，临时数据目录逐个删除。
- 验收（本机）：类型检查 0 错误；lint 0 error（`SettingsView` 2 条既有 warning）；`npm run test:unit` TypeScript **987 项＝971 通过 + 16 跳过、0 失败**，Node **179 项＝178 通过 + 1 跳过、0 失败**（Node 批次单独运行时；在 `npm run test:unit` 里紧随 TS 批次连跑时本容器会出现子进程被杀的假失败——未改动的 `6daec08` 基线上 `v2.1.25-deploy` 的 N10 同样失败，属环境资源问题，与代码无关）；`npm run build` 通过，`.next/standalone/package.json` = `2.1.88`。
- 反向破坏验证（先红后绿）：把 `PUT` 的咨询锁移到 `sales_orders FOR UPDATE` 之后 → `v2.1.84` 与 `v2.1.88` 的锁序契约各失败 1 项（「咨询锁必须在任何行锁之前发出」）；再一次性改回旧口径（helper 去掉同单去重与多规格拦截、闸门把 `isActive` 塞回 `RETURN` 豁免、进货闸门删除）→ `v2.1.88` 单测 12 项里 **7 项失败**，真库用例失败在「撞库同名多规格未被拦」；恢复后 5 个源文件 `sha256` 与备份逐一一致、全部复跑通过。
- 未做/边界：① 本版**不清洗历史重复商品**——旧版本已由改单建出的重复档案（同名同规格）仍留在商品库，需要人工核对后合并或停用，本版只保证不再产生新的。② 销售**导入**（`POST /api/sales/import`）有自己的商品/客户建档路径（`productByIdentity` 缓存 + 两把咨询锁 + `registerExistingProduct`），本版未改它的查重口径。③ 自动建品仍不校验条码唯一性（与开单一致：条码只记在单据明细上，不参与商品主条码查重），要加严需连开单一起改。④ 真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，**未做双连接并发压测**——锁序正确性以「源码契约 + 真库可执行性（`pg_locks`）+ 单事务内语句顺序」为依据（与 v2.1.81~v2.1.87 同一口径）。⑤ 改单自动建品与开单保持同一限制：新商品只允许 1:1 单位换算、未开启「自动新增商品」时直接报错。

## v2.1.87（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.87`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引或迁移步骤（沿用既有 `purchase_return_debt_allocations(purchase_order_id)`、`sales_orders(customer_id, order_date)`、`purchase_orders(supplier_id, order_date)` 索引）。
- **高危：供应商对账单与导出漏掉采购退货，跨月退货还会回溯篡改历史月份**（`src/app/api/finance/reconciliation/route.ts`、新增 `src/lib/supplier-reconciliation.ts`、新增 `src/lib/reconciliation-export.ts`、`src/app/api/finance/reconciliation/export/route.ts`）。`POST /api/purchases/returns` 建退货单时会把应付直接写进两个地方：`suppliers.payable_balance` 减 `debt_offset_amount`；被 FIFO 冲抵到的每张 `purchase_orders` 的 `payable_amount` 与 `unpaid_amount` 同时减掉 `purchase_return_debt_allocations.amount`。也就是说**一张进货单的历史应付会被后来的退货回溯改写**。
  - 旧代码（汇总与单个供应商明细两条路径）本期应付直接累加进货单**当前** `payable_amount`，并且完全不读 `purchase_returns`。真库实测：三月 10 日进货 B ¥1,000 未付、四月 5 日进货 A ¥600 随单付清、四月 20 日对 A 退 30 件（¥300，不出现金，按 FIFO 冲到最早未付单 B，B 变 ¥700、供应商应付 ¥700）之后——三月对账单显示 **期初 0 / 本期 ¥700 / 期末 ¥700**（真实应为 0 / 1,000 / 1,000），四月显示 **期初 ¥700 / 本期 ¥0 / 期末 ¥700**（真实应为 期初 1,000 / 本期 −300 / 期末 700）。两处都错，且那 ¥300 的退货在账上完全消失：任何区间都看不到它，而受限的「期末 = 供应商应付 − 期末之后变动」又因为漏了「期末之后的退货」而把差错挪到下一期。
  - 口径统一抽到 `src/lib/supplier-reconciliation.ts`（汇总 `loadSupplierDebtMovements`、明细 `loadSupplierStatement`，路由两条分支都只调它）：① 进货单**原始应付 = 当前 `payable_amount` + 该单上「未作废」退货的冲抵分摊合计**（`loadReturnOffsetByPurchaseOrder` 按 `return.status != VOIDED` 过滤——作废退货单不删分摊行，只把金额原样加回，所以只算有效退货）；② 未作废 `purchaseReturn` 按 `orderDate` 计入本期或「期末之后」，本期 `debtOffset −`、之后同样 `−`，因此期末恒等于 `suppliers.payable_balance`、任意区间「期初 + 本期 = 累计」闭合；③ 明细新增一行独立单据 `docType: '采购退货单'`：应付金额 `= −total_amount`、实付金额 `= −cash_refund_amount`（钱退回账户 → 负数）、欠款金额 `= −debt_offset_amount`，并附带退货商品明细（备注留用户备注，否则写「来源进货单：xxx」）。现金退款只在这行体现，`SUPPLIER_REFUND` 资金流水不计入付款（否则同一笔钱算两次）。
  - 导出 Excel 的明细渲染从路由抽到 `src/lib/reconciliation-export.ts` 的 `buildReconciliationStatementWorkbook`（路由与真库测试渲染的是同一份代码）：负数金额原样输出（应付 −300.00 / 实付 0.00 / 欠款 −300.00），17 列与纵向合并单元格结构不变；前端 `ReconciliationView` 只按单据类型字符串与数值渲染，无需改动。
- **中危：往来方改名同步历史单据时锁序反了（AB/BA 死锁）＋ `customers/import` 更新模式按表格行序逐条更新**（`src/app/api/customers/[id]/route.ts`、`src/app/api/suppliers/route.ts`、`src/app/api/settings/route.ts`、`src/app/api/customers/import/route.ts`、`src/lib/row-locks.ts`）。
  - 旧写法是「`customer.update`/`supplier.update`（此时已持往来方行锁）→ `salesOrder.updateMany`/`purchaseOrder.updateMany` 回写历史单据名称」，即 **先往来方、后主单据**；而销售/进货改单作废、收付款核销都是「先主单据、后往来方」（v2.1.81~v2.1.84 确立的锁序）。同一客户一边改名一边改单就会互相等待成 40P01（管理员看到的是「保存失败」），默认零售客户名下单据最多，冲突概率最高。
  - 新增 `lockSalesOrdersOfCustomer(tx, customerId)` / `lockPurchaseOrdersOfSupplier(tx, supplierId)`：单条 SQL `SELECT id FROM sales_orders WHERE customer_id = $1 ORDER BY id FOR UPDATE`（供应商对称），PostgreSQL 在 `LockRows` 阶段按 id 升序取锁。三个改名入口都改成「咨询锁（`jh-erp:customer-name-unique` / `supplier-name-unique`）→ 锁该往来方的历史主单据 → `lockCustomers`/`lockSuppliers` → 才 `update` + `updateMany`」；`settings` 里改默认零售/批发客户名会把两个客户的历史销售单按 id 升序一起锁齐、再按 id 升序一次锁两行 customers。
  - `customers/import` 更新模式：旧代码按 `toUpdateMap` 的插入顺序（表格行序）在一个事务里逐条 `customer.update`，没有任何锁序；现在每批先按 `id` 升序排序，一次 `lockCustomers(tx, [...ids])` 锁齐后再逐条更新。批次大小、失败批次返回、幂等语义不变。
- **低危：`customers/recalc-debt` 扣减未核销收款时漏了预抵金额**（`src/app/api/customers/recalc-debt/route.ts`）。一键校准的「单据口径」欠款里，客户收款的抵减额是 `GREATEST(0, amount + discount_amount − 已核销金额)`，**没有加 `prepay_deduct`**；而建/改/作废收款单（`rollbackFlowEffects`）用的都是「已收 = 金额 + 折让 + 预抵」。结果是有预抵（客户预付款抵扣欠款）的账套一旦点「一键校准」，欠款会被算高，与对账单、账户余额三方不一致。现在补上 `+ COALESCE(f.prepay_deduct, 0)`。
- 测试（单测）：新增 `tests/v2.1.87-supplier-reconciliation-and-lock-order.test.ts`（12 项，0 跳过）——① 原应付还原与小数归整；② 付款合计口径含折让/预抵；③ 对账汇总与明细都改走 `src/lib/supplier-reconciliation.ts`、路由里不再自己合计 `payableAmount`、旧的 `periodMap.set`/`afterMap.set` 在供应商分支彻底移除；④ 口径实现的源码契约（未作废过滤、本期/之后两套查询、原应付还原、退货行三个负数、`SUPPLIER_REFUND` 不入付款）；⑤ 导出仍走同一份渲染代码且不出现 `Math.abs`（负数不得被取正）；⑥ 客户改名「锁销售单 → 锁 customers → 才 updateMany」；⑦ 供应商改名对称；⑧ `settings` 默认客户改名；⑨ `customers/import` 升序排序 + 一次 `lockCustomers`；⑩ `row-locks` 两个新助手都是单条 `ORDER BY id FOR UPDATE`；⑪ `recalc-debt` 的 SQL 含 `prepay_deduct` 且只出现一次；⑫ 读接口只暴露对账需要的四张表。
- 测试（真库）：新增 `tests/v2.1.87-supplier-reconciliation-integration.test.ts`——PGlite（PostgreSQL 17.5 WASM）全新库上按建单/退货/作废路由的记账顺序铺数据，覆盖三组场景：**跨月退货**（三月进货 ¥1,000 → 四月退货冲抵 ¥300：三月 0/1,000/1,000 且 B 行应付与明细合计都是 ¥1,000；四月 1,000/−300/700，含「采购退货单」行 −300/0/−300 与退货明细、累计末行 700）＋**汇总与明细逐项一致且累计 = `supplier.payable_balance`**；**无单据期初应付 + 现金退款**（期初 ¥200、退货 ¥300 冲抵 200 + 现金退 100：期初 200/本期 −200/期末 0，退货行 −300/−100/−200，`SUPPLIER_REFUND` 流水存在但不重复计入）；**作废退货**（分摊行仍在但失效：三月仍 0/1,000/1,000，四月 1,000/0/1,000 且退货行消失）。同文件还带反向对照（旧算法在同一批数据上算出的 700 / 0 与真实 1,000 / −300），并把真实对账单数据灌进 `buildReconciliationStatementWorkbook` 重新读回 Excel 断言退货行与总计行的负数金额。跑完 19 张表残留全 0。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript **974 项＝959 通过 + 15 跳过**（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目；本版新增 13 项：12 项源码契约单测全部通过、1 项真库用例按既有规则跳过），Node **179 项＝178 通过 + 1 跳过**（本机缺 `/usr/bin/unzip`），**0 失败**；`npm run build` 生产构建通过（构建产物 `.next/standalone/package.json` 为 `2.1.87`）。既有契约测试 `tests/excel-export-route.test.ts` 与 `tests/v2.1.25-security-fixes.test.ts` 随实现位置调整（明细渲染移到 `src/lib/reconciliation-export.ts`；客户 PATCH 的「锁行 → 重读 → 判闸门」仍连续成段），断言内容不变。
- 真库回归：全新 PGlite 库（`prisma db push` 建齐 schema）顺序跑本版新增用例 + 既有 13 个集成测试文件（`v2.1.23-shared-rate-limit`、`v2.1.80-cache-consistency`、`v2.1.81-order-edit-guards`、`v2.1.82-allocation-lock-order`、`v2.1.83-payment-balance-recheck`、`v2.1.84-purchase-return-lock-retry`、`v2.1.85-admin-and-soft-delete`、`v2.1.86-purchase-return-offset-guard`、`crypto-field-transaction`、`encrypted-search`、`item-master-filters`、`order-search`、`prisma-transaction-guard`），**34 项＝33 通过 + 1 跳过、0 失败**（跳过的是 `v2.1.80` 里需要 `JH_TEST_DATABASE_URL` 双连接池的那 1 项，既有规则）。跑完经 socket 直查 19 张表（新增 `customer_opening_debts`、`rate_limits`）残留 **0**，临时数据目录删除。
- 反向破坏验证：① 把「原应付还原」改回「直接读当前 `payable_amount`」并同时剔除退货 → 新真库用例失败在三月「期初 0 / 本期 700 / 期末 700」；② 只剔除退货（保留原应付还原）→ 失败在三月「期初 −300 / 本期 1,000 / 期末 700」（跨期退货没进「期末之后」，期末被算小 ¥300）；两次都还原后 `sha256` 与备份一致、真库用例复跑通过。
- 未做/边界：① 本版**不清洗历史报表差错**——旧版本已经导出的对账单/Excel 仍是旧数字，需要重新导出；账面无损（`suppliers.payable_balance` 一直是正确的），错的只是报表口径。② 采购退货单在明细里按 `orderDate`（建单时间）排序，与进货单、付款单共用一个时间序；退货单本身没有业务日期字段可编辑。③ 改名锁序按「该往来方名下全部历史主单据」加锁，单据极多的大客户改名时这一次事务会锁较多行（正确性优先，改名是低频人工操作）；同一往来方并发改名仍由咨询锁串行化。④ `customers/recalc-debt` 的 `prepay_deduct` 修复只做源码契约级验证：该 SQL 内嵌在路由的 `$queryRaw` 里，要拿真库数值验证必须改动既有 v2.1.84 的锁序契约测试，本版未动它；口径与 `rollbackFlowEffects`、客户对账三处已人工逐字对齐。

## v2.1.86（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.86`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引或迁移步骤（沿用既有 `purchase_return_debt_allocations(purchase_order_id)` 索引与 `purchase_returns(return_id)` 外键）。
- **中高危：已被采购退货 FIFO 冲抵应付的进货单，仍能被改单或作废（跨单状态机漏洞）**（`src/app/api/purchases/[id]/route.ts`、新增 `src/lib/purchase-return-offset.ts`）。对供应商 S 的某张进货单 A 退货时，`POST /api/purchases/returns` 把退款优先冲减 S 的应付账款：按 `orderDate, createdAt, id` 取 S 名下所有 `COMPLETED 且 unpaidAmount > 0` 的进货单逐张把 `payableAmount`/`unpaidAmount` 冲小，并为每笔冲减写一条 `purchaseReturnDebtAllocation(returnId → 退货单, purchaseOrderId → 被冲的进货单, amount)`。也就是说，**一张进货单 B 的应付可能被别人的退货单改小**——旧单 B 未付 ¥500、新单 A 已付 ¥500，对 A 退 ¥300 之后，B 的 `payableAmount`/`unpaidAmount` 变成 ¥200、供应商应付变成 ¥200，而 B 自己的明细一行没动。
  - 旧代码在 `PUT`（改单）与 `PATCH`（作废）里只查 `purchaseReturn.sourcePurchaseOrderId = B`，即「B 自己是不是退货来源」，看不到这种「他单退货冲本单」的关系，于是：改单 B 会按新明细重算 `payableAmount`，把 ¥300 的冲减抹平（供应商应付按「已被冲小的」`unpaidAmount` 回滚、再按新明细加回），而那张退货单里的 allocation 还挂着，日后作废退货单又按 `allocation.amount` 把 ¥300 加回 B 与供应商——**同一笔钱算了两遍，单据与供应商应付同时虚增**；作废 B 则按「已被冲小的」`unpaidAmount` 回减供应商应付，退货单作废时再补一次，同样一减一补对不上。真库反向对照跑出来的数字：旧写法改单后供应商应付被写成 ¥400（真实只该欠 ¥100），再作废退货单后 B 与供应商一起变成 ¥700（真实 ¥400）。
  - 新增 `src/lib/purchase-return-offset.ts`：`hasActivePurchaseReturnOffset(tx, purchaseOrderId)` 查 `purchaseReturnDebtAllocation.count({ where: { purchaseOrderId, return: { status: { not: OrderStatus.VOIDED } } } })`，提示语 `PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE = '该进货单已被采购退货冲抵应付，请先作废相关退货单后再操作'`。**按来源退货单状态过滤是关键**：退货作废时只把金额回补、不删 allocation 行（保持审计痕迹），若不过滤，作废过的退货单会永久封死那张进货单的改单/作废。
  - 两条路由都在 `SELECT id FROM purchase_orders ... FOR UPDATE` 拿到行锁、持锁 `findUnique` 重读之后、第一笔金额写入之前调用闸门；命中即 400，事务里没有任何写入（不会先减库存再报错）。原有「本单已有有效退货，不能修改/作废」「已有按单付款核销」两条校验保留，`forceOverwrite` 也无法绕过新闸门。
  - 并发安全不用新锁：退货建单只有 `unpaidAmount > 0` 的单据才进 FIFO 候选集，候选集在锁供应商之前已按 `id` 升序 `FOR UPDATE` 锁齐并在锁后复查（v2.1.84），所以「写 allocation」必然发生在「锁住那张进货单」之后；`PUT`/`PATCH` 先锁同一行再读 allocation，要么读到已提交的冲抵而拒绝，要么先提交、退货建单排队后按新值重新选候选。
- 只读核对（未改代码）：`POST /api/purchases/returns` 建单与 `PATCH /api/purchases/returns/[id]` 作废两条链路的锁序与金额回补是对称的——建单「锁候选单据（`id` 升序，含来源单）→ 锁供应商 → 锁后复查 → 锁来源明细 → 锁商品/规格/账户 → 写退货单与 allocation → 减库存」；作废「按 `allocationHeaders` + 来源单算出锁集（`id` 升序）→ 锁供应商 → 锁退货单 → 恢复库存 → 按 allocation 逐单回补 `payableAmount`/`unpaidAmount` → 回补供应商 `debtOffsetAmount` → 置 VOIDED」。除退货建单、退货作废、备份导入、系统初始化外，没有别的路由读写 `purchaseReturnDebtAllocation`（已用白名单测试钉住）；`src/app/api/suppliers/route.ts` 只批量改 `supplierName`，不碰本单金额。
- 测试（单测）：新增 `tests/v2.1.86-purchase-return-offset-guards.test.ts`（8 项，0 跳过）——① 闸门判定：0 笔放行、1 笔与多笔拦下，查询参数必须是 `{ purchaseOrderId, return: { status: { not: VOIDED } } }`；② 提示语文案；③ `PUT` 里行锁 → 闸门 → 应付重算/明细重写/主单落库的顺序，且只调用一次；④ `PATCH` 里行锁 → 闸门 → 供应商应付回减/主单置作废的顺序；⑤ 两条路由都保留原有「本单是退货来源」校验；⑥ 闸门走事务客户端 `tx`、不用全局 `prisma`；⑦ `schema.prisma` 的关系名 `return`、`purchaseOrderId` 索引；⑧ 全库巡检：读写 `purchaseReturnDebtAllocation` 的文件白名单（新增路由必须一并考虑闸门），并核对退货建单「锁后复查在前、写分摊在后」、退货作废「先按单据回补、再回补供应商」。
- 测试（真库）：新增 `tests/v2.1.86-purchase-return-offset-guard-integration.test.ts`——PGlite（PostgreSQL 17.5 WASM）全新库上按路由同序执行，一个完整场景：供应商 S 旧单 B 未付 ¥500、新单 A 已付 ¥500 → 对 A 退 ¥300（`totalAmount=300/debtOffset=300/cashRefund=0`）→ allocation 只有一笔、落在 B 上（不是来源单 A）、B 变 ¥200/¥200、供应商变 ¥200、A 自身不动 → **改单 B 被拒**且 B 的金额/明细（qty 50、amount 500）/供应商应付与「单据侧未付合计」一字不动 → **作废 B 被拒**且 B 仍 `COMPLETED`、供应商应付不动 → 另一供应商下未被冲抵的单据照常可改（闸门不误拦）→ 作废 A 的退货单后**分摊行仍在但已失效**（`hasActivePurchaseReturnOffset` 返回 false）、B 回 ¥500/¥500、供应商回 ¥500 → 再改单 B 放行（¥400/¥400，供应商 ¥400）→ 作废 B 放行（供应商归零、单据侧未付合计 0）。同文件带 `guard:false` 的反向对照段复现上面那组旧写法数字（¥700 对真实 ¥400）。跑完 17 张表残留全 0，临时数据目录删除（`fresh db dir removed: yes`）。
- 验收（本机）：`npm run typecheck` 0 错误（容器进程/线程上限 256，`tsc` 直接跑会 `failed to create new OS thread`，按 `GOMAXPROCS=2` 跑通）；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript **961 项＝947 通过 + 14 跳过**（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目；本版新增 8 项全部通过、新增真库用例按既有规则跳过），Node **179 项＝178 通过 + 1 跳过**（本机缺 `/usr/bin/unzip`），**0 失败**（Node 批首轮用默认并行 worker 跑时，`v2.1.58-env-compose-format` 的「口令为占位值时授权脚本拒绝执行」因容器线程上限下 spawn 失败误报 1 项——该文件单跑 7/7 通过，Node 批以 `--test-concurrency=1` 串行复跑即得 178 通过 + 1 跳过、0 失败，与本版改动无关）；`npm run build` 生产构建通过（构建后 `.next/standalone/package.json` 版本号为 `2.1.86`）。
- 真库对照：本版共开 **3 个全新 PGlite 库**（每库 `prisma db push` 建齐 schema）——① 只跑新用例：1/1 通过；② 只跑反向对照（闸门改回旧口径）：1/1 失败（失败在「B 身上确实挂着有效退货单的冲抵分摊」）；③ 验收库顺序跑新用例 + `v2.1.84-purchase-return-lock-retry-integration`：2/2 通过、0 跳过。每库跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `purchase_returns` / `purchase_return_items` / `purchase_return_debt_allocations` / `payment_allocations` / `fund_flows` / `fund_accounts` / `products` / `product_variants` / `customers` / `suppliers` / `inventory_logs` / `users` / `tenants` 共 17 张表，残留均为 **0**，临时数据目录逐个删除。
- 反向验证：① 把两条路由里的闸门调用各删一处（源码改回旧写法），新单测 **8 项里 2 项失败**（第 3、4 项：`PUT`/`PATCH` 契约）；② 把闸门实现改回「只看 `sourcePurchaseOrderId`」的旧口径，新单测 **2 项失败**（第 1、6 项），同时真库用例失败（旧口径认不出 B 被冲抵）；③ 还原修复版后两个文件 `sha256` 与备份逐一相同（`e74a5c73…` / `48da5acb…`），单测 8/8、真库 1/1 复跑通过。
- 未做/边界：① 本版**不清洗历史脏账**——旧版本若已发生过「冲抵后改单/作废」，库里的 `purchase_orders.payable_amount/unpaid_amount` 与 `suppliers.payable_balance` 可能已虚增（例如上面 ¥700 对真实 ¥400），本版只保证不再产生新的；已受影响的账套需人工核对相关退货单与进货单后调整（可用供应商应付与名下有效进货单未付合计对账）。② 闸门口径是「有有效退货单的冲抵分摊就拦」，比「金额是否为 0」严：分摊金额为 0 的行不会写入（建单时 `allocation <= 0` 直接跳过），所以不会出现空转拦截。③ 真库验证仍是 PGlite 单连接顺序执行，未做双连接真并发压测；「改单与退货建单并发」的正确性以「行锁先行 + 退货候选集锁后复查 + 源码契约 + 真库可执行性」为依据（与 v2.1.81~v2.1.85 同一口径）。④ 本版不改变采购退货本身的业务规则（FIFO 冲减顺序、现金退款判定、库存回滚），只补改单/作废一侧的闸门。

## v2.1.85（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.85`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构与索引变更。
- **中危：`POST /api/finance` 接受错配的 `customerId`/`supplierId`，写进去的流水永久无法作废**（`src/app/api/finance/route.ts`、新增 `src/lib/fund-flow-party.ts`）。作废路由（`PATCH /api/finance/orders/[id]` 的 `rollbackFlowEffects`）一直明确拒绝三类流水——其他收支带客户/供应商（「其他收支存在异常往来或核销关联，已拒绝作废」）、收款单带供应商、付款单带客户（「收付款单关联对象类型异常，已拒绝作废」）；但建单路由对这两个字段只做 `optional().nullable()`，传什么就落什么。于是 API 客户端（或将来某个前端改动）把「其他收入」连同一个客户一起提交，落库那一刻起这条流水就再也作废不了：账户余额与客户欠款都退不回来，只能改数据库。
  - 新增纯函数 `flowPartyMismatchReason(flowType, {customerId, supplierId})`：`OTHER_IN`/`OTHER_OUT` 带任一往来方、`CUSTOMER_RECEIPT` 带 `supplierId`、`SUPPLIER_PAYMENT` 带 `customerId` 都返回中文原因，由路由在建单前返回 400；空串视为未传（旧客户端把未选中的下拉传 `''` 不会被误拦）。
  - 新增 `normalizeFlowParty(...)`：落库时只有 `CUSTOMER_RECEIPT` 写 `customerId`、只有 `SUPPLIER_PAYMENT` 写 `supplierId`，其余一律 `null`——即使将来有人绕过校验，也写不出「作废不了」的组合。
  - 前端现有调用方（`FinanceView` 的其他收支弹窗）本来就不传这两个字段，无行为变化；已有错配历史数据本版**不清洗**（见文末「未做/边界」）。
- **中危：账套管理员可自降级 / 改角色导致账套永久失去管理员**（`src/app/api/users/route.ts`、`src/app/api/roles/route.ts`）。
  - `PATCH /api/users`：补 `if (id === auth.user.userId && resultingRole !== 'ADMIN')` → 400「不能降级当前正在使用的管理员账号」。判定用最终的 `resultingRole`（`customRoleDefinition?.baseRole || role || targetUser.role`），因此直接改 `role: 'STAFF'` 与通过 `customRoleId` 绑一个 baseRole 为 STAFF 的自定义角色两条路径都被拦住。旧代码只拦「停用自己」，而「管理员不能管理其他管理员」的规则又让别的管理员无法把它改回来——一旦自降级，账套就此没有能进「用户与角色」的人。
  - `PATCH /api/roles`：当角色 `baseRole` 从 `ADMIN` 改成 `STAFF`（会通过 `user.updateMany` 把该角色上所有成员批量降成 STAFF）时，在事务内按全库锁序取锁——`pg_advisory_xact_lock('jh-erp:role-name-unique')` → `SELECT id FROM roles WHERE id = ... FOR UPDATE` → `SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE`——再拒两种情形：① 当前操作人自己绑着这个角色（`ROLE_SELF_DEMOTION`，400「不能把当前正在使用的管理员角色降级为普通员工」）；② 改完账套里没有启用中的 ADMIN 用户（`ROLE_LAST_ADMIN`，400，计数时排除本角色成员、只算 `is_active = true`）。显式锁「启用中的管理员行」是为了并发：两笔「不同角色各自 ADMIN→STAFF」同时进来时，后一笔会排队并在拿到锁后重新数，不会两边都以为「还剩别人」而把管理员清成 0。系统内置管理员角色原本就被 `isBuiltInAdmin` 固定成 `ADMIN`，不受影响。
- **低-中危：客户与供应商软删除未在事务内加行锁、负应付漏检**（`src/app/api/customers/[id]/route.ts`、`src/app/api/suppliers/route.ts`、`src/lib/customer-patch.ts`、新增 `src/lib/supplier-soft-delete.ts`、`src/lib/money.ts`）。
  - 客户：`DELETE` 与 `PATCH {isActive:false}` 都改成「`$transaction` → `lockCustomers(tx, [id])` → 持锁 `findUnique` 重读 → `customerSoftDeleteBlockReason(locked)` → 写 `isActive:false`」。旧代码在事务外先读 `existing` 再判定、再写库，「读余额 → 写标记」之间进来的收款/开单会把余额改掉，删除就基于过期快照放行；PATCH 里若同时改名，名称咨询锁仍在客户行锁之前（v2.1.84 锁序不变）。
  - 供应商：`DELETE` 同样「事务 → `lockSuppliers` → 持锁重读 → 判定 → 写库」。旧代码只判 `payableBalance > 0`，**负应付（已经预付/多付给供应商的钱）直接放行**——删档后这笔多付没有往来方可以退、也不再出现在任何列表里，等于把账做没了。
  - 余额口径统一到 `src/lib/money.ts` 的 `BALANCE_SETTLED_EPSILON = 0.005`：`Math.abs(余额) <= 0.005` 才算结清，正负两个方向都拦（客户负数是预付/多付，供应商负数是多付）。文案也改了：不再出现「尚有未结清欠款 ¥-50.00」，负数显示「账面欠款为 ¥-50.00（预付/多付余额）」。
  - `PATCH /api/suppliers` 的入参 schema 本来就不含 `isActive`，没有软删除分支，核对后未改动（软删除只走 `DELETE`）。
- **低危：超管台「随机生成临时密码」使用 `Math.random()`**（`src/components/SuperAdminWorkspace.tsx`）。`Math.random()` 是 V8 的 xorshift128+ 伪随机，拿到少量输出即可推算后续序列；而这个串会进剪贴板、被截图发微信、写进值班记录，等于是超管账号的新密码。现在改为 `crypto.getRandomValues`（浏览器 `window.crypto` / Node `globalThis.crypto`），并用拒绝采样兜掉取模偏置（`0x100000000 % 56 !== 0`，直接 `% 56` 会让前几个字符概率略高：只接受 `< floor(2^32/56)*56` 的取值）。字符集保持 56 个（去掉 I/O/0/1/l/o），长度仍为 12；固定先抽一枚大写、小写、数字、符号再 Fisher–Yates 洗牌（洗牌也用 CSPRNG），保证结果一定满足「至少一个字母和一个数字」的密码策略；环境没有 CSPRNG 时直接抛错，不退回伪随机。
- 测试：新增 `tests/v2.1.85-hardening.test.ts`（13 项）——① 往来方规则全表（合法/错配/空串/TRANSFER 保守拒绝）与落库归一；② `POST /api/finance` 的校验在事务与任何写入之前、落库走 `normalizeFlowParty`，且作废路由仍拒绝同样三类组合（两条路由口径一致）；③ `PATCH /api/users` 自降级拦截在写库前、覆盖 `customRoleId` 路径、原有「不能停用自己」「不能管理其他管理员」未被顶掉；④ `PATCH /api/roles` 的锁序（咨询锁 → roles → users）与两个拒绝分支、400/404 映射、内置管理员角色不可降级；⑤ 客户 PATCH/DELETE 与供应商 DELETE 的「事务 → 锁 → 重读 → 判定 → 写入」顺序、不得再用 `existing` 快照、改名咨询锁仍在行锁之前、供应商 PATCH 无软删除分支；⑥ 软删除闸门行为（0、±0.004 放行；正欠款、负应付文案；默认客户；非数字报数据异常）；⑦ 临时密码的源码契约（`getRandomValues` + 拒绝采样 + 无 `Math.random(` + `window.crypto`/`globalThis.crypto`）与行为（300 次生成：12 位、字符集内、必含大小写/数字/符号、全部通过 `isValidAccountPassword`、无重复）。
- 测试（真库）：新增 `tests/v2.1.85-admin-and-soft-delete-integration.test.ts`——客户软删除在真库上按路由同序执行：欠款 500 拒、负欠款 -50 拒、`0.004` 放行、默认零售客户拒、`lockCustomers` 多行按 `id` 升序返回；**过期快照对照**：事务外读到 `debt=0`、随后欠款被写成 100，旧快照判定给出 `null`（会放行），加锁重读必须看到 100 并拒绝；供应商 `-80` 拒、`0.003` 放行；角色 `ADMIN→STAFF` 在真库上跑同一段 SQL：降级自己拒（`ROLE_SELF_DEMOTION`）、还有别的管理员时放行并把绑定成员批量改 STAFF、只剩一个启用中管理员时拒（`ROLE_LAST_ADMIN`，停用的管理员不计入）。跑完复核 customers/suppliers/users/roles 全部 0 残留。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript **952 项＝939 通过 + 13 跳过**（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目），Node **179 项＝178 通过 + 1 跳过**（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（首次尝试时 webpack 服务端 worker 因容器内存瞬时不足 `std::bad_alloc` 退出，原样重跑一次即通过，源码与配置未改；构建产物 standalone `package.json` 为 `2.1.85`）。
- 真库对照（每次都是全新 PGlite / PostgreSQL 17.5 WASM 库 + `prisma db push`，共 6 个全新库——本版新用例单独 1 个库、4 个库分批跑其余 10 个文件、1 个库专跑反向对照）：顺序跑 11 个集成测试文件 **22/22 通过、0 跳过、0 失败**——本版新增的 `v2.1.85-admin-and-soft-delete-integration`，以及 `v2.1.84-purchase-return-lock-retry-integration`、`v2.1.83-payment-balance-recheck-integration`、`v2.1.82-allocation-lock-order-integration`、`v2.1.81-order-edit-guards-integration`、`prisma-transaction-guard-integration`、`crypto-field-transaction`、`item-master-filters-integration`、`v2.1.80-cache-consistency`（12 项）、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）。每个库跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `purchase_returns` / `purchase_return_items` / `purchase_return_debt_allocations` / `payment_allocations` / `fund_flows` / `fund_accounts` / `products` / `product_variants` / `customers` / `suppliers` / `inventory_logs` / `users` / `tenants` 共 17 张表，残留均为 **0**，临时数据目录逐个删除（`dir removed: yes`）。
- 反向验证：① 把 8 处源码一次性改回旧写法（`flowPartyMismatchReason` 恒返回 `null`、`users` 自降级判断加 `false &&`、`roles` 的 ADMIN→STAFF 检查加 `false &&`、客户 PATCH/DELETE 去掉 `lockCustomers`、供应商去掉 `lockSuppliers`、客户闸门改回 `debt !== 0`、供应商改回「只拦正应付」、临时密码改回 `Math.random()`），新单测 **13 项里 7 项失败**（1/5/7/9/10/11/12）；再删掉建单前那段校验块后 **8 项失败**（增加第 3 项），恢复后 9 个文件 `sha256` 与备份逐一致、**13/13 通过**；② 真库反向对照（同一 PGlite 库、同一组数据）：旧写法用事务外快照把「实际欠 ¥100」的客户删掉（`OLD_customer_stale_snapshot_deleted=true`），新写法拦下（「该客户尚有未结清欠款 ¥100.00」、行仍为启用）；旧写法把应付 `-80` 的供应商删掉（`OLD_supplier_negative_payable_deleted=true`），新写法拦下（「账面应付为 ¥-80.00（预付/多付余额）」）；跑完残留 0、临时库删除。
- 既有测试对齐（行为有意变更）：`tests/v2.1.23-customer-ops-and-disable.test.ts` 与 `tests/v2.1.25-security-fixes.test.ts` 原先钉的是「用事务外 `existing` 判定」和「负欠款文案是 `尚有欠款 ¥-0.50`」，现在分别改成「`lockCustomers` 后 `customerSoftDeleteBlockReason(locked)`」「账面欠款为 ¥-0.50（预付/多付余额）」；两文件其余断言未动，全部通过。
- 未做/边界：① 本版**不清洗历史错配流水**——旧版本已经写进库的「其他收支带往来方 / 收款单带供应商 / 付款单带客户」记录仍会作废失败。它们在作废时报的是明确文案（不是 500），需要人工核对后改 `fund_flows.customer_id`/`supplier_id` 或作废重建；本版只保证不再产生新的。② 管理员保护的边界是「启用中的 ADMIN 用户至少 1 个」+「不能降级自己」：直接把唯一管理员停用已被旧代码拦住，`DELETE /api/users` 也不能删管理员；但**超管台（平台超级管理员）对账套用户的同级操作不在本版范围内**。③ 真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，**未做双连接并发压测**——「两笔角色降级并发」「软删除与收款并发」的正确性以「显式锁行 + 持锁重读 + 源码契约 + 真库可执行性」为依据（与 v2.1.81~v2.1.84 同一口径）；「过期快照对照」在真库上是顺序复现（读快照 → 别人写 → 加锁重读），不是两个后端连接的真并发。④ 软删除闸门按 |余额| ≤ 0.005 判定，与收付款结算同口径；若将来出现分位以内的历史尾差，会按「已结清」放行删除（这是有意的取舍，不是漏判）。

## v2.1.84（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.84`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引或迁移步骤。
- **中危：统一全局/表级咨询锁与行锁的顺序（`jh-erp:product-identity-unique` 一律先于行锁）**。商品建档（`POST /api/products`）、商品导入（`POST /api/products/import`）、销售开单自动建品、销售导入都是「事务开头先取身份咨询锁 → 再取行锁」，但 `PATCH /api/products/[id]`（商品改档）是「先 `SELECT ... FROM products ... FOR UPDATE` → 再取咨询锁」，方向相反：同一商品一边改档、一边被开单自动建品/导入引用时，A 持商品行等咨询锁、B 持咨询锁等同一行，形成 AB/BA 死锁（40P01），事务被数据库整单回滚，用户看到「保存商品失败 / 开单失败」。修复：
  - `src/app/api/products/[id]/route.ts`：身份咨询锁提到改档事务的第一句，`products FOR UPDATE` 与后续所有行锁都在它之后。同文件其余分支核对：`GET` 不加锁；`DELETE` 只做软删除并把 `barcode` 置空、不取咨询锁也不做身份/条码查重，只会让并发建档「看到条码被占」而保守拒绝，不可能写出重复身份或重复条码，保持原样。
  - `src/app/api/sales/route.ts`：当请求里存在需要自动建品的明细（`autoCreate` 开启且某行 `!productId`）时，在锁 `customers` 之前先取一次 `pg_advisory_xact_lock('jh-erp:product-identity-unique')`；循环内原先那次取锁删除并留注释（同一把事务级咨询锁虽可重入，但把顺序写在循环里，后来的人一抄就会抄回「先锁客户再取咨询锁」）。
  - `src/lib/row-locks.ts` 文档补一条红线：咨询锁一律先于本表所有行锁，并指向新增的全库巡检单测。
  - 全库核对：其余使用 `pg_advisory_xact_lock` 的路由/模块（`customers`、`customers/[id]`、`customers/import`、`suppliers`、`finance/accounts`、`roles`、`settings`、`sales/import`、`products`、`products/import`、`print-templates`、`auth/device-recovery`、`device-sessions`、`login-attempts`、`tenant`、`tenant-registry-sync`、`prisma-migrator`）都在各自事务的第一批语句里取锁，没有第二处「咨询锁晚于行锁」。
- **中危：`POST /api/purchases/returns` 的锁覆盖复查与幂等快路径脱敏**（`src/app/api/purchases/returns/route.ts`）。① 锁覆盖：路由是「读 FIFO 候选 → 按 `id` 升序锁 `purchase_orders` → 锁 `suppliers` → 锁来源明细 → 锁 `products`/`product_variants`/`fund_accounts` → 再重查 `debtOrders` 并按日期 FIFO 冲应付」。旧代码重查发生在锁完商品/账户之后且**不做覆盖校验**：窗口里并发新增（或恢复成未付）的进货单不在已锁集合里，冲账时就会「持着供应商锁去取 `purchase_orders` 行锁」，与进货建单/改单的「先单据、后供应商」正好相反（40P01）。修复：整个事务套 `withAllocationRetry`；重查提前到锁完供应商之后，并校验 `if (debtOrders.some((o) => !lockedOrderIds.has(o.id))) throw new AllocationRetryError()`——放弃本事务，由外层重跑一次干净的单向加锁；后面冲应付直接用这份已校验的 `debtOrders`，不再二次重查。② 脱敏：幂等快路径 `if (replay) return NextResponse.json({ order: replay, replayed: true })` 原样回传含 `items[].unitPrice`、`remark`、供应商 `payableBalance` 等敏感金额的原始记录，无 `sensitive.purchasePrice` 的员工用一个已提交的 `Idempotency-Key` 重发即可绕过 `PURCHASE_SERIALIZATION_OPTIONS`；现在与正常返回、异常重放统一 `serializeForRole({ order: replay, replayed: true }, role, permissions, PURCHASE_SERIALIZATION_OPTIONS)`。
- **低危：`POST /api/customers/recalc-debt` 的只读预览误锁全表 + 正式执行锁序**（`src/app/api/customers/recalc-debt/route.ts`）。`dryRun=1` 预览本身是纯只读查询，旧代码同样带 `FOR UPDATE OF c`，把整张 `customers` 表行锁按住整个重算过程，期间所有开单、收款、客户改档、客户列表写操作都排在后面等锁（客户越多越像「系统卡死」）；正式执行分支也没有 `ORDER BY`，锁顺序由执行计划决定，与并发链路的「按 `id` 升序」不一致。修复：查询改为 `Prisma.sql` 模板 + 条件锁子句，`dryRun` 用 `Prisma.empty`（不加锁），正式执行用 `ORDER BY c.id FOR UPDATE OF c`。
- **中危：工作台与供应商列表的首载兜底**。① `src/components/modules/DashboardView.tsx`：旧写法 `fetch('/api/dashboard').then((r) => r.json())` 在 5xx/503 返回 HTML 错误页时抛未捕获 `SyntaxError`（或把 `data` 留成 `null`），而渲染条件是 `if (loading || !data)`，于是页面永久停在「正在加载经营数据...」，用户没有任何提示也无法恢复。现在改用 `src/lib/client-fetch.ts` 的 `fetchJson`：加载中与失败分开渲染，失败展示 `role="alert"` 的具体错误（网络异常 / HTTP 状态 / 响应体无法解析）与「重试」按钮，点重试重新请求 `/api/dashboard`。② `src/components/modules/PurchasesView.tsx` 的 `loadSuppliers`：旧写法 `const d = await res.json()` 不看 `res.ok`，接口失败时 `d.items` 为 `undefined`，供应商列表与应付合计被静默清空；现在走 `fetchJson`，失败 `appAlert(result.error)` 后直接返回，**保留原有 `suppliers` 列表、分页与应付合计**。
- 测试：新增 `tests/v2.1.84-lock-order-and-return-guards.test.ts`（11 项）——商品改档咨询锁在行锁之前且是事务第一把锁；销售开单在锁客户前取咨询锁、循环内不再取；**全库巡检**：任何一条 `pg_advisory_xact_lock` 都不晚于同一文件里的任何一条 `FOR UPDATE`，身份咨询锁先于统一 `lock*` helper；采购退货的 `withAllocationRetry` 包装、已锁集合、「锁供应商 → 重查 → 复查 → 锁商品/规格/账户」顺序与幂等快路径脱敏（含 5 处 `PURCHASE_SERIALIZATION_OPTIONS` 全覆盖）；员工重放响应看不出进货单价与备注、管理员照常可见；`withAllocationRetry` 的重试次数与 `40P01`/`40001` 识别、业务错误不重试；`recalc-debt` 的 `dryRun` 不带锁 + 正式执行 `ORDER BY c.id FOR UPDATE OF c`；`DashboardView` 与 `PurchasesView.loadSuppliers` 的 `fetchJson`/重试/保留列表契约。新增真库 `tests/v2.1.84-purchase-return-lock-retry-integration.test.ts`——真实引擎上按路由同一顺序跑采购退货：① 候选集在「读候选 → 加锁」窗口里变大（模拟并发提交的未付进货单）→ 第一次抛 `AllocationRetryError`、`withAllocationRetry` 重跑，第二次加锁包含该单，50 元按 FIFO 冲给它（80→30），排在后面的欠款单与来源单不动，供应商应付 300→250，库存 100→95，退货单 `totalAmount=50/debtOffset=50/cashRefund=0`；② 反向对照：同一时序但不复查的旧写法只跑 1 次、加锁集合里没有该单却照样把钱冲给它（即 AB/BA 来源）；③ 对照：候选集没变化时 1 次通过、FIFO 冲最早欠款单 60→10，证明复查不误拦；④ 从真库读回 `purchase_return`，员工脱敏后的重放响应无 `unitPrice`/`remark`，管理员仍可见。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 938 项＝926 通过 + 12 跳过（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），**0 失败**；`npm run build` 生产构建通过（standalone 版本号 `2.1.84`）。说明：本容器进程上限 256，Node 批默认并行 worker 会把 `esbuild` 挤爆报 `EAGAIN`（`v2.1.25-deploy` 的 `prisma/seed.ts` 用例），因此 Node 批以 `--test-concurrency=1` 串行复跑得到 178 通过 + 1 跳过 0 失败；该失败与本版改动无关。
- 真库对照（每次都是全新 PGlite / PostgreSQL 17.5 WASM 库 + `prisma db push`，共 2 个全新库）：顺序跑 10 个集成测试文件 **21/21 通过、0 跳过、0 失败**——本版新增的 `v2.1.84-purchase-return-lock-retry-integration`，以及 `v2.1.83-payment-balance-recheck-integration`、`v2.1.82-allocation-lock-order-integration`、`v2.1.81-order-edit-guards-integration`、`prisma-transaction-guard-integration`、`crypto-field-transaction`、`item-master-filters-integration`、`v2.1.80-cache-consistency`（12 项）、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）。每个库跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `purchase_returns` / `purchase_return_items` / `purchase_return_debt_allocations` / `payment_allocations` / `fund_flows` / `fund_accounts` / `products` / `product_variants` / `customers` / `suppliers` / `inventory_logs` / `users` / `tenants` 共 17 张表，残留均为 **0**，临时数据目录逐个删除（`dir removed: yes`）。
- 反向验证（把修复逐个改回旧写法，确认新用例抓得住，改回后全部恢复并复核源码 `sha256` 一致、复跑通过）：把六处源码一次性改回旧写法（商品改档咨询锁移回行锁之后、销售开单咨询锁移回循环内、采购退货删掉复查与已锁集合、幂等快路径改回未脱敏、`recalc-debt` 恢复无条件 `FOR UPDATE`、`DashboardView` 回到 `if (false)`、`PurchasesView.loadSuppliers` 回到 `res.json()`）→ 新单测 **8/11 失败**（三项纯行为用例按预期仍通过），恢复后 11/11 通过；把真库用例的复查条件改成永不生效 → 集成测试在「第 2 次尝试」断言处失败（`1 !== 2`），恢复后通过。
- 未做/边界：本版只改上述服务端与前端四处，未改表结构、索引、环境变量与移动端。真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，**未做双连接并发压测下的死锁计数对比**——锁序与复查的正确性以「源码契约 + 真库可执行性 + 整笔重试/回滚断言」为主（与 v2.1.81~v2.1.83 同一口径）。新增退货集成用例走的是「应付余额足够、全额冲应付」路径（`cashRefund=0`），退款分支（`fund_accounts` 入账 + `fund_flows` 流水）本版未新增真库覆盖。`PATCH /api/products/[id]` 的咨询锁改为事务第一句后，改档事务在身份锁上的等待窗口比之前略长（原本要等商品行锁拿到后才取），这是为消除死锁付出的代价，单商品改档的等待量级不变。

## v2.1.83（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.83`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引或迁移步骤。
- **中危：付款单改单把旧付款金额重复算成可用余额（v2.1.82 引入）**（`src/app/api/finance/orders/[id]/route.ts`、`src/lib/payment-allocation.ts`）。`PUT /api/finance/orders/[id]` 的 `rollbackFlowEffects` 回滚 `OUT` 方向流水时已经把旧付款加回 `lockedBalance`，出账判定又叠加了一次旧拆分明细（`lockedBalance + snapshotSplits`），旧金额被算两遍：账户余额 100、原付款 80（真实可用 180）的付款单改成 250 会被误放行，落库后账户余额成 **-70**。修复：把「回滚旧拆分进锁定余额」与「出账前按锁定余额判定」抽成 `payment-allocation.ts` 的 `applyRolledBackSplits` / `assertLockedBalancesCoverPayments`（改单与作废共用一套算法，`IN` 先判「退得起」且拒绝时余额表原样不动、`OUT` 只加回一次；判定只读回滚后的现值、逐账户算 `余额 - 本次付款 >= 0`），`PUT` 里那行重复加回删除，判定落在真正扣账户余额之前。核对同路由其余分支：收款（`IN`）只入账不出账、没有余额下限，本就不需要这层判定也不受影响；`TRANSFER` 不在改单分支（`PUT` 只允许收款单/付款单，转账只在 `PATCH` 作废里按配对流水金额校验），不存在同类重复计算。顺带把 `rollbackFlowEffects` 的余额回滚改为先算副本再写回，`IN` 退不起时不会留下半笔内存态。
- **低危：客户快捷收款加锁后未复查用户指定的核销单据（v2.1.82 引入）**（`src/app/api/customers/[id]/collect/route.ts`）。`POST /api/customers/[id]/collect` 是「读候选 → 按 `id` 升序锁齐 → 加锁后复查候选集」，但复查只认得「集合变大」：用户点选的销售单在「读候选 → 加锁」窗口里被并发结清或作废后，会从加锁后重查的 `targetOrders` 里静默消失，本次收款就改成核销其余单据，与实际点选不一致。修复：在锁后重查 `targetOrders` 之后补上与第一步完全相同的成员校验，指定单据已失效直接抛「所选销售单不属于该客户、未完成或已结清」并整笔回滚，不静默改口径。
- 测试：新增 `tests/v2.1.83-payment-balance-recheck.test.ts`（8 项）——`applyRolledBackSplits` 的 `IN`/`OUT` 余额变动与「退不起一个账户都不改」；`assertLockedBalancesCoverPayments` 的「余额 100 + 原付款 80」算例（180 放行、180.01 与 250 拒绝，并钉死旧口径 `180 + 80 - 250 = 10 ≥ 0` 会误放行）与多账户逐户判定；两条路由的源码契约（改单不再出现 `snapshotSplits.find`、判定文案只留在 `payment-allocation`、回滚函数不再自己算余额表；快捷收款的指定单据复查位置在「候选集变大复查」之后、锁客户之前，且第一步与复查用同一条文案）。新增真库 `tests/v2.1.83-payment-balance-recheck-integration.test.ts`——真实引擎上按路由同一取锁/回滚/判定顺序跑：① 改到 250 抛「付款金额超过锁定后的账户可用余额」，事务整笔回滚后账户余额保持 **100**、付款单保持 **80**、核销仍为 PO-1 的 80、供应商应付与进货单原样；② 改到 180 放行（账户 100→0、付款单 80→180、核销 80+100、应付 480→300）；③ 再改到 180.01 差一分被拒且状态不变；④ 指定 `orderIds` 收款时 SO-2 在窗口里被结清 → 抛「所选销售单不属于该客户、未完成或已结清」，单据/欠款/账户/流水全部原样、0 张流水 0 条核销；⑤ 指定单据被作废同样拒绝；⑥ 对照：指定单据仍可核销时照常核销（SO-1 结清、欠款 180→80、账户 500→600），复查不误拦。既有单测同步：`tests/finance-integrity.test.ts` 的「作废入账不得把账户写成负数」改为在 `payment-allocation.ts` 找文案、并要求路由回滚走 `applyRolledBackSplits`（文案随算法迁移）。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 926 项＝915 通过 + 11 跳过（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），**0 失败**；`npm run build` 生产构建通过（standalone 版本号 `2.1.83`）。说明：本容器进程上限 256，Node 批默认并行 worker 会把 `esbuild` 挤爆报 `EAGAIN`（`v2.1.25-deploy` 的 `prisma/seed.ts` 用例），因此两批均以 `--test-concurrency=1` 串行跑；该文件单独跑与串行跑均 7/7 通过，与本版改动无关。
- 真库对照（每次都是全新 PGlite / PostgreSQL 17.5 WASM 库 + `prisma db push`，共 4 个全新库）：顺序跑 9 个集成测试文件 **20/20 通过、0 跳过、0 失败**——本版新增的 `v2.1.83-payment-balance-recheck-integration`，以及 `v2.1.82-allocation-lock-order-integration`、`v2.1.81-order-edit-guards-integration`、`prisma-transaction-guard-integration`、`crypto-field-transaction`、`item-master-filters-integration`、`v2.1.80-cache-consistency`（12 项）、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）。每个库跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `payment_allocations` / `fund_flows` / `fund_accounts` / `products` / `product_variants` / `customers` / `suppliers` / `inventory_logs` / `users` / `tenants` 共 14 张表，残留均为 **0**，临时数据目录逐个删除（`dir removed: yes`）。
- 反向验证（把修复逐个改回旧写法，确认新用例抓得住，改回后全部恢复并复跑通过）：① 把 `applyRolledBackSplits` 的 `OUT` 分支改成重复加回（等价于 v2.1.82 的 `lockedBalance + snapshotSplits`）→ 单测 2 项失败，真库用例在「250 必须拒绝」处报 `Missing expected rejection`（即 250 被放行、余额落成 -70），恢复后全绿；② 删掉快捷收款的指定单据成员复查 → 单测 2 项（复查位置、复查用锁后 `targetOrders`）失败，恢复后全绿。
- 未做/边界：本版只改这两处服务端判定，未改表结构、索引、环境变量与移动端；真库验证仍用 PGlite（单进程 WASM）而非多进程 PostgreSQL，与「指定单据在窗口里被并发结清/作废」对应的真实并发时序（两个后端连接）没有压测，锁序与复查正确性以源码契约 + 真库可执行性 + 整笔回滚断言为主（与 v2.1.81/v2.1.82 同一口径）。

## v2.1.82（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.82`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构、索引或迁移步骤。
- **中危：把收付款核销链路并入全库统一锁序（单据 → 往来方 → 资金账户 → 资金单据）**。v2.1.81 统一了「单据与导入」路由，但核销子系统仍是「先锁往来方（`customers`/`suppliers`）→ 再锁核销单据（`sales_orders`/`purchase_orders`）」，与销售/进货改单作废的方向**正好相反**：同一客户一边收款核销、一边销售改单/作废时，A 持有客户行等销售单、B 持有销售单等客户行，互相等待成死锁（40P01），事务被数据库整单回滚，用户看到「收款核销失败 / 修改单据失败」。本次改造点：
  - `src/lib/row-locks.ts` 白名单新增 `sales_orders`、`purchase_orders`、`fund_flows`，并导出 `lockSalesOrders` / `lockPurchaseOrders` / `lockFundFlows`；文档把锁序写全为「主单据 → `customers`/`suppliers` → `products` → `product_variants` → `fund_accounts` → `fund_flows`，并说明为什么 `fund_flows` 必须排在最后（销售/进货作废、转账、收付款单都是在持有单据/账户锁之后才写资金流水）。
  - `src/lib/payment-allocation.ts` 拆成单一职责的取锁入口与校验入口：`normalizeAllocations`（纯校验：重复、非正数、按单核销合计＝结算总额，参数错误时一行都不锁）、`lockAllocationOrderRows`（按单据类型选 `sales_orders`/`purchase_orders`）、`lockAllocationParty`（选 `customers`/`suppliers`）、`lockAllocationTargets`（固定「先单据、后往来方」）、`validateLockedAllocations`（已持锁后再读往来方余额与单据未结额）；`lockAndValidateAllocations` 变成「纯校验 → 锁单据 → 锁往来方 → 校验」的便捷入口。新增 `AllocationRetryError` 与 `withAllocationRetry`（只重试候选集变化、`P2034`、`40001`、`40P01`，最多 3 次；业务错误与唯一约束立即返回）。
  - `POST /api/finance/orders`（收款/付款单建单）：先 `lockAndValidateAllocations`（单据 → 往来方），再用 `lockFundAccounts` 按 `id` 升序一次锁齐结算账户（旧代码在循环里逐账户 `FOR UPDATE`），锁序与销售/进货开单一致。
  - `PUT /api/finance/orders/[id]`（改单）：改为「不加锁读快照算出锁集 → 锁旧/新核销单据（升序）→ 锁旧/新往来方 → 锁旧/新结算账户（升序）→ 最后锁 `fund_flows` 本行 → 复查快照」。旧代码是「先锁 `fund_flows` → 往来方 → 核销单据 → 账户」，与销售作废（持有销售单后写流水）形成 AB/BA。`rollbackFlowEffects` 不再自己取锁，只用调用方锁好的余额回滚，避免持锁后再锁更低级的表；并发换过客户/账户/核销单据时抛可重试错误重跑，而不是按旧快照回滚错账。
  - `PATCH /api/finance/orders/[id]`（作废）：同一锁序；转账作废改为「先锁两条账户（升序）→ 再锁两条配对流水（升序）→ 复查配对」，不再先锁流水。
  - `POST /api/customers/[id]/collect`（客户快捷收款）：老代码「先锁客户 → 再按日期 FIFO 查并锁销售单 → 最后锁账户」，现在改为「先读候选 → 按 `id` 升序一次锁齐全部候选销售单 → 加锁后复查候选集（变大即抛 `AllocationRetryError` 整笔重跑）→ 锁客户 → 锁收款账户 → FIFO 核销」。「读候选 → 加锁」的窗口用「复查 + 整笔重试」消除倒序取锁的可能，既保住并发一致性，也不出现「先锁大 id、再锁小 id」。FIFO 计划抽成纯函数 `planFifoAllocations`（按单据日期顺序逐单吃满、不超单笔未结额、不超本次收款、合计不漂移），指定单据时仍是「先吃指定单、余额再按日期滚到其余欠款单」的既有规则。
- 测试：新增 `tests/v2.1.82-allocation-lock-order.test.ts`（17 项）——白名单表锁 helper 的升序/参数化/分块；`payment-allocation` 的「单据先于往来方」与按类型选表；纯校验不抢锁；`withAllocationRetry` 的重试次数与「业务错误不重试」；`planFifoAllocations` 的顺序/金额/分精度算例；四条路由（建单、改单、作废、快捷收款）的锁序源码契约，以及「回滚函数不再取锁」。新增真库 `tests/v2.1.82-allocation-lock-order-integration.test.ts`——真引擎上锁 `sales_orders`/`purchase_orders`/`fund_flows`；完整走一遍「候选单据 → 客户 → 账户 → FIFO 核销」并断言 170 元核销落在 100/50/20、单据状态 PAID/PAID/PARTIAL、客户欠款 300→130、账户 1000→1170、核销明细合计＝实收；构造「读候选后新增欠款单」验证复查能拦并整笔回滚；已持锁校验拦超额核销/超额结算；付款侧走一遍进货单 → 供应商 → 账户；最后锁两条资金流水。既有单测同步：`tests/business-logic.test.ts`、`tests/targeted-regressions.test.ts` 的核销 tx 替身同时支持模板字符串与 `Prisma.sql` 两种调用形式。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 917 项＝907 通过 + 10 跳过（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（standalone 版本号 `2.1.82`）。
- 真库对照（每次都是全新 PGlite / PostgreSQL 17.5 WASM 库 + `prisma db push`）：顺序跑 8 个集成测试文件 **19/19 通过、0 跳过、0 失败**——本次新增的 `v2.1.82-allocation-lock-order-integration`，以及 `v2.1.81-order-edit-guards-integration`、`prisma-transaction-guard-integration`、`crypto-field-transaction`、`item-master-filters-integration`、`v2.1.80-cache-consistency`（12 项）、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）。每个文件跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `payment_allocations` / `fund_flows` / `fund_accounts` / `products` / `product_variants` / `customers` / `suppliers` / `inventory_logs` / `users` / `tenants` 共 14 张表，残留均为 **0**，临时数据目录逐个删除（`dir removed: yes`）。说明：本容器的后台进程组会在单次命令结束后被回收，因此这些套件按文件分批在同一命令内「起库 → 建表 → 跑测 → 查残留 → 删库」，不影响结论。
- 反向验证（把修复逐个改回旧写法，确认新用例抓得住，改回后全部恢复并复跑通过）：① `lockAllocationTargets` 改回「先锁往来方」→ 单测「单据先于往来方」失败；② 快捷收款把客户锁移回查询之前 → 单测「销售单 → 客户 → 收款账户」失败；③ 改单把 `lockFundFlows` 提前到快照之后 → 单测「单据 → 往来方 → 账户 → 资金单据」失败；④ `planFifoAllocations` 反序遍历 → 单测两条 FIFO 用例失败、真库用例核销顺序断言失败；⑤ `validateLockedAllocations` 去掉「超过销售单未收余额」校验 → 真库用例失败；全部改回后 typecheck/lint/单测/真库用例复跑通过。
- 未做/边界：真库验证用 PGlite（单进程 WASM）而非多进程 PostgreSQL，**未做双连接并发压测下的死锁计数对比**；锁序正确性以「源码契约 + 真库可执行性 + 候选集复查/整笔重试」为主，真实并发下的零 40P01 仍需在 ARM64 环境 的 PostgreSQL 18.7 上用双后端连接压测才能给出计数结论（与 v2.1.81 同一口径）。`/api/finance` 直收直付路由本身不做按单核销，保持「往来方 → 资金账户」两级顺序并加注释，未改逻辑。

## v2.1.81（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.81`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无迁移步骤。
- **中危：统一全库单据与导入路由的 `FOR UPDATE` 行锁顺序**（新增 `src/lib/row-locks.ts`）。锁序固定为「主单据 → `customers`/`suppliers` → `products` → `product_variants` → `fund_accounts`」，同一张表的多行一律去重后按 `id` 升序、用一条参数化语句一次锁齐（`SELECT id FROM … WHERE id IN (…) ORDER BY id FOR UPDATE`，每 200 行分块，`LockRows` 在 `Sort` 之上按索引顺序取锁）。改造点：① `POST /api/sales` 原先是「先锁 `fund_accounts`、再逐条锁 `products`」，与进货/盘点/资金路由顺序相反，并发时（A 单先账户后商品、B 单先商品后账户）会互相等待成死锁；现在建单前按 `customers → products(去重升序) → product_variants(去重升序) → fund_accounts` 一次锁齐，循环内只读不再取锁。② `POST /api/sales/import` 原来按 Excel 行序逐条锁 `products`、并在同一循环里隐式写 `customers`（欠款）；改为两遍式：第一遍完成客户/商品建档与整单金额计算，随后按统一顺序一次锁齐本批全部 `customers`、`products`、`product_variants`、`fund_accounts`，第二遍才建单并写库存/欠款/资金流水（库存与账户余额用锁后一次性读出的内存值推进）。③ `POST /api/products/import` 的单规格更新与多规格更新都改为先按 `id` 升序批量锁 `products`（含 `toUpdateList` 与多规格已存在商品）再批量锁 `product_variants`，不再逐行 `FOR UPDATE`。④ `PUT`/`PATCH /api/sales/[id]` 与 `/api/purchases/[id]` 的改单与作废：`oldFlows` 涉及的账户 ID 与新账户 ID 合并去重后按 `id` 升序一次锁齐 `fund_accounts`（确保在 `products`/`product_variants` 之后）；作废路径原先对流水账户只做隐式 `UPDATE` 取锁，也改为先显式锁齐。
- **中危：修复 `PATCH /api/sales/[id]` 修改销售退货单漏检负库存与中间态误拒**（`src/app/api/sales/[id]/route.ts`）。关闭负库存（`allowNegativeStock = false`）时，第一步回滚旧单据不再按中间态抛「回滚后库存将为负数」，改为在第三步应用完新单据明细之后、写回库存之前，按**最终库存**统一判负：单规格分支看 `st.qty`，多规格分支逐规格看 `stockQty` 并同时校验商品合计。这样既修掉「原退货 10 件、现库存 5 件、改成退货 8 件」被回滚后的 -5 误拒，也补上「原退货单改成草稿 / 删掉单规格商品」时终态为负却没有拦截的漏检（旧代码只对多规格中间态判负，单规格终态直接落库）。
- **中危：修复 `PATCH /api/sales/[id]` 作废与改单未按净变动校验资金账户余额**（`src/lib/order-edit-guards.ts` + `src/app/api/sales/[id]/route.ts`）。判定抽成纯函数 `signedAccountDelta` / `rollbackAccountDelta` / `accumulateAccountDeltas` / `findInsufficientFundAccount` / `findNegativeFinalStock`：作废时对回滚 `direction === 'IN'` 的流水按账户净变动校验 `balance - amount >= 0`（同一账户多笔累加），不足则整单拒绝并返回明确 400 文案（指出账户名与实际会落到的负数余额）；改单时按每个账户「旧流水回滚 + 新流水入账/出账」的净变动校验最终余额 `>= 0`，不足拒绝改单。旧代码只校验新流水（退货退款金额）、对已支出但后来被回滚的旧流水账户完全不管，作废/改单后可以把账户余额写成负数。
- **低危：统一其余前端列表页的 `fetch` `res.ok` 错误处理**（新增 `src/lib/client-fetch.ts`；`ProductsView.tsx`、`CustomersView.tsx`、`FinanceView.tsx`、`FinanceOrderManager.tsx`、`InventoryView.tsx`、`ReconciliationView.tsx`、`AnalyticsView.tsx`）。`fetchJson` 把「网络异常 / 非 2xx / 响应体不是 JSON」三种失败都收敛成 `{ ok: false, error }`：优先使用服务端 `error` 字段，否则给出按状态码的可读提示（401/403/429/5xx）。7 个列表页的列表加载（含资金账户、转账、流水、客户/供应商候选、待核销单据、对账汇总与明细、经营分析）全部改用 `fetchJson`：非 2xx 时弹出明确提示并 `return`，**保留当前已有列表数据**，不再让 `await res.json()` 抛出未捕获的 `SyntaxError`、也不再把 `items` 读成 undefined 把列表清成空状态；`AnalyticsView` 首次加载失败时显示错误文案 + 「重新加载」按钮，不再永远停在「正在加载」。
- 测试：新增 `tests/v2.1.81-lock-order-and-guards.test.ts`（11 项）——行锁 helper 的去重/升序/分块与 `ORDER BY id FOR UPDATE` 语句形态（含 450 行分 3 块仍是同一升序序列）；`rollbackAccountDelta`/`signedAccountDelta` 与净变动算例；「退货 10 改 8、现有 5」中间态 -5 与终态 3 的判负算例；5 条路由的锁序源码契约（`customers → products → product_variants → fund_accounts`，且改单/作废只剩主单据与往来方两类确定性 `FOR UPDATE`）。新增 `tests/v2.1.81-client-fetch.test.ts`（6 项）——`fetchJson` 的 2xx/400/5xx-HTML/非 JSON/网络异常五种路径 + 7 个列表页确实改用 `fetchJson` 且失败时提示并 `return`。新增真库 `tests/v2.1.81-order-edit-guards-integration.test.ts`。既有单测同步：`tests/finance-integrity.test.ts`（进货改单改为「合并锁 + 回滚后余额」断言）、`tests/finance-listed-regressions.test.ts`（销售开单/改单的资金校验新写法）、`tests/inventory-stocktake-lock-order.test.ts`（销售开单改用 `lockProducts`）、`tests/purchase-inventory-history.test.ts`（商品导入批量锁）、`tests/sales-customer-price-regressions.test.ts`（客户行锁改用 `lockCustomers`）、`tests/v2.1.58-mobile-version-policy.test.mjs`（跟随版本号）。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 899 项＝890 通过 + 9 跳过（跳过项为需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池等既有条目），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（standalone 版本号 `2.1.81`）。
- 真库对照（全新 PGlite / PostgreSQL 17.5 WASM 库，直接应用 `prisma migrate diff --from-empty --to-schema` 生成的 DDL，37 张表与 `db push` 一致；本容器里 Prisma CLI 连 PGlite socket 会因多连接握手被拒报 P1001，故改用单连接执行 DDL，不影响结论）：顺序跑 5 个集成测试 **5/5 通过、0 跳过**——本次新增的 `v2.1.81-order-edit-guards-integration`（锁 helper 在真引擎上按 `id` 升序锁行；退货 10 改 8 时中间态 -5 不拒、终态 3 真实落库到 `products.stock_qty`；改草稿被拒且事务回滚库存保持 3；多规格规格行与商品合计同样为 3；作废回滚已支出的收款判 -30 拒绝；改单净 +20 通过、-20 拒绝），连同既有的 `prisma-transaction-guard-integration`、`item-master-filters-integration`、`encrypted-search-integration`（12,000 行）、`order-search-integration`（8,000 单 + 16,000 明细）。跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `products` / `product_variants` / `customers` / `suppliers` / `fund_flows` / `inventory_logs` / `users` / `tenants` 共 12 张表，残留均为 **0**，临时数据目录已删除。
- 反向验证（把修复逐个改回旧写法，确认新用例抓得住，改回后全部恢复并复跑通过）：① 行锁 helper 去掉 `ORDER BY id` → 「按升序锁行」用例失败；② 把「回滚后规格库存将为负数」的中间态拒单加回销售改单 → 「负库存判定移到应用新明细之后」用例失败；③ `signedAccountDelta` 把 `IN` 的回滚改成 0（等价于旧代码只校验新流水）→ 真库用例的「作废回滚已支出收款判 -30」断言失败；④ `ProductsView` 列表加载改回裸 `await res.json()` → 「7 个列表页都用 fetchJson」用例失败。
- 未做/边界：本次只统一「单据与导入」路由的行锁顺序；收付款核销子系统（`src/lib/payment-allocation.ts`、`/api/finance/orders`、`/api/customers/[id]/collect`）仍是「先锁往来方、再锁单据」，与本次方向相反，改造面覆盖整条核销链路（含手机端复用），留待单独版本处理。真库验证用 PGlite（单进程 WASM）而非多进程 PostgreSQL，未做并发压测下的死锁计数对比；锁序正确性以源码契约 + 真库可执行性验证为主。

## v2.1.80（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.80`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`、`tests/v2.1.58-mobile-version-policy.test.mjs`（`mobile/package.json` 保持 `2.1.53`）。数据库角色 schema 仍为 `8`，无新增环境变量，无迁移步骤。
- **中危：修复 `endOrderIndexTransaction` 与 `OrderIndexStore.refresh()` 的「提交窗口」竞态**（`src/lib/order-index-dirty.ts`、`src/lib/order-search-cache.ts`）。v2.1.79 已能挡住「事务还没结束时的销账」，但交错仍漏一个窗口：`Tx1` 在事务内登记 → 并发查询 `Q1` 取快照（此时 `Tx1` 未结束）→ `Q1` 读库（读不到未提交写入）→ `Tx1` **COMMIT 并释放计数** → `Q1` 才 ack（这一刻已经看不到未结束事务）→ 登记被清，`Tx1` 的写入在索引里永久缺失，直到 30 分钟后台全量校正；对「只改明细、不动父表」的写入（`SalesOrderItem` / `PurchaseOrderItem` 没有 `updated_at`，指纹看不出来）尤其致命。修复：`OrderIndexDirtySnapshot` 新增 `openTransactions`（取得快照时的未结束事务数 = 提交代次，事务内有没有未提交写入由它识别），`orderIndexDirtySnapshot` 的三条返回分支（正常 / `overflow` 全量标记 / 无 state）都带上它；`ackOrderIndexDirty(schema, kind, version, snapshotOpenTransactions)` 在 `snapshotOpenTransactions > 0` 时**拒绝销账**，下一次查询重新取快照、读到已提交数据后再销账。选代次而不是只给 dirty 状态 `version += 1` 的原因：登记槽位被 LRU 淘汰后只剩 `overflow` 标记，没有 state 可以加版本号，代次仍能识别。`OrderIndexStore` 的注入接口由 `dirty.ack(version)` 改为 `dirty.ack(snapshot)`（交回整份快照，避免调用方漏传代次）。代价：命中这个窗口的查询多刷一次增量，登记保留到下一次查询。
- **中危：修复备份导入 / 系统初始化的缓存失效遗漏与指纹「旧时间戳回填」漏行**（`src/lib/search-cache.ts`、`src/app/api/settings/backup/import/route.ts`、`src/app/api/settings/system-init/route.ts`）。① 两个路由在事务**提交成功后**显式调用 `invalidateSearchCache(currentSchema)` 与 `invalidateOrderSearchCache(currentSchema)`（后者内部连带 `clearOrderIndexDirty(currentSchema)`，已确认无需另外单独调用；写后失效登记也一起清掉）：导入与初始化都是整表替换，进程内的商品/客户/供应商解密索引与单据解密索引仍是替换前的行，不清就会继续按旧索引返回已删除/已替换的命中。清理写在事务失败分支之后，回滚时不做无谓清空。② `refreshProducts` / `refreshCustomers` / `refreshSuppliers` 的 `needFull` 由「首次 / 行数变少」扩展为 `needFullReload()`：`fp.m < state.maxUpdatedAt`（备份带回的旧 `updated_at` 行，`gte 水位` 的增量永远读不到）与 `fp.c > state.count && fp.m <= state.maxUpdatedAt`（行数变多但新增行带旧时间戳，同样读不全）都判定为全量重载；`fp.m` 与 `state.maxUpdatedAt` 都是毫秒时间戳，比较类型一致。顺带把这两个刷新函数里的 `getPrismaForSchema(schema)` 改为在后台校正分支内惰性获取（与 `refreshSuppliers` 一致），不再每次刷新都建一个客户端句柄。
- **中低危：`archiveTenantSchema` 清理该账套的全部进程内缓存与脏表**（`src/lib/tenant.ts`）。新增 `purgeTenantRuntimeCaches(schema)`：`invalidateSearchCache` + `invalidateOrderSearchCache` + `clearOrderIndexDirty`；`archiveTenantSchema` 在 `disconnectTenantPrisma` 之后、执行归档之前立即调用。此前归档只断连接，商品/客户/供应商解密明文与单据解密索引仍按 schema 名常驻内存，会继续被列表/搜索/导出命中，且不受 LRU 上限约束。
- **低危：最后两处模块级单例统一挂到 `globalThis`**（`src/lib/platform-runtime-settings.ts`、`src/lib/pdf-render-limiter.ts`）。运行时设置的 `cached` / `pending` / `generation` 收进 `globalThis.__jhErpPlatformRuntimeSettings`，PDF 渲染调度器收进 `globalThis.__jhErpPdfRenderScheduler`，与 prisma 连接池、搜索缓存同一套做法。此前每个路由 chunk 各持一份：`invalidatePlatformRuntimeSettingsCache()` 清不到别的 chunk（HTTP 白名单、PDF 并发、上传清理参数最多多用 1 秒旧值），PDF 的 `PDF_RENDER_CONCURRENCY` 上限与每用户限流被乘成「每 chunk 一份」，多份渲染同时跑会把 CPU/内存峰值放大。
- 测试：新增 `tests/v2.1.80-cache-consistency.test.ts`（12 项，含 1 项需真实库、无库时跳过）——① 登记层：事务内取快照 → 事务结束后 ack 被拒绝、脏状态保留（销售/进货各一遍），以及 `overflow` 槽位同样带提交代次；② 存储层端到端：`Tx1` 改明细（父表 `updated_at` 不变）→ 并发查询在事务内读到提交前的行、`COMMIT` 之后才 ack → 索引必须在下一次查询补齐这次写入（把 ack 的保护去掉时该用例失败并停在「旧行备注」）；③ 五个假客户端用例覆盖「旧 `updated_at` 整表回填」「行数变多但最大值不前进」在商品/客户/供应商三条路径都走全量重载，且水位正常前进时仍只发一条增量查询；④ 真库用例：Prisma 写入改名 + `updated_at` 回退 1 小时后，索引必须看到回填后的名称（`products` 表有其它行时 `context.skip` 而不是假通过）；⑤ 归档清理：三处缓存 + 名次缓存 + 单据分区 + 脏表一起清空，`invalidated` 标记为真；⑥ 两个路由的清理位置（提交后、失败分支之后、两处相邻）与 `invalidateOrderSearchCache` 连带清脏表的源码断言；⑦ 用「同一份源码的第二个模块实例」验证运行时设置与 PDF 调度器跨 chunk 共享同一状态（B chunk 取得的渲染名额计入 A chunk 的 `stats.running`）。既有单测同步：`tests/order-search-cache.test.ts` 的快照夹具补 `openTransactions: 0`、`ack` 改为接收快照；`tests/prisma-transaction-guard-integration.test.ts` 新增第 4 段（真实引擎上「事务内取快照、COMMIT 后 ack」必须被拒绝，事务外重新取快照后可销账）；`tests/v2.1.58-mobile-version-policy.test.mjs` 跟随版本号。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 881 项＝873 通过 + 8 跳过（跳过项：5 项需真实库的集成测试、1 项本次新增的真库用例、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（standalone 版本号 `2.1.80`）。
- 真库对照（全新 PGlite / PostgreSQL 19 WASM 库，`db push` 后顺序跑 6 个集成测试，**17 项全部通过、0 跳过**）：本次新增的 `v2.1.80-cache-consistency`（12 项）连同既有的 `prisma-transaction-guard-integration`、`crypto-field-transaction`、`item-master-filters-integration`、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）全部通过；跑完经 socket 直查 `sales_orders` / `sales_order_items` / `purchase_orders` / `purchase_order_items` / `products` / `product_variants` / `customers` / `suppliers` / `fund_flows` / `inventory_logs` / `users` / `tenants` 共 12 张表，残留均为 **0**，并删除临时数据目录。
- 反向验证（把修复逐个改回旧写法，确认新用例真的抓得住，改回后全部恢复并复跑通过）：① 忽略快照代次 → 提交窗口 3 项失败；② `needFullReload` 只认「行数变少」→ 商品/客户/供应商 2 项 + 真库 1 项失败；③ `archiveTenantSchema` 不调 `purgeTenantRuntimeCaches` → 归档顺序断言失败；④ PDF 调度器改回模块级 `let` → 共享状态 2 项失败；⑤ 运行时设置改回模块级变量 → 同上 2 项失败；⑥ 系统初始化路由去掉两行清理 → 路由位置断言失败。
- 未做/边界：多 chunk 共享仍用「同进程内第二个模块实例」模拟（与 v2.1.79 同一手法），没有在真实 Next.js standalone 里开两个路由 chunk 同时读写同一账套；两个路由的「提交后清缓存」由源码位置断言 + `purgeTenantRuntimeCaches` 的运行时用例覆盖，未跑完整 HTTP 导入流程（需要真实账套与初始化门禁会话）；`archiveTenantSchema` 的归档动作本身未在测试中真跑（测试只验证缓存清理函数与调用顺序，避免对共享库执行真实归档）；搜索缓存的 30 分钟后台全量校正逻辑未改动。

## v2.1.79（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.79`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`（只写服务端版本，App 仍 `2.1.53`）与版本一致性单测（`unified-version` / `v2.1.58-mobile-version-policy`）。数据库角色 schema 仍为 `8`，无新增必需环境变量，无数据迁移。
- **高危：进程内检索状态全部挂到 `globalThis` 单例**：`src/lib/order-index-dirty.ts`（写后失效登记表 `states` / 溢出标记 `overflow` / 事务计数 `openTransactions`，`globalThis.__jhErpOrderIndexDirty`）、`src/lib/order-search-cache.ts`（分区注册表 `registry` 与 `salesStores` / `purchaseStores`，`globalThis.__jhErpOrderSearchCache`）、`src/lib/search-cache.ts`（`productCaches` / `customerCaches` / `supplierCaches` / `customerRankCache`，`globalThis.__jhErpSearchCache`）统一改为与 `src/lib/prisma.ts` 的连接池、异步上下文同一套做法：状态对象挂在 `globalThis` 上，模块内只保留对其引用。原因：Next.js 生产构建会把同一模块打进多个路由 chunk，每个 chunk 是独立模块实例、各有一份模块作用域。此前写入路由（新增/修改/作废单据、商品客户供应商维护）登记的状态落在 A chunk，查询路由（列表、CSV 导出、报表）读的是 B chunk 的空表——写后失效静默失效，长列表与导出会一直返回修改前或已删除的旧命中；`invalidateOrderSearchCache`（备份恢复、账套销毁）与 `invalidateSearchCache` 也只能清到当前 chunk 那份，其他 chunk 的已解密明文留在进程里继续被返回，且不受 LRU 上限约束。同时修正 `invalidateSearchCache` 未清 `customerRankCache` 的遗漏（按账套/全量清空时一并删除，避免备份恢复后命中旧客户名次）。单测 `tests/multi-chunk-singleton.test.ts` 用「同一份源码的第二个模块实例」（把源文件复制成另一个模块路径后动态 import，避免被 tsconfig 的 `**/*.ts` 收进类型检查）模拟第二个打包 chunk：跨实例验证脏登记可见、事务计数互相挡住销账、两个实例命中同一份 sales/purchase 分区、任一侧的 `invalidate*` 都能清掉另一侧建立的状态，并断言三个 `globalThis` 键存在。
- **中危：交互式 `$transaction` 的「防销账」时机与异步泄漏**：`prisma.ts` 原先在事务回调的 `finally` 里结束事务计数，而回调返回时 Prisma 才要发出 `COMMIT` 并等数据库确认——并发查询在这个窗口里销账（它读不到未提交的写入），提交后这次写入就再也不会进索引（列表/导出长期返回旧命中）。现抽出 `trackOrderIndexTransaction(schema, run)` 统一处理：计数在**整个事务 Promise 结算**（`COMMIT`/`ROLLBACK` 完成）后释放；解除挂在 Promise 的 `.finally` 上，因此异步建事务被 reject（连接池排队超时、租户角色握手失败，回调根本没执行）以及同步抛错都不会永久泄漏计数（泄漏会让该账套此后永不销账、索引一直全量重载）。数组形式 `$transaction([...])` 与交互式形式共用这一个入口，行为一致。单测 `tests/order-index-transaction.test.ts`（5 项）覆盖：回调返回后、COMMIT 前销账无效；结算后销账生效；异步 reject 后计数归零且不污染后续事务；同步抛错原样抛出并释放；数组形式同样受保护。真库侧新增 `tests/prisma-transaction-guard-integration.test.ts`：在真实 PostgreSQL（PGlite）上确认真引擎的 `$transaction(callback)` 确实在 COMMIT 之后才结算（回调内销账无效、提交后有效）、SQL 报错回滚后不泄漏、数组事务返回值透传且可正常销账。
- **中低危：销售/采购列表正确处理 `503` / `400` 等非 2xx 响应**：`SalesOrderListView` 的 `fetchOrders` 与 `PurchasesView` 的 `loadOrders` 此前不判断 `res.ok`，直接把响应体当成功数据：`503`（检索索引已刷新，请重试）与 `400`（筛选条件过长）会被渲染成「暂无符合条件的单据」，`JSON` 解析失败（反向代理返回 HTML 502 页）还会抛成未处理异常。现在两者都先 `res.json().catch(() => null)`，非 2xx 时把 `data.error`（无则「加载失败，请重试」）写进列表顶部的 `role="alert"` 提示条并**保留当前列表**（不再静默 `setItems([])` / `setTotal(0)`），提示条带「重试」按钮；网络异常给「网络异常，加载失败，请重试」；空表文案在失败时改为「加载失败，请点上方的『重试』」，避免与错误提示互相矛盾。
- **低危：销售列表「商品备注 / 单据备注」按 `sensitive.customerAddress` 显隐**：与采购列表对齐——新增 `src/lib/list-remark-permission.ts`（`canFilterSensitiveRemark`，逐字对齐服务端 `hasPermission`：平台超管 false、账套 ADMIN 全权、STAFF 只看显式权限、拿不到用户 fail-closed），采购侧的 `canFilterPurchaseItemRemark` 改为复用同一判定；新增 `src/lib/sales-list-filters.ts`（`buildSalesOrderFilterParams(filters, canViewRemark)`）统一构造 `GET /api/sales` 参数，无权限时**丢弃** `itemRemark` / `remark`（不是只丢空白值——权限撤销后残留输入也不再发出去），列表加载、条件变化比较与 Excel 导出共用这一份构造。界面上「商品备注」「单据备注」输入框只在有权限时渲染（服务端仍按同一权限丢弃，前端隐藏只是体验层）。单测 `tests/sales-list-filters.test.ts`（6 项）覆盖参数下发/丢弃、权限判定与采购侧一致、两个输入框的渲染门控、以及两个列表的非 2xx 提示形态。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 869 项＝862 通过 + 7 跳过（跳过项：5 项需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（`✓ Compiled successfully`，standalone 版本号 `2.1.79`）。
- 真库对照（全新 PGlite / PostgreSQL 19 WASM 库，`db push` 后顺序跑四个集成测试，4/4 通过）：新增 `prisma-transaction-guard-integration`（账套代理的交互式/数组事务与防销账计数）连同既有的 `item-master-filters-integration`、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）全部通过，跑完复核 10 张业务表（销售单/明细、采购单/明细、商品/规格、客户、供应商、资金流水、库存流水）计数全为 0，无残留。回归有效性做了双向确认：把三个模块的共享状态临时改回模块级 `new Map()`（即还原本次要修的缺陷）时 `tests/multi-chunk-singleton.test.ts` 立即在「A chunk 的脏登记必须被 B chunk 看到」上失败，恢复后通过；把 `trackOrderIndexTransaction` 临时改回「回调一返回就释放计数」时 `tests/order-index-transaction.test.ts` 的 2 项（COMMIT 前销账、数组分支）同时失败，恢复后通过。
- 同步调整的既有单测（均为源码形态断言，随实现口径更新，语义不变）：`tests/document-creation-navigation.test.ts`（按「进货入库单保存失败」文案锚定保存分支的 `if (!res.ok)`，不再取文件里第一个）、`tests/list-selection.test.ts` 与 `tests/manual-query-submit.test.ts`（`buildSalesOrderFilterParams` 现在多带 `canViewRemark` 参数）、`tests/supplier-search-cache.test.ts`（供应商缓存表改为挂在 `globalThis` 单例上，仍由 `searchCacheRegistry.supplierCaches` 持有）、`tests/v2.1.58-mobile-version-policy.test.mjs`（服务端版本号 2.1.79）。
- 未做/边界：多 chunk 共享用「同进程内两个模块实例」模拟，未在真实 Next.js standalone 里用并发 HTTP 请求跨路由验证（成本高且需构造两个路由 chunk 同时读写同一账套的场景）；非 2xx 提示目前覆盖两个列表的加载函数，列表内的其它请求（批量开票/作废、导出记录等）仍沿用原有的 `if (!res.ok)` 分支；销售列表的备注条件在无权限时只是不下发，界面不给「无权限」说明（与采购列表一致）。
- **部署：`db` 数据目录改为 Docker 命名卷 `pg18_data`**：`docker-compose.yaml` 的 `db.volumes` 由 bind 挂载 `./data/pg18:/var/lib/postgresql` 改为 `pg18_data:/var/lib/postgresql`，文件末尾 `networks:` 下方新增顶格 `volumes:` 声明（`pg18_data:`）。原因：宿主机目录的属主与权限（UID 70、`chmod 700`）在 NAS/Docker 图形界面部署中经常无法满足，bind 挂载失败只能靠 SSH 手工 `chown`；命名卷由 Docker 创建、由 PostgreSQL 18 官方镜像按 UID 70 初始化，首次部署不再需要在项目目录建 `data/pg18`。备份链路不受影响（backup 容器做 pg_dump 逻辑加密备份，不读数据目录）。同步更新文档：`INSTALL.md` 前置条件、整库恢复（改为删除/导出命名卷）、纯 Docker 部署（`docker volume create jh-erp-pg18-data` 与 `-v jh-erp-pg18-data:/var/lib/postgresql`）、第八节新增「数据库改为命名卷」升级迁移步骤（旧 `./data/pg18` 不再被挂载，直接换 compose 会得到一个空库，旧数据仍在磁盘上）；`README.md` 与 `.env.example` 的目录/初始化说明同步；`AI-AGENT-HANDOFF.md` 的 PostgreSQL 18 条目改为描述命名卷。**已有部署升级需先停 db、建卷、把旧目录内容 `cp -a` 进卷并保持 UID/GID 70**，步骤见 INSTALL.md 第八节。版本号仍为 `2.1.79`，角色 schema 版本 `8` 不变，无代码与 `.env` 必填项变化。
- 验收（本机，命名卷改动）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 869 项＝862 通过 + 7 跳过，Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败。同步调整的既有单测（文档形态断言，语义随实现更新）：`tests/v2.0-upgrades.test.ts`（PG18 数据目录断言由 `./data/pg18:` 改为命名卷 `pg18_data:`，并新增顶格 `volumes:` 声明与「compose 中不得再出现 `./data/pg18:`」断言）、`tests/v2.1.33-registration-conflict.test.ts`（「全新安装文档写明 UID 70 属主」一项由断言 `sudo chown -R 70:70 data/pg18` 改为断言命名卷 + 镜像按 UID 70 初始化 + 文档不再要求对宿主机目录 `chown`/`chmod`）。**未用真实 Docker 校验**：本机无 docker CLI，`docker-compose.yaml` 只做了 YAML 解析校验（顶层键 `services`/`networks`/`volumes`；`db.volumes` 为 `pg18_data:/var/lib/postgresql` 与 `./database:/jh-erp-db:ro`）。

## v2.1.78（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.78`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。版本号按既有同步清单统一：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`（只写服务端版本，App 仍 `2.1.53`）与版本一致性单测（`unified-version` / `v2.1.58-mobile-version-policy`）。数据库角色 schema 仍为 `8`，无新增必需环境变量。
- **销售列表「税收编码」改为真正的 `taxCode` 筛选**：此前该输入框误绑在 `adv.skuCode` 上（界面写「税收编码」，实际按货号过滤）。真实 schema 里 `SalesOrderItem` **没有** `taxCode` 列（只有商品/规格：`Product.taxCode` 为 AES-256-GCM 密文、`ProductVariant.taxCode` 为明文，且销售明细与规格表之间只有 `variantId` 字符串、没有关联），因此新增 `src/lib/item-master-filters.ts`：用已解密商品索引把编码解析成**商品 ID 集合**（商品自身编码或其任一规格编码包含关键字即算，大小写不敏感子串），再按明细 `productId` 过滤——与「商品名称」筛选完全同一条路径。解析结果同时喂给进程内密文索引条件（`buildSalesOrderMatchCriteria` 的 `productIds`）与索引不可用时的逐行解密回填（`buildSalesEncryptedWhereFallback` 的 `productId IN (...)`），两条路径拿到同一个集合，结构上不可能分叉。语义是**商品级**的（同商品下另一个规格编码不同也会随商品命中；单据明细不保存编码快照，做不到更细）。`GET /api/sales` 新增 `?taxCode=`，长度上限 200（与 `MAX_FILTER_TERM_LENGTH` 同口径，超出返回 400「查询条件过长」），与 `productName` 同时给出时取交集，命中商品超过 5000 个时按最近更新截断并置响应 `searchTruncated`；零命中**不放宽条件**，`productId IN ()` 得到零行。列表界面第 1 行改为 6 列（商品名称 / 规格 / **货号** / 税收编码 / 条形码 / 客户）——保留原有的 `skuCode` 货号入口，只是把误标的输入框改绑 `adv.taxCode` 并加 `maxLength=200`；「清空」与草稿状态一并包含 `taxCode`。`/api/export/excel`（销售导出的 Excel 路径，它与列表共用同一份筛选参数）同步支持 `taxCode`，否则导出会把列表里已经筛掉的单据也导出来。
- **采购列表网页补齐「单据备注」**：`src/lib/purchase-list-filters.ts` 的 `PurchaseListAdvancedFilters` 增加 `remark`，与 `itemRemark` 一样受 `canFilterPurchaseItemRemark`（`sensitive.customerAddress`）门控——无权限时不渲染、也不下发 `?remark=`；「清空」把日期、关键字与五个条件（商品名称 / 规格 / 货号 / 行备注 / 单据备注）一起归零后立即重新加载；仍为提交式查询（输入不触发请求）。服务端 `GET /api/purchases?remark=` 行为不变（`buildPurchaseRemarkWhere` + `buildPurchaseOrderMatchCriteria` 同一门控）。
- **采购单 `?barcode=` 接线**：`PurchaseOrderItem` 既没有条码也没有税收编码列，条码在 `Product.barcode`（明文、唯一）与 `ProductVariant.barcode`（密文）。`GET /api/purchases?barcode=` 现经同一解析器（`resolveBarcodeProductIds`）把条码解析成商品 ID（商品自身条码或其任一规格条码命中即算），再按明细 `productId` 过滤，并同时接入进程内索引与逐行解密降级两条路径；长度上限 200（400「查询条件过长」），与 `productName` 同时给出时取交集。**零命中必须零张单据**：解析结果为空时路由不用索引（索引条件会丢掉空集合），交给回填的 `productId: { in: [] }`，绝不静默忽略条件。网页高级查询仍不渲染条码输入框（本次按要求只接通接口层）。
- **单账套索引容量上限由 150,000 单 / 400,000 明细放宽到 500,000 单 / 1,200,000 明细**：旧上限只看规模不看负载，15.5 万单的账套会从 20~70ms 直接跌回数秒级的整表逐行解密（同一份数据的两种量级）。按用户允许的 2~8G 内存，50 万单常驻索引约 300MB 堆，因此把 `ORDER_INDEX_MAX_ORDERS` / `ORDER_INDEX_MAX_ITEMS` 提高；超出新上限仍按原逻辑清空并退回精确路径（宁可慢一次也不返回错误结果），`tests/order-search-cache.test.ts` 的容量边界用例改为直接使用导出常量，并新增「15.5 万单 / 90 万明细不再降级、超过 500,000 单或 1,200,000 明细才降级且连全表都不读」的用例。
- **移除销售列表大命中集合里危险的防御性死分支**：`matchedOrderIds` 只可能由 `resolveSalesOrderMatch` 产生，而它同时交回索引快照，所以大命中集合一定有 store；旧代码却额外 `getSalesOrderIndexStore()` 重取一次，并在拿不到时用**未受 `matchedOrderIds` 约束的 `where`** 跑 `count`/`aggregate`（列表只有命中页、总数与汇总金额却是全量口径，金额会算错）。现改为只认本次请求的快照（`bigMatchStore`），快照缺失或已被清空（备份恢复后的 `invalidateOrderSearchCache`）直接返回 503「检索索引已刷新，请重试」；排序结果与命中集合条数不一致时同样报错重试，不再返回「页与总数/汇总对不上」的数据。CSV 导出的大命中集合分支同步改为使用同一份快照。
- 验收（本机）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 855 项＝849 通过 + 6 跳过（跳过项：4 项需真实库的集成测试、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过（standalone 版本号 `2.1.78`）。
- 真库对照（全新 PGlite / PostgreSQL 19 WASM 库，`db push` 后顺序跑三个集成测试，3/3 通过）：新增 `tests/item-master-filters-integration.test.ts`——30 张销售单 + 60 行明细 + 15 张采购单 + 15 行采购明细，真库复核「`Product.taxCode` 是密文、`WHERE tax_code LIKE '%TAX-A%'` 零命中」「`ProductVariant.taxCode`/`Product.barcode` 明文、`ProductVariant.barcode` 密文且无法 LIKE」；税收编码解析出的商品 ID 与造数预期逐项一致（商品级编码、规格编码、大小写、零命中）与「编码命中行与规格命中行不是同一行 → 不算命中」的同一行语义；税收编码 + 规格在索引路径与逐行解密回填路径上的命中集合完全相同，零命中两条路径都为零行；采购单据备注（大小写不敏感子串）索引与回填一致、无权限时两边都不生效；采购条码 + 规格同样逐项一致、条码零命中为零张单据。连同既有的 `order-search-integration`（8,000 单 + 16,000 明细）与 `encrypted-search-integration`（12,000 行）一共 3/3 通过，跑完经 socket 直接查库复核 10 张业务表（销售单/明细、采购单/明细、商品/规格、客户、供应商、资金流水、库存流水）计数全为 0，无残留。回归有效性做了双向确认：把税收编码解析的字段从 `taxCode` 临时改回 `skuCode`（即还原本次要修的错绑）时该集成测试立即失败，恢复后通过。
- 收尾补丁（发布前最后三处）：
- **大命中集合的快照失效标记与统一 503 校验**：`OrderIndexStore` 新增 `invalidated`（清空 / 加载失败 / 超上限 / LRU 淘汰时置位，一次成功的加载提交后解除）。此前路由只能靠「行数变少」发现快照被中途清空，而 `plainStatusOnly` 分支的命中集合本身由索引派生（清空后过滤结果退化成 0 条，与 0 条排序结果长度相同）、CSV 导出分支也没有条数比较，两边都会静默返回少行/空行的数据。现在 `sales/route.ts`（列表 + CSV 导出大命中分支）与 `purchases/route.ts`（大命中分支）统一为：`!bigMatchStore || bigMatchStore.invalidated || 排序结果条数 !== 命中条数` 一律 `503`（`{ error: '检索索引已刷新，请重试' }`）。采购侧删掉 `?? await getPurchaseOrderIndexStore(...)` 的重取（那是另一份快照，与命中集合不同源）以及「没有 store 时直接返回未排序 ids」的兜底（分页顺序会与数据库语义不一致，且总数/金额与页对不上）。LRU 淘汰保留行是为了在途请求读完不崩，但分区此后不再被刷新与写后同步维护，因此同样标失效、由路由选择重试。`purchases/route.ts` 里条码解析的 `v2.1.77` 标记笔误改为 `v2.1.78`。
- **`Dockerfile.test` 补齐 `curl` 与 `unzip`**：官方单测镜像原先只有 `bash libc6-compat openssl python3`，在镜像内原样跑 `npm run test:unit` 时 GeoLite 下载与 `release-package-permissions` 的 Linux 解压权限用例只能跳过。现改为 `bash libc6-compat curl openssl python3 unzip`；`tests/v2.1.65-report-fixes.test.mjs` 与 `tests/e2e-test-assets.test.mjs` 的镜像断言由「固定整行字符串」改为按包名逐项检查（新增包不再让旧断言误报）。
- **销售 Excel 导出的「税收分类编码」列改为规格优先、商品回退**：销售明细表没有 `taxCode` 列，编码只在商品主数据（`ProductVariant.taxCode` 明文 / `Product.taxCode` 密文），而明细里只有 `variantId`。导出原先只读 `it.product?.taxCode`，按规格维护编码的账套整列空白。新增 `src/lib/line-tax-code.ts`（`resolveLineTaxCode`）：有规格且规格填了编码就用规格的，无规格或规格未填时回退商品编码；导出查询补上 `variants: { select: { id, taxCode } }`。新增 `tests/line-tax-code.test.ts`（五类分支）与 `tests/excel-export-route.test.ts` 的列取数断言；`tests/item-master-filters-integration.test.ts` 新增第 4.5 步真库断言（导出行直接复用路由的读取口径，三行分别是「规格编码」「规格没编码→商品编码」「单规格→商品编码」）。界面侧的商品详情/打印模板仍只读商品级编码，未在本次范围内。
- 验收（本机，收尾补丁后）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告；`npm run test:unit` 通过——TypeScript 855 项＝849 通过 + 6 跳过，Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过。全新 PGlite（PostgreSQL 19 WASM，`db push` 后）顺序跑 `item-master-filters-integration`（含新增第 4.5 步）、`order-search-integration`（8,000 单 + 16,000 明细）、`encrypted-search-integration`（12,000 行）3/3 通过，跑完直接开库复核 10 张业务表（销售单/明细、采购单/明细、商品/规格、客户、供应商、资金流水、库存流水）计数全为 0，无残留。回归有效性双向确认：把 `resolveLineTaxCode` 临时改回「只读商品编码」时，`tests/line-tax-code.test.ts` 与真库第 4.5 步同时失败，恢复后通过；把 `release()` 里的 `invalidated` 置位临时删掉时，两项 `invalidated` 用例（清空/失败置位与解除、备份恢复后在途快照失效）失败，恢复后通过。
- 未做/边界：`searchTruncated`（商品名称或税收编码命中超过 5000 个商品时的截断提示）仍只是响应字段，列表页没有展示入口——与商品名称筛选的既有行为一致，未在本版新增界面提示；采购条码筛选只在接口层，网页高级查询没有条码输入框。三处 503 只做了单测与源码形态断言，本机没有再跑一次「真实 10 万单 + 并发清空索引」的 HTTP 压测；商品详情、打印模板与销售单详情页的税收编码展示仍只读商品级编码，未在本版改为规格优先。

## v2.1.77（2026-12-15）
- 服务端与 Windows 客户端升至 `2.1.77`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。
- 单据检索索引的 LRU 分区上限由 `2` 调大到 `16`（`ORDER_INDEX_MAX_SCHEMAS`）：约 8 个活跃账套可同时常驻销售与进货两套索引。此前只保留 2 个分区，第 3 个账套一被访问就把别的账套挤掉，多账套轮换使用时反复冷启动重建（此前的实测：10 万单冷启动约 11 秒）。单账套上限不变（150,000 单 / 400,000 明细），超出按 LRU 淘汰最久未用的分区并在下次查询时重建；被淘汰分区在途请求仍持有完整快照，不会拿到变少的结果。`tests/order-search-cache.test.ts` 的 LRU 用例改为直接导入该常量：依次访问「上限 + 3」个分区后断言常驻分区数恰为上限、驻留行数有界、最久未用的 3 个被淘汰、被淘汰账套再次访问会重新注册、在途快照不被中途清空。
- 采购列表网页界面补齐明细筛选（此前只有「进货单号/供应商/商品」综合关键字与日期）：高级查询里新增 **商品名称、规格、货号、行备注** 四个输入，参数由新增的 `src/lib/purchase-list-filters.ts`（`buildPurchaseListParams`）统一构造后下发给 `GET /api/purchases?productName=&spec=&skuCode=&itemRemark=`，与销售列表同构；仍为提交式查询（点放大镜或面板里的「查询」才请求，输入不触发请求），「清空」把日期、关键字与四个明细条件一起归零并立即重新加载。采购列表没有列表级导出（只有单据 PDF / 分享），不涉及导出条件。
- **行备注按 `sensitive.customerAddress` 门控**：无权限时界面不渲染行备注输入框，`buildPurchaseListParams` 也不下发 `itemRemark`（权限被撤销后残留的输入状态同样不会发出去），服务端 `canViewRemark` 判定不变——三处一致，不会出现「输入了却没过滤」的死筛选。判定与 `hasPermission` 完全一致：ADMIN 全权、STAFF 看显式权限、平台超管不是账套用户。
- **不加条码筛选**：`PurchaseOrderItem` 没有条码列，加上只会得到永远零命中的假结果；路由与界面都刻意不提供 `barcode`（真库复核：带 `barcode=6901` 的结果与不带条件完全相同）。
- 版本号统一到 `2.1.77`：`package.json`、`package-lock.json`、`desktop/package.json`、`desktop/package-lock.json`、`INSTALL.md`、`AI-AGENT-HANDOFF.md`、`mobile/README-移动端.md`（只写服务端版本，App 仍 `2.1.53`）与版本一致性单测。代码内此前标注为 v2.1.78 / v2.1.79 的补丁标记统一归并为本版 `v2.1.77`（这些功能此前未发版，随本版发布）。
- 验收（本机，PGlite / PostgreSQL 19 WASM 真实库 + Next.js 生产 standalone）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告（`SettingsView` 的 `window.location.assign`）；`npm run test:unit` 通过——TypeScript 834 项＝829 通过 + 5 跳过，Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；`npm run build` 生产构建通过。全新 PGlite 库（`db push` 后）跑 `tests/order-search-integration.test.ts` 与 `tests/encrypted-search-integration.test.ts` 2/2 通过，单据/明细清理后残留 0，随后删除该临时库。
- 实测（同一套 PGlite + 生产构建；库内 100,001 张进货单 / 100,004 行明细 + 本轮 3 张验收单，接口耗时含 HTTP 与响应序列化）：界面生成的查询串（`productName`+`spec`+`itemRemark`，首查含索引冷启动）6.86s → 命中 1 单、应付 ¥20；`productName=验收煎锅A` 0.47s → 2 单；`spec=32cm` 0.071s → 1 单；`skuCode=SUP-28` 0.058s → 1 单；`itemRemark=批次二` 0.057s → 1 单；`itemRemark=批次`（前缀）0.054s → 3 单；无筛选基线 0.086s → 100,004 单。权限复核：管理员带 `itemRemark` 命中 1 单；「仓管」角色（有 `purchases.view`、无 `sensitive.customerAddress`）带 `itemRemark` 返回 100,004 单（条件被服务端丢弃，与界面隐藏一致），同一账号 `spec=32cm` 正常过滤到 1 单，响应行内不含备注字段。验证用的验收单据、商品、供应商、员工与临时库均已删除（进货单 / 明细 / 商品回到 100,001 / 100,004 / 14,004，`v2177*` 用户 0）。
- 数据库角色 schema 仍为 `8`，无新增必需环境变量。

## v2.1.76（2026-12-14）
- 服务端与 Windows 客户端升至 `2.1.76`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。
- 修复设置页修改主账号标识、登录邮箱或店名后全局账套注册表（`public.tenants`）与账套设置不一致：改为先在公共库事务中获取与开通账套同一把 advisory 锁并排除本账套查重，再写注册表，最后写账套设置；标识/邮箱冲突返回 409 且账套内不落任何修改，格式非法返回 400，账套事务失败时按写入前的值补偿回滚注册表，移除原先静默吞错的更新。
- 修复盘点单按前端提交顺序加锁导致的并发死锁：明细商品先去重排序、一次性取得商品行锁，再按同一顺序取得规格行锁，与销售/采购的加锁顺序一致。
- 采购单搜索不再全表读取并逐行解密：新增供应商搜索索引，`q` 改为供应商/商品明文外键过滤，单号走 `pg_trgm` GIN 索引；列表占位文案改为「进货单号 / 供应商 / 商品」，备注改为 `?remark=` 高级参数并保留 `sensitive.customerAddress` 权限门控；响应新增 `searchTruncated`。销售/采购明细产品索引改为 `(productId, orderId)`，`pg_trgm` 索引在启动与开通账套时对 public 及各账套幂等创建，扩展不可用或单条失败只告警不阻断。
- 验收：TypeScript 批 761 项——758 通过 + 3 跳过（0 失败）；Node 批 169 项——168 通过 + 1 失败（环境缺 `/usr/bin/unzip`，改动前既有，后续该用例改为缺 `unzip` 时跳过）；`npm run typecheck`、`npm run lint`（0 错误、2 条既有警告）与生产构建通过；另以 PGlite（PostgreSQL 19）真实数据库 + 生产 standalone 服务实测设置跨库同步成功/409/400、盘点逆序提交成功、采购搜索五类查询与 10 万单基准（单号索引命中 1.3ms，接口最慢 0.3s 级）。
- 同日补丁：列表接口的「商品命中」先用 `(product_id, order_id)` 索引解析成本次请求唯一的单据 ID（`GROUP BY order_id LIMIT 5001`），`count`/`aggregate`/`findMany` 共用 `id IN (...)`，明细表由 3 次相关子查询降为 1 次；命中单据超过 5000 时回退 `items.some` 以保持总数精确（采购 `q` 与销售 `q`/`productName` 同一处理）。同步对齐 v2.1.72/2.1.73/2.1.75 E2E 的过期断言：目标版本改读 `package.json`、商品库存 PATCH 按 `Decimal(12,2)` 精度契约、客户 Excel 无权限时整列不输出、采购备注改用 `?remark=` 并新增「`q=` 不解密备注」断言；`tests/release-package-permissions.test.mjs` 固定 `umask 022` 且主机无 `unzip` 时跳过。
- 验收（补丁，ARM64 + 真实 PostgreSQL 17.12 + 10 万单据/明细）：`/api/purchases?q=<商品名>` 命中 1 单 253ms→27ms、3000 单 255ms→64ms，命中 2 万单（回退路径）267ms→282ms 但总数保持精确，单号/供应商/无匹配 15~24ms 持平，列表无 `q` 65~72ms；E2E `e2e-full` 111/111、v2.1.65 44/44、v2.1.72 56/56、v2.1.73 86/86、v2.1.75 125/125；`release-package-permissions` 在 `umask 0002` 下通过（旧断言得到 0775 判失败）；本地 TypeScript 761（758 通过/3 跳过）、Node 176（175 通过/1 跳过，本机缺 `unzip`）、typecheck 与 lint 0 错误。
- 同日补丁二（并发回滚竞态 + 十万级密文宽搜）：`revertTenantRegistryIdentity` 改为 compare-and-set 补偿——在同一事务内 `SELECT ... FOR UPDATE` 加锁读取 `public.tenants` 当前身份，只回滚「当前值仍等于本次失败请求写入值」的字段；请求 A 写注册表后账套事务失败、期间请求 B 已改名成功并提交时，A 的过期补偿对 B 写过的字段是 no-op，绝不覆盖新身份。店名以密文存储，比较前先解密；主账号标识/邮箱按写入时的小写归一比较。
- 加密字段 `contains` 宽搜（销售单备注、明细行备注等）改为分批游标扫描 + 最小列投影：按 `id` 游标推进（调用方有排序时用同一排序的游标，否则主键 keyset），每批只读 `collectWhereSelect` 生成的列（不含关联列时 10000 行/批，含明细等关联列时 3000 行/批），解密匹配后只保留命中 `id`，当前页再按 `id` 分块回查完整记录（分块同时消除 `id IN (...)` 的 PostgreSQL 参数上限）；`findMany`/`count`/`aggregate` 在同一请求内共用一次命中集合（命中缓存挂在请求上下文，任何写操作立即清空），`aggregate` 改为在命中 id 上分块执行 SQL 汇总（`_sum` 仍按两位小数收口，`_min`/`_max`/`_count` 逐块归并）。`distinct`/`cursor` 等无法用命中 id 等价重建的少数情形保留原单次扫描路径。
- 请求级异步上下文（账套、交互式事务客户端、内部分批扫描标记、命中集合缓存）统一挂到 `globalThis`：Next.js 会为不同路由打包出多个模块实例，而 Prisma 客户端经 globalThis 共享，此前扩展可能读到另一个实例下的空上下文（命中缓存与事务客户端因此失效），现在全进程共用一份。
- 实测（ARM64 + 真实 PostgreSQL 18.7 + 10 万销售单/10 万明细，备注与行备注均为真实 AES-256-GCM 密文，默认连接预算即租户池 max=1）：`/api/sales?remark=<全命中>` 5294ms→2340ms、堆峰值 252→34 MiB；部分命中（1000 单）5547ms→1901ms、241→27 MiB；无命中 5586ms→1870ms、229→21 MiB；`remark+startDate`（73,383 单）4851ms→1978ms、260→41 MiB；`?itemRemark=<全命中>` 7933ms→3856ms、551→100 MiB；行备注部分命中 7908ms→3436ms、534→83 MiB；行备注无命中 7954ms→3405ms、540→82 MiB；无密文条件的列表基线 87ms→84ms 不变。14 个对照请求（分页第 1/2/3 页、升序、按单号排序、备注±日期/状态、行备注、单号 `q`、纯列表）在新旧构建上的 `total`、汇总金额与整页 id/单号顺序逐项一致（0 差异）。
- 验收（补丁二）：`npm run typecheck`、`npm run lint`（0 错误、2 条既有警告）、`npm run test:unit` 通过——TypeScript 778 项：774 通过 + 4 跳过；Node 176 项：175 通过 + 1 跳过；新增 `tests/encrypted-search-batching.test.ts`（分批推进、排序保留、命中集合共享、汇总归并、批大小选择、请求上下文共用）与 `tests/encrypted-search-integration.test.ts`（PGlite/PostgreSQL 19 真实库 1.2 万行：总数、分页顺序、汇总、无/部分/全命中与参照实现一致）。v2.1.73/v2.1.74 的源码形态断言按新实现（分块回查、分批扫描模块）对齐，行为断言不变。数据库 schema 与环境变量不变；验证用的容器与临时目录已删除。
- 同日补丁三（命中缓存排序键 + 集成测试清理 + 真实行锁复核）：请求级命中缓存改为两层键——`(model, where)` 决定命中 id 集合，规范化 `orderBy` 决定有序分桶；`findMany`/`findFirst` 只复用完全相同排序的扫描，`count`/`aggregate` 仍复用同一 `(model, where)` 下任意一次已注册的扫描（含 `findMany` 刚扫出的），无序读取先到时继续先让出几个事件循环轮次。修掉同一请求内相同 `where`、不同 `orderBy` 先后查询时第二次直接拿到前一排序 `ids` 的回归（表现为列表排序/分页错位）。
- `tests/encrypted-search-batching.test.ts` 新增 4 项回归（不同 `orderBy` 各自扫描且互不串用、相同排序重复查询复用、`count` 复用 `findMany` 命中集合、有序 `findMany` 不复用先到的无序扫描、并发 `count` 等待 `findMany`），并断言 `prisma.ts` 的键拼装形态；`tests/encrypted-search-integration.test.ts` 新增同请求 `asc`/`desc` 真库回归（`stockQty` 每行唯一，两套排序结果相反），并修复清理逻辑：按 5000 分块删完全部 12,000 行后分块复核剩余为 0（旧实现只删前 5000 行、残留 7000 行）。回归有效性已双向确认：把缓存键临时改回忽略 `orderBy` 的旧写法时该集成断言失败，恢复后通过（PGlite / PostgreSQL 19）。
- 真实 PostgreSQL 18.7（隔离环境中的临时容器，验证后删除）双连接复核 `revertTenantRegistryIdentity`：无竞争者时补偿按写入前的值生效；请求 A 写注册表后失败、请求 B 在中间改名提交时，A 的补偿为 no-op，注册表与账套侧都保持 B 的身份；`pg_stat_activity` 实测补偿后端阻塞在 `SELECT ... FROM public.tenants WHERE schema_name = $1 FOR UPDATE`（`wait_event=transactionid`），锁释放后按写入前的值生效；与补偿并发的写入者最终生效。脚本与原始输出见验证工作区（未随仓库发布）：`vpstest/for-update-race.sh`、`vpstest/verify-registry-race.mts`、`vpstest/results/for-update-race.log`。
- 验证工作区的 `vpstest/BENCH-README.md` 整理十万单基准的可复核索引：口径 A（单接口 HTTP 端到端）与口径 B（进程内 `findMany`+`count`+`aggregate` 单请求组合）分别定义并注明不可混算；`bench-run.mjs` 现在把每轮 `PER_ROUND`（含 `heapDeltaBytes`）与 `RESULT_JSON` 里的 `rounds[]` 一并落日志；新增 `vpstest/bench-inprocess.mts` 记录口径 B 的逐轮原始毫秒；`vpstest/results/compare-summary.md` 汇总 14 个请求的新旧响应 14/14 一致，原始 `compare-old.json` / `compare-new.json` 一并留档。
- 验收（补丁三）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告；TypeScript 781 项——777 通过 + 4 跳过；Node 176 项——175 通过 + 1 跳过（本机缺 `/usr/bin/unzip`）；默认批次跳过的加密字段宽搜集成测试另以 PGlite（PostgreSQL 19）12,000 行单独跑通 1/1。数据库 schema 与环境变量不变；验证用的容器、SSH 隧道与临时数据已删除。
- 同日补丁四（`findFirst` 的 `skip` 边界）：密文条件检索的 `findFirst` 分页曾直接取命中集合首条（`match.ids.slice(0, 1)`，回退路径同），`args.skip` 被丢弃，`findFirst({ where, orderBy, skip: 2 })` 总是返回第 1 条命中。新增 `sliceMatchPage`（`src/lib/encrypted-search.ts`）统一 `findMany` / `findFirst` 的命中页窗口：正数 `take`、省略 `take`、负数 `take` 按 Prisma 语义从末尾取，`skip` 越界为空页；分批路径与单次扫描回退路径都改为按 `skip` 定位，`findFirst` 取该窗口的首条，`skip >= 命中数` 返回 `null`。另按 Prisma 引擎规则校验 `findFirst` 的分页参数（`take` 只能是 `1` / `-1`、`skip` 不能为负，非法值报与引擎相同的 Input error），避免同一调用在有无加密条件时行为分叉；`findMany` 负数 `take` + `cursor` 改为去掉游标扫描完整命中集合后按游标 id 定位窗口（窗口右端含游标行，与无加密条件结果一致）。
- 回归测试：`tests/encrypted-search-batching.test.ts` 新增 4 项（`findFirst` 跳过 `skip` 条/越界 `null`、`findMany` 正负 `take` 窗口、`findFirst` 参数校验、扩展两条路径都经 `sliceMatchPage` 的形态断言）；`tests/encrypted-search-integration.test.ts` 新增第 7 步真库回归（12,000 行：`skip` 0/1/2/25 与无加密条件结果及参照排序逐项对照、`skip` 等于/超出命中数返回 `null`、`take: -1` / `-1 + skip` / `cursor + skip`、非法 `take` 在两条路径都报错）。回归有效性已双向确认：`prisma.ts` 改回旧切片时集成测试失败（期望第 2 条、实际第 1 条）、形态断言同时失败；修复后 PGlite（PostgreSQL 19）1/1 通过。另在真库上逐项对照 13 种 `findMany` / `findFirst` 分页组合（正负 `take`、`skip`、`cursor`），加密路径与无加密路径结果完全一致。
- 验收（补丁四）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告；TypeScript 785 项——781 通过 + 4 跳过；Node 176 项——175 通过 + 1 跳过（本机缺 `/usr/bin/unzip`）；默认批次跳过的加密字段宽搜集成测试另以 PGlite（PostgreSQL 19）12,000 行单独跑通 1/1，清理后残留 0。数据库 schema 与环境变量不变。
- 数据库角色 schema 仍为 `8`，无新增必需环境变量；隔离 ARM64 真实 PostgreSQL 17 上的 E2E 与 10 万单基准见上一条补丁验收，验证用的容器、数据与临时目录已删除。
- 同日补丁五（单据/明细解密检索索引，代码内标记 v2.1.78）：销售单/进货单列表的密文筛选项（`remark`、`itemRemark`、`trackingNo`、`items.spec`、`items.skuCode`、`items.barcode`）不再把整表读进内存逐行解密。新增 `src/lib/order-search-cache.ts`：按账套 schema 维护「已解密的轻量检索字段 + 排序键」进程内索引（首次分批加载 500 单/批，之后每次查询前一条 `max(updated_at) + count(*)` 指纹 SQL 做增量同步），密文条件在内存中解析成**精确、不截断**的单据 ID 集合；命中集合 ≤ 10,000 单时交给 SQL `id IN (...)` 沿用数据库的总数/分页/排序语义，更大时在索引上排序分页并用一次参数化 `SUM ... WHERE id = ANY($1::text[])` 汇总（求和仍由 PostgreSQL 计算），明文的日期/状态/客户/业务员等条件保持原有 SQL 语义不变。新增 `src/lib/order-index-dirty.ts` 与 `prisma.ts` 写后钩子：单据/明细写入后按主键登记受影响单据（明细按 `order_id`，无法确定时登记全量重载），下一次查询前定点重读，避免返回修改前/已删除的命中。
- 安全边界（与单测一并交付）：① 索引严格按校验过的 `schema` 名分区，非法账套名 `requireValidTenantSchema` 直接拒绝，LRU 淘汰只释放自己的分区；② 备注/行备注条件只能由 `buildSalesOrderMatchCriteria` / `buildPurchaseOrderMatchCriteria` 在具备 `sensitive.customerAddress` 时构造，无权限时条件被彻底丢弃（不形成「搜得到/搜不到」的盲注侧信道）；③ 索引只返回命中 `orderId` 与汇总金额，业务字段仍走原有权限裁剪投影，模块内不打印任何日志、不把查询条件编译成正则，单条件长度上限 200（超出返回 400）；④ 指纹与汇总 SQL 全部参数化（表名为常量字面量）；⑤ 单账套 150,000 单 / 400,000 明细上限、2 个账套 LRU、加载失败 30 秒冷却，任一情况下都退回原有精确路径而不是返回错误结果。
- 索引指纹所需 `sales_orders(updated_at)` / `purchase_orders(updated_at)` 索引：`prisma/order-search-indexes.mjs` 新增 `ensureOrderUpdatedAtIndexes`（幂等、失败只告警），由 `prisma/sync-tenant-columns.mjs`（启动与既有账套）与 `scripts/schema-provisioner.mjs`（新开账套）调用；`schema.prisma` 同步加 `@@index([updatedAt])`，新库由 `db push` 直接建好。
- 实测（PGlite / PostgreSQL 17.5-WASM 真实数据库，10 万销售单 + 10 万明细 + 10 万进货单 + 10 万进货明细，备注/行备注/规格/货号/条码/快递单号均为真实 AES-256-GCM 密文；口径 B：进程内 `findMany`(含明细/商品/客户/账户) + `count` + `aggregate` 单请求组合，不含 HTTP 与序列化）：`remark=` 命中 49,800 单 1,643ms→298ms、命中 1,000 单 1,449ms→88ms、无命中 1,408ms→61ms、命中 99,800 单 1,837ms→441ms；`itemRemark=` 命中 24,800 单 3,103ms→202ms、命中 100 单 3,088ms→61ms；`spec=` 命中 7,677 单 3,727ms→157ms；`skuCode=` 命中 1 单 3,585ms→76ms；`trackingNo=` 无命中 806ms→51ms；进货单 `remark=` 命中 50,000 单 1,689ms→226ms、命中 1 单 1,467ms→45ms。每个场景计时前均断言「命中数 / 首页 20 条 id 顺序 / 四项汇总金额」与旧路径逐项相同。索引冷启动 11.0–11.8s（销售单）/ 9.0–10.0s（进货单），两套索引常驻堆约 112 MB，释放后可回落（145→33 MB）；热请求指纹同步 55–64ms（WASM 环境，原生 PG 更快）。PGlite 的扫描与参数解析明显慢于原生服务端，本组数字用于新旧路径相对比较，绝对值偏悲观。
- 验收（补丁五）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告；`npm run test:unit` 通过——TypeScript 819 项：814 通过 + 5 跳过；Node 177 项：176 通过 + 1 跳过（本机缺 `/usr/bin/unzip`）；新增 `tests/order-search-cache.test.ts`（31 项：条件构造与 RBAC 丢弃、超长条件拒绝、解密失败值永不命中、同一行明细 AND、2 万单精确不截断、9 个排序字段与 NULL/枚举顺序、single-flight、增量与删除全量重载、写后定点重读与删除移除、超上限降级、失败冷却、登记表隔离/上限/销账、非法账套名拒绝、列表路由分支守卫、不编译正则/不打印日志）与 `tests/order-search-integration.test.ts`（PGlite/PostgreSQL 17.5 真实库：8,000 单 + 16,000 明细，11 组密文条件与旧逐行解密路径逐项一致、明文条件组合、汇总与 `aggregate` 一致、9 个排序字段 × asc/desc 与真实 `ORDER BY` 一致、新建/改单/改明细/删除立即可见、进货单同构验证，清理后残留 0）。基准脚本 `scripts/bench/order-index-bench.mts`、`scripts/bench/provision-indexes.mts` 随仓库提交，原始结果另存验证工作区（未随仓库发布）。
- 同日补丁六（P1/P2 一致性与并发边界、采购明细检索、提权令牌时机；代码内标记 v2.1.79）：
- **P1 销售列表索引不可用时静默丢条件**：旧代码把密文条件回填套在「索引未覆盖明细条件」里，`resolveSalesOrderMatch` 返回 `null` 时若请求带 `spec`/`skuCode`/`barcode`/`itemRemark`，这些条件被整块跳过，列表、总数、汇总与 CSV 导出都会多返回数据。现改为只在 `matchedOrderIds === null` 时无条件完整回填（新增 `src/lib/sales-encrypted-where.ts` 作为唯一回填点，备注/行备注仍由 `canViewRemark` 门控），回填后明细条件继续走 `items.some` 逐行解密路径；商品名称没匹配到商品时不再进入索引，交给旧路径的 `productId IN ()` 得到与旧路径一致的零行（此前会退化成「不带该条件」）。
- **P1 多账套 LRU 淘汰不释放 store**：淘汰只删了注册表项、`salesStores`/`purchaseStores` 里的 store 与已解密行永久驻留（每换一个账套再叠一份），`ORDER_INDEX_MAX_SCHEMAS=2` 形同虚设，而且被淘汰账套再次访问时不会重新登记。现淘汰同时删除 store Map 引用（在途请求仍持有自己的 store 对象，结果不会被中途清空），并补测试断言「访问 5 个账套后常驻分区恰为 2、驻留行数有界、在途请求仍拿到完整快照」。
- **P1 增量刷新重置 30 分钟全量校正计时**：`loadedAt` 在每次刷新（含增量）末尾都会被写成当前时间，`now - loadedAt > 30min` 永远为假，后台全量校正从未触发。现拆成 `lastFullReloadAt`（只有全量加载/后台校正**成功**才前进）与增量时间，并用注入时钟覆盖「每 10 分钟查一次、跨过 30 分钟必须校正」。
- **P2 索引一致性与并发边界**：备份恢复完成后调用 `invalidateOrderSearchCache(schema)`（整表覆盖后内存索引必然过期）；`order-index-dirty` 的 8 账套槽位淘汰时把未销账登记转为「必须全量重载」标记而不是静默丢弃；事务执行期间（`beginOrderIndexTransaction`/`end`，包住交互式与数组两种 `$transaction`）不允许并发查询销账，避免「读不到未提交数据却把登记清掉、提交后这次写入永远进不了索引」；后台全量校正加入状态版本号校验，加载期间若有更新的全量/增量提交或释放则丢弃过期快照，不覆盖新状态；增量合并后复核 150,000 单 / 400,000 明细上限（越限立即清空降级），防止并发新增把常驻行数带过上限。
- **备注 NULL 与空串排序对齐 PostgreSQL**：索引原来把 `remark=''` 与 `remark IS NULL` 都当 NULL，空串会被排到 NULLS LAST 之后；现条目区分 `remarkNull`（解密失败按 NULL 处理），ASC 为「空串 → 文本 → NULL」、DESC 相反，与 `ORDER BY` 默认语义一致，并在真库上用 `VALUES ('b'),(''),(NULL)` 对照 `ORDER BY v ASC` 复核。
- **采购列表接入明细检索**：`GET /api/purchases` 新增 `spec`/`skuCode`/`itemRemark`/`productName` 参数，与 `remark` 一起交给进程内索引按「同一行明细」求交集；索引不可用时由新增的 `buildPurchaseItemWhere` 完整回填 `items.some`（含商品 ID 空 IN）走原逐行解密路径。采购明细表没有条码列，因此 `buildPurchaseOrderMatchCriteria` 不再接受 `barcode`（否则索引里永远是空串、只会得到永远零命中的假结果）。索引里空 `productIds` 也改为零命中，与旧路径一致。
- **F3 提权令牌时机**：超管登录（`/api/auth/login` 的 `superadmin` 分支）与首次初始化（`/api/superadmin/setup`）只签发普通会话令牌，不再同时下发 `erp_elevated` 与移动端提权令牌，并清除可能残留的旧提权 Cookie；提权只能由 `/api/auth/reauth` 在验证密码（+ TOTP）后按 60 秒/15 分钟 TTL 下发。超管台的危险操作原本就走每请求 `verifySuperAdminReauth`（密码 + TOTP），前端没有任何依赖「登录即提权」的地方；`tests/v2.1.13-login-remember-and-session.test.ts` 的断言改为「登录/初始化不得出现提权签发」，并断言重认证仍是唯一签发点。
- **SMTP 单测去除真实 DNS 依赖**：`sendSmtpNotification` 增加可注入的 DNS resolver 参数（生产默认仍是真实 `lookup`，解析结果整体校验后再钉住连接目标的 SSRF 防护不变），`tests/v2.1.35-smtp-usability.test.ts` 改为注入固定公网地址，离线/沙箱 DNS 下也能稳定通过。
- `npm audit --omit=dev`：335 个生产依赖 **0 漏洞**（info/low/moderate/high/critical 均为 0），未升级任何依赖。
- 验收（补丁六）：`npm run typecheck` 0 错误；`npm run lint` 0 错误 + 2 条既有警告；TypeScript 827 项＝822 通过 + 5 跳过（跳过项：需真实库的 3 项集成、GeoLite2 mmdb、`JH_TEST_DATABASE_URL` 双连接池），Node 179 项＝178 通过 + 1 跳过（本机缺 `/usr/bin/unzip`），0 失败；上述 3 项真实库集成测试另以 PGlite（PostgreSQL 19，全新库 `db push` 后）跑通 3/3——含交互式事务取数、加密宽搜对照 12,000 行、单据索引 8,000 单 + 16,000 明细 + 2,000 进货单与旧逐行解密路径逐项对照，清理后残留 0。新增回归：销售回填 6 类条件组合与权限门控、LRU 边界、30 分钟校正、增量越限降级、后台快照过期丢弃、登记表溢出转全量、事务期间不销账、备注 NULL/空串排序、采购明细检索与真库对照。数据库 schema 与环境变量不变。

## v2.1.75（2026-12-13）
- 服务端与 Windows 客户端升至 `2.1.75`；本版没有移动端功能变化，Android/iOS App 保持 `2.1.53` Build 2（Android 默认 versionCode `2015302`、iOS Build 2），最低兼容 App `2.1.38`。GitHub 远端未发现 `2.1.55` 移动构建标签、Release 或对应 Actions 运行。
- 收付款单列表/Excel、资金流水、未结收付款、采购、销售单及行备注的搜索按 `sensitive.customerAddress` 权限门控；销售 CSV/XLSX 与商品 XLSX 的备注值无该权限时隐藏。
- Web 商品、收付款、对账汇总/明细、销售及导出记录入口按对应模块导出权限显隐；既有导出记录 API 的模块权限、文件权限及所有权过滤保持不变。
- 验收：TypeScript 741 通过、0 失败、3 跳过；Node 154/154；类型检查与本地生产构建通过；lint 0 错误、2 条既有警告；ARM64 隔离真实 API E2E 123/123 通过。
- 数据库角色 schema 仍为 `8`，无新增必需环境变量；专项核验与运行态覆盖边界见 `测试报告-v2.1.75.md`。

## v2.1.74（2026-12-13）
- 服务端与 Windows 客户端升至 `2.1.74`；本版没有移动端功能变化，Android/iOS App 继续为 `2.1.55`（Android Build 1、iOS Build 2），最低兼容 App `2.1.38`。
- 修复加密字段混合筛选中的非加密标量条件丢失，补齐 `every`/`none`/`isNot` 匹配；交互事务中的回退扫描和完整记录回查使用同一事务客户端。
- 对 dashboard 库存预警及采购/销售多规格改单 raw SQL 结果解密；销售 CSV 备注按敏感权限导出并对危险公式前缀做文本处理，Excel 毛利/备注列按相应字段权限控制。
- 收付款与客户/供应商对账 Excel 导出写入 `DATA_EXPORT` 审计；客户页导出/欠款校准入口按权限显示；桌面解锁统一按当前会话用户 ID 验密，并规范化锁定用户名。
- 数据库角色 schema 仍为 `8`，无新增必需环境变量；逐项证据、测试结果与覆盖边界见 `测试报告-v2.1.74.md`。

## v2.1.73（2026-12-13）
- 服务端与 Windows 客户端升至 `2.1.73`；移动端因客户欠款筛选权限联动修复，iOS/Android App 升至 `2.1.55`（iOS Build 2、Android Build 1，Android 默认 versionCode `2015501`）；最低兼容 App 保持 `2.1.38`。
- 供应商列表不向无 `sensitive.supplierDebt` 权限员工暴露应付总额/欠款排序；联系人搜索按电话权限门控。角色权限修改、超管重置密码/2FA/启停用户均原子递增 `sessionVersion` 并撤销活跃设备会话；绑定用户的自定义角色删除返回 409，要求先迁移成员。
- Web/移动客户欠款筛选仅对有权限员工显示和提交；对账汇总及客户 Excel 的手机号匹配受 `sensitive.customerPhone` 控制。IP 库下载逐跳验证 GitHub 白名单重定向，异常上传文件名解码不再中断；租户用户改密在已启用 TOTP 时要求有效动态口令，并纳入敏感凭证失败锁定。
- 审计附件 #3 所称加密字段检索普遍失效未获源码支持：Prisma 扩展已有解密匹配与完整记录回查，本版不作无证据改动。数据库角色 schema 仍为 `8`，无新增环境变量要求；详见 `测试报告-v2.1.73.md`。

## v2.1.72（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.72`；移动端因客户/供应商敏感欠款金额权限联动改动，iOS/Android App 独立升至 `2.1.54` Build 1（Android 默认 versionCode `2015401`），最低兼容 App 保持 `2.1.38`。
- 客户 Excel 导入在重复/PENDING 行分支前统一校验非零期初欠款与授信权限，并按客户电话/地址敏感权限隔离更新字段；未结单据接口按 PAYMENT/RECEIPT 类型分别要求付款/收款权限；商品覆盖导入保留旧辅单位进货价。
- 无欠款权限时，客户欠款筛选不暴露名单，经营分析不返回欠款客户排行；移动客户/供应商编辑页按敏感权限隐藏金额、不给无权 payload 写入并避免将脱敏值显示成 0。
- 销售导入模板下载要求 `sales.import`；发布脚本只排除根目录 `.exit` 退出码文件，保留子目录同名文件及 API 源码。
- 数据库 schema 与环境变量不变；详细核验、回归、生产构建与合成数据真实 API 验收结果见 `测试报告-v2.1.72.md`。本轮只交付本地源码包与 Markdown 报告。

---

## v2.1.71（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.71`；Android/iOS App 保持 `2.1.53`，本版无移动端功能变化。
- 客户资料编辑按 `sensitive.customerDebt` 隐藏授信额度与新增客户期初欠款输入；无权提交省略这些字段。服务端兼容旧客户端提交的无权 `creditLimit`（包括默认 0），忽略该字段并保留原额度；有权 PATCH 继续校验 `Decimal(12,2)`，客户新增非零敏感金额权限检查不变。
- 不改变数据库 schema 或环境变量；详细自动化回归、构建与隔离合成流程验收结果见 `测试报告-v2.1.71.md`。

---

## v2.1.70（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.70`；Android/iOS App 保持 `2.1.53`，本版无移动端功能变化。
- 客户 PATCH 按电话/地址敏感权限忽略无权字段，信用额度按 `sensitive.customerDebt` 保护；客户创建信用额度及供应商期初应付均校验非负 `Decimal(12,2)`，供应商非零期初应付要求 `sensitive.supplierDebt`。
- 不改变数据库 schema 或环境变量；本轮仅生成本地源码包与 Markdown 验收报告，不推送或发布。

---

## v2.1.69（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.69`；Android/iOS App 保持 `2.1.53`，本版无移动端功能变化。
- 财务流水 PATCH 权限按流水类型映射；销售/财务附件、商品/规格图片及打印模板图片只接受规范本站上传引用；普通角色读取模板图片按文档类型和业务权限授权。
- 修复客户专属价与商品 PATCH 的金额、成本、库存精度/范围校验、新建资金账户余额 Decimal 边界，以及供应商敏感字段无权用户覆盖为空的问题。
- 不改变数据库 schema 或环境变量；自动化回归、类型检查、lint、构建及 ARM64 覆盖边界见随源码包交付的 `测试报告-v2.1.69.md`。本轮不推送或发布。

---

## v2.1.68（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.68`；Android/iOS App 保持 `2.1.53`，本版无移动端功能变化。
- 全量备份设置投影将 nullable `salesPriceHintFields: null` 按系统响应相同规则归一为默认字段列表，使新导出与历史备份通过完整恢复设置校验。
- 不改变数据库 schema 或环境变量；回归与验收结果见随源码包单独交付的 v2.1.68 验收报告。

---

## v2.1.67（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.67`；Android/iOS App 保持 `2.1.53`，本版无移动端功能变化。
- 全量 JSON 备份只导出通用设置白名单字段；不导出通知配置/凭据及账套设备并发上限。恢复按 `validateSettingsPatch` 校验，只覆盖白名单设置并保留当前通知配置、设备上限与账套身份。
- 全量备份/恢复纳入采购退货主表、明细及欠款分摊；缺少 `purchaseReturns` 的旧备份按空集合恢复。系统初始化与恢复先删除退货相关资金流水，再依外键顺序清理退货分摊、明细和主表。
- 采购退货详情、首次作废及重放响应统一按角色隐藏备注和无权限查看的进货单价；超管 SMTP 保存前新增 DNS/公网地址校验。
- 不改变数据库 schema、环境变量或移动端版本；Webhook 条件判定保持现状，SMTP 测试发送继续由发送层阻断私网目标。
- 针对性回归、完整单测、类型检查、lint、Prisma 校验、生产构建及 ARM64 实测阻塞情况见随源码包单独交付的 v2.1.67 验收报告。

---

## v2.1.66（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.66`；Android/iOS App 保持 `2.1.53`，本版没有移动端功能变化。
- Windows 闲置锁屏密码解锁请求补充可信服务器同源 `Origin`，避免带会话 Cookie 的写请求被 CSRF 守卫拒绝。
- 普通 API 限流改按已验签 JWT 中的租户 Schema 与用户 ID 隔离；认证失败或身份字段缺失仍按可信客户端 IP 计数。
- 客户 Excel 导出按 `sensitive.customerPhone` / `sensitive.customerAddress` 权限隐藏联系人与备注表头；导出仍强制要求欠款权限，`sensitive.customerDebt` 继续记录在敏感导出审计元数据中。
- 不改变数据库 schema、环境变量要求或移动端版本。
- 回归覆盖桌面解锁 Origin/CSRF 校验、租户与用户级限流桶、客户导出动态表头和欠款权限审计；单测与类型检查结果见本版验收报告。

---

## v2.1.65（2026-12-13）

- 服务端与 Windows 客户端升至 `2.1.65`；Android/iOS App 保持 `2.1.53`（无移动端功能变化）；Next.js 固定 `16.5.1`。
- 修复桌面空闲锁屏密码验证未携带会话 Cookie、跨账套/用户验证风险；财务收款/付款按流水类型校验权限；敏感财务汇总、采购退货源单及 Excel 联系人/备注按现有权限模型脱敏；普通 API 按验签后的主体限流，并与认证限流桶隔离。
- SMTP 限定常见邮件端口，拒绝内部/保留地址，校验 DNS 全部结果并固定公网目标 IP；系统设置 33 个字段改为完整 schema 校验且拒绝未知字段；租户注册密码遵守复杂度策略，超管启用 TOTP 后改密必须验证动态口令。
- 修复销售单 Excel 单价权限绑定与客户备注导出；对业务列表及 Excel 导出日期参数统一拒绝非法日历日期/异常未来日期；移除无实际提权含义的 `requireElevatedSuperAdmin()`。
- 对上一版 ARM 复测的超管备份字段静默忽略改为明确 400；F1 登录时序侧信道增加未知账号 dummy bcrypt；Node HTTP 层在 Next.js 16.5.1 前拦截 TRACE，稳定返回 501；GeoLite2 下载要求 SHA-256 并校验 MMDB 类型/可读性，校验完成后才替换旧库。
- 验收：ARM64 隔离合成数据真实流程的既有 E2E 套件分别为 110/110、23/23、3/3、23/23、16/16、18/18、64/64；专项 E2E 44/44、双 worker E2E 14/14。云端 TypeScript 单测 684 通过/0 失败/2 跳过，Node 单测 135/135，typecheck 通过，lint 0 错误/2 条既有导航警告；移动 Node 套件 107/107，`build:mobile-ui` 重建与版本标识校验通过，生成 bundle 已清理。详细覆盖边界见本版独立验收报告。
- `.github/workflows/ios.yml` 本地新增 `workflow_dispatch` Release：标签 `build-${{ github.run_number }}`，资产 `UnsignedApp.ipa`；既有 `ios-v*` tag Release 保留。合并后需确认仓库 Actions Workflow permissions 为 Read and write；本轮未推送。

---

## v2.1.64（2026-12-13）

- 服务端与 Windows 客户端升级为 2.1.64；Android/iOS App 保持 2.1.53，本版没有移动端功能变化。
- 修复根项目正式 TypeScript 7 检查脚本未先生成 Prisma Client 的问题：`npm run typecheck` 现在先运行 `prisma generate`，再执行完整 `tsc --noEmit` 检查。
- Windows 桌面端升级至 Electron 45.7.0 与 electron-builder 26.18.0；锁定修复版本的 `tar`、`minimatch`、`node-gyp`、`glob` 与 `rimraf` 传递依赖。桌面全量及生产依赖 `npm audit` 均为 0 项。
- 验收：根 TS 单测 658/660 通过、2 项跳过，Node 单测 127/127，移动端单测 107/107；根 typecheck/Next.js 生产构建、移动端类型检查/生产构建、Windows x64 安装版与 Portable 构建均通过。根 lint 为 0 错误、2 条既有警告；根、桌面、移动的完整与生产依赖审计均为 0 项。
- 安装与技术交接文档已同步更新；完整构建、回归和 Windows x64 打包结果见本版单独交付的全面验收报告。

---

## v2.1.63（2026-12-12）

- 服务端与 Windows 客户端升级为 2.1.63；Android/iOS App 保持 2.1.53，本版没有移动端功能变化。
- 附件备份的计数与归档排除 `*.xlsx.meta.json` Excel 授权元数据 sidecar，避免 backup UID 无权读取 sidecar 时整次备份失败；既有 `.image-cache/` 与 `.upload-auth/` 排除规则保持。
- backup 监控兼容旧五字段状态；持久化 `BACKUP_CRON` 指纹，Cron 更新后重新计算未来到期时间，同时保留已逾期任务的补跑期限。远端失败通知按到期周期去重，成功后新故障可再次通知。
- backup 入口在降权前由 root 将备份/恢复所需三份角色 SQL 复制到 `/run/jh-erp-db` 私有目录，以兼容旧源码 ZIP 解压后 SQL 文件为 `0600` 的环境；镜像移除未使用的 `supercronic`。
- 源码 ZIP 显式设置普通文件 `0644`、可执行文件与目录 `0755`，并增加 Linux `unzip` 权限回归测试。
- 安装与技术交接文档已同步更新；详细自动化与 ARM64 隔离验收报告随本次发布另行交付。

---

## v2.1.62（2026-12-12）

- 服务端与 Windows 客户端升级为 2.1.62；Android/iOS App 保持 2.1.53，移动端不变。
- 附件备份同时从计数与归档中排除 app 私有 `.upload-auth/` sidecar，修复默认 backup UID `1011` 读不到 0600 sidecar 导致数据库备份也失败的问题。
- HTTP 白名单保存时拒绝将当前明文 HTTP 管理员来源排除；平台设置审计记录实际变更项，但不记录代理共享密钥明文或摘要。
- 允许 backup GID 与镜像内已存在的普通组共享数字 ID（如 `1026:100`）；GID<100 的保留系统组范围仍拒绝。默认 GID `1011`、默认白名单保持不变。
- 远端同步失败后的同周期补跑只重试远端同步：登记完整数据库/附件备份集并校验每个预期文件的 HMAC，避免每 15 分钟重新生成本地备份。
- 全新安装和运维说明见 [INSTALL.md](INSTALL.md)；自动化及 ARM64 隔离验收结果见 [ACCEPTANCE-v2.1.62.md](ACCEPTANCE-v2.1.62.md)。

---

## v2.1.61（2026-12-12）

- 服务端与 Windows 客户端升级为 2.1.61；Android/iOS App 保持 2.1.53，未更新移动端功能。
- backup 容器的运行身份改为数字 UID/GID 配置，默认 `1011:1011`，仅作用于 backup；NAS 无需创建名为 `backup` 的同名用户。若默认数字身份不可用，可在 `.env` 中填入宿主机已有用户/组的 UID/GID。
- backup 入口严格校验 UID/GID 范围及容器内身份冲突，更新容器 passwd/group 记录和 HOME 权限后降权运行；按配置整理 `backups`、`restore-uploads` 权限，并将只读挂载的 rclone 配置复制为 backup 用户可读的私有副本。权限不满足时明确报错。
- INSTALL、README、AI handoff、Compose、`.env.example` 和回归测试同步说明；app 的 UID/GID 1001 与其上传目录行为保持不变。
- 自动化检查与 ARM64 隔离合成栈验收详情见 [ACCEPTANCE-v2.1.61.md](ACCEPTANCE-v2.1.61.md)。

---

## v2.1.60（2026-12-12）

- 服务端与 Windows 客户端升级为 2.1.60；Android/iOS App 保持 2.1.53，无移动端功能变化。
- 修复备份策略可被 app 数据库运行账号直接修改的问题：`BACKUP_RETENTION_DAYS=30`、`BACKUP_CRON='0 3 * * *'`、`RCLONE_REMOTE=` 只注入 backup 容器并从 `.env` 读取。启动时严格校验保留期、可触发 Cron 和远端目标；配置非法即拒绝启动。更改后须重建 backup 容器。
- 新增幂等迁移，删除 `platform_settings` 中旧的保留期、Cron、远端目标列；Prisma、超管 API 与页面移除这些数据库设置，低磁盘告警阈值仍保留在数据库。HTTP 白名单默认值保持 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`。
- 漏备期限、上次成功与告警状态保存在 backup 卷；容器重启沿用原期限，超期两小时仍未成功时输出日志告警并令 healthcheck 失败，不依赖应用可写的策略字段。
- 远端过期清理限定为配置目标目录顶层、名称匹配的 JH-ERP 数据库/附件备份及其 `.mac` 文件；使用逐个 `deletefile`，不递归删除整个远端目录。云端凭据仍只放 `backup/rclone.conf`。
- 更新 `.env.example`、Compose、INSTALL、README 与 AI handoff；INSTALL 补充代理共享密钥说明，并注明修改 `.env` 后需重建 backup 容器。纯 Docker 示例显式传入三项策略变量。

---

## v2.1.59（2026-12-12）

- 服务端与 Windows 版本升级为 2.1.59；Next.js 固定升级到 16.5.1。Android/iOS App 保持 2.1.53，无移动端功能变化。
- 超级管理员新增「平台运行与备份设置」，可动态管理备份保留、低磁盘阈值、Cron、远端目标、HTTP CIDR、`PDF_*` 导出限制与 `UPLOAD_ORPHAN_*` 孤儿上传清理参数；默认备份保留 30 天、阈值 85%、Cron `0 3 * * *`、远端留空，HTTP CIDR 为 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`。PDF 默认 5 MiB/并发 2/排队 8/等待 20 秒/渲染 40 秒/净化 5 秒；孤儿清理默认开启、最短年龄 72 小时、回收站 30 天、检查间隔 6 小时。
- 代理共享密钥在超管页面设置、轮换或清除；数据库只保存 SHA-256 摘要；仅代理密钥字段在页面/API 中返回是否已设置，不回显明文或摘要。未通过有效共享密钥认证的代理头不可信；旧环境变量 `TRUST_PROXY_HEADERS` 已移除，旧 `.env` 中如有该项应删除。
- `PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` 仍保留在 `.env`；其他上述运行设置由超管页面管理并写入数据库。新装模板不要求填写这些运行参数；旧 `.env` 同名值仅在数据库尚无对应值时作为兼容回退，超管保存后数据库值优先。远端账号/密钥仍只放 `backup/rclone.conf`，WebDAV 密码须用 `rclone obscure`。
- 全新安装须先在可信内网完成一次性超管初始化，再开放公网反向代理；详见当前 `INSTALL.md`。设置保存写入平台审计，新增数据库字段由 provisioner schema 同步流程处理。

---

## v2.1.58（2026-12-11）

- 修复 v2.1.57 运行镜像缺少 `scripts/backfill-login-attempt-window-start.mjs` 导致 provisioner 崩溃循环、全新部署失败的问题；新增镜像脚本完整性单测。
- 旧格式打印模板在 provisioner 启动时一次性迁移（全部账套）；无法转换的模板跳过并记日志，模板列表不再整体 500，单条读取返回 422。
- 全部 API 的 JSON 请求体统一由 `readJsonBody` 解析：畸形 JSON、`null`、非对象一律 400；eslint 与单测禁止裸 `req.json()`。
- 登录/二次验证失败计数事务设置等待与超时并有限重试，仍繁忙时返回 503 + Retry-After，不再偶发 500。
- 角色 SQL 收敛账套角色在函数、类型上的越界授权（用户自带 PG18 角色集成测试恢复通过）；所属数据库已不存在的账套登录角色自动禁用登录。
- 数据库口令、备份密钥仍是 `.env.example` 占位值时拒绝启动/拒绝备份。
- `.env.example`、`docker-compose.yml` 改为新的分组注释格式；INSTALL.md 重写为只面向当前版本的全新安装指南。
- 主 Compose 文件改名为 `docker-compose.yaml`，便于 UGOS Pro Docker 项目识别；安装说明、交接文档与回归测试同步。
- 版本：服务端/Windows 2.1.58；移动 App 保持 2.1.53（默认构建号 Android 2015301 / iOS 1），最低兼容 App 2.1.38；角色 schema 8。
- 升级注意：从 v2.1.55 及更早升级时 `.env` 必须新增 `ERP_TENANT_LOGIN_SECRET`（见 INSTALL.md「从旧版本升级」）。

---

# 以下为 v2.1.57 INSTALL.md 原文（历史）

# 嘉恒进销存（JH-ERP）通用 Docker & Docker Compose 完整部署指南

## v2.1.57：租户独立登录、上下文隔离与数据库角色加固

> **绿联 NAS（UGOS Pro）等用 Compose 图形界面部署的用户：升级无需任何手动步骤。** 照常先在 backup 容器终端执行 `/scripts/backup.sh` 备份，然后在 Docker → 项目里用新版项目文件覆盖旧文件（保留 `.env`、`data/`、`uploads/`、`backups/` 等目录），点「重新构建 / 启动」即可。数据库容器启动时会自动升级到角色版本 8，为每个已登记账套配置数据库作用域的独立 LOGIN 角色；provisioner 启动时再收敛一次；app 启动自检通过后才开始服务。全程不需要 SSH，也不需要执行数据库命令。

- **数据库层账套隔离（角色 Schema 版本 7 → 8）**：每个独立账套（`jh_t_*` schema）对应一个独立 LOGIN 角色，名称格式为 `jh_tr_<数据库标签>_<账套后缀>`；角色只拥有本账套所需的 DML 权限。数据库标签由数据库名的 SHA-256 前 16 位生成，租户口令由 `ERP_TENANT_LOGIN_SECRET`、数据库名和 schema 通过 HMAC 派生。应用按账套直接用其 LOGIN 凭据建立连接池；共享运行账号不是这些角色的成员，不能 `SET ROLE` 切换到账套身份，也没有租户 schema 直接权限。
  - 新建账套时自动建 LOGIN 角色并授权；归档后角色立即禁用 LOGIN、撤销归档 schema 权限；恢复时按当前密钥重新启用。
  - 主账套（`public`，平台表 + 主账套业务数据）仍由运行账号直接访问，不使用账套角色。
  - 全量恢复（`/scripts/restore.sh`）会为恢复目标库重建 v8 角色。PostgreSQL 角色是集群级对象，但名称和标记包含数据库作用域；恢复到同一集群的第二个数据库时会创建独立身份，不会禁用或改写 live 数据库的 v8 角色。
  - app 启动时检查当前数据库中每个租户是否有独立 LOGIN 角色、是否仅能访问本租户，以及运行账号能否切换到这些角色；发现直接 ACL、跨 schema 权限或成员关系异常时拒绝启动。
  - **边界**：数据库层身份隔离能限制共享 runtime SQL 会话和租户连接池的权限；如果攻击者完全控制 app 进程，仍可读取租户派生密钥并以应用身份访问租户数据。数据库端口不应对公网开放，派生密钥只应注入所需服务。
- **纯 Docker 部署升级**：数据库与 backup 容器均需设置 `ERP_ROLE_SCHEMA_VERSION=8`；按第五节第 3 步和第 6 步重建容器（保留数据库数据目录），然后按第 4、5 步重建 provisioner 和 app。数据库未升级到角色版本 8 时新版 app 会拒绝启动，这是预期保护。首次启动会自动重新授权，无需手动执行 SQL。
- **超级管理员开启/关闭两步验证需要输入当前登录密码**（同时还要输入动态口令）。密码或动态口令错误计入敏感操作锁定（15 分钟内 5 次锁 15 分钟），开关操作写审计日志。
- **Excel 导入加固**：工作表 XML 的属性无论用单引号、双引号还是等号两侧带空格，都按同样规则检查行号、列号与合并区域；无法解析的坐标直接拒绝；按 ExcelJS 实际识别工作表的方式扫描所有可能被当作工作表加载的文件；导入加载时忽略数据验证等与导入无关、可能被整表展开的节点。
- **非法账套名一律拒绝**：内部代码遇到格式异常的账套 schema 名称时直接报错，不再静默回退到主账套；登录令牌里的账套名格式异常时视为未登录。
- **租户会话上下文 fail-closed**：业务会话与系统初始化授权都必须携带合法账套 schema；业务路由在读取或写入数据前显式绑定该账套，缺失上下文时拒绝访问，不默认回退到 `public`。
- **超管登录审计固定到平台库**：超级管理员登录分支在平台初始化和凭据校验前显式绑定 `public`，成功与失败审计都写入平台账套上下文。
- **PDF 导出与 Chromium 沙箱**：已在 ARM64、Compose 默认安全设置（默认 seccomp、`no-new-privileges`、非 root 用户 1001）下实测：Chromium 的命名空间沙箱被 seccomp 拦截，Alpine 自带的 setuid 沙箱在 `no-new-privileges` 下也不可用，只有放宽容器安全设置（`seccomp=unconfined` 或加 `SYS_ADMIN`）才能启用——这比关闭 Chromium 沙箱风险更大，因此保持 `--no-sandbox`，并继续使用 v2.1.54 的补偿措施（页面 CSP 禁止脚本、禁止一切域名解析、关闭扩展与后台联网）。**不要**为了启用沙箱而给 app 容器加 `SYS_ADMIN` 或关闭 seccomp。
- **Windows 客户端构建**：依赖改为精确版本 + `package-lock.json`（sha512 校验），CI 与构建批处理使用 `npm ci`，Electron 下载强制本地校验和，GitHub Actions 固定到提交 SHA。
- **登录失败窗口字段收敛**：在有迁移权限的 provisioner 或显式遗留单容器同步 public schema 前，一次性幂等回填既有 `login_attempts.window_start IS NULL` 行；缺表或缺列时安全跳过。常规 app 运行账号不执行该迁移步骤。
- 版本：服务端/Windows 2.1.57；移动 App 保持 2.1.53（无 App 功能变化，不发 App）；最低兼容 App 仍为 2.1.38。角色 Schema 版本 8（Compose 已内置；纯 Docker 按本文配置）。

## v2.1.54：安全修复（bcrypt 72 字节、二次验证锁定、上传/导入资源上限、备份容器降权）

- **密码 72 字节**：bcrypt 只校验前 72 个 UTF-8 字节。新密码在 8–64 个字符之外再限制不超过 72 字节（英文/数字 1 字节，常见中文 3 字节）；全部哈希/校验改走 `src/lib/password-hash.ts`，超过 72 字节的输入一律校验失败（同等耗时）。旧哈希无法判断原密码长度，不做登录时自动重哈希；若有账号曾设过超过 72 字节的密码，需由管理员重置。
- **敏感操作二次验证锁定**：`/api/auth/reauth`、系统初始化门禁、改密、开关 2FA、生物识别直登校验、超管安全设置共用 `src/lib/sensitive-credential-guard.ts`。按「账套 + 用户 ID」15 分钟内失败 5 次锁 15 分钟（与登录计数分开，偷到会话的人猜不中只会锁住敏感操作），按可信 IP 与登录共用 20 次阈值；密码和动态口令错误都计入，计数存数据库、多实例共享。
- **请求体上限前置**：Next.js 会先把请求体（最多 210MB，因 IP 库上传）缓冲进内存再交给路由。`src/proxy.ts` 现按路径在缓冲前拒绝：普通接口 8MB、附件上传 51MB、Excel 导入 21MB、整账套备份导入 101MB、IP 库 201MB、PDF 导出沿用 `PDF_EXPORT_MAX_BODY_BYTES`；有正文却不带 `Content-Length`（分块传输）返回 411。路由内再用 `readFormDataWithLimit` 流式兜底，备份导入不再依赖可选的 Content-Length。
- **Excel 导入**：解析前只读 ZIP 中央目录，拒绝 ZIP64/加密/异常压缩方式，条目 ≤ 2000；用 Node zlib 流式解压并按实际字节累计，总量 ≤ 200MB；工作表扫描行号 ≤ 100000、列 ≤ 256、单个合并区域 ≤ 10 万格、合并区域 ≤ 1 万个；ExcelJS 加载后再查一次行列数。
- **依赖**：`fflate` 0.8.2 → 0.8.4（GHSA-px8p-9vwx-vf98）。
- **端口绑定**：新增 `APP_BIND_ADDR`（默认 `0.0.0.0`，局域网照常直连）；只经本机反代 / frpc 访问时设为 `127.0.0.1`。
- **备份容器**：改为 supercronic 定时、启动时以 root 修正 `backups/`、`restore-uploads/` 归属后立即降权为 UID 1001 运行；`docker exec` 执行 `backup.sh` / `restore.sh` 也会自动降权；Compose 只保留 CHOWN/FOWNER/DAC_READ_SEARCH/SETUID/SETGID 能力。`backup/rclone.conf` 启动时复制给运行用户，**修改后需重启 backup 容器**。备份仍使用 bootstrap 数据库账号（恢复需要），独立只读备份角色留待后续。
- **其他**：进程内限流 Map 设硬上限（满时淘汰最旧桶）；审计日志中的邀请码只记掩码和记录 ID；PDF 渲染在无法启用 Chromium 沙箱（Docker 默认 seccomp 限制）时额外禁用 JavaScript、拒绝一切域名解析、关闭扩展与后台联网。
- **上线边界**：首位超级管理员初始化接口仍为一次性匿名引导，必须在可信内网完成初始化后再开放公网。
- 版本：服务端/Windows 2.1.54；移动 App 保持 2.1.53（本次无 App 功能变化，不发 App）；最低兼容 App 仍为 2.1.38。Role schema 仍为 6，无数据库迁移。

## v2.1.53：1000 项、125 页长单图片导出提速

- 长单导出改为逐页克隆并捕获，在同一离屏克隆布局中测量尺寸；捕获前及 Canvas 输出后都核对 2× 像素尺寸，完成后清理临时 DOM 与 Canvas。保持每段最多 6 页、页序、内容和浅灰分页虚线，不改 PDF/打印布局，不降采样。
- 使用 Chromium 调用生产导出函数进行合成 A/B：125 页、1000 个唯一行标记；21 个连续 ZIP 分段，所有行按序且各出现一次，104 处分段内虚线均在预期页界。基线 55,784 ms，优化后 24,331 ms，节省 56.38%（约 2.29 倍）；两次 ZIP 均为 4,217,596 字节。输出保持 2×，完整六页段为 1588×13486，末尾五页段为 1588×11238。
- 版本：服务端/Windows 与 iOS/Android App 均为 2.1.53；iOS Build 1，Android Build 1（默认 versionCode 2015301）；最低兼容 App 仍为 2.1.38。移动 App 直接复用共享图片导出函数，因此本次属于移动端功能变化。Role schema 仍为 6，无数据库迁移。
- 自动化验收：根 TypeScript 单测 578 通过、2 项可选跳过；Node 单测 74/74；移动端回归 107/107；PNG 专项 9/9；根类型检查与移动 UI 类型检查/生产构建通过。Next.js 生产打包通过（27 个依赖追踪文件在本地临时依赖链接的输出根目录之外，未作为发布包）；lint 0 错误、2 条既有警告。设备恢复令牌测试的签名篡改样本同时修正为必定改变签名字节，生产逻辑未改。
- 测试仅使用合成数据。未在真实 iOS/Android 设备测量长单内存峰值；原生包构建由 GitHub Actions 检查。本轮不部署生产环境、不访问生产数据。

## v2.1.52：多页销售单 PNG ZIP 传输上限提升

- 修复网页/Windows PNG、ZIP 二进制通道 48 MiB 与 iOS/Android 原生文件传输 50 MiB 上限不一致的问题：这些通道统一为 64 MiB。旧版 Electron DataURL 兼容回退仍保留 24 MiB 限制，不影响当前 byte IPC 的 ZIP 路径。保留 2× PNG 清晰度、超过 6 页时每段最多 6 页的 ZIP 结构，不降采样；超限提示随配置动态显示。
- 版本：服务端与 Windows 为 2.1.52；iOS/Android App 为 2.1.52 Build 1，Android 默认 versionCode 2015201；最低兼容 App 仍为 2.1.38。Role schema 仍为 6，无数据库迁移。
- 自动化验收：约 51 MiB 合成 ZIP 可成功生成（覆盖旧 48 MiB 阈值以上）；超过 64 MiB 的 ZIP 预估会在读取后续分段前拒绝。根 TypeScript 单测 576 通过、2 跳过，Node 70/70，移动端 107/107；严格类型检查、移动 UI 类型检查/构建、Next.js 生产构建均通过。lint 0 错误、2 条既有警告。
- GitHub 发布：修复 PR [#32](https://github.com/FinalForever/ERP/pull/32) 已合并至 `main`，合并提交 `13040f6c546ab3e63b4f388726b0170ff74deaf2`。统一 [v2.1.52 Release](https://github.com/FinalForever/ERP/releases/tag/v2.1.52) 收录 Android APK、iOS 未签名 IPA、Windows 安装版/免安装版、源码 ZIP、本报告与 [SHA256SUMS](https://github.com/FinalForever/ERP/releases/download/v2.1.52/SHA256SUMS.txt)；服务端与三端标签均指向该提交。
- 平台 CI 与边界：Android、iOS、Windows 的 PR 检查及标签构建均成功（Windows GDI 打印与安装包构建通过）。Android 使用仓库固定签名密钥，可直接覆盖升级；iOS IPA 未签名，Windows 程序未做代码签名。移动端 Base64 分块传输的真机峰值内存尚未测量；本轮未部署生产环境。

## v2.1.50：1000 行清单 PNG 模糊与浏览器压力修复

- 根因：`html-to-image` 1.11.13 的 Canvas 单边上限为 16384px；极长单张图片会被按比例缩小，导致字迹模糊。现在逐页捕获克隆画布并流式编码，保持 2 倍输出分辨率；不再把整本单据塞进一个超高 Canvas。
- 图片导出：不超过 6 页仍为单张 PNG；超过 6 页生成 ZIP，内含按页码命名、每段最多 6 页的 PNG。导出页间仍只绘制浅灰细虚线；移动端长单据预览仅渲染前 6 页。PDF 与打印布局不变，用户原图不作为测试数据写入仓库。
- Windows 传输新增 PNG/ZIP 二进制保存通道（单文件最多 48 MiB）；移动端 ZIP 通过原生文件分享面板发送。超过传输上限时明确报错，不会降采样。
- 版本：服务端/Windows 为 2.1.50；因移动分享行为变化，iOS/Android App 为 2.1.50 Build 1；最低兼容 App 仍为 2.1.38。Android 默认 versionCode 为 2015001，iOS Marketing Version 为 2.1.50、Build 1。角色 schema 仍为 6，无数据库迁移。目标标签：`v2.1.50`、`desktop-v2.1.50-1`、`ios-v2.1.50-1`、`android-v2.1.50-1`。
- 最终本地验收：Chromium 合成数据专项通过（1000 行、40 页、7 段 ZIP，总计 4,634,794 字节；40/40 页眉、1000/1000 行标记与分隔线均通过）。根 TypeScript 单测 575 通过、2 跳过，Node 单测 70/70；严格类型检查、Next.js 构建、移动端回归 107/107、移动 UI 类型检查与构建均通过。lint 0 错误、2 条既有警告。详细 Markdown 验收报告单独交付，不纳入源码 ZIP。
- GitHub 发布完成：PR [#27](https://github.com/FinalForever/ERP/pull/27) 已合并至 `main`（`bf5b5e3629cd36c9fad403c1564eefd818155e84`），四个目标标签均指向该提交。服务端 [v2.1.50 Release](https://github.com/FinalForever/ERP/releases/tag/v2.1.50) 附源码 ZIP。
- 客户端 Release 已发布： [Android 2.1.50 Build 1](https://github.com/FinalForever/ERP/releases/tag/android-v2.1.50-1)（APK）、[iOS 2.1.50 Build 1](https://github.com/FinalForever/ERP/releases/tag/ios-v2.1.50-1)（未签名 IPA）、[Windows 2.1.50](https://github.com/FinalForever/ERP/releases/tag/desktop-v2.1.50-1)（Setup、Portable 与 SHA256SUMS）。
- Actions：PR #27 的 Android、Windows 原生打印、iOS 检查均成功；按标签手动构建的 Android run `48289592419` 与 Windows run `48289616865` 均成功。iOS IPA 来自成功的 iOS PR run `48287332053`，其源码 tree 与 iOS 标签一致。仅增加手动触发入口的 PR #28 检查在 macOS runner 分配前取消，随后关闭，不影响发布资产。
- 仅发布到 GitHub，未部署生产环境；原始用户截图、合成验收数据和详细报告未上传到 GitHub 或纳入源码 ZIP。

## v2.1.39：多页 PNG 分享导出修复

- 服务端/Windows 版本为 2.1.39；移动 App 因分享导出行为有变化升至 2.1.39 Build 1；最低兼容 App 保持 2.1.38，不强制旧 App 升级。角色 schema 仍为 6；无数据库迁移。版本标签：`v2.1.39`、`desktop-v2.1.39-1`、`ios-v2.1.39-1`、`android-v2.1.39-1`。
- 多页 PNG 预览以浅灰背景和约 6px 间距区分页界；导出/分享图使用无页间距的克隆画布，仅绘制浅灰细虚线。修复克隆根节点移到极远屏幕外导致捕获范围为空白的问题。移动端预览保留间距，系统分享前独立重生成无间距 PNG。PDF 与打印布局不变。
- 验收：根 TypeScript 单测 566 通过、2 跳过；Node 单测 70/70；移动端回归 107/107；严格类型检查通过；lint 0 错误、2 条既有警告；移动 UI 构建与根 Next.js 构建通过。构建提示经典 `<script>` 未打包及 Node 模块类型提示；无构建失败。
- 边界：未做浏览器/真机像素级视觉验收、iOS/Xcode 或 Android 原生包构建，也未部署生产。源码包和详细验收报告随版本交付。

## v2.1.38 正式版（历史）：图片分页、单据补行与管理员设备恢复

- 服务端/Windows 版本为 2.1.38；移动 App 因新增恢复界面升级到 2.1.38 Build 1，最低兼容 App 提高到 2.1.38。低于此版本的 App 收到 HTTP 426；正式部署应先发布并安装新版 App，再启用这一最低版本。角色 schema 仍为 6；本轮无数据库迁移。标签：`v2.1.38`、`desktop-v2.1.38-1`、`ios-v2.1.38-1`、`android-v2.1.38-1`。
- 多页图片预览改为白底连续呈现，不加灰色页间距；PNG 导出/复制只在克隆画布中加细分隔线，不改 PDF 与打印布局。
- 销售和进货编辑仅在最后一行首次变为非空时于下方补空行；中间行及手动插入的中间行不自动补行。
- 达到设备上限时，只有通过管理员密码及必要 TOTP 验证后，才签发 5 分钟恢复令牌。设备列表限当前账套与相同设备类别；确认踢除时服务端复核授权并原子撤销选中会话、消费挑战并写审计记录。未完成登录验证的用户不能查看或撤销设备。
- 自动化验收：根 TypeScript 单测 566 通过、2 跳过，Node 单测 70/70，移动端回归 107/107；严格类型检查和移动 UI 构建通过，lint 0 错误、2 条既有警告。未做 ARM64/真实手机/数据库并发或生产服务器验收；发布标签不自动部署生产服务器。

## v2.1.37 Windows PDF 图片、单据明细行与分享分页修复（历史）

- 服务端与 Windows 客户端版本为 2.1.37；移动 App 与最低兼容版本保持 2.1.28。角色 schema 仍为 6；没有业务表迁移。
- Windows Electron 导出单据 PDF 时，在登录页面通过同源授权读取受保护的上传图片并内嵌，读取失败会停止导出并提示；图片类型与体积受限。
- 销售与进货编辑在当前明细行下方维持空白行；手动「增加一行」插入到当前焦点行之后。编辑行数上限和已有空行不重复增加。
- 多页分享图片以浅灰间隔区分白色纸张；打印和 PDF 仍使用原有纸张尺寸与无间隔版式。

## v2.1.36 注册配额响应与纯 Docker 首启就绪（历史）

- 服务端与 Windows 客户端版本为 2.1.36；移动 App 与最低兼容版本保持 2.1.28。角色 schema 仍为 6；没有业务表迁移，内部配额台账已在 v2.1.35 引入。
- 租户创建达到每小时配额时，服务端现正确返回 HTTP 429「一小时内新建账套过多，请稍后再试」，不再被错误映射为其他状态。
- 当时的纯 Docker 首次启动会轮询 `jh_erp_meta.role_schema_metadata`，等到 `ERP_ROLE_SCHEMA_VERSION=6` 后才继续启动 provisioner；这是 v2.1.36 历史状态，不代表当前版本。

## v2.1.35 邮件通知可用性与通知中心排版（历史）

- 修复「SMTP 配置好也发不出」：常用端口与加密方式必须匹配，465 选「SSL/TLS」，587/25 选「STARTTLS」。改端口时界面自动切换加密方式；不匹配的组合在保存和测试时直接提示原因，不再连上服务器后失败。
- 发件人改为选填：留空时使用 SMTP 用户名（用户名须为邮箱地址）。QQ、163、Gmail 等服务商要求发件人与登录账号一致，一般留空即可；只有用户名不是邮箱的中继服务（如 SendGrid）才需要填写。邮件以「嘉恒进销存」作为发件人显示名。
- 测试失败显示具体原因：加密方式与端口不匹配、授权码错误（QQ/163 需用授权码而非登录密码）、发件人被拒、收件人被拒、连接超时等；不回显服务器原文或凭据。通道发送失败改用 HTTP 422，不再使用会被 NAS/Nginx/Cloudflare 等反向代理替换成错误页的 502，因此前端不会再只显示「测试操作失败」。
- 通知中心排版：邮件、Telegram、Webhook 改为标签页，一次只显示一个渠道，标签上显示「已启用 / 未启用 / 未配置」；邮件增加常用邮箱一键填写（QQ、163、126、腾讯企业邮、阿里企业邮、Gmail、Outlook）；事件列表未启用的行灰显。账套与平台通知中心共用同一组件。
- 本版服务端与 Windows 客户端为 2.1.35；移动 App 与最低兼容版本继续保持 2.1.28。本版（v2.1.35）角色 schema 版本为 6；业务表没有迁移，新增内部配额台账；已保存的配置无需改动；若之前保存的是「587 + 隐式 SSL/TLS」这类错配，打开通知中心时状态会显示「配置不完整」，按提示改正后保存即可。
- 数据库依赖检查失败时，`GET /api/health` 返回 HTTP 503（服务暂不可用），不返回 500，也不暴露数据库错误细节。
- 注册以规范化账号和邮箱为键取得 PostgreSQL advisory transaction lock，再查重并保持锁至租户 schema 初始化、登记提交；同账号/邮箱的并发请求由后到者在建 schema 前返回 HTTP 409，不再额外消耗建账配额。
- provisioner 每小时滚动配额写入 `jh_erp_prov.schema_create_attempts`，用全局 PostgreSQL advisory transaction lock 进行跨实例原子准入；事件由数据库时间记录，进程重启不会清零，已准入的失败尝试仍计入限额，超过一小时的事件会清理。quota 表仅迁移角色可读写；配额表不可用时建账失败关闭。
- 客户端或代理请求超时不表示服务端已回滚：schema 可能已经建立并留在 provisioner 台账中、但尚未登记为正式租户。请先查 `public.tenants` 与 `jh_erp_prov.provisioned_schemas` 及容器日志，再决定是否重试；不要连续重试。非空 schema 不会物理删除，若一小时后仍未登记，后台 sweep 会将其归档并保留数据。生产保持默认 1 小时等待值；若设置 `PROVISIONER_ABANDONED_AFTER_MS`，不得低于最长合法账套建账耗时，避免慢建账被提前归档。
- 历史说明：v2.1.35 的 Compose 首启会等待角色版本 6；纯 Docker 旧流程仅等待 `pg_isready`，可能早于角色授权就绪。v2.1.36 当时改为轮询角色元数据。此处只用于解释旧部署日志；当前安装/升级按本指南顶部 v2.1.57 / role schema 8 步骤操作。PostgreSQL 默认 `log_connections=off`，因此旧版首启日志没有成功认证日志属正常。

## v2.1.34 账号安全与 SMTP 通知修复（历史）

- 员工与角色管理入口归入「账号与安全」页面；网页端提权验证在连续 60 秒无操作后失效，安全页中的有效活动可续期，离开页面即撤销提权。
- SMTP 测试使用当前表单草稿而不写入配置；保存响应直接用于刷新界面，避免保存成功后再读失败造成误报。留空密码保留已保存的凭据；465 使用隐式 TLS，587 强制 STARTTLS。
- 本版服务端与 Windows 客户端为 2.1.34；移动 App 与最低兼容版本继续保持 2.1.28。没有数据库 schema 迁移。

## v2.1.33 租户并发注册与 provisioner 就绪竞态修复

- Prisma 7 PostgreSQL adapter 的嵌套唯一约束元数据与既有 `meta.target` 均可识别；重复主账号、邮箱在公开注册和超管建账中返回 HTTP 409。
- provisioner 网络失败、超时或明确未就绪时返回 HTTP 503 与 `Retry-After: 5`，可在服务恢复后重试；配置错误与未知故障仍按 500 处理。
- 创建失败后的安全边界不变：非空租户 schema 不会被物理删除，只能由维护流程归档；本版未改角色 schema 5 或移动 App。
- 当前服务端和 Windows 客户端版本为 2.1.33；移动 App 与最低兼容版本保持 2.1.28。

## v2.1.32 注册错误映射与纯 Docker 部署修复（历史）

- 默认 app 模式必须配置独立 `ERP_SCHEMA_PROVISIONER_URL`；无 provisioner 时 fail-closed。旧单容器模式只在明确设置 `ERP_ALLOW_LEGACY_SINGLE_CONTAINER=1` 后可启用，并会发出警告；不建议用于新装。
- 纯 Docker 安装现需先启动同镜像的 `provisioner`（仅内网、无端口、唯一持有 migrator 口令），待其完成 schema 同步并响应健康探针后再启动 app。app 只获得 runtime 用户名/口令和 provisioner 内部 URL，不获得 migrator 口令或 `DATABASE_MIGRATOR_URL`。
- 授权版本升级为 **5**：恢复导入对象允许由当前 bootstrap `PGUSER` 持有并在验证后转交 migrator；legacy owner 可与 bootstrap 不同，其他未知 owner 仍拒绝。对 migrator/bootstrap 的全局与逐 schema PUBLIC 默认权限进行收敛，并覆盖表、序列、函数和类型；新对象权限已纳入 PostgreSQL 行为验收。
- 租户登记/回滚/归档共用 PostgreSQL advisory transaction lock，并在登记时确认 schema 仍存在；归档用一次性写锁避免并发删除时的锁升级死锁，在同一事务中改名 schema、保存快照并移除正式租户行。归档空间撤销现有及未来对象对 PUBLIC/runtime 的默认权限。归档恢复按 JH-ERP 规范权限重建 runtime ACL；手工逐表授权不属于受支持配置，恢复时不会保留此类自定义 ACL。
- 已占用的主账号或邮箱现在返回 HTTP 409；并发登记只把已识别的 Tenant 唯一键映射为冲突，其他初始化异常保持通用服务端错误响应。
- 纯 Docker 部署步骤在 DB 与 backup 容器中显式传入当前 `ERP_ROLE_SCHEMA_VERSION=5`；本版角色 schema 仍为 5，未增加数据库 schema 迁移。
- `.env.example` 中 `BACKUP_CRON` 的含空格默认值使用 shell 引号，确保纯 Docker 第 1 步执行 `source .env` 时可正常加载。

## v2.1.30 变更摘要（2.1.29 为未正式发布的内部版本，内容全部并入本版；历史）

- 角色版本表移到独立 schema `jh_erp_meta.role_schema_metadata`（2.1.28 放在 public，会被 Prisma `db push` 当成多余表删除，导致 app 启动失败）。由 bootstrap 角色持有，app 只读；全量备份不包含该 schema，恢复后自动重写。
- db 停止时按原信号（SIGINT 快速关闭）转发；修改 `.env` 中的角色口令后「重新构建/更新」即自动重新授权；db 首次初始化有 180 秒健康检查宽限期。
- 商品改图时只检查真正保存上传地址的 7 个位置，锁定时间为毫秒级，拿不到锁 3 秒后放弃；另有后台孤儿文件清理：超过 72 小时、没有任何单据/商品/设置/模板引用的上传文件会移入同目录 `.trash/`，30 天后才彻底删除。相关环境变量（都可不设）：`UPLOAD_ORPHAN_SWEEP=off` 关闭，`UPLOAD_ORPHAN_MIN_AGE_HOURS`（默认 72，最小 24），`UPLOAD_ORPHAN_TRASH_DAYS`（默认 30），`UPLOAD_ORPHAN_SWEEP_INTERVAL_MS`（默认 6 小时）。误删时从 `uploads/<账套目录>/.trash/` 把文件移回原目录即可。
- 打印模板：并发打开不再重复生成；内置三等分模板每个账套只补一次，删除后不会自动恢复。
- 客户详情的未结销售单：除设置开关外，还需要"销售查看"或"收款"权限。
- 手机 App（iOS / Android）本版**不需要更新**：App 版本保持 2.1.28。服务端从本版起按「最低兼容版本」放行，最低兼容版本提高到 **2.1.28**：已装 2.1.28 App 直接可用；低于 2.1.28 的 App 会提示「App 版本过旧，请升级」，请先装 2.1.28 App。以后服务端升级时，如果 App 没有新功能，App 不发新版、最低兼容版本也不变。
- **数据库结构服务（provisioner，新增容器 `jh-erp-provisioner`）**：常驻的 app 不再持有迁移账号口令，只有运行账号（只能增删改查，不能建表、删表、清空表、删库）。启动时的表结构同步、新建账套、删除账套改由 provisioner 完成；它与 app 用同一镜像，不映射任何端口，只在内部网络可达，平时空闲，约占 40 MB 内存。启动顺序：db 健康 → provisioner 同步表结构后健康 → app 启动。不需要在 `.env` 新增任何变量。
- **删除账套改为归档（不再物理删除）**：超管删除账套后，该账套立即无法登录；其数据库空间改名为 `jh_d_<原名>_<时间戳>`、收回运行账号的全部权限，并在 `jh_erp_prov.archived_schemas` 登记（含原账套信息），数据完整保留。系统**不会自动物理删除**。维护人员可在 NAS 的 Docker → 容器 → `jh-erp-provisioner` → 终端 中执行：
  - `node scripts/archive-maint.mjs list` 查看已归档账套；
  - `node scripts/archive-maint.mjs restore <归档名>` 恢复为原账套（主账号标识未被占用时）；
  - `node scripts/archive-maint.mjs purge <归档名> --confirm <归档名>` 永久删除（不可恢复，只能删除登记过的归档）。
  删除时默认保留的「最终备份」仍可在超管后台恢复到新账套。
- **安全边界说明**：app 能调用 provisioner，所以按“app 被攻陷时攻击者也能调用”来设计：provisioner 只有新建（限速，每小时默认 20 个，`PROVISIONER_MAX_CREATES_PER_HOUR`）、回滚（只能删本进程 30 分钟内创建、未登记且无任何对象的空 schema）、归档（只接受已登记的非主账套）三个动作，没有归档永久删除 API；唯一 HTTP 物理删除是严格限定为本进程 30 分钟内创建且没有任何对象的空 schema 回滚；建账半途失败的空壳 1 小时后自动归档（不删除）。运行账号仍能逐行增删改业务数据，这一层只能靠异地备份兜底。
- **数据库权限收敛（v2.1.30 历史变更，角色版本 4；v2.1.33 时为版本 5；v2.1.37 时为版本 6）**：每次授权都会先收回运行账号在业务表、序列、schema 上的全部权限，再只授予 SELECT/INSERT/UPDATE/DELETE 与序列 USAGE/SELECT；历史上多给的 TRUNCATE、REFERENCES、TRIGGER、CREATE 等会被清掉。升级时 db 会因版本从 3 变 4 自动重做一次授权；当前角色版本为 8。
- 历史首次启动时，db 日志可能出现一次 `relation "jh_erp_meta.role_schema_metadata" does not exist`，是当时健康检查早于授权完成的现象，不是当前部署的操作指引。

## 数据库角色授权与升级（当前：v2.1.57 / role schema 8）

当前 PostgreSQL 容器由 `database/db-entrypoint.sh` 调用官方入口启动，等待数据库 TCP ready 后核验 `jh_erp_meta.role_schema_metadata`。其版本必须与 `ERP_ROLE_SCHEMA_VERSION=8` 一致；marker 只在版本匹配时作快速路径，缺失/不匹配时事务性重做 grants 并更新 metadata，成功后写 marker。DB healthcheck 验证 metadata 版本；app entrypoint 和 `/api/health` 对照代码内 `src/lib/role-schema-version.json`，版本不符会阻止 app 启动或报告 unhealthy。已经运行的 app 不会因 DB 后续 unhealthy 而自动停止。早期 `database/init/10-application-roles.sh` 与一次性 `db-roles` 服务属于历史流程，不是当前操作步骤。

### NAS 图形界面升级到 v2.1.37 的历史操作（不适用于当前版）

> 以下内容仅供排查 v2.1.37 部署历史使用；不要按此旧版本号或 schema 6 步骤新装/升级。当前部署以本指南顶部的 v2.1.57/schema 8 指引为准。

1. 在 NAS 的 Docker → 项目中先对旧版做一次备份（或在 backup 容器终端执行 `/scripts/backup.sh`），然后停止 app 容器。
2. 用新版文件覆盖项目目录（保留 `.env`、`data/`、`uploads/`、`backups/` 等数据目录），在项目界面点「重新构建/更新」。
3. **一次性清理**：旧版遗留的 `jh-erp-db-roles` 容器（状态 Exited）不会被「重新构建」自动删除（Compose 只提示 orphan）。在容器列表中手动删除它即可，NAS 的“异常”提示随之消失。之后的版本不会再产生该容器。
4. 新版多了一个 `jh-erp-provisioner` 容器，「重新构建/更新」时会自动创建。等 db、provisioner、app 都显示“健康”后再使用（provisioner 会先同步表结构，app 在它健康后才启动）。db 首次升级时会自动重做授权，日志出现「角色授权成功」即可。
5. 修改 `.env` 中的数据库角色口令后，只需在项目界面「重新构建/更新」：db 会检测到授权输入变化并自动重新授权。
6. 单独重启 db 容器时，正在运行的 app 不会自动停止，期间请求会短暂失败、db 恢复后自动重连；如 app 一直不健康，在界面重启 app 即可。

**Compose 新装/升级**：维护窗口先备份并 `docker compose stop app`（已有数据升级时），保留 `.env` 和所有数据目录，确认 bootstrap 账号可访问恢复对象，补齐 runtime/migrator 凭据及版本环境变量，再执行 `docker compose up -d --build`。数据库入口自动应用所需授权，不要执行任何独立角色脚本/服务命令。随后检查 `docker compose ps`、db 与 app 日志及健康状态；不要只凭容器仍在运行判断健康。授权失败或 metadata 版本不匹配时先停止升级并查明原因，不要绕过版本检查。


**纯 Docker**：数据库容器仍须挂载 `./database:/jh-erp-db:ro`，设置 runtime/migrator 和 `ERP_ROLE_SCHEMA_VERSION=8`。必须按本指南第 4 步先启动同镜像 provisioner，再按第 5 步启动 app；app 环境中不得出现 `ERP_MIGRATOR_PASSWORD` 或 `DATABASE_MIGRATOR_URL`。backup 容器需提供角色/版本环境变量并只读挂载 database 目录，以支持恢复后授权。

**恢复**：全量备份恢复流程默认在 restore 成功后对目标 `PGDATABASE` 重做 grants 与 metadata 更新。若只修复授权，不提供备份文件，执行 `PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh`；该模式不读取备份且不运行 restore，仅授权指定数据库。需在 backup 容器提供角色与版本环境变量，并挂载 `./database:/jh-erp-db:ro`。恢复/修复后确认 metadata 版本为 8，再启动 app。运行中的 app 不会因数据库 healthcheck 转为 unhealthy 自动停止。

以上最后一段是 v2.1.37 发布时的历史状态：当时角色 schema 为 6，且未改业务表结构。当前角色 schema 为 8；后续授权设计升级仍须同时更新数据库 metadata 与代码内 `src/lib/role-schema-version.json`，确保 app/DB healthcheck 的期望版本一致；不要仅修改 marker 或 Compose 环境变量。v2.1.25/2.1.27 的 `db-roles` 流程也仅为历史记录。

> 本指南适用于任意 Linux 服务器、VPS 或支持 Docker 的 NAS 环境，同时提供 **Docker Compose 一键编排部署** 与 **纯 Docker 命令行分步部署** 两种完整方案，并逐一详解系统涉及的全部环境变量、挂载卷与网络参数。

## v2.1.26 升级前必读（服务端/电脑版更新；移动端 App 保持 v2.1.25，本轮不构建或发布 App）

**升级步骤（Docker Compose，已有数据）**：

1. 先用旧版本做一次可恢复的加密备份：`docker exec jh-erp-backup /scripts/backup.sh`，确认 `./backups` 里生成了 `.sql.gz.enc`、`.uploads.tar.gz.enc` 及各自的 `.mac`。
2. `docker compose stop app`，用 v2.1.26 源码覆盖程序文件（**保留** `.env`、`data/`、`uploads/`、`tenant-backups/`、`backups/`、`geoip/`、`backup/rclone.conf`）。从 v2.1.23 或更早升级时，还要按下方「v2.1.24 升级前必读」在 `.env` 补齐 `ERP_RUNTIME_USER/PASSWORD`、`ERP_MIGRATOR_USER/PASSWORD`（各用 `openssl rand -hex 32` 生成口令）和当前 bootstrap 配置（通常是 `erp_user`）。本次没有数据库 schema 变更；现有 v2.1.25 App 继续兼容，本次不构建或发布 App。
3. **检查 JWT_SECRET（本版新增的启动前校验）**：`docker compose build app && docker compose run --rm --no-deps --entrypoint node app ./check-jwt-secret.mjs`。输出“校验通过”即可；否则按下面「JWT_SECRET 不合规时」处理。
4. `docker compose up -d --build`。db 容器会因入口包装脚本变化被重建（数据目录不动，已有库不会重新执行初始化脚本），数据库入口会按当前版本自动确保授权，然后启动 app 与 backup。
5. `docker compose ps` 中 app 显示 `(healthy)`（本版新增健康检查，启动约需 1–3 分钟）后完成。

**JWT_SECRET 不合规时**（v2.1.25 起：少于 32 位、含 change / replace / example / placeholder / default / sample / secret / password / please 等占位词、或低熵——不同字符少于 8 个、单一字符占比超过 40%、短片段重复、长串顺序字符——都会被拒绝；app 容器在同步数据库之前以退出码 1 退出，日志以 `[ERP][FATAL]` 说明原因，不再出现“容器在跑但所有请求 500”）：

- 先看 `.env` 里 `DATA_ENCRYPTION_KEY` 是否有值：
  - **有值**：直接执行 `openssl rand -hex 32` 生成新值替换 `JWT_SECRET`，再 `docker compose up -d app`。字段加密不受影响，只是所有用户需要重新登录。
  - **为空**：此时电话、地址、2FA 等敏感字段的加密密钥是从**旧 JWT_SECRET 派生**的。必须先把旧 `JWT_SECRET` 的原值**原样**复制到 `DATA_ENCRYPTION_KEY=`，再把 `JWT_SECRET` 换成 `openssl rand -hex 32` 的新值。顺序反了或漏了这一步，app 会因“已绑定到另一把字段加密密钥”拒绝启动（数据不会被改写，补回旧值即可）。这只保留旧密文可读，旧密文的密钥强度并未提高；更换数据密钥需另行安排经审计的重加密迁移。
- 旧部署若 `JWT_SECRET` 只有 16–31 位：v2.1.23 起字段加密密钥本就要求至少 32 位，因此这类部署必然已配置独立的 `DATA_ENCRYPTION_KEY`，直接换新 `JWT_SECRET` 即可。
- 用 `openssl rand -hex 32` / `openssl rand -base64 32` 生成的值几乎总能通过（实测随机值误拒率约十万分之一，误拒时重新生成即可）。

**v2.1.26 PDF 并发与超时行为**：

- 全局默认同时渲染 2 个、排队 8 个、队列等待上限 20 秒；按租户再按用户公平轮转。每个“租户 ID + 用户 ID”最多 1 个运行任务和 1 个排队任务。队列满、用户名额满或排队超时都返回 429，并附至少 1 秒的 `Retry-After`；队列超时提示与渲染超时不同。请求断开会移除排队项，运行任务释放调度槽并清理临时文件与 Chromium 进程组。
- 已开始的渲染默认硬超时 40 秒，可通过 `.env` 的 `PDF_RENDER_TIMEOUT_MS` 调整（代码范围 1–120 秒）；渲染超时返回 504。前端按 HTTP 状态码显示“分批导出”提示，不读取可能被 OpenResty/frp 替换的错误正文；收到 429 时按 `Retry-After` 自动重试一次，导出期间禁用重复点击。
- 原有请求体上限仍为默认 5MB（`PDF_EXPORT_MAX_BODY_BYTES` 可调至 1–20MB，超过返回 413）；HTML 预扫描仍限制元素数 6 万与嵌套深度 256。净化 worker 默认 5 秒；超时现在也返回 504。其余参数见 `.env.example` 末尾与 `docker-compose.yml`。

**v2.1.25 行为变化（历史）**：

- **PDF 导出**：`/api/export/pdf` 单独限制请求体（默认 5MB，`PDF_EXPORT_MAX_BODY_BYTES` 可调到 1–20MB，超过返回 413），单据 HTML 预扫描元素数（6 万）与嵌套深度（256 层）并在独立 worker 线程中净化（默认 5 秒超时，返回 504）；同时渲染默认 2 个、排队 8 个，排满或同一用户同时导出超过 2 个返回 429。参数见 `.env.example` 末尾。
- **客户接口**：`PATCH /api/customers/:id` 修改 `isActive`（软删除标记）现在与 `DELETE` 相同，需要 `customers.delete` 权限，并校验默认客户与未结清欠款；停用 / 启用请用 `isEnabled`（语义不变）。`isActive`、`isEnabled` 只接受 JSON 布尔值，`"false"`、`0` 等返回 400（以前静默忽略并返回 200）。商品 `PATCH isActive` 同样需要 `products.delete`。
- **全新安装（v2.1.25 历史实现）**：当时 `database/db-entrypoint.sh` 曾以 root 复制 initdb.d 角色脚本；该流程已由后续数据库入口监督器与 metadata 版本核验取代，旧 `database/init/10-application-roles.sh` 和 `db-roles` 服务均已删除。当前安装与升级流程见本指南「数据库角色授权与升级（当前：v2.1.57 / role schema 8）」。
- **备份恢复（v2.1.25 历史实现）**：当时 `restore.sh` 曾与 `db-roles` 共用授权脚本；当前已不再有 `db-roles`，全量 restore 成功后由 restore 脚本按当前版本授权流程更新 grants/metadata。只修复授权时应使用 `PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh`，它不读取备份也不执行 restore。容器挂载与环境变量见本指南「数据库角色授权与升级（当前：v2.1.57 / role schema 8）」。
- **反向代理**：未配置 `PROXY_SHARED_SECRET` 却收到 `X-Forwarded-For` 等转发头时，应用日志每 10 分钟输出一次 `[ERP][WARN]`，提示所有经代理的用户共用同一个限流 / 锁定计数桶；设置了已弃用的 `TRUST_PROXY_HEADERS` 但没有共享密钥时，启动日志也会告警。
- **锁文件**：只保留 npm 的 `package-lock.json`（删除了长期未同步的 `pnpm-lock.yaml` / `pnpm-workspace.yaml`）；请用 `npm ci` 安装依赖。
- **`prisma/seed.ts` 已补回源码包**：仍默认拒绝执行，用法见第二节第 4 小节。
- 无数据库表结构变更；App 最低兼容版本仍为 2.1.15。

## v2.1.24 升级前必读（历史流程）

> v2.1.25 更正：本节原文“全新数据目录会在 PostgreSQL 首次初始化时运行同一幂等脚本”在 v2.1.24 交付包中并不成立（文件权限 0600 导致首次启动失败），“已知示例占位值会阻止启动”实际是进程不退出、所有请求返回 500。两者均已在 v2.1.25 修正，见上一节。

- 本版本不改 Prisma 业务表定义；首次升级会新增 `erp_runtime` / `erp_migrator` 数据库角色，并调整目标 `public`/租户业务对象所有权与权限。升级前先完成并验证可恢复备份，暂停 app 写入，确认当前 bootstrap 账号持有待迁移对象；不要删除或重建 PostgreSQL 数据卷。遇到未知 owner 时迁移会停止，先人工盘点，不要绕过检查。
- 租户 Schema 同步按登记顺序逐个执行，并非跨租户原子事务：若后序租户同步失败，前序租户已完成的 DDL 可能保留。应用会以非零状态退出且不会启动 Next.js，但数据库可能处于部分升级状态；不要仅重启或手工回滚。先停 app，从升级前的数据库与配套附件备份恢复到新的空数据库，核验数据与附件，再修复权限/Schema 根因、恢复后由当前数据库入口/restore 流程自动按 metadata 版本重做授权，最后重试同步并验证健康检查。
- Compose 现有库推荐按顺序执行：`docker compose stop app`，再执行 `docker compose up -d --build`；数据库入口等待 ready 并确保 metadata/grants 后 app 启动。`cp -n .env.example .env` 不会覆盖既有 `.env`，需手动补齐四个 `ERP_RUNTIME_*` / `ERP_MIGRATOR_*` 变量。
- 生产 `JWT_SECRET` 现在必须是唯一随机且至少 32 字符的值，已知示例占位值会阻止启动。若现有密钥已满足要求，不要仅为升级而轮换；轮换会使原有登录会话失效。
- **加密数据兼容**：若已有敏感字段且 `DATA_ENCRYPTION_KEY` 留空，应用会以 `JWT_SECRET` 派生数据加密密钥。轮换 JWT 前，先将旧 `JWT_SECRET` 的原值固定到 `DATA_ENCRYPTION_KEY`，再设置新的随机 `JWT_SECRET`，这样可保留现有数据密钥绑定。若旧值本身是公开占位密钥，这只是避免数据不可读的过渡方案，并未修复旧密文的密钥强度；更换数据密钥必须另行安排经审计的重加密迁移并备份，不能直接改值。
- 经过共享密钥认证的反向代理来源识别只读取 `X-Forwarded-For` 最右侧地址，忽略 `X-Real-IP`。边缘代理必须移除客户端伪造的转发头并设置/追加可信链；不要把用户直接送来的头当成真实地址。

---

## 一、环境准备与目录初始化

1. **确认环境**：Linux (x86_64 / ARM64)，已安装 Docker 20.10+（推荐同时安装 Docker Compose v2）。
2. **解压源码并创建挂载目录**：
   ```bash
   unzip JH-ERP-v2.1.15.zip -d JH-ERP-v2.1.15
   cd JH-ERP-v2.1.15

   # 创建持久化数据目录
   mkdir -p data/pg18 uploads backups restore-uploads tenant-backups geoip

   # 固定 PostgreSQL 18.7-Alpine 镜像内 postgres 用户为 UID/GID 70；仅首次新建的空数据目录执行，既有数据库不要重复 chown。
   sudo chown -R 70:70 data/pg18
   sudo chmod 700 data/pg18

   # 无需 chmod 777：app 容器以 root 启动入口脚本时会自动把 uploads、tenant-backups 交给运行用户 uid 1001 后再降权。
   # 若 NAS 共享目录禁止容器内 chown，再在宿主机执行：sudo chown -R 1001:1001 uploads tenant-backups

   # 创建 rclone 配置文件占位（仅本地加密备份时无需修改内容，但文件必须存在以免挂载成目录）
   cp -n backup/rclone.conf.example backup/rclone.conf
   ```

   登录通知地点定位库为可选项，不随源码包或 Docker 镜像分发。需要启用时，从 [ip2region 官方 data 目录](https://github.com/lionsoul2014/ip2region/tree/master/data) 下载以下两个文件，放到项目根目录的 `geoip/`：
   ```bash
   curl -fL https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb -o geoip/ip2region_v4.xdb
   curl -fL https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb -o geoip/ip2region_v6.xdb
   ```
   **v2.1.15 起也支持 MaxMind GeoLite2-City.mmdb**（可与 ip2region 同时存在）：从 [P3TERX/GeoLite.mmdb Releases](https://github.com/P3TERX/GeoLite.mmdb/releases) 下载 `GeoLite2-City.mmdb`，同样放到项目根目录 `geoip/`（容器内 `/app/geoip/GeoLite2-City.mmdb`），或运行仓库自带脚本 `sh scripts/download-geolite2.sh`（默认下载到 `./geoip/`）。两种库都存在时优先使用 GeoLite2（地点名优先取简体中文 `zh-CN`，没有时用英文）；GeoLite2 无匹配、只有国家级结果（中国大陆 IP 常见）或文件损坏时，自动回退 ip2region。两者都缺失时只显示“未定位”，不影响登录。文件不在 `geoip/` 目录时，可用环境变量 `GEOLITE2_CITY_DB` 指定容器内完整路径（并自行挂载该文件）。替换数据库文件后需重启 app 容器（`docker compose restart app`）才会重新加载。
   ```bash
   curl -fL https://github.com/P3TERX/GeoLite.mmdb/releases/latest/download/GeoLite2-City.mmdb -o geoip/GeoLite2-City.mmdb
   ```
   文件在应用容器内只读挂载为 `/app/geoip/`；安装包已排除此目录。若启用 GeoIP，请通过 NAS SSH 在项目根目录设置 UID/GID 1001 的最小读取权限（目录 `750`、xdb 文件 `640`），使应用容器用户可遍历目录并读取数据库；Compose 和纯 Docker 均不再运行权限 helper，禁止使用 `chmod 777`。如 NAS 使用 ACL，请确保 UID/GID 1001 有目录执行/遍历及文件读取权限。ip2region 数据不定期更新，定位结果只作参考；软件许可不自动代表原始 IP 数据可再分发，分发数据库前请另核对数据许可。
   ```bash
   # 通过 NAS SSH 登录后，在项目根目录运行
   sudo chown 1001:1001 ./geoip
   sudo find ./geoip -maxdepth 1 -type f \( -name '*.xdb' -o -name '*.mmdb' \) -exec chown 1001:1001 {} +
   sudo chmod 750 ./geoip
   sudo find ./geoip -maxdepth 1 -type f \( -name '*.xdb' -o -name '*.mmdb' \) -exec chmod 640 {} +
   ```

---

## 二、全量环境变量参数详解

复制模板创建 `.env` 文件：
```bash
cp .env.example .env
```

以下为系统全部环境变量参数（含 `.env` 外部配置项与容器内部默认参数）：

### 1. 端口与基础运行参数

| 参数名 | 所属容器 | 是否必填 | 默认值 / 示例 | 详细说明与注意事项 |
| --- | --- | --- | --- | --- |
| `APP_PORT` | `app`（宿主机映射） | 选填 | `3000` | 宿主机对外开放端口，映射到容器内 `3000` 端口；可按需改为 `3333`、`8080` 等未占用端口。 |
| `APP_BIND_ADDR` | `app`（宿主机映射） | 选填 | `0.0.0.0` | v2.1.54：宿主机监听地址。默认所有网卡（局域网电脑、Windows 客户端、手机可直连 `http://NAS内网IP:端口`）。只经本机反向代理 / frpc 访问时设为 `127.0.0.1`，局域网将不能直连该端口；也可填 NAS 某个内网网卡的 IP，只在该网卡监听。无论哪种，路由器都不要把该端口转发到公网。 |
| `TZ` | `app` / `backup` | 推荐 | `Asia/Shanghai` | 应用和备份容器时区，影响界面/审计日期和定时备份触发；PostgreSQL 会话独立固定为 UTC，以统一 Prisma `DateTime` 与 SQL `now()`。 |
| `NODE_ENV` | `app` | 固定 | `production` | Next.js 生产运行模式，容器内默认配置，勿改。 |
| `UPLOAD_DIR` | `app` | 固定 | `/app/uploads` | 容器内附件、电子印章与 30 天 Excel 导出记录的存储根路径，与宿主机 `./uploads` 绑定。 |
| `IP2REGION_DB_DIR` | `app` | 可选 | `/app/geoip` | 离线登录地点数据库目录；Compose 将宿主机 `./geoip` 只读挂载到此路径，文件名固定为 `ip2region_v4.xdb`、`ip2region_v6.xdb`，v2.1.15 起可再放 `GeoLite2-City.mmdb`（优先使用）。 |
| `GEOLITE2_CITY_DB` | `app` | 可选 | 留空 | v2.1.15：GeoLite2-City.mmdb 的容器内完整路径；留空时使用 `<IP2REGION_DB_DIR>/GeoLite2-City.mmdb`。 |

### 2. 数据库连接参数

| 参数名 | 所属容器 | 是否必填 | 默认值 / 示例 | 详细说明与注意事项 |
| --- | --- | --- | --- | --- |
| `POSTGRES_USER` | `db` / `backup` | 必填 | `erp_user` | PostgreSQL 初始化及入口授权的 bootstrap 超级用户名；app 不接收该账号。升级时保持现有值，并由当前 bootstrap 账号持有待迁移对象。 |
| `POSTGRES_PASSWORD` | `db` / `backup` | **必填（强密码）** | 32 位以上随机字符 | 只供数据库初始化/入口授权及当前备份容器使用；app 不接收该密码。Compose 会从环境变量安全构造 URL；如值含 `$`、`#` 或空格，请按 Compose 规则引用。 |
| `POSTGRES_DB` | `db` / `app` / `backup` | 必填 | `jh_erp` | 数据库名；多主账号模式在该库内为每个主账号使用独立 Schema。 |
| `ERP_RUNTIME_USER` / `ERP_RUNTIME_PASSWORD` | `app` / `db` / `backup` | 必填 | `erp_runtime` / `openssl rand -hex 32` | 常规 ORM 业务账号；密码须与 bootstrap、迁移账号不同。该角色不能创建数据库、角色或 Schema。 |
| `ERP_MIGRATOR_USER` / `ERP_MIGRATOR_PASSWORD` | `provisioner` / `db` / `backup` | 必填 | `erp_migrator` / 独立 `openssl rand -hex 32` | 仅供数据库授权、provisioner 的 Prisma schema 同步及租户 Schema 操作、backup 恢复授权；app 不接收 migrator 口令。 |
| `ERP_ROLE_SCHEMA_VERSION` | `db` / `backup`（纯 Docker） | 必填 | 当前版本固定为 `8`（v2.1.56 起） | 纯 Docker 的数据库入口和 restore 授权都必须传入此值；Compose 已固定为 `8`。不要自行提高或降低，授权升级需同步更新数据库 SQL、代码期望值和健康检查。 |
| `DATABASE_MIGRATOR_URL` | `provisioner` / `backup` | provisioner 自动构造；backup 仅授权脚本使用 | `postgresql://erp_migrator:…@db:5432/jh_erp?schema=public` | app 不应设置此项；自定义 provisioner 部署时，连接用户名必须为 `ERP_MIGRATOR_USER`。 |
| `DATABASE_URL` | `app` | 可选；Compose 默认由运行账号构造 | `postgresql://erp_runtime:…@db:5432/jh_erp?schema=public` | Prisma 业务运行连接；生产部署使用 `ERP_RUNTIME_USER` / `ERP_RUNTIME_PASSWORD`。纯 Docker 手动提供时，须使用最小权限运行账号并对 URL 保留字符做百分号编码。 |
| `PG_CONNECTION_BUDGET` | `app` | 可选 | `40`（范围 1–90） | 单个 app Node.js 进程允许建立的 PostgreSQL 物理连接总数，跨所有 Schema 连接池共享。每池上限按预算动态限制：public 为 `min(10,max(1,floor(budget/2)))`，每个租户池为 `min(5,max(1,budget-publicMax))`；预算 2 时两类池各 max 1，租户内并行查询会在池内串行排队。空闲连接 1 秒后回收。多 app 实例时，各实例预算相加，再加备份、管理和其他客户端连接，必须低于数据库 `max_connections` 并留出运维余量。 |
| `PG_CONNECTION_WAIT_TIMEOUT_MS` | `app` | 可选 | `15000` 毫秒（范围 100–19999） | 等待进程级 FIFO 连接许可的独立 deadline。超时会从队列移除并以 `PG_CONNECTION_BUDGET_TIMEOUT` 错误码拒绝；连接取消时以 `PG_CONNECTION_BUDGET_CANCELLED` 拒绝，不占用或泄漏许可。该期限短于 `connectionTimeoutMillis=20s`（仅限制取得许可后的 socket 建立）。 |

**数据库角色分离与升级注意**：当前角色授权由 `database/db-entrypoint.sh` 在官方 PostgreSQL 入口启动并 TCP ready 后负责；根据 `jh_erp_meta.role_schema_metadata` 与 `ERP_ROLE_SCHEMA_VERSION=8` 判断是否需事务性重做 grants。marker 仅用于匹配版本的快速路径。DB healthcheck 与 app 的代码内 `src/lib/role-schema-version.json` 期望版本共同防止版本漂移。恢复或升级时对象应由当前 bootstrap 账号持有并转交 migrator；遇到未知 owner 不要绕过检查。全量 restore 默认重授权；backup 容器支持 `RESTORE_GRANTS_ONLY=1` 的仅授权模式。历史 `db-roles` 操作不适用于当前版。当前 backup 容器仍使用 bootstrap 凭据；provisioner 容器持有迁移凭据，app 进程只有运行账号。

### 3. 安全、加密与会话参数

| 参数名 | 所属容器 | 是否必填 | 默认值 / 示例 | 详细说明与注意事项 |
| --- | --- | --- | --- | --- |
| `JWT_SECRET` | `app` | **必填（≥32位）** | `openssl rand -hex 32` | 必须是唯一随机值；v2.1.25 起生产环境拒绝少于 32 位、含占位词或低熵的值，app 启动即退出（退出码 1）并在日志说明原因。更改会使旧会话失效。若 `DATA_ENCRYPTION_KEY` 留空，敏感字段密钥也从此值派生；已有数据的部署请先阅读本节上方的 v2.1.24 升级说明。 |
| `DATA_ENCRYPTION_KEY` | `app` | **强烈推荐（≥32位）** | `openssl rand -hex 32`（或留空使用 JWT） | **应用层敏感字段 AES-256-GCM 独立加密密钥**，自动加密员工 2FA 密钥与手机号、客户/供应商电话与地址/备注、销售单收货电话与配送地址。**上线前定好并离线备份，切勿随意更换**（更换后密钥绑定不符会阻止启动，既有密文需要经审计迁移）；勿含空格或 `$`。留空时使用 `JWT_SECRET` 派生字段密钥。应用只保存版本化 HMAC 指纹，不保存密钥。 |
| `COOKIE_SECURE` | `app` | 可选 | `auto`（默认） | v1.37：`auto` = HTTPS 访问时登录 Cookie 加 Secure，白名单内网的 http 访问不加；`true`/`false` 为强制。一般保持 `auto`，内网和公网都能正常登录。 |
| `HTTP_ALLOWED_CIDRS` | `app` | 可选 | `192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,fd00::/8` | v1.37：允许**明文 http** 访问的来源网段白名单（逗号分隔）。不在名单内的 http 请求整站拒绝（403），提示改用 HTTPS。建议改成实际局域网网段（如 `192.168.1.0/24`），组网（Tailscale `100.64.0.0/10`、ZeroTier 分配的网段）按需加入。默认刻意不含 `127.0.0.0/8` 和 Docker 的 `172.16.0.0/12`，防止 frp 误配成明文转发时公网流量被当成本机放行。被拒绝的来源 IP 会打印在容器日志里（`[ERP][ACCESS]`），便于补白名单。 |
| `PROXY_SHARED_SECRET` | `app` | 公网访问时必填（≥24位） | `openssl rand -hex 24` | v1.37：frpc https2http 插件（或其他在 NAS 上终止 TLS 的反代）转发时附带的共享密钥请求头 `X-JH-Proxy-Secret`。只有带正确密钥的请求才被视为 HTTPS；留空则只能白名单内网 http 访问。 |
| `HTTP_ACCESS_GUARD` | `app` | 可选 | `on` | v1.37：访问守卫总开关。仅排障时临时设 `off`（会关闭 http 白名单），排障后务必改回。 |
| `TRUST_PROXY_HEADERS` | `app` | 可选 | `false` | 已弃用兼容项，当前版本忽略其值，不会授权未认证的 `X-Forwarded-For`。只有携带正确 `PROXY_SHARED_SECRET` 的请求才采用 `X-Forwarded-For` 最右侧地址；边缘代理仍须清理客户端伪造的转发头并维护可信链。 |

**Docker / 内网 HTTP 白名单排障**：默认值刻意不放行 `127.0.0.0/8` 或整个 Docker 私网 `172.16.0.0/12`。如果从另一容器访问应用时被 403，先查看 app 日志中的 `[ERP][ACCESS]` 来源地址，并用 `docker network inspect <项目网络名>` 确认对应网络的实际子网；只把可信的、最窄的 LAN / overlay / Docker 子网加入 `HTTP_ALLOWED_CIDRS`。例如仅在日志确认请求来自专用 `172.20.0.0/24` 且该网络只连接可信服务时，才追加该网段。不要为消除 403 而无差别放行整个 `172.16.0.0/12`；公网仍应走 HTTPS 与 `PROXY_SHARED_SECRET`。本机测试若确认来源确为 loopback，`127.0.0.1/32` 也只应加在隔离测试环境，不要作为生产通用默认值。

### 4. 首次启动初始化

**首次初始化存在先到先得窗口**：在创建首位平台超级管理员前，初始化接口尚未要求登录；数据库事务锁能防止并发创建多名超管，但不能识别哪位请求者是合法所有者。首次上线时应先通过可信内网、组网或 SSH 隧道访问并完成超管初始化，再开放公网入口；不要让空白部署直接暴露在公网等待初始化。

容器入口仅等待数据库并执行 Prisma schema 同步，不执行 `seed`，不创建默认 admin/staff/平台超管账号，也不注入任何账号密码环境变量。schema 同步后，Next.js Node 服务在接收请求前先建立或校验 `public` 与现有租户 schema 的密钥绑定。首次部署后通过登录页的一次性平台超管引导创建强密码并绑定 2FA；再由平台超管建立业务主账号。v2.1.9 新增可空 `SystemSetting.salesPriceHintFields` 字段，从 v2.1.8 升级会由标准 schema 同步自动补齐，不删除或重写业务数据；升级前仍应按现有流程备份。PostgreSQL 18 部署约束不变，不提供 1.x 数据目录迁移。

`prisma/seed.ts` 仅作为人工维护/初始化工具，默认拒绝执行；仅在人工审阅并明确设置 `MANUAL_SEED=1` 与 `SEED_ADMIN_PASSWORD`（至少 12 位）时运行，密码不写日志。不可将它接入自动容器启动。

人工运行 seed 时应从项目根目录启动，使脚本读取该目录的 `.env`，并确保与运行应用时使用同一份密钥配置；显式导出的进程环境变量优先于 `.env`，请先排除冲突值。实际生效的 `DATA_ENCRYPTION_KEY`（若未设置则为 `JWT_SECRET`）必须至少 32 个字符。**必须先启动一次已完成 schema 同步的应用**：seed 只读核验 `public` schema 中由应用建立的版本化指纹，不会自行建立或替换绑定；缺少绑定、密钥错误或记录版本异常时，会在第一笔业务写入前退出。

**密钥恢复**：如应用报告绑定不匹配，先恢复最初使用的 `DATA_ENCRYPTION_KEY`；如果一直使用 JWT 回退，则恢复当时的 `JWT_SECRET`。不要删除或手工改写 `encryption_key_bindings`。若原密钥丢失，应恢复与其配套的数据库和密钥备份；没有可用密钥备份时，只能在维护窗口执行经审计的专用重加密迁移（用旧密钥解密、用新密钥重新加密，并在迁移完成后更新指纹）。如果无法解密旧密文，停止服务并从匹配备份恢复，不能通过更换数据库指纹来绕过保护。

### 5. 定时加密备份容器参数

| 参数名 | 所属容器 | 是否必填 | 默认值 / 示例 | 详细说明与注意事项 |
| --- | --- | --- | --- | --- |
| `BACKUP_ENCRYPTION_KEY` | `backup` | **必填（强口令）** | `openssl rand -hex 32` | AES-256-CBC 加密及 HMAC-SHA256 完整性认证口令。恢复时须使用同一口令并保留 `.sql.gz.enc` 与对应 `.mac` 文件；无 MAC 的旧格式备份默认拒绝恢复。 |
| `BACKUP_ALERT_SECRET` | `app` / `backup` | **必填（独立随机密钥）** | `openssl rand -hex 32` | 备份容器通过 HMAC-SHA256 向应用内部 API 提交失败事件；两个容器必须使用同一个值，且不得与数据库、JWT 或备份加密密钥复用。Compose 会在缺少该值时拒绝启动。 |
| `BACKUP_RETENTION_DAYS` | `backup` | 选填 | `30` | 本地 `./backups` 目录加密备份文件自动保留天数，超期自动清理。 |
| `BACKUP_CRON` | `backup` | 选填 | `0 3 * * *` | 定时备份 Cron 表达式（默认每天凌晨 03:00 执行）。 |
| `RCLONE_REMOTE` | `backup` | 选填 | 留空 `""` | 留空仅做本地加密备份；如需同步云端 S3/WebDAV，先配置 `backup/rclone.conf`，再填如 `s3backup:my-bucket/jh-erp`。 |
| `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` | `backup` | Compose 自动映射；纯 Docker 必填 | `db` / `5432` / 同上 | `pg_dump` / `psql` 连接数据库容器所用参数。 |
| 备份任务状态 | `backup` | — | — | 未设置 `RCLONE_REMOTE` 时会明确输出“本地备份成功，远端异地备份未配置”；设置远端但配置文件缺失、为空、仍为示例或 rclone 同步/清理失败时，脚本以非零状态失败，不输出任务成功标记。失败会携带短时 HMAC 签名请求应用内部 API，由平台通知中心当前启用的渠道转发；API 拒绝或渠道未送达时，backup 日志会明确提示未送达。低磁盘告警是非阻断提示：通知发送失败只记录 WARN，不会中止备份。检查 `docker compose logs backup` 与平台「通知中心」配置。失败详情不打印密钥或环境变量。 |

> **一键生成 6 把独立随机密钥**：
> ```bash
> echo "ERP_RUNTIME_PASSWORD=$(openssl rand -hex 32)"
> echo "ERP_MIGRATOR_PASSWORD=$(openssl rand -hex 32)"
> echo "JWT_SECRET=$(openssl rand -hex 32)"
> echo "DATA_ENCRYPTION_KEY=$(openssl rand -hex 32)"
> echo "BACKUP_ENCRYPTION_KEY=$(openssl rand -hex 32)"
> echo "BACKUP_ALERT_SECRET=$(openssl rand -hex 32)"
> ```

---

## 三、目录挂载与网络架构说明

| 宿主机路径 | 容器内路径 | 挂载容器 | 权限 | 说明 |
| --- | --- | --- | --- | --- |
| `./data/pg18` | `/var/lib/postgresql` | `jh-erp-db` | 读写 | PostgreSQL 18 全部业务数据（含所有主账号的独立 Schema） |
| `./uploads` | `/app/uploads` | `jh-erp-app` | 读写 | 商品图片、单据附件、电子印章及近 30 天 Excel 导出缓存 |
| `./geoip` | `/app/geoip` | `jh-erp-app`（只读） | NAS SSH 设置目录所有者 UID/GID `1001:1001`、目录 `750`、xdb `640`；app 只读(`ro`) | 管理员从 ip2region 官方仓库下载的 IPv4/IPv6 `.xdb`；不进源码包和镜像，未配置时地点会显示“未定位” |
| `./backups` | `/backups` | `jh-erp-backup` | 读写 | 每日定时生成的 `jh_erp_YYYYMMDD_HHMMSS.sql.gz.enc`（数据库）与 `jh_erp_YYYYMMDD_HHMMSS.uploads.tar.gz.enc`（附件，v1.50 起）加密备份及各自的 `.mac` 认证标签 |
| `./uploads` | `/uploads` | `jh-erp-backup` | 只读(`ro`) | v1.50 起附件（商品图片、电子印章、PDF 等）随数据库一起加密备份；图片缩略图缓存 `.image-cache` 不备份（可再生成） |
| `./restore-uploads` | `/restore-uploads` | `jh-erp-backup` | 读写 | 恢复附件时的空白目标目录；恢复后停 app，再用它整体替换 `./uploads` |
| `./backup/rclone.conf` | `/config/rclone/rclone.conf` | `jh-erp-backup` | 只读(`ro`) | 可选云端异地同步配置文件（默认占位文件，不做云备份无需修改）。v2.1.54 起 backup 容器启动时复制一份给运行用户（UID 1001），**修改该文件后需重启 backup 容器**才生效 |

* **网络隔离**：app、db、backup 运行在独立的桥接网络（`erp_internal`）中。**PostgreSQL 的 `5432` 端口绝不映射到宿主机**，仅暴露 `app` 容器的 `${APP_PORT}:3000`。

> **安全取回备份**：备份归档是加密文件，须连同对应 `.mac` 认证标签和 `BACKUP_ENCRYPTION_KEY` 一并安全保管。备份容器会限制目录/文件权限（通常为 `700`/`600`）；若普通账号遇到 `Permission denied`，先查看 `sudo ls -ld ./backups`，再用 `sudo cp ./backups/<归档文件> ./backups/<归档文件>.mac <安全目录>/`，或对归档与 `.mac` 分别执行 `sudo docker cp jh-erp-backup:/backups/<文件名> <安全目录>/`。不要用 `chmod 777` 放宽密文权限。

---

## 四、部署方式一：Docker Compose 一键部署（推荐）

在 `JH-ERP` 目录配好 `.env` 后，直接执行：

```bash
# 构建镜像并启动 app、db、backup
docker compose up -d --build
```

验证容器运行状态与健康检查：
```bash
docker compose ps
docker compose logs -f --tail=100 app
```

看到 `jh-erp-db` 为 `(healthy)`、`jh-erp-app` 与 `jh-erp-backup` 均为 `Up` 即启动完成。GeoIP 为可选项；未配置 `.xdb` 时应用仍可正常启动，登录地点显示未定位。已配置 GeoIP 时，请按第一节在 NAS SSH 中为 UID/GID 1001 设置读取权限。

---

## 五、部署方式二：纯 Docker 命令行分步部署（不依赖 Compose）

如果你的环境只有 `docker` CLI 没有 `docker compose`，可按以下 5 步完整手动部署。不要把 `POSTGRES_USER` / `POSTGRES_PASSWORD` 传给 app；它们只供数据库初始化、角色配置和当前备份容器使用。`ERP_TENANT_LOGIN_SECRET` 则必须在 app、provisioner、db、backup 中保持一致；首次部署前用 `openssl rand -hex 32` 生成并存入 `.env`，之后勿丢失。更换它会轮换全部租户角色密码，须先用新值重建/启动 db 完成角色授权，再启动 provisioner 与 app。

### 第 1 步：创建隔离内网并加载 `.env`

```bash
cd JH-ERP
set -a && source .env && set +a

docker network create jh_erp_internal
```

### 第 2 步：构建应用镜像与备份镜像

```bash
# 构建 Web 应用镜像
docker build -t jh-erp-app:latest .

# 构建加密备份容器镜像
docker build -t jh-erp-backup:latest ./backup
```

### 第 3 步：启动 PostgreSQL 18.7 / Alpine 3.24 数据库容器（仅内网可见，不映射 5432）

```bash
docker run -d \
  --name jh-erp-db \
  --restart unless-stopped \
  --network jh_erp_internal \
  --network-alias db \
  --security-opt no-new-privileges:true \
  -e TZ=Asia/Shanghai \
  -e POSTGRES_USER="${POSTGRES_USER}" \
  -e POSTGRES_PASSWORD="${POSTGRES_PASSWORD}" \
  -e POSTGRES_DB="${POSTGRES_DB}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" \
  -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" \
  -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_ROLE_SCHEMA_VERSION=8 \
  -v "$(pwd)/data/pg18:/var/lib/postgresql" \
  -v "$(pwd)/database:/jh-erp-db:ro" \
  --entrypoint /bin/sh \
  postgres:18.7-alpine3.24 \
  /jh-erp-db/db-entrypoint.sh postgres -c timezone=UTC
```

```bash
# 等待角色版本元数据达到当前版本后再启动 provisioner；pg_isready 只表示 PostgreSQL 接受连接
ready=0
for _ in $(seq 1 150); do
  if docker exec jh-erp-db sh -c '
    actual="$(PGPASSWORD="$POSTGRES_PASSWORD" psql --no-psqlrc -XAtq \
      -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
      -c "SELECT schema_version FROM jh_erp_meta.role_schema_metadata WHERE id = 1" 2>/dev/null)" &&
    [ "$actual" = "$ERP_ROLE_SCHEMA_VERSION" ]
  '; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || { echo '数据库角色元数据未达到预期版本；不要启动 provisioner'; docker logs --tail=100 jh-erp-db; exit 1; }
```

**当前版本说明**：`db-entrypoint.sh` 负责 PostgreSQL 启动与版本化授权；`database/init/10-application-roles.sh` 已删除，不再手工启动角色脚本。上面的轮询会等到 `jh_erp_meta.role_schema_metadata` 达到 `ERP_ROLE_SCHEMA_VERSION=8`，再继续启动 provisioner；无需独立角色配置步骤。

### 第 4 步：启动内部 provisioner 容器（先于 app）

provisioner 使用与 app 相同的 `jh-erp-app:latest` 镜像，但只在隔离网络内部监听 3001，不映射宿主机端口。它负责首次表结构同步和新账套 schema 操作；**只有这个容器持有 migrator 口令**。

```bash
docker run -d \
  --name jh-erp-provisioner \
  --init \
  --restart unless-stopped \
  --network jh_erp_internal \
  --security-opt no-new-privileges:true \
  -e TZ=Asia/Shanghai \
  -e NODE_ENV=production \
  -e ERP_SERVICE_MODE=provisioner \
  -e POSTGRES_HOST=db \
  -e POSTGRES_PORT=5432 \
  -e POSTGRES_DB="${POSTGRES_DB}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" \
  -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e JWT_SECRET="${JWT_SECRET}" \
  -e PROVISIONER_MAX_CREATES_PER_HOUR="${PROVISIONER_MAX_CREATES_PER_HOUR:-20}" \
  jh-erp-app:latest

# 等待首次 schema 同步完成且内部健康探针可用；最长约 5 分钟
ready=0
for _ in $(seq 1 150); do
  if docker exec jh-erp-provisioner node -e "fetch('http://127.0.0.1:3001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || { echo 'provisioner 未就绪；不要启动 app，请先检查容器日志'; docker logs --tail=100 jh-erp-provisioner; exit 1; }
```

### 第 5 步：启动 JH-ERP 应用容器（不含 migrator 凭据）

如果启用 GeoIP，请先按第一节通过 NAS SSH 将 `geoip/` 及 `.xdb` 文件的所有者设为 `1001:1001`、目录设为 `750`、文件设为 `640`。app 保留 GeoIP 只读挂载。以下命令仅传 runtime 凭据与内部 provisioner URL；不得加入 `ERP_MIGRATOR_PASSWORD` 或 `DATABASE_MIGRATOR_URL`。

应用容器必须启用 Docker 的 init（Compose 已设置 `init: true`，手动运行使用 `--init`），以回收 PDF 渲染的 Chromium 孤儿子进程。

```bash
docker run -d \
  --name jh-erp-app \
  --init \
  --restart unless-stopped \
  --network jh_erp_internal \
  --security-opt no-new-privileges:true \
  -p "${APP_BIND_ADDR:-0.0.0.0}:${APP_PORT:-3000}:3000" \
  -e TZ=Asia/Shanghai \
  -e NODE_ENV=production \
  -e POSTGRES_HOST=db \
  -e POSTGRES_PORT=5432 \
  -e POSTGRES_DB="${POSTGRES_DB}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" \
  -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_SCHEMA_PROVISIONER_URL=http://jh-erp-provisioner:3001 \
  -e DATABASE_URL="postgresql://${ERP_RUNTIME_USER}:${ERP_RUNTIME_PASSWORD}@db:5432/${POSTGRES_DB}?schema=public" \
  -e JWT_SECRET="${JWT_SECRET}" \
  -e BACKUP_ALERT_SECRET="${BACKUP_ALERT_SECRET}" \
  -e DATA_ENCRYPTION_KEY="${DATA_ENCRYPTION_KEY}" \
  -e PG_CONNECTION_BUDGET="${PG_CONNECTION_BUDGET:-40}" \
  -e PG_CONNECTION_WAIT_TIMEOUT_MS="${PG_CONNECTION_WAIT_TIMEOUT_MS:-15000}" \
  -e COOKIE_SECURE="${COOKIE_SECURE:-auto}" \
  -e HTTP_ALLOWED_CIDRS="${HTTP_ALLOWED_CIDRS:-192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,fd00::/8}" \
  -e PROXY_SHARED_SECRET="${PROXY_SHARED_SECRET:-}" \
  -e UPLOAD_DIR=/app/uploads \
  -e IP2REGION_DB_DIR="${IP2REGION_DB_DIR:-/app/geoip}" \
  -v "$(pwd)/uploads:/app/uploads" \
  -v "$(pwd)/geoip:${IP2REGION_DB_DIR:-/app/geoip}:ro" \
  jh-erp-app:latest
```

### 第 6 步：启动每日定时 AES-256 加密备份容器

```bash
docker run -d \
  --name jh-erp-backup \
  --init \
  --restart unless-stopped \
  --network jh_erp_internal \
  --security-opt no-new-privileges:true \
  --cap-drop ALL \
  --cap-add CHOWN --cap-add FOWNER --cap-add DAC_READ_SEARCH --cap-add SETUID --cap-add SETGID \
  -e TZ=Asia/Shanghai \
  -e PGHOST=db \
  -e PGPORT=5432 \
  -e PGUSER="${POSTGRES_USER}" \
  -e PGPASSWORD="${POSTGRES_PASSWORD}" \
  -e PGDATABASE="${POSTGRES_DB}" \
  -e BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY}" \
  -e BACKUP_ALERT_SECRET="${BACKUP_ALERT_SECRET}" \
  -e BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}" \
  -e BACKUP_CRON="${BACKUP_CRON:-0 3 * * *}" \
  -e RCLONE_REMOTE="${RCLONE_REMOTE:-}" \
  -e ERP_RUNTIME_USER="${ERP_RUNTIME_USER}" \
  -e ERP_RUNTIME_PASSWORD="${ERP_RUNTIME_PASSWORD}" \
  -e ERP_MIGRATOR_USER="${ERP_MIGRATOR_USER}" \
  -e ERP_MIGRATOR_PASSWORD="${ERP_MIGRATOR_PASSWORD}" \
  -e ERP_TENANT_LOGIN_SECRET="${ERP_TENANT_LOGIN_SECRET}" \
  -e ERP_ROLE_SCHEMA_VERSION=8 \
  -v "$(pwd)/backups:/backups" \
  -v "$(pwd)/uploads:/uploads:ro" \
  -v "$(pwd)/restore-uploads:/restore-uploads" \
  -v "$(pwd)/database:/jh-erp-db:ro" \
  -v "$(pwd)/backup/rclone.conf:/config/rclone/rclone.conf:ro" \
  jh-erp-backup:latest
```

当前角色版本为 8。`ERP_TENANT_LOGIN_SECRET` 必须配置在 backup 环境中，供全量恢复与 `RESTORE_GRANTS_ONLY=1` 在授权后按目标数据库名重建租户 LOGIN 凭据；恢复完成后再启动 provisioner/app。

---

## 六、公网 HTTPS 访问配置（v1.37 起）

v1.37 的访问规则：

1. **应用端口（默认 3000）只给局域网 / 组网用，严禁在路由器上端口转发到公网。**
2. 明文 http 只有来源 IP 在 `HTTP_ALLOWED_CIDRS` 白名单里才能访问；其他来源的 http 请求整站返回 403。
3. 公网一律走 HTTPS，且**证书放在 NAS 上**，由 NAS 端解密；中转用的 VPS 只转发加密流量，看不到内容。NAS 端转发进应用时带上 `PROXY_SHARED_SECRET`，应用据此认定这是 HTTPS 请求，并给登录 Cookie 加 Secure。

### 方案 A（推荐，NAS 不能跑 Nginx 时）：frpc https2http + VPS 透传

```
浏览器 ──HTTPS──> VPS:443 (OpenResty stream，按域名原样转发，不解密)
        ──> frps vhostHTTPSPort ──frp 隧道(TLS)──> NAS 上 frpc（用 NAS 上的证书解密）
        ──> http://127.0.0.1:3000（附带 X-JH-Proxy-Secret）
```

**1. NAS：申请证书。** 用 acme.sh 的 DNS 验证（不需要开放 80 端口），例如阿里云 DNS：

```bash
export Ali_Key="..." Ali_Secret="..."
acme.sh --issue --dns dns_ali -d erp.yourdomain.com
acme.sh --install-cert -d erp.yourdomain.com \
  --fullchain-file /volume1/docker/frpc/certs/fullchain.pem \
  --key-file       /volume1/docker/frpc/certs/privkey.pem \
  --reloadcmd      "docker restart frpc"
```

> frpc 只在启动时读取证书，所以续期后要重启 frpc（上面的 `--reloadcmd` 已处理）。

**2. NAS：frpc.toml**

```toml
serverAddr = "VPS 公网 IP"
serverPort = 7000
auth.token = "与 frps 相同的强随机 token"
transport.tls.enable = true

[[proxies]]
name = "jh-erp"
type = "https"
customDomains = ["erp.yourdomain.com"]

[proxies.plugin]
type = "https2http"
localAddr = "127.0.0.1:3000"
crtPath = "/certs/fullchain.pem"
keyPath = "/certs/privkey.pem"
# 必须与 .env 的 PROXY_SHARED_SECRET 完全一致；frpc 会覆盖客户端自带的同名头，外部无法伪造
requestHeaders.set.x-jh-proxy-secret = "PROXY_SHARED_SECRET 的值"
# 不要设置 hostHeaderRewrite，否则系统的 CSRF 同源校验会拦截所有保存操作
```

**3. VPS：frps.toml**

```toml
bindPort = 7000
vhostHTTPSPort = 8443
auth.token = "与 frpc 相同的强随机 token"
```

云服务器安全组只放行 443 和 7000，**不要放行 8443**（只给本机 OpenResty 用）。

**4. VPS：OpenResty 用 stream 模块按域名透传（不解密）**

在 `nginx.conf` 顶层（与 `http {}` 同级）加入：

```nginx
stream {
    map $ssl_preread_server_name $sni_upstream {
        erp.yourdomain.com   127.0.0.1:8443;   # 进销存 → frps，原样透传
        default              127.0.0.1:4443;   # 其他站点 → OpenResty 自己的 https
    }
    server {
        listen 443;
        listen [::]:443;
        ssl_preread on;
        proxy_pass $sni_upstream;
    }
}
```

VPS 上原有的其他 HTTPS 站点把 `listen 443 ssl` 改成 `listen 127.0.0.1:4443 ssl`。注意：这样改后其他站点看到的来源 IP 会变成 127.0.0.1，如需真实 IP 请在 stream 与 http 两侧同时开启 `proxy_protocol`。

**5. NAS：.env**

```ini
PROXY_SHARED_SECRET=（openssl rand -hex 24 生成，与 frpc 里的一致）
COOKIE_SECURE=auto
HTTP_ALLOWED_CIDRS=192.168.1.0/24,100.64.0.0/10   # 改成你实际的局域网 / 组网网段
```

修改后执行 `docker compose up -d` 重建 app 容器。

**6. 局域网 / 组网访问**：继续用 `http://NAS-IP:3000`，来源 IP 在白名单内即可登录；组网（Tailscale、WireGuard、ZeroTier）隧道本身是加密的。局域网内如果有访客或不可信设备，请把访客 Wi-Fi 与办公网络隔离。**不建议**为局域网配置会让浏览器弹红色警告的自签证书。

**自检清单**

- 公网 `https://erp.yourdomain.com` 能登录；浏览器开发者工具里 `erp_session` Cookie 带 `Secure`。
- 公网 `http://VPS-IP:8443`、`http://你的公网IP:3000` 均无法访问（前者应被防火墙拦截，后者路由器不应有端口转发）。
- 用手机 4G 访问 `http://NAS 的公网地址:3000`（如有）应返回 403「请使用 HTTPS 访问」。
- 容器日志出现 `[ERP][ACCESS] 拒绝明文 http 访问：来源 x.x.x.x` 时，确认该来源是否是自己的内网设备，是则加入白名单。

### 方案 B：在 NAS 本机运行 Caddy / Nginx 终止 TLS

若 NAS 能运行反代，同样把证书放在 NAS 上，并在转发时加上共享密钥头：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-JH-Proxy-Secret "PROXY_SHARED_SECRET 的值";
    client_max_body_size 30m;
}
```

```caddyfile
erp.yourdomain.com {
    reverse_proxy 127.0.0.1:3000 {
        header_up X-JH-Proxy-Secret "PROXY_SHARED_SECRET 的值"
        header_up X-Forwarded-For {remote_host}
    }
}
```

> **不推荐**在 VPS 上的 Nginx/OpenResty 解密后再经 frp 明文转发：那样 VPS 能看到全部业务数据和登录 Cookie。若确实只能这样做，VPS 就必须和 NAS 一样被当作可信设备来加固。

> **说明**：系统内置 CSRF 同源校验，反向代理必须透传原始 `Host`（frpc https2http 默认保持原值，不要设置 hostHeaderRewrite）。

---

## 七、首次登录与初始化

v1.17.1 起不会自动创建业务账号或种子数据。部署完成后访问登录页面，使用一次性超级管理员网页引导自行设置超管账号、至少 10 位强密码并绑定 2FA。首位平台超管创建后，引导永久关闭。随后在独立平台管理界面创建业务主账号，进入新账套后再按需添加员工。

不要查找 `.env` 默认密码；项目不设置、输出或记录任何默认明文账号密码。v2.1.6 可直接承接 v2.1.5 数据（本次无数据库结构变更）；v2.1.5 可直接承接 v2.1.4 数据；v2.1.4 可承接 v2.1.3 数据；v2.1.3 可承接 v2.1.2 数据；v2.1.2 可承接 v2.1.1 数据；v2.1.1 也可承接 v2.1.0 数据；1.x 仍不兼容且不提供就地迁移。需要保留既有数据时，严禁删除或替换数据库、附件、备份目录。

> **员工账号与角色（重要）**：普通员工（STAFF）账号在未分配自定义角色时，默认没有任何列表与功能权限，登录后访问商品、客户、销售等列表会返回 403「权限不足」。请管理员先在账套内创建自定义角色、按需勾选权限，再把角色分配给员工账号，员工才能正常使用。此为默认拒绝的安全策略，与旧版本「未分配角色也可直接查看列表」的行为不同；从旧版本升级后，请逐一检查既有员工账号的角色分配，避免员工突然无法使用。

## 八、日常运维与灾备命令

```bash
# 更新代码后重建应用容器（Docker Compose 方式，不影响数据库数据）
docker compose up -d --build --force-recreate app

# 更新代码后重建应用容器（纯 Docker 方式）
docker build -t jh-erp-app:latest .
docker rm -f jh-erp-app
# 再执行第五节「第 5 步」的 runtime/migrator docker run 命令即可；不要传 POSTGRES_USER/PASSWORD

# 解除连续输错 5 次触发的 15 分钟防爆破登录锁定
docker exec jh-erp-db psql -U erp_user -d jh_erp -c "DELETE FROM login_attempts;"

# 手动立即执行一次全库加密并带 HMAC-SHA256 完整性认证的备份（包含所有主账号的 Schema）
docker exec jh-erp-backup /scripts/backup.sh

# 恢复脚本只接受带 .mac 的认证备份，并拒绝向非空数据库合并或覆盖
# 请先停止 app，在全新空数据库/隔离实例中恢复、检查后再切换；脚本不会删除现有数据
docker exec -it jh-erp-backup /scripts/restore.sh /backups/jh_erp_YYYYMMDD_HHMMSS.sql.gz.enc
# 当前版本：全量恢复成功后自动重做 grants 与 metadata；先确认数据库 metadata 版本为 8、db/app 健康后再开放服务。
# 恢复到另一个空库核对时：docker exec -e PGDATABASE=jh_erp_restore jh-erp-backup /scripts/restore.sh <备份文件>（该库需先 CREATE DATABASE）。
# 整库灾备（替换主库）：停 app → 换一个空的 data/pg18 → docker compose up -d db → 在 app 启动前执行上面的 restore.sh → docker compose up -d
# v1.50 起：同一时间戳的附件备份（.uploads.tar.gz.enc）会先解密并解包到空目录内的临时暂存区；只有附件预检成功后才恢复数据库，坏包会在数据库未修改时失败
# 数据库恢复成功后，附件暂存内容才发布到 ./restore-uploads；如发布中断，日志会保留暂存路径供人工完成
# 确认无误后整体替换附件目录；备份容器只读挂载该目录，必须重建/重启以刷新挂载视图：
# docker compose stop app backup
# mv uploads uploads.old && mv restore-uploads uploads && mkdir restore-uploads
# docker compose up -d --force-recreate backup app
```


## 附件上传排障（v1.51.2）

* 上传提示「找不到上传接口（HTTP 404）」：部署的代码缺少 `src/app/api/uploads`。v1.51.1 及更早的 `.dockerignore`（`**/uploads`）和 `.gitignore`（`uploads/`）会把它当成附件目录一起排除；v1.51.2 已改为只排除根目录的 `/uploads`，构建时也会检查该接口是否存在。
* 上传提示「附件目录没有写入权限」：容器以 root 启动后会自动把 `./uploads` 交给运行用户（uid 1001）再降权运行；如果 NAS 共享目录不允许 chown，请在宿主机执行 `chown -R 1001:1001 ./uploads`。启动日志里出现 `[ERP][ERROR] 附件目录 … 不可写` 也是同一原因。
* 上传提示「HTTP 413」：文件超过了 frp / 反向代理的请求体上限，需在代理侧调大（应用本身单文件上限 10MB）。

## 单元测试（v1.51.7）

在源码根目录、Docker daemon 可用时运行：

```bash
docker compose -f docker-compose.test.yml run --build --rm test
```

该入口使用 Node 24 容器（含 Bash）、锁文件安装依赖并生成 Prisma Client；TypeScript 与 MJS 两批测试都会执行，最后统一汇总结果，任一批失败都会返回非零状态。若需本机运行，先执行 `npm ci` 与 `npx prisma generate`，再运行 `npm run test:unit`。

v1.51.6 另覆盖空数据库缺少有效字段加密密钥时 seed 在访问数据库前拒绝、混合正常/损坏密文的逐字段显式标记、错误标记不泄露原密文且禁止写回，以及损坏 TOTP 密钥时登录拒绝。

v1.51.7 覆盖应用为新空 schema 建立指纹绑定、正确密钥通过、不同但长度合规的密钥被拒绝、旧库密文须先验证再绑定、错误密钥失败时不建立绑定或执行 seed 业务写入；并保留严格解密、损坏标记禁止写回和 TOTP 损坏拒绝。生产启动顺序是 schema push → Node app 启动绑定校验 → 可选人工 seed；seed 只读验证绑定，不能成为绑定的首个写入者。

### 真实 HTTP E2E 测试（仅限一次性测试环境）

`scripts/e2e/` 中的套件会通过真实 HTTP API 写入测试账套、商品、单据、库存和资金数据；必须使用可丢弃的测试数据库、隔离的测试备份目录/附件目录，严禁连接生产库。每个脚本头部列出所需账号、服务地址和路径变量；采购退货套件会消耗测试资金账户余额，重复运行前需重置或重新 seed 测试库。双实例套件要求两个同版本 app 实例共享同一临时数据库。若多个套件连续复用同一测试账套，要清理测试产生的 `device_sessions` 和登录锁定/限流记录，或重置测试库；若后续登录因设备数或限流被拒，是安全策略正常生效，不应误判为业务缺陷，也不要通过关闭安全限制绕过。

运行 `e2e-superadmin.mjs` 时，必须在被测 **app 服务端** 启动前设置 `TENANT_BACKUP_CHECK_INTERVAL_MS=30000`（最小合法间隔），不能只给运行 E2E 脚本的 shell 设置；脚本三轮自动备份轮询每轮最多等待约 100 秒。若使用默认 5 分钟间隔，后续轮询可能因等待窗口不足而假失败。


## 十、超级管理员：注册邀请码、删除账套验证、账套定时备份（v1.52.0）

### 1. 注册邀请码（有效期 + 次数）
* 超管控制台「主账号与注册管理」：开启「允许自主注册」后，可勾选「注册时必须填写邀请码」。
* 「注册邀请码」列表里新建邀请码：可留空自动生成 8 位码，选有效期（永久 / 1、3、7、30、90 天 / 指定截止时间）和可用次数（不限或 N 次）。每注册成功一个账套扣一次，并发注册不会超用；注册失败会退还次数。
* 邀请码可随时停用、启用、删除；同一 IP 连续输错 10 次邀请码锁定 15 分钟。
* 升级时，旧版的单一邀请码会自动迁移为一条「不限次数、永久有效」的邀请码，并自动开启「必须邀请码」，注册行为与升级前一致。

### 2. 删除账套
* 必须输入主账号标识、超级管理员登录密码；超管已开启 2FA 时还要输入动态口令。错误次数与超管登录共用锁定计数。
* 默认勾选「删除前保留一份最终备份」，删除后仍可在「账套备份与恢复」里把它恢复到一个新建的账套。

### 3. 账套定时全量备份（只有超级管理员可见）
* 超管控制台「账套备份与恢复」：每个账套单独设置是否开启、备份间隔（6/12/24/48 小时、每周或自定义 1~720 小时）和保留份数（1~100）。超过份数自动删除时间最早的定时备份，循环进行。
* 内容：该账套数据库里除审计日志、登录锁定以外的全部数据（含员工账号、角色、设置、打印模板）和全部附件。文件用 AES-256-GCM 加密（密钥由 DATA_ENCRYPTION_KEY 派生，换密钥后旧备份无法恢复），附件按文件去重存放。
* 账套管理员看不到这些备份，也没有任何接口能访问。
* 账套管理员执行「系统初始化」或「导入 JSON 备份」前，系统会自动另存一份备份；这类备份和手动备份、恢复前备份、删除前备份都**不参与轮换**，只能由超管手动删除。所以账套初始化后反悔，可以找超管恢复。
* 恢复：可恢复到原账套，也可恢复到另一个账套（例如原账套已删除时先新建一个）。恢复需要超管密码（+2FA），恢复前自动另存一份当前数据，恢复后该账套所有人需要重新登录；审计日志保留不动。
* 存放位置：容器内 `/app/tenant-backups`，对应宿主机 `./tenant-backups`（docker-compose 已挂载，入口脚本自动授权给运行用户；若 NAS 不允许 chown，执行 `chown -R 1001:1001 ./tenant-backups`）。该目录不可写时，账套初始化/导入会被拒绝，以免没有备份就清空数据。
* 这个目录与原有的整库异地备份（backup 容器）是两套机制；如需把账套备份也同步到异地，可把 `./tenant-backups` 加入你的 NAS 备份或 rclone 同步。
* 定时检查每 5 分钟一次（`TENANT_BACKUP_CHECK_INTERVAL_MS` 可调，最小 30 秒）；`TENANT_BACKUP_SCHEDULER=off` 可关闭定时任务。停用的账套暂停定时备份。


## 十一、2.1.4 部署与升级说明

* v2.1.4 使用 Next.js 16、Prisma 7 与 PostgreSQL 18。本版本不改数据库结构或商品 API 契约；从 v2.1.3 升级时保留既有项目目录、`.env`、数据库与附件，只更新应用代码/镜像并按既有 Compose 项目重建 app。**不要清理或覆盖持久化目录。**从 1.x 升级仍不受支持。
* 本版本对齐官方 E2E 商品创建用例与既有主单位必填契约，新增真实 React 表单回归，并确保源码 ZIP 排除 v2.0.0 以下测试报告；不改变 Excel 导入的“件”默认行为或已有商品更新逻辑。
* 仅首次部署时，在全新、独立的项目目录初始化：`mkdir -p data/pg18 uploads backups restore-uploads tenant-backups`，然后按本指南配置 `.env` 并运行 `docker compose up -d --build`。不要对已有项目执行清理或覆盖命令。
* 数据库卷为 `./data/pg18:/var/lib/postgresql`（PostgreSQL 18 官方镜像的数据目录要求）；数据库 5432 仅在 Compose 内部网络开放。
* 默认 `PG_CONNECTION_BUDGET=40` 是单个 app 进程的总物理连接上限，不是整个数据库集群的上限。预算为 2 时 public 池与每个租户池各最多 1 条连接，避免低预算下列表并行查询等待无法取得的第二个租户 socket。多实例部署时须合并所有 app 预算，并为 PostgreSQL 备份、管理及其他客户端预留连接；不要把每个实例都设到数据库的 `max_connections`。
* `PG_CONNECTION_WAIT_TIMEOUT_MS=15000` 为 FIFO 许可等待者的默认上限，可配置为 100–19999ms；超时/取消分别返回 `PG_CONNECTION_BUDGET_TIMEOUT` / `PG_CONNECTION_BUDGET_CANCELLED`，等待者会从队列移除，许可仅在持有连接关闭后归还。
* 本地开发：`npm ci` 后先 `npx prisma generate`（构建和单测脚本会自动执行）；类型检查 `npm run typecheck`（TypeScript 7）。

## 十二、2.1.5 部署与升级说明
* v2.1.5 不改数据库结构、加密密钥格式、商品筛选语义或设备登录策略；从 v2.1.4 升级只需替换应用源码/镜像并按既有 Compose 项目重建 app，保留 `.env`、数据库、附件与备份目录。
* 商品结构化文本筛选复用每个账套进程内的解密检索缓存，将匹配商品 ID 与 `isActive`、库存/价格等数据库条件组合后再分页/计数。名称、货号、条码、规格、类别、供应商、品牌、重量、产地和税收分类编码继续使用原有大小写不敏感“包含”匹配；多规格货号、条码、规格和税收分类编码也继续参与匹配。
* 为避免过长 `IN` 列表，结构化筛选命中超过 20,000 个商品时仍走原来的加密兼容筛选路径，结果不截断。首次访问账套或进程重启后的缓存冷加载开销仍存在；热缓存查询会先核对索引指纹并增量刷新。
* 电脑/移动端在线会话上限仍按账套内设备类型计数，默认 5/10；不按设备指纹自动合并或踢出会话。该版本没有为交班场景放宽限制，管理员强制撤销会话的既有流程保持不变。

## 十三、2.1.7 部署与升级说明

* v2.1.7 不改数据库结构、加密密钥格式或服务器业务 API；从 v2.1.6 升级只需替换应用源码/镜像并按既有 Compose 项目重建 app，保留 `.env`、数据库、附件与备份目录。
* Windows 客户端服务器地址页新增“退出客户端”按钮，地址提示与系统菜单统一使用通用服务器文案，不再限定特定 NAS 品牌。
* 打印设置新增按 A4、针式连续纸、小票和商品标签纸型分配本机打印机；配置通过受信任 Electron IPC 保存在当前 Windows 客户端。打印弹窗按活动模板自动选机，并仍允许本次打印手动改选；普通浏览器继续使用系统打印对话框。
* 移除打印模板管理器顶部重复的全局导入按钮，每种单据类型的行内导入入口保留。Windows 客户端包版本由 1.2.1 升至 1.2.2；在 Windows 电脑运行 `desktop/打包Windows安装包.bat` 可生成新版安装版与绿色免安装版。此版本的真实 Windows 安装/启动和物理打印机出纸仍需在目标 Windows 设备验证。


## 十四、2.1.8 离线登录地点部署与升级说明

* v2.1.8 不改数据库结构、加密密钥格式或登录接口契约；从 v2.1.7 升级保留现有 `.env`、数据库、附件与备份目录，只更新应用源码/镜像。Compose 从宿主机 `./geoip` 只读挂载到 `IP2REGION_DB_DIR`（默认 `/app/geoip`）。
* 如需登录成功/锁定失败通知显示地点，从 [ip2region 官方 data 目录](https://github.com/lionsoul2014/ip2region/tree/master/data) 下载 `ip2region_v4.xdb` 与 `ip2region_v6.xdb`，放在项目根目录 `geoip/`。示例命令见本指南第一节。该目录已加入 `.gitignore`、`.dockerignore` 和源码打包排除规则，数据库不会进入源码 ZIP 或 Docker 构建上下文。
* 查询仅在本机运行，使用访问守卫生成的可信客户端 IP；不再读取请求内的 Cloudflare/Vercel 地点头。IPv4 与 IPv6 分别使用对应数据库。私网/保留 IP、数据库缺失、版本不匹配或无匹配时会返回清楚的“未定位”提示，不影响认证结果。纯 Docker 部署需传入 `-e IP2REGION_DB_DIR="${IP2REGION_DB_DIR:-/app/geoip}" -v "$(pwd)/geoip:${IP2REGION_DB_DIR:-/app/geoip}:ro"`。
* ip2region 数据不定期更新，官方未承诺位置准确度或更新时间 SLA；VPN、运营商地址分配及数据更新会影响结果，位置仅作登录提醒参考。仓库软件许可证不应被推断为原始 IP 数据的再分发许可。

## 十五、2.1.9 单据价格提示、日志地点与 GeoIP 权限修复

* 从 v2.1.8 升级时保留 `.env`、数据库、附件与备份；应用 schema 同步会为 `SystemSetting` 添加 nullable `salesPriceHintFields` 字段，旧设置自动继续显示全部原有价格提示。升级不会删除现有数据。
* `设置 → 单据设置` 可选择销售开单价格提示项目；员工即使管理员选择显示进货价，也不会看到该项。日志来源 IP 下的地点与登录通知采用同一套本地中文名称转换，不发送 IP 到外部服务。
* Windows 客户端从“系统 → 切换服务器地址”误入配置页时，可选择“返回系统继续开单”，回到此前保存的地址；不会覆盖本机已保存服务器。
* GeoIP 数据仍需自行放入项目根目录 `geoip/`，不随源码包或镜像分发。Compose 自动执行 `geoip-init`；纯 Docker 请先执行第四节 BusyBox 命令。目录 `755`、xdb 文件 `644`，应用挂载只读；不得使用 `chmod 777`。

## 十六、2.1.10 SMTP 邮件通知部署与升级说明

* 从 v2.1.9 升级时保留 `.env`、数据库、附件与备份；应用标准 schema 同步会为平台设置及每个账套的设置表添加邮件字段，无需手工数据库迁移，也不会删除既有业务数据。
* 平台超级管理员在平台通知中心独立配置平台通知 SMTP；每个账套管理员在账套通知中心配置该账套的 SMTP、发件地址和收件地址。平台配置只负责平台事件，各账套配置只负责本账套事件，配置与密码不跨范围共享。
* 邮件渠道仅用于发送通知：按启用的事件、严重程度和消息模板投递纯文本邮件。非隐式 TLS 连接要求服务器协商 STARTTLS；账号密码以应用层透明加密保存，读取配置时不回显密码。测试按钮会实际投递一封测试邮件到所配收件地址。
* 如果邮件服务要求授权码而非邮箱登录密码，请在 SMTP 密码栏填写服务商提供的 SMTP 授权凭据。是否需要开启 SSL/TLS、使用哪个端口和 SMTP 主机，请以邮件服务商提供的发信设置为准。
* 本地开发与验证：`npm ci` 后执行 `npm run db:generate`、`npm run test:unit`、`npm run typecheck`、`npm run lint` 和 `npm run build`。


## 十七、2.1.11 销售单与打印、GeoIP 部署调整

* 从 v2.1.10 升级不改数据库结构、加密字段或登录接口契约；保留现有 `.env`、数据库、附件、GeoIP 外置数据和备份目录，仅更新应用源码/镜像。
* 新建销售单切换客户后，已输入商品的客户历史价提示按当前客户、商品与规格刷新；旧客户的搜索/查价响应会被取消或丢弃。离开零售客户时，仅清除仍保持系统自动来源的零售全收金额；若用户手动输入或更改实收，则保留。
* 打印模板未勾选“固定每页行数”时，应用测量实际表格高度并将普通页脚与明细表保持原有间距；页码/页数脚注不移动，固定行数模板不改变。二等分纸设为 `241×140mm`；Electron 仍用微米单位 `pageSize` 与 `landscape:false`，未加入 `@page size` 以避免驱动自动旋转。
* GeoIP `.xdb` 不随源码发布包或镜像分发，`geoip/` 仍只读挂载。新版移除 `geoip-init` 服务和 app 启动依赖；若启用离线定位，请按本指南第一节通过 NAS SSH 将目录及 `.xdb` 归属 UID/GID `1001:1001`，目录权限 `750`、文件权限 `640`，禁止 `chmod 777`。本版不包含移动端兼容改动。

## 十八、v2.1.13 iOS / iPadOS 客户端（App build 1）
* App 使用 Capacitor 9 与 WKWebView；UI 和静态资源构建后内置在 App，服务器只提供 API。首次打开填写自建服务器地址，可测试连通并随时切换；服务器必须部署在根路径。公网使用有效 HTTPS；局域网 HTTP 仍受 iOS ATS 与服务器 `HTTP_ALLOWED_CIDRS` 约束。
* 登录、敏感操作令牌存放在 iOS Keychain；精确 `Origin`、`X-JH-Client`、User-Agent 标记、CORS 预检和 Bearer 校验用于跨域接入及客户端类别识别。上述标记不是不可伪造的硬件证明，能自定义 HTTP 请求头的非浏览器客户端可以伪装设备类别；所有业务 API 仍要求有效会话令牌并执行服务端权限校验。iPhone 和 iPad App 都按「手机/平板」计数；浏览器、PWA、Windows 客户端行为不变。摄像头扫码、系统分享和 AirPrint 均通过 iOS 原生桥接。
* GitHub Actions 工作流 `.github/workflows/ios.yml` 在 macOS runner 上先运行 `npm run build:mobile-ui`，再执行 `npx cap sync ios` 并构建未签名 IPA。只有推送格式为 `ios-v<版本>-<构建号>` 的标签才会触发；根包、移动端包和 Xcode marketing version 必须一致，标签末尾构建号写入 Xcode build number。当前 `ios-v2.1.13-1` 生成 App v2.1.13、build 1 并发布至GitHub Releases。未签名 IPA 不能直接安装或提交 TestFlight/App Store。
* 服务器部署不需要新增环境变量、数据库 schema 或 Compose 参数；v2.1.13 起提供本版 App 所需的移动认证和跨域 API。未来 App marketing version 沿用服务端/电脑版版本，iOS build number 加在标签末尾（例如服务端 v2.1.14 的首个 iOS build 使用 `ios-v2.1.14-1`）。当前构建机是 Linux，无法运行 Xcode/iOS 真机验收；扫码、系统分享、AirPrint 仍需 GitHub macOS 构建后在 iPhone/iPad 上实测。
* 详细功能和使用限制见 [`mobile/README-移动端.md`](mobile/README-移动端.md)。

## 十九、v2.1.14 打印分页、纸张精确尺寸与 iOS App 2.1.14

* 从 v2.1.13 升级：保留 `.env`、数据库、附件与备份，在项目目录执行 `docker compose up -d --build` 即可；无数据库 schema、环境变量或 Compose 参数变化。打印分页、纸张尺寸与模板编辑器改动均在服务器网页中，电脑浏览器与 Windows 客户端（1.2.4，旧客户端也可使用，新客户端的打印窗口同样按毫米定页高）刷新即生效。
* iOS App v2.1.14（`ios-v2.1.14-1`）只接受 v2.1.14 服务器的客户端标识；请先升级服务器再安装新 App。
* 二等分模板页高统一为 139.7mm（9.5×5.5 英寸连续纸）。已保存为 140/139mm 的二等分模板、280mm 一等分、93mm 三等分模板在读取时自动按精确页高渲染；在编辑器中重新保存即写入新值。针式打印机驱动中的自定义纸张也请设为 241×139.7mm（或 9.5×5.5 英寸），否则驱动端仍会累计误差。

## 二十、v2.1.15 GeoLite2 登录地点、打印编辑器、Android App 与统一版本号

* **必须重新部署服务器**：从 v2.1.14 升级时保留 `.env`、数据库、附件与备份，在项目目录执行 `docker compose up -d --build`。无数据库 schema 变化；新增的 `GEOLITE2_CITY_DB` 为可选项，留空即可。
* **统一版本号**：服务端、电脑版网页、Windows 客户端、iOS App、Android App 从本版起使用同一个版本号（本次均为 2.1.15）。App 的客户端标识必须与服务器一致：App v2.1.15 只被 v2.1.15 服务器识别，请先升级服务器，再安装新 App；以后每次升级 App 都要同时部署对应版本的服务器。
* **GeoLite2-City（可选）**：把 `GeoLite2-City.mmdb` 放到项目根目录 `./geoip/GeoLite2-City.mmdb`（或执行 `sh scripts/download-geolite2.sh`），再按第一节设置权限并重启应用：
  ```bash
  sudo chown 1001:1001 ./geoip ./geoip/GeoLite2-City.mmdb
  sudo chmod 750 ./geoip
  sudo chmod 640 ./geoip/GeoLite2-City.mmdb
  docker compose restart app
  ```
  GeoLite2 与 ip2region 可同时存在，优先使用 GeoLite2，无匹配/仅国家级/文件损坏时回退 ip2region。文件不在 `./geoip/` 时，用 `GEOLITE2_CITY_DB` 指定容器内完整路径并自行挂载该文件。以后替换 mmdb 文件同样需要 `docker compose restart app`。
* **打印模板编辑器**：「固定行数」与「固定行高」拆分为两个选项（旧模板读取时自动迁移，无需手工处理）；不固定行数时编辑器表格框收缩为实际高度，下方内容紧随表格，与实际打印一致。刷新网页或重启 Windows 客户端即生效。
* **Android App**：在仓库 Releases 下载 `JH-ERP-Android-v2.1.15-<构建号>.apk`，在手机上允许「安装未知来源应用」后安装（Android 8.0 及以上）。服务器网络要求与 iOS 相同（公网用有效 HTTPS；局域网可用私网 http；自签名证书需先在系统中安装为用户 CA）。APK 由 GitHub Actions 签名：仓库配置了 `ANDROID_KEYSTORE_*` Secrets 时使用固定密钥，新版可直接覆盖升级；未配置时每次构建使用临时密钥，升级前需先卸载旧版（会清除 App 内保存的服务器地址与登录状态，不影响服务器数据）。
* 详细说明见 [`mobile/README-移动端.md`](mobile/README-移动端.md)。

## 二十一、v2.1.16 打印表格分行高、合计数量列、生物识别解锁、手机网页布局与 App 最低兼容版本

* **必须重新部署服务器**：从 v2.1.15 升级时保留 `.env`、数据库、附件与备份，在项目目录执行 `docker compose up -d --build`。无数据库 schema 变化，无新增环境变量。
* **App 最低兼容版本（不再要求版本完全一致）**：服务器 `src/lib/mobile-client.ts` 定义 `MOBILE_APP_MIN_VERSION`（本版为 `2.1.15`），接受版本 ≥ 该值的 iOS / Android App。因此**已安装的 2.1.15 App 可直接连接 2.1.16 服务器**；先升级服务器、再按需升级 App 即可。低于最低版本的 App 会收到 HTTP 426 与中文提示「App 版本过旧……请升级 App」。以后只升级服务器时不必重新安装 App（除非某次发布提高了最低版本，届时发布说明会注明）。
* **打印模板「表格设置」**：原「表格行高」拆为「表头行高 / 明细行高 / 本页小计行高 / 合计行高」。旧模板自动迁移：原表格行高 → 明细行高；表头 / 小计 / 合计行高 = min(原行高, 8mm)（原行高 ≤ 8mm 的模板外观不变；为放参考图片调成 20mm 的模板，表头/小计/合计恢复为 8mm）。打开模板编辑器保存一次即写入新字段，不保存也按同样规则打印。勾选「打印合计和小计数量」后，数量合计单独显示在「数量」列下、金额在「金额」列下（数量列隐藏时仍写在标签文字里）。
* **App 生物识别解锁**：需安装 App v2.1.16（iOS 未签名 IPA 需自行签名；Android APK 使用仓库固定签名密钥，可直接覆盖安装 2.1.15-2）。在 App「我的 → 设置 → 安全」开启，仅对本机生效；服务器无需任何配置。
* **手机网页**：设置页标签条横向滑动、开单页底部改为单行紧凑操作条、列表页工具栏横向排列且分页随列表滚动、销售单详情标题不再与单据编号重叠。刷新网页（微信内可下拉刷新或重新打开链接）即生效。

## 二十八、v2.1.23 客户「更多」菜单与停用、打印内容垂直对齐、共享登录限流

* **服务器必须重新部署**：`git pull` 后 `docker compose up -d --build`。容器启动时 `prisma db push` 自动建表 / 加列（新表 `rate_limits`、`customers.is_enabled`（默认 true）、`login_attempts.window_start`），无需手工迁移，无新增环境变量。App 最低兼容版本仍为 2.1.15。
* **客户列表**：操作列为「查看 / 收款 / 对账 / 更多」，「更多」里有「修改 / 删除 / 停用|启用」；默认零售 / 批发客户不能删除或停用。停用客户显示「已停用」，可勾选「隐藏停用客户」，不能再给停用客户开新销售单。
* **打印模板**：工具栏「内容上对齐 / 垂直居中 / 下对齐」，表格设置里四类行分别设置单元格垂直对齐。旧模板外观不变。
* **登录安全**：认证接口 20 次/分钟为所有进程共享计数；账号 15 分钟内失败 5 次锁 15 分钟，IP 15 分钟内失败 20 次锁 15 分钟。
* **App**：iOS / Android 安装 2.1.23（`ios-v2.1.23-1`、`android-v2.1.23-1`；Android APK 用仓库固定签名，可直接覆盖安装）。
* **Windows 客户端**：`desktop-v2.1.23-1` 的 `JH-ERP-Windows-Setup-v2.1.23.exe` / `JH-ERP-Windows-Portable-v2.1.23.exe`。**旧 Windows 客户端**：v2.1.21 / v2.1.22 客户端的原生（GDI）打印不认识新的垂直对齐字段，模板中用了「下对齐」等时会自动回退到浏览器（Chromium）打印；要用原生打印请升级到 Windows 客户端 2.1.23。
* **遗留风险**：根依赖 `npm audit` 仍有 6 个 moderate（`exceljs` → `archiver` / `archiver-utils` / `zip-stream` / `glob` / `rimraf`），修复需要 glob 大版本升级，ExcelJS 目前无兼容版本，暂不处理；普通 API 600 次/分钟限流仍是进程内计数（多 worker / 多实例时按进程数放大），只有认证接口改为共享计数。

## 二十七、v2.1.22 App 紧凑开单每行扫码按钮（加大）

* **升级**：`git pull` 后 `docker compose up -d --build`（服务器只改版本号，无 schema / 环境变量 / 接口变化）。App 最低兼容版本仍为 2.1.15。
* **App**：iOS / Android 安装 2.1.22（`ios-v2.1.22-1`、`android-v2.1.22-1`；Android APK 用仓库固定签名，可直接覆盖安装）。紧凑开单每个商品行的搜索框右侧有加大的扫码按钮，点哪行扫哪行；v2.1.21 顶部「扫码添加商品」大按钮已移除。
* **Windows 客户端**：`desktop-v2.1.22-1` 的 `JH-ERP-Windows-Setup-v2.1.22.exe` / `JH-ERP-Windows-Portable-v2.1.22.exe`，功能同 2.1.21，可选择升级。

## 二十六、v2.1.21 打印内置清晰字体、Windows 原生 GDI 打印、App 扫码 / 状态栏、列表操作列固定

* **升级**：`git pull` 后 `docker compose up -d --build`。无数据库 schema、环境变量变化。服务器镜像多了 `public/fonts/jh-print-sans.woff2`（约 3.1MB，浏览器打印 / 服务器 PDF 用）。App 最低兼容版本仍为 2.1.15。
* **Windows 客户端（必须重装 2.1.21）**：GitHub Releases 的 `desktop-v2.1.21-1` 提供 `JH-ERP-Windows-Setup-v2.1.21.exe`（安装版）与 `JH-ERP-Windows-Portable-v2.1.21.exe`（绿色版），由 `.github/workflows/desktop.yml` 在 windows-latest 上构建（未代码签名，SmartScreen 提示时选「更多信息 → 仍要运行」）；也可以继续在 Windows 上运行 `desktop\打包Windows安装包.bat` 自行打包。覆盖安装后服务器地址、打印机分配保留。
* **打印引擎**：设置 → 打印机 → 打印引擎，默认「Windows 原生（GDI，推荐针式）」：客户端用 Windows 自带的 PowerShell 5.1 编译 `desktop/native/JhGdiPrint.cs`（缓存在 `%APPDATA%\嘉恒进销存\native-print\`），在打印机设备上用 GDI `ExtTextOutW` 输出宋体文字，由驱动按打印机 dpi 带 hinting 光栅化（与其它 Windows 软件一样）。若公司策略禁用了 PowerShell，原生打印会失败并自动回退「浏览器（Chromium）」，打印窗口会显示原因；也可手动切换为浏览器引擎。点「测试打印（原生）」可检查原生打印是否可用、实际 dpi 与字体。
* **为什么浏览器打印宋体会缺点**：Chromium（PDFium）在 Windows 打印时把文字画成填充的字形轮廓、没有 hinting；宋体极细的横笔在 180/360dpi 针式上被填充掉。浏览器 / 服务器 PDF 路径因此改用内置的笔画较粗的「JHPrint Sans SC」（Noto Sans SC 500，OFL 1.1，许可证见 `public/fonts/OFL.txt`）。
* **针式驱动设置**：打印质量选「信函质量 / LQ / 高质量」，不要选「草稿 / 高速」；需要时打印精度选 360 dpi。
* **App**：紧凑开单只保留一个「扫码添加商品」大按钮（v2.1.22 已改回每行加大的扫码按钮）；状态栏为深色文字。iOS / Android 需安装 2.1.21（Android APK 可直接覆盖安装）。

## 二十五、v2.1.20 App 紧凑开单整页网页同款、Windows 客户端打印模式

* **升级**：`git pull` 后 `docker compose up -d --build`。无数据库 schema、环境变量变化。App 最低兼容版本仍为 2.1.15；紧凑整页开单需安装 App 2.1.20。
* **App 开单界面样式「紧凑(网页同款)」**：整页按服务器手机网页开单显示（销售开单 / 改单 / 退货单 / 报价单 / 进货单）：一打开即有空行，在商品名称框直接输入搜索；结算区与底栏文案同网页。经典（默认）不变。切换：App「我的 → 设置 → 开单界面样式」，或开单页上的「明细样式 / 切换经典样式」。
* **Windows 客户端（`desktop/`，Electron）**：没有自动更新，也不由 CI 构建。在 Windows 电脑上进入仓库 `desktop` 目录，双击 `打包Windows安装包.bat`（需 Node.js 20），生成 `desktop\dist\嘉恒进销存-安装版-2.1.20.exe` 与绿色免安装版，安装覆盖旧版（服务器地址与打印机分配保留）。安装后在 **设置 → 打印机** 底部可看到「当前 Windows 客户端版本：2.1.20」与「打印模式」。
* **打印模式（针式）**：颜色模式默认「黑白」（驱动 DEVMODE 单色，纯黑文字实心输出）；打印精度默认「驱动默认」，掉点时先试「360 dpi」，并在 Windows 打印机首选项把打印质量设为「高质量 / 信函质量（LQ）」而不是「草稿」。客户端已开启 Chromium `PrintWithReducedRasterization` 并关闭 XPS 打印，始终走 GDI/EMF 矢量文字。
* **注意**：根目录 `启动嘉恒进销存-Windows客户端.bat` 打开的是 Edge / Chrome 应用窗口（浏览器打印，按二十四节设置打印对话框），不是 Electron 客户端；更新服务器即生效。

## 二十四、v2.1.19 针式打印清晰度修复、打印字体 / 加粗、App 开单样式持久化与内置界面校验

* **升级**：`git pull` 后 `docker compose up -d --build`。无数据库 schema、环境变量变化。Windows 客户端建议同步升级到 2.1.19（直打路径同样修复）。App 最低兼容版本仍为 2.1.15，建议安装 App 2.1.19。
* **针式打印（二等分 241×139.7mm）**：v2.1.19 起打印输出为纯黑矢量文字，无透明度 / 背景 / 阴影 / 缩放变换。打印窗口底部可选「打印字体」（默认模板字体 / 宋体 / 黑体 / 微软雅黑）与「字体加粗」，保存在本机浏览器。
* **Chrome 打印对话框**：「更多设置」里「背景图形」不勾选；**不要**勾选「以图片形式打印」；缩放「默认」；页边距「无」或「默认」均可（单据自带边距）。
* **Windows 打印机首选项（针式驱动）**：打印质量 / 模式选「高质量」或「正常速度」，不要选「草稿 / 高速」；分辨率选 360×180 或 360×360 dpi；若驱动有「图形模式 / 文本模式」，保持默认图形模式即可（文字已是矢量，驱动按设定分辨率光栅化）；纸张 241×140mm 纵向。
* **App 本地构建**：Xcode / Gradle 不会自动打包新界面，必须先在仓库根目录 `npm run build:mobile-ui`，再 `cd mobile && npx cap sync ios`（或 `android`）。Android Gradle 会在 `preBuild` 校验内置界面版本与新鲜度，不通过则构建失败；iOS 可在 App「设置」底部「界面构建」核对版本，与 App 版本不一致会红字提示。

## 二十三、v2.1.18 IP 归属地库改由超级管理员管理（含 ip2region .xdb 替换）、App 开单样式修复

* **升级**：`git pull` 后 `docker compose up -d --build`。无数据库 schema、环境变量变化；已上传到 `./uploads/.system/geoip/` 的库与查询顺序保留。App 最低兼容版本仍为 2.1.15；开单样式修复需安装 App 2.1.18（Android APK 可直接覆盖安装）。
* **入口**：IP 归属地库为整台服务器共用，v2.1.18 起只有**平台超级管理员**可管理：登录页切换到「超级管理台」，用超管账号登录 → 左侧「IP 归属地库」。账套（含主账套）管理员的「设置」里不再有该菜单，接口对账套会话返回 403。首次部署尚未创建超管时，登录页「超级管理台」会引导一次性创建；忘记超管密码见 `prisma/reset-superadmin.mjs`。
* **操作**：上传 `.mmdb`（GeoCN / GeoLite2-City）或 `.xdb`（ip2region IPv4 / IPv6，自动按文件头识别），显示上传进度与结果；或在「从网址下载」中用预填地址由服务器直接下载：
  * GeoCN：`https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb`
  * GeoLite2-City：`https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb`
  * ip2region：`https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb`、`.../ip2region_v6.xdb`
* **ip2region**：网页上传/下载的 `ip2region_v4.xdb` / `ip2region_v6.xdb` 优先，删除后回落到 `./geoip`（`IP2REGION_DB_DIR`）中的文件。
* **反向代理**：应用本身已放行 210MB 请求体（`experimental.proxyClientMaxBodySize`，已实测 9MB / 11MB / 36MB 上传）；Nginx / OpenResty 默认 `client_max_body_size 1m`，网页上传前请在站点配置加 `client_max_body_size 200m;` 并重载，否则页面会提示 HTTP 413。也可直接用「从网址下载」（不经过反向代理）。


## 二十二、v2.1.17 编辑器数字输入、手机开单明细卡、App 开单样式与 IP 归属地库网页上传

* **升级**：`git pull` 后 `docker compose up -d --build`。无数据库 schema、环境变量变化。已安装的 2.1.15 / 2.1.16 App 可继续连接（最低兼容版本仍为 2.1.15）；App 新的「开单界面样式」需安装 App 2.1.17（Android APK 可直接覆盖安装 2.1.16；iOS IPA 未签名，需自行签名）。
* **IP 归属地库（推荐改用网页上传）**：登录主账套管理员 →「设置 → IP 归属地库」（**v2.1.18 起改为「超级管理台 → IP 归属地库」，见第二十三节**）：
  * 点「上传 .mmdb 文件」选择 `GeoCN.mmdb` 或 `GeoLite2-City.mmdb`（自动识别类型，最大 200MB），或点「从网址下载」由服务器直接从 GitHub 下载（GeoCN：`https://github.com/ljxi/GeoCN/releases/latest/download/GeoCN.mmdb`；GeoLite2-City：`https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb`，只允许 GitHub https 地址）。
  * 服务器把文件流式写入 `./uploads/.system/geoip/` 下的临时文件，用 mmdb-lib 读取元数据校验 `databaseType` 后原子改名为固定文件名 `GeoCN.mmdb` / `GeoLite2-City.mmdb`；无效文件会提示原因且不覆盖旧库。`./uploads` 已由容器入口脚本交给应用用户，**无需 chmod/chown**。可用环境变量 `GEOIP_UPLOAD_DIR` 改目录。
  * 查询顺序可 ↑↓ 调整、可停用某个来源（默认 GeoCN → GeoLite2-City → ip2region），逐个查询，跳过未安装/停用的库，查不到或只有国家时继续下一个。顺序保存在同目录 `sources.json`（整台服务器共用）。上传、删除、改顺序都立即生效，无需重启；均记入操作日志。
  * 旧方式仍可用：`./geoip/GeoLite2-City.mmdb`（或 `GEOLITE2_CITY_DB`）在没有网页上传的 GeoLite2 时作为后备；ip2region 仍读 `./geoip/ip2region_v4.xdb / v6.xdb`。
  * 如服务器前有 Nginx / OpenResty 反向代理，网页上传大文件需把其 `client_max_body_size` 调到 `200m` 以上；或直接用「从网址下载」。
  * 注意：`./uploads` 会被备份服务一起备份，IP 库文件（GeoCN 约 9MB、GeoLite2-City 约 60MB）会随附件备份。
