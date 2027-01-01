# 嘉恒进销存（JH-ERP）— AI Agent 全量技术架构与逐文件交接指南（v2.2.79）

> 本文件面向接手本项目的 AI Agent（Cursor / Claude Code / Windsurf / Gemini 等）及开发者，记录 **嘉恒进销存（JH-ERP）** 的技术参数、安全与加密机制、多主账号 Schema 隔离架构、历史踩坑红线及主要文件职责，可作为项目维护参考。

> **当前版本概览（v2.2.79）**：服务端/Windows 为 `2.2.79`；Android/iOS App 版本同步为 `2.2.78`（Build 1），最低兼容 App `2.1.38`。**v2.2.62（本版）**：在 v2.2.61 基础上升级 Next.js 至 `16.5.3`，并为销售单/商品/客户三处 Excel 导入新增 `?async=1` 后台任务模式（POST 立即返回 202 + jobId，后台解析/预校验/分批写库并实时更新进度，前端每秒轮询 `GET /api/import-jobs/[jobId]`，任务仅发起人或同租户管理员可查、完成后保留 30 分钟 TTL），默认同步导入行为保持不变；不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.62。**v2.2.61（上一版）**：在 v2.2.59 基础上完成新一轮全仓深度复审并收口全部 12 项剩余问题（2 中危 + 10 低危）：1）`sumDecimal4` 与 `encrypted-search.ts` 分批聚合改为 `BigInt`（`×10000n`）定点数累加防超大额精度丢失；2）`reconciliation-totals.ts` 复用 `sumMoney` 消除明细裸浮点累加；3）`GET /api/analytics` 与 `GET /api/finance/reconciliation` 补齐 `start > end` 返回 400；4）Web 端 `FinanceOrderManager`/`ProductMultiSpecEditor`/`PrintRenderer` 合计改用 `sumMoney`/`sumDecimal4`，`ProductEditor`/`SalesOrderEditor` 补齐 `AbortController` 与 `draftsSeqRef`；5）移动端 `Products`/`Analytics` 改用定点累加、`WebEntry` 清理聚焦定时器、`Home` 补 `loadSeq` 守卫、`mobile/README-移动端.md` 同步修正过期标签说明。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.61。**v2.2.59（上一版）**：在 v2.2.58 基础上完成新一轮全仓复审并收口全部 8 项剩余细节（2 中危 + 6 低危）：1）`src/lib/money.ts` 导出 `sumDecimal4`，`src/lib/encrypted-search.ts` 分批聚合 `aggregateMatchedIds` 同步改为 4 位小数整数定点数累加（与 `prisma.ts` 对齐）；2）`PurchasesView` 的 `loadSuppliers` 与 `useEffect` 补 `canViewSuppliers` 守卫（同步更新 `v2.1.84` 单测断言）；3）`FinanceOrderManager` 与 `SalesOrderListView` 调整复位 `useEffect` 顺序消除切换类型时的冗余中止请求；4）`SalesOrderListView` 打印完成同步刷新 `selectedOrder.printStatus`；5）`CustomersView` 对账单导出图片文件名改用已加载周期 `stmtRange`；6）`PurchaseReturnManager` 数量与金额汇总改用 `round2`/`sumMoney`；7）`ProductDetailView` 详情拉取补 `AbortController`、库存合计改用 `sumDecimal4`；8）iOS `ServerStore.swift`/`Info.plist` 明文 HTTP 报错与注释同步移除「局域网主机名」与 Android 对齐。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.59。**v2.2.58（上一版）**：在 v2.2.57 基础上完成全仓 916 文件逐行审查并收口全部 6 项发现（2 中危 + 4 低危）：1）`src/lib/prisma.ts` 非分批加密表 `aggregate(_sum / _avg)` 改用 4 位小数定点数 `sumDecimal4`，避免 `Decimal(14,4)`/`Decimal(12,4)` 成本与单价截断为 2 位；2）`prisma/order-search-indexes.mjs` 移除对随机 IV 密文列 `product_variants.barcode` 无效的唯一索引（唯一性由应用层顾问锁内解密校验保证）；3）`src/app/api/export/excel/route.ts` 销售单导出 `ids` 对齐 `40000` 字符与 `2000` 条上限；4）`FinanceView` 转账列表 `PaginationBar` 接入真实 `transferPageSize` 状态；5）`FinanceOrderManager` 与 `SalesOrderListView` 切换单据类型时补齐日期/高级筛选与已提交筛选条件的完整复位。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.58。**v2.2.57（上一版）**：在 v2.2.56 基础上收口最后 3 组轻量边界体验项：1）进货多规格入库与销售开单在 `FOR UPDATE` 持锁后重读最新成本与进货价并刷新行成本/毛利（#119）；2）前后端客户/商品/销售单列表移除加密 `remark` 排序入口与白名单（#123）；3）补齐 `PurchasesView`（切供应商重置 `supPage`）、`SalesOrderListView`（切单据类型与清空重置状态/页码）、`FinanceOrderManager`（切收/付款类型重置页码与筛选）与 `CustomersView`（切换客户打开对账单重置当月默认区间并清旧数据）的切换复位（#135/#136/#139/#142/#143）。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.57。**v2.2.56（上一版）**：在 v2.2.55（含 6 处单测源码断言同步）基础上修复 ARM64 环境 全量验收检出的 2 处真实缺陷与 4 份 E2E 测试资产同步：1）`src/lib/superadmin-reauth.ts` 密码校验失败时短路跳过 `verifyTotpCode`，避免错误密码消耗 95 秒 TOTP 防重放槽位导致立即正确重试被误拒；2）`src/components/print/PrintTemplateEditor.tsx` 异步加载自定义商品属性并应用 `applyCustomAttrs` 时同步更新 `savedSnapshotRef.current`，消除未修改直接关闭仍弹「未保存修改」确认；3）同步 `e2e-v2173-audit-fixes.mjs`、`e2e-v2175-sensitive-export.mjs`（补超管二次验证 `password`）及 `e2e-v2165-audit.mjs`、`e2e-superadmin.mjs`（新增 `nextTotp` 避开 95 秒防重放同码复用）。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.56。**v2.2.55（上一版）**：在 v2.2.52 基础上收口全部 7 项移动端与原生安全/体验缺陷并同步升级移动 App 至 `2.2.55`（Build 1 / `2025501`，最低兼容仍 `2.1.38`）：双端 `ServerStore` 与 `server-url.js` 移除 CGNAT `100.64.0.0/10` 与单标签无点主机名的局域网豁免（同步收紧自签证书与明文 HTTP 暴露面）；双端 `JHNativePlugin` 打印 HTML 净化改为仅在 `<style>` 块与内联 `style=` 属性内做 CSS 转义还原与注释剥离（`normalizePrintCss`），避免误伤正文反斜杠与注释字面量；`BiometricLockController.appState` 在解锁宽限期内切后台仍记录 `backgroundAt`，避免切后台超宽限返回漏锁；Android `TokenStore.read` 仅在密文损坏或密钥永久失效时删除令牌，瞬时 Keystore 异常保留密文；`image-upload.ts` 保留 `image/webp` 的 `.webp` 扩展名；同步修正 `JHNativePlugin`/`ServerStore` 注释与移动端回归单测。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.55。**v2.2.52（上一版）**：在 v2.2.51 基础上继续收口 12 项高价值数据库约束、资金/成本接口与前端体验细节：`SalesOrderItem`/`PurchaseOrderItem` 新增 `@@unique([orderId, lineNo])` 唯一约束；`prisma/order-search-indexes.mjs` 新增 `ensureDefaultUniqueIndexes` 为默认资金账户与默认零售/批发散客建立 PostgreSQL 部分唯一索引（启动同步与开账套自动执行）；`PUT /api/sales/[id]` 历史改单保留原明细 `unitCost` 快照避免按当前成本错算毛利，并支持显式清空结算账户；销售/进货建单与改单对零实收/实付时传入的非空 `accountId` 补齐账户存在性校验；资金转账列表分页 `where` 收紧为 `COMPLETED` 且 `transferGroupNo IS NOT NULL`；超管复制临时密码补齐异步剪贴板失败提示；`MobileScanButton` 补齐 `catch` 防止未捕获异常；浏览器打印按份数渲染多份分页；打印模板编辑器纸张尺寸上限对齐后端（宽 600 / 高 1000）并补未保存关闭确认；客户 Excel 导出支持 `ids` 仅导出勾选项。不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.52。**v2.2.51（上一版）**：在 v2.2.50 基础上修复 ARM64 环境 真机复测发现的残留缺陷 D-03（桌面端销售开单单价框 `onFocus` 触发 React 重渲染导致聚焦全选丢失）：`NumericInputSafety` 在 `onFocusIn` 调用 `target.select()` 后同步记录初始选区并在 `MutationObserver` 恢复 `type='text'` 时兜底重新全选；`SalesOrderEditor` 仅在已选商品且存在可见价格提示字段时触发 `setPriceHintIdx(idx)`，避免无效重渲染；不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.51。**v2.2.50（上一版）**：在 v2.2.39 基础上修复 ARM64 环境 真机验收发现的 2 项数字输入框缺陷：删除 `globals.css` 中 `input[type='number']::-webkit-inner-spin-button` 的 `height: 100%`（消除 Chromium 159 中 `▲▼` 不渲染且无法点击的问题，保留 20px 宽热区与常显透明度）；`NumericInputSafety` 引入 `MutationObserver` + 捕获阶段 `input` 草稿追踪 + 原生 `HTMLInputElement.prototype.value` setter，修复 React 受控重渲染将 DOM `type` 改回 `number` 导致非法输入（如字母、`12..3`）失焦后未还原原值而被清空的问题；不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.50。**v2.2.39（上一版）**：在 v2.2.38 基础上收口日常高频前端体验与数据防呆细节：修复数字输入框（`input[type="number"]`）点击右侧 `▲▼` 增减按钮时因 `NumericInputSafety` 切为 `text` 导致按钮消失难按的问题，并增大 `▲▼` 点击热区与禁用滚轮误改数值；修复收付款单与销售单详情中 PDF 附件误用 `<Image>` 渲染破图的问题；PDF 导出文件名清洗非法/控制字符；全部 8 个日期区间筛选模块（经营分析、操作日志、客户对账、收付款单、资金流水、进货单、往来对账、销售单列表）补齐 `start > end` 自动钳制并联动重置分页，不改数据库角色 schema（仍为 `8`）或 `.env` 必填项。详见 CHANGELOG v2.2.39。**v2.2.38（上一版）**：在 v2.2.37 基础上收口全仓 184 项审查清单核实的 P1/P2/P3 缺陷（平台超管高危操作补二次验证、退货/报价改单与详情权限、商品导入库存盘点权限、业务员归属校验、SMTP 清空主机同步清密码、角色管理员边界、收付款冲突复核、进货单付款账户、对账/盘点/角色/打印等前端修正），修复 v2.2.37 导出文件 0600 导致附件备份失败的问题，同步 3 处过期的测试断言与新增 `tests/v2.2.38-audit-fixes.test.ts`；不改数据库角色 schema（仍为 `8`）或 `.env` 必填项，仅新增 3 组查询索引（provisioner 自动同步）。详见 CHANGELOG v2.2.38。**v2.2.37（上一版）**：在 v2.2.36 基础上针对公网 HTTPS 部署补齐 3 项安全纵深加固：`src/lib/auth.ts` 的 `verifyTotpCode` 新增 95 秒内存防重放缓存，同一 6 位 2FA 动态口令仅可使用一次；`src/lib/notifications.ts` 禁止更换 SMTP 主机名时沿用旧密码（同步更新 `tests/v2.1.10-email-notifications.test.ts`），阻断借测试发信窃取旧密码；`src/app/api/export/excel/route.ts` 取消系统共享 `/tmp` 目录降级写入、将 `.xlsx` 落盘权限收紧为 `0o600` 并将明文导出保留期从 30 天缩至 7 天。详见 CHANGELOG v2.2.37。**v2.2.36（上一版）**：在 v2.2.35 基础上继续收口 11 项核实的账目、权限与表单中危缺陷：`PATCH /api/purchases/returns/[id]` 作废含现金退款退货单补 `finance.pay` 权限校验（403）；`GET /api/finance` 全账户资金汇总排除 `TRANSFER` 内部转账避免收入/支出双边虚高；`FinanceOrderManager` 修复多账户核销同步超额、多账户抹零扣减截断与切换往来方残留金额；`PurchasesView` 拦截未选商品行、非正数量与非法/负单价防静默丢行与成本污染；`SalesOrderEditor` 扫码未命中清空旧单价/参考价、数量与运费 `round2` 规整、删行时关闭在途选品弹窗防写错行；`FinanceView` 新建账户期初余额兼容千分位逗号并拦截非法输入；`RolePermissionsManager` 编辑自定义管理员角色按 `r.baseRole` 保留管理员权限。详见 CHANGELOG v2.2.36。**v2.2.35（上一版）**：在 v2.2.34 基础上收口外部全仓安全与账目审查中核实的 10 项核心缺陷（3 严重 + 4 高危 + 3 账目中危）：`SalesOrder` 新增 `ledgerApplied`（`@default(true)`）区分历史导入未入账单据并在改单/作废时跳过库存与欠款回滚；`PUT /api/sales/[id]` 拦截 `COMPLETED -> DRAFT` 绕过作废权限并保留未传 `status`/`discountPercent`/`freightAmount`/`receivedAmount`；`PATCH /api/products/[id]` 修改单/多规格库存校验 `inventory.stocktake` 权限；`POST /api/auth/reauth` 要求移动端 `Bearer` 令牌才授予 15 分钟二次验证有效期；`PATCH /api/superadmin/backups` 调小保留份数不再未经二次验证立即物理删备份；`SalesOrderEditor` 载入挂单后原地更新防重复建单；`FinanceOrderManager` 删光核销单据后自动清零收付款拆分金额；`PATCH /api/suppliers` 局部更新保留未传可选字段；`POST /api/sales/import` 尊重系统设置 `autoCreateProduct`；27 个数据库集成测试移除 `DATABASE_URL` 回退并在 `v2.1.91` 结束后恢复原有默认打印模板。详见 CHANGELOG v2.2.35。**v2.2.34（上一版）**：在 v2.2.32 基础上收口 ARM64 环境 10 阶段真机与安全验收（0 严重、0 高危）实测发现的全部 5 项缺陷（3 中危 + 2 低危）：`GET /api/customers/[id]/statement` 补齐 `periodOpeningDoc`/`debtDelta` 脱敏并在无 `sensitive.customerDebt` 时过滤 `OPENING` 期初欠款单行及同步扣减 `totals.receivableAmount`（前端 `CustomersView` 同步门控）；`src/lib/crypto-field.ts` 与 `src/lib/prisma.ts` 新增 `ENCRYPTED_CREATE_DEFAULTS` 与 `applyCreateDefaults` 在创建记录时先补齐并加密 `schema.prisma` 加密列 `@default(...)`（零迁移）；`src/lib/prisma.ts` 补齐 `updateMany`/`updateManyAndReturn`/`deleteMany` 的加密 `where` 解密扫描分块下推与加密列 `orderBy` 解密后内存排序（导出 `compareScalars`）；`src/lib/customer-patch.ts` 的 `validateCustomerPatchBody` 显式拒收只读字段 `debtBalance` 返回 400。详见 CHANGELOG v2.2.34。**v2.2.32（上一版）**：在 v2.2.31 基础上完成第 64 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由分区保持 **0 缺陷**），收口其余 4 分区全部 7 项缺陷（2 高危 + 4 中危 + 1 低危）：`src/lib/prisma.ts` 补齐 `updateManyAndReturn` 写入加密与 `findFirstOrThrow` 加密查询/去重拦截（空结果抛 `P2025`）；`SalesOrderEditor` 自动实收与「填入全额」统一改用 `.toFixed(2)` 消除 `priceDecimals` 0/1 拒单与静默欠款；`SalesOrderEditor` 与 `PurchasesView` 行金额展示统一改用 `round2` 对齐底部合计；`SalesOrderEditor`/`PurchasesView`/`SalesOrderDetailView` 表头列宽拖拽补齐 `blur` 与重拖幂等清理；移动端 `Parties.tsx`/`SalesEditor.tsx` 跳转零售散客开单透传并还原 `isDefaultWalkIn`；`desktop/打包Windows安装包.bat` 输出目录补双引号防 `&` 路径截断。详见 CHANGELOG v2.2.32。**v2.2.31（上一版）**：在 v2.2.30 基础上完成第 61 轮全仓 5 分区逐文件逐行复审（后端 API 74 路由、移动端与原生 2 大分区均为 **0 缺陷**），收口其余 3 分区全部 8 项缺陷（1 严重 + 1 高危 + 6 中危）：`desktop/preload.js` 移除沙箱下触发崩溃的 `require('./zip-transfer')` 并内联分块传输逻辑（同步更新 `tests/zip-transfer.test.mjs`）；`src/lib/prisma.ts` 新增 `hasEncryptedAggregateExtreme` 修复加密字段 `_min`/`_max` 密文比较与泄露、并在写操作 `finally` 再次清理请求内缓存消除并发读回填竞态；`src/lib/encrypted-search.ts` 与 `src/lib/prisma.ts` 补齐加密查询 `aggregate` `_avg` 跨块与内存均值计算；`SalesOrderEditor`、`PurchasesView`、`PurchaseReturnManager` 统一改用 `round2` 逐行四舍五入与后端严格对齐；`ColumnConfigModal`、`CustomersView`、`ProductsView` 为列宽拖拽补齐 `blur` 与卸载/重拖全局监听清理。详见 CHANGELOG v2.2.31。**v2.2.30（上一版）**：在 v2.2.29 基础上完成第 58 轮全仓 5 分区逐文件逐行复审（移动端与原生、桌面端/测试/CI/文档 2 大分区均为 **0 缺陷**），收口其余 3 分区全部 7 项缺陷（1 高危 + 4 中危 + 2 低危）：`PrintTemplateEditor` 合并原子 `historyState` 并补 `tplRef`/`mountedRef` 修复异步上传图片截断历史栈崩溃；7 个后端交易接口补齐客户欠款/供应商应付 `Decimal(12,2)` 上限前置校验；4 个单据修改/作废接口不存在记录统一返回 HTTP `404`；`src/lib/prisma.ts` 修复 `distinct` + 前向 `cursor` 内存去重分页；`src/lib/crypto-field.ts` 补齐 `prisma/schema.prisma` 全量 `RELATION_MODEL_MAP` 并支持 ISO-8601 字符串日期比较；`ProductEditor` 修复多规格税收分类编码随商品级编码同步修改/清空。详见 CHANGELOG v2.2.30。**v2.2.29（上一版）**：在 v2.2.28 基础上完成第 55 轮全仓 5 分区逐文件逐行复审（后端 API、移动端与原生、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 3 项中危缺陷：`src/lib/prisma.ts` 对不含加密 `where` 但含加密 `distinct` 的查询同样走解密后去重；`CustomersView`/`ProductsView`/`SalesOrderListView` Excel 导入框补齐 `importInputRef` 复位（同步更新 `tests/sales-import-bulk.test.ts`）；`ProductEditor` 四处异步弹窗处理器补齐 `dialogBusyRef` 与 `mountedRef`。详见 CHANGELOG v2.2.29。**v2.2.28（上一版）**：在 v2.2.27 基础上完成第 53 轮全仓 5 分区逐文件逐行复审（后端 API、移动端与原生、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 5 项缺陷（4 中危 + 1 低危）：`src/lib/prisma.ts` 将密文条件下的 `distinct` 改为解密过滤后内存去重并从详情回查剥离；Web 端补齐 `AttachmentUploader`（含 `SettingsView` 函数式更新）、`MobileScanButton` 与 `ProductMultiSpecEditor` 的 `mountedRef`/`onChangeRef`/`onScanRef`/`batchFillingRef` 及上传框复位与全局禁用、`FinanceOrderManager` 附件选择框复位，并同步更新 `tests/v2.1.98-limits-locks.test.ts`。详见 CHANGELOG v2.2.28。**v2.2.27（上一版）**：在 v2.2.26 基础上完成第 51 轮全仓 5 分区逐文件逐行复审（后端 API、核心库与基础架构、移动端与原生三大分区均为 **0 缺陷**），收口其余 2 分区全部 3 项缺陷（1 中危 + 2 低危）：`ProductMultiSpecEditor.tsx` 的 `batchFill` 补齐 `mountedRef.current` 守卫与 `variantsRef.current` 最新值回写、`MobileScanButton.tsx` 的 `handleClick` 补齐同步 `busyRef` 防重入锁，并更新 `AI-AGENT-HANDOFF.md` 第 30 行 Actions 加固状态与实际 workflow 对齐。详见 CHANGELOG v2.2.27。**v2.2.26（上一版）**：在 v2.2.25 基础上完成第 48 轮全仓 5 分区逐文件逐行复审（后端 API、Web 前端、移动端与原生三大分区均为 **0 缺陷**），收口其余 2 分区全部 4 项缺陷（1 高危 + 2 中危 + 1 低危）：`src/lib/crypto-field.ts` 提取 `evalWhere` + `orTri` 使 `OR`/`AND`/`NOT` 全程保持 SQL 三值逻辑、解密损坏值返回 `UNKNOWN` 防 `NOT` 泄漏、并忽略 `undefined` 操作符值；同步 `mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs` iOS 主队列断言与 `tests/upload-access.test.ts` UUID 文件名。详见 CHANGELOG v2.2.26。**v2.2.25（上一版）**：在 v2.2.24 基础上完成第 45 轮全仓 5 分区逐文件逐行复审（后端 API、Web 前端、桌面端/测试/CI/文档三大分区均为 **0 缺陷**），收口其余 2 分区全部 4 项缺陷（2 中危 + 2 低危）：`src/lib/crypto-field.ts` 的 `matchScalarCondition` 对齐 SQL/Prisma `NULL` 三值语义（`notIn` / `not` 排除 `null`）；移动端 `product-form.ts`（`findProductByBarcode`）、`Products.tsx`（`handleScan`）、`QuickPrice.tsx` 三处补齐 `upcAlternative` 二次兜底查询以兼容 iOS 13 位前导 `0` UPC-A 扫码。详见 CHANGELOG v2.2.25。**v2.2.24（上一版）**：在 v2.2.23 基础上完成第 42 轮全仓 5 分区逐文件逐行复审（后端 API 74 个路由分区 **0 缺陷**），收口其余 4 分区全部 16 项缺陷（3 中危 + 13 低危）：核心库 `prisma.ts` `_sum` 空语义、`jwtVerify` HS256 钉死、`upload.ts` 内部文件名守卫；Web 前端 `FinanceOrderManager` 过期闭包、`PrintTemplatesManager` 原地排序、4 处打印 `<iframe>` 异常泄漏、登录恢复确认 ID 重置、`ErpWorkspace` 角色判空、4 处定时清理、4 处全局拖拽/缩放监听清理、`PrintOrderModal` `r.ok`；移动端/原生 Base64 预解码长度上限、iOS `getBiometricLoginCredential` 主队列回调、`ImageUploader` 卸载与并发张数守卫；Windows `.bat` 安全 `:validate_url` 与 `desktop/main.js` 导出文件名规整。详见 CHANGELOG v2.2.24。**v2.2.23（上一版）**：在 v2.2.22 基础上完成第 40 轮全仓 5 分区逐文件逐行复审（后端 API、核心库与基础架构、移动端与原生、桌面端/测试/CI/文档四大分区均为 **0 缺陷**），收口 Web 前端最后 4 项细节缺陷（1 中危 + 3 低危）：`SalesOrderEditor.tsx` 编辑/取挂单/冲突重载时同步回填 `purchasePrice`/`wholesalePrice`/`retailPrice` 修复低价预警失效与价格提示假零、取消「快速新建客户」弹窗清空草稿避免误报未保存；`ProductMultiSpecEditor.tsx` 规格图异步上传改为按稳定标识定位回写并补 `mountedRef` 卸载守卫（同步更新 `v2.1.98` 单测）；`ReconciliationView.tsx` 导出 PNG/PDF 文件名改用已生成账单周期 `detail.dateFrom`/`detail.dateTo`。详见 CHANGELOG v2.2.23。**v2.2.22（上一版）**：在 v2.2.21 基础上完成第 38 轮全仓 5 分区逐文件逐行复审（核心库与基础架构 **0 缺陷**），收口全部 7 项剩余缺陷（5 中危 + 2 低危）并恢复发布包标准 DEFLATE 压缩：`POST /api/customers/recalc-debt` 拆分 `FOR UPDATE` 加锁与关联子查询聚合为两条先后语句消除 PostgreSQL `READ COMMITTED` EPQ 过期快照竞态（同步更新 `v2.1.84` 单测）；`SalesOrderEditor.tsx` 复用 `belowPurchaseEffectiveUnitPrice` 修复多单位/折扣下低于进货价预警偏差、改写商品名为新品时清空残留参考价、补齐商品搜索防抖定时器与 `AbortController` 卸载清理；移动端 `order-lines.ts`/`scan.ts`/`LineItems.tsx` 修复 iOS 13 位前导 `0` UPC-A 扫码合并失效；同步 `tests/v2.1.97-backend-web-locks.test.ts` 两处 `sales/import` 静态断言起点；`启动嘉恒进销存-Windows客户端.bat` 在读取 `%~dp0` 前关闭延迟展开防止含 `!` 目录路径截断。详见 CHANGELOG v2.2.22。**v2.2.21（上一版）**：在 v2.2.20 基础上完成第 36 轮全仓 5 分区逐文件逐行复审，收口全部 13 项新发现缺陷（1 高危 + 6 中危 + 6 低危）并补齐 8 个管理/设置子面板的 `seqRef + AbortController` 取消守卫：修复 iOS `ServerStore.persistServerUrl` 换服遗漏 `MobileTokenStore.clear()`、移动端 `order-lines.ts` 辅单位条码、移除 4 处重复 `FOR UPDATE` 并同步 `v2.2.11` 静态断言、补齐进货/销售改单与作废 `OUT` 回滚 `Decimal(12,2)` 上限、`sales-settlement.ts`/`payment-allocation.ts` 先判 `Number.isFinite` 再 `round2`，以及全部 13 处 Web 异步加载取消守卫。详见 CHANGELOG v2.2.21。**v2.2.20（上一版）**：在 v2.2.19 基础上完成第 34 轮全仓 5 分区逐文件逐行复审（核心库与基础架构 **0 缺陷**），收口采购退货抵扣零应付状态、资金账户入账/回滚 `Decimal(12,2)` 上限校验、对账整数分页、`ProductEditor`/`ProductDetailView` 期初成本、4 处 `res.json().catch()`、移动端桥接 `authContextEpoch` 与同步保存服务器地址、Capacitor 生产日志级别、桌面端控制字符文件名与 `[::1]` Hello `rpId` 一致性，并同步 3 处 v2.2.19 引起的 CI 静态断言（19/19 通过）。详见 CHANGELOG v2.2.20。**v2.2.19（上一版）**：在 v2.2.18 基础上完成第 32 轮全仓 5 分区逐文件逐行复审，收口 **24 项**剩余缺陷（0 高危 + 15 中危 + 9 低危），覆盖后端 API 数组/文本/密码/小数位上限、伪造 `enc:v1:` 加密绕过、备份脚本十进制与 MAC 大小写、公式注入前导 `\n`、Web 前端竞态/单位条码/清空规格/打印弹窗保护、iOS 主线程读 `CAPPluginCall` 参数、Android 自签名健康检查证书有效期与主机名校验、以及 Windows 批处理延迟展开路径保护。详见 CHANGELOG v2.2.19。**v2.2.18（上一版）**：在 v2.2.17 基础上完成全仓 5 分区逐文件逐行复审（核心库/脚本/Docker 与桌面端/CI/单测/文档 0 缺陷），收口 **12 项**剩余缺陷（0 高危 + 7 中危 + 5 低危）：`products/[id]/route.ts` 补齐规格 `initialStock` 负库存校验、统一 `body.hasMultiSpec === true` 成本重算守卫并捕获并发删除 `P2025` 返回 404；`products/import/route.ts` 保留 `rawCost` 修复多规格成本无法清零；`products/route.ts` 与 `products/import/route.ts` 4 处 `INIT` 流水 `unitCost` 按 `sensitive.costPrice` 门控；`print-templates/import/route.ts` 重名先截断再拼后缀；`inventory/route.ts` 延迟生成 `PDD` 单号避免零差异拒单耗号；`sales`/`finance/orders`/`customers/collect` 补齐数组与文本上限；`PurchasesView.tsx` 与 `SalesOrderEditor.tsx` 补齐多规格税码/条码与辅单位条码联动；`mobile/app/src/pages/Analytics.tsx` 补齐其他收支与进货统计错误态及重试。详见 CHANGELOG v2.2.18。**v2.2.17（上一版）**：在 v2.2.16 基础上完成全仓 5 分区逐文件逐行复审（移动端与原生连续两轮 0 缺陷），收口 **11 项**剩余缺陷（0 高危 + 8 中危 + 3 低危）：`sales/route.ts`、`sales/[id]/route.ts`、`order-units.ts` 补齐 `unitRate`/`qty`/`unitPrice`/`discountPercent`/`freightAmount`/`receivedAmount` 小数位校验并阻断 `baseQty <= 0` 零库存变动行；`purchases/returns/route.ts` 与 `sales/import/route.ts` 阻断 `unitRate < 1` 换算后为 0 的出/入库与超 2 位小数折扣；`backup/cron-matcher.sh` 拦截首尾/双逗号并全量校验逗号分片后再返回；`CustomersView.tsx` 对账单打印改用计算样式序列化 + 隔离 iframe（移动端走 AirPrint）消除多页截断；`PurchasesView.tsx` 打印透传 `variantId`；`products/[id]/route.ts` 补齐文本长度上限并与 `products/route.ts` 统一限制 `variants <= 200`；销售/进货详情与编辑器补齐多规格 `resolveLineTaxCode` 与规格图；`PrintTemplateEditor.tsx` 的 `/api/settings` 拉取补 `AbortController` 与 `r.ok`；同步更新 2 份进货静态单测正则。详见 CHANGELOG v2.2.17。**v2.2.16（上一版）**：在 v2.2.15 基础上完成全仓 5 分区逐文件逐行复审（移动端与原生 0 缺陷），收口 **12 项**剩余缺陷（2 高危 + 4 中危 + 6 低危）：修复 `desktop/打包Windows安装包.bat` 与 `启动嘉恒进销存-Windows客户端.bat` 在 `if (...)` 块内未转义 `)` 导致的 `cmd.exe` 语法错误；`purchases/route.ts` 与 `purchases/[id]/route.ts` 补齐 `qty`/`unitPrice`/`unitRate` 小数位校验、先规整后算行金额并阻断换算后入库数量为 0；`search-cache.ts` 将 `p.taxCode`/`v.taxCode` 纳入商品搜索串；`FinanceOrderPrintModal.tsx` 与 `ReconciliationView.tsx` 桌面浏览器打印改用 `serializeElementWithComputedStyles` 保留完整排版与印章定位；`purchases/returns/route.ts` 缺 `finance.pay` 改抛 `PermissionDeniedError` 返回 403；`superadmin/security/route.ts` 限制 `name.length <= 32`；`product-relevance.ts` 修复 `Infinity - Infinity` 产生 `NaN`；`ip-location.ts` 异常时关闭并移除损坏的 `xdbSearchers` 句柄；`desktop/main.js` 5 处 `dialog.showSaveDialog` 补 `!mainWindow || mainWindow.isDestroyed()` 守卫；修正文档中 `SuperAdminWorkspace.tsx` 路径。详见 CHANGELOG v2.2.16。**v2.2.15（上一版）**：在 v2.2.14 基础上完成新一轮全仓逐文件逐行深度审查，收口 **17 项**剩余缺陷（2 高危 + 7 中危 + 8 低危）：`AppDialogHost.tsx` 拦截回车前排除 `HTMLButtonElement` 防止焦点在「取消」/关闭按钮时误触发确认；`erp-mobile-bridge.js` 为 `window.fetch`/`captureTokens`/`saveAuthContext` 引入 `authContextEpoch` 代次校验并在 `processImage` 校验 `imageBlobCache.get(key) === blobPromise` 防撤销 blob 复用；`export/excel/route.ts` 为导出文件名追加 8 位随机十六进制后缀并以 `flag: 'wx'` 独占写盘；`customers/[id]/collect/route.ts` 拦截 `round2(amount) <= 0`；`prisma.ts` 的 `canBatch` 将带 `skip/take` 的 `count` 退出分批；`export/pdf/route.ts` 补齐 `finance.collect`/`finance.pay`/`purchases.create` 权限；`INSTALL.md` 纯 Docker 启动命令补 `--network-alias app`；`device-sessions/[id]/route.ts` 原子校验 `updateMany` 影响行数与未过期条件；`encrypted-search.ts` 对纯 `_count: true` 聚合直接短路；`mobile/app/src/lib/app-prefs.ts` 为开单样式原生回水引入单调写入代次；同步修正 `README.md` 与 `AI-AGENT-HANDOFF.md` 共 5 处过期描述。详见 CHANGELOG v2.2.15。**v2.2.14（上一版）**：在 v2.2.13 基础上完成新一轮全仓逐文件逐行审查，收口 **7 项**剩余核心底层与客户端缺陷（3 中危 + 4 低危）：`crypto-field.ts` 补齐 AES-256-GCM 12 字节 IV / 16 字节认证标签严格校验与 `collectWhereSelectInto` 的 `{ field: null }` 列保留；`encrypted-search.ts` 的 `aggregateMatchedIds` 保留 `Date`/`string` 极值并按 `enabled === true` 过滤聚合键；`prisma.ts` 非分批 `count`/`aggregate` 对齐 `findMany`/`findFirst` 的负数 `take` 游标与前向过滤游标补偿；`prisma/seed.ts` 对齐 72 字节 UTF-8 bcrypt 上限并统一走 `hashPassword`；`desktop/main.js` 补齐 `mainWindow.on('closed')` 置空及 F5/`get-printers` 的 `isDestroyed()` 守卫；`mobile/README-移动端.md` 对齐 `.github/workflows/ios.yml` 的 `pull_request` / `workflow_dispatch` 触发与 Release 说明。详见 CHANGELOG v2.2.14。**v2.2.13（上一版）**：历经多轮全仓逐文件逐行审查，共收口 **97 项**真实代码缺陷（前四轮 36 项 + 已删除账套备份锁修复 1 项 + 第五至九轮 60 项），同步 26 处回归测试断言与文档口径，核心涵盖销售开单低于进货价校验 TOCTOU 修复、`search-cache`/`order-index-dirty` 并发代次与脏标记不丢、`adminOnly` 权限边界前后端与角色矩阵全链路收敛、超管备份/IP库/2FA表单与租户弹窗竞态修复、Web/移动端权限门控防 403/防假 0/返回栈深度与冷启动锁屏拦截及深链回退优化，详见 CHANGELOG v2.2.13。**v2.2.12（上一版）**：下文累积记录的是一次外部**137 项**查缺补漏审查清单的集中收口（v2.1.92），以及后续 v2.1.93–v2.1.95 各批审查清单的收口，不改表结构、不改环境变量、不改数据库角色 schema（仍为 `8`），Next.js 固定 `16.5.2`。**v2.2.12（本版）**：8 项全仓审查清单（1 高危 + 5 中危 + 2 低危，第 1 项是 v2.2.11 引入的回归）收口——`SalesOrderListView` 的 `canViewSales` 门控收窄回筛选行与高级查询面板：外层容器改为 `canViewSales || canCreateCurrentType || canImportSales` 时渲染，「批量操作」「导出明细」「导出记录」三个依赖列表数据的入口补 `canViewSales &&`，「新增」「导入销售单」恢复给只有开单 / 导入权限的账号（v2.2.11 把工具栏一起包进去，录入员看不到唯一入口）；`POST /api/sales/import` 的「低于进货价」闸门改为持锁后按最新档案价重跑：锁后重读 `product.purchasePrice` 与 `productVariant.purchasePrice`，在写第一张单据前对每张 `applyLedger && !canBelowPurchase` 的 `SALE` 单再跑 `firstBelowPurchaseLineNo`（多规格取规格价、单规格取商品价），命中抛 `BelowPurchasePriceError` 回 403，`prepared` 条目带 `lineRowNos`（Excel 行号）用于定位，堵住预加载到落库之间被调价的 TOCTOU 窗口；`search-cache.ts` 的后台全量校正入口记 `scheduledBy = state.refreshing`，回调遇到「排定后新起的」前台刷新（`state.refreshing !== null && state.refreshing !== scheduledBy`）直接丢弃旧快照，三份 `refreshProducts / refreshCustomers / refreshSuppliers` 改 `Promise<boolean>` 回报是否提交（`CacheState.refreshing` 同步改 `Promise<boolean>`），`ensureFresh` 在 `committed === false || caches.get(schema) !== state` 时对当前登记 state 补刷一次（仍走单飞），补不上再回退 `cloneState` 脱离副本刷新，不再把旧 / 空索引当最新结果；`PurchasesView` / `PurchaseReturnManager` 补 `purchases.view`（初始子标签落到第一个可见页、`loadOrders` / `loadList` 无权限直接返回、退货列表 `loading` 初值改为 `canViewPurchases`、单据子标签按 `canViewPurchases || canCreatePurchase` 显隐并在 `switchSubTab` 拦截）；`FinanceView` / `ErpWorkspace` 补 `finance.view`（对账入口与渲染改 `canViewFinance && canViewCustomerDebt|supplierDebt`、「资金流水」入口只在 `canViewFinance` 时显示、`loadTransfers` / `loadFlows` 无权限不请求、切栏从 `flows` 落回收款单、无权限只隐藏筛选区并保留 `finance.record` 的新增按钮与空态引导）；`FinanceOrderManager` 补 `finance.view`（`loadList` / `openDetail` 无权限直接返回、只隐藏筛选区、工具栏新增按钮保留、空态给引导）；`customerNameRanks` 的缓存版本键补 `state.generation`；`POST /api/customers/import` 新增 `committedBatches` 计数，只有真的提交过批次才回 207，全部批次失败回 400 并提示「未写入任何客户」。验证（本机实跑）：见 CHANGELOG v2.2.12（typecheck、lint、241 个 TS 测试文件 1468 项、179 项 Node 单测、263 项 mobile 单测、mobile tsc 与 build:mobile-ui，反向破坏 9/9）。**v2.2.11（上一版）**：10 项全仓审查清单（1 高危 + 9 中危 + 0 低危，其中 1 项是 v2.2.10 引入的回归、2 项是收口残留）收口——`mobile/www/erp-mobile-bridge.js` 的 `getAuthContext()` 读取失败不再把「三个令牌全 null」写进会话缓存并留在 `authContextPromise` 里（旧写法一次瞬时读取失败就让本页所有 `/api` 请求不带令牌，只能重启 App），`saveAuthContext()` 只在真的读到上下文时合并回写，读失败时退化为「只提交本次要改的字段」（原生侧本就是按键部分更新），不再拿空基线把已持久化的 `sessionToken` / `elevatedToken` 清成 null；`order-search-cache.ts` 的 `scheduleBackgroundReload()` 回调补 `this.refreshing !== null && this.refreshing !== scheduledBy` 守卫（后台旧快照让路给在途的前台刷新，自己那一轮不算），`refresh()` 改 `Promise<boolean>` 回报是否真的提交、`stale()` / 超上限早退一律 `return false`，`ensure()` 以「确实提交」为前提并在分区健康时限一次重试；`search-cache.ts` 的事务内刷新改为 `cloneState()` 脱离副本（`detachedStates` 标记），绝不写回 `caches.get(schema)`，三份 `refreshProducts / refreshCustomers / refreshSuppliers` 增加登记表参数与 `stillCurrent()`（归属 + 代次）校验，`customerNameRanks()` 只在 `customerCaches.get(schema) === state` 时回写排行；`POST /api/sales/import` 的「低于进货价」闸门提前到写库前的 `preErrors` 预检（`applyLedger && isSale && !canBelowPurchase` 时逐行 `firstBelowPurchaseLineNo`，命中即在任何事务前 403、且优先于数据类 400），事务内校验保留防并发调价，批次 `catch` 收窄为 `if (err instanceof BelowPurchasePriceError && committedBatches === 0) throw err;`（已有批次提交时走 `failedBatch` → 207 + 审计日志，不再把已落库批次藏起来）；iOS `presentPrint` 在取 `UIPrintInteractionController.shared` 前`guard let presenter = bridge?.viewController, presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil`，不满足时按实例释放 `ownedWebView` / `printNavigationGuard` / `pendingPrintHtmlCall` 并当场结算 call（旧写法 `present` 无处展示、completion 永不回调，JS 永久挂起）；`BiometricGate` 的 `jh-mobile-back` 监听改到捕获阶段（与 `back-button.ts` 弹层栈监听器的注册先后无关，锁屏时不会被抢先关掉遮罩下层）；`WebEntry.byBarcode()` 入口同步清 `suggestions` / `suggestError` / `variantOf` / `activeKey`，只在 `multi-spec-parent` 分支展开目标行；移动端 `SalesEditor` 的 `allowedTypes` 与 `SalesList` 的「开单」按钮先判 `sales.create`（与后端及 Web `canCreateAny` 同口径）；Web `SalesOrderDetailView` / `SalesOrderListView` 补 `sales.view` 门控（无权限不拉详情 / 列表 / facets，隐藏筛选区并按空态引导）。验证（本机实跑）：见 CHANGELOG v2.2.11（类型检查、lint、240 个 TS 测试文件 1457 项、179 项 Node 单测、263 项 mobile 单测、mobile tsc 与 build:mobile-ui，反向破坏 10/10）。iOS 改动只有源码级审查（本机无 Xcode）；移动端与原生修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。**v2.2.10（上一版）**：Next.js 由 `16.5.1` 升到 `16.5.2`（补丁版，无配置项变化），并收口 10 项全仓审查清单（1 高危 + 5 中危 + 4 低危）——`GET /api/audit-logs` 在 `public` 主账套下排除平台超管/跨租户日志（新增 `src/lib/audit-log-visibility.ts`：`SUPERADMIN_*`/`TENANT_*`/`INVITE_*`/`PLATFORM_*`/`IP_DB_*` 前缀 + `SETTINGS_UPDATE`/`PlatformSetting` + 无操作人 `LOGOUT`，并进 `where.AND`，关键词搜索与分页两条分支同口径）；`OrderIndexStore.refresh()` 入口记状态代次、每个 `await` 后校验，账套 `release()` / `fail()` / LRU `markInvalidated()` / 并发提交后不再把旧解密快照灌回、清掉失效标记并 `dirty.ack` 销账，`ensure()` 末尾收紧为 `unavailableReason === null && !invalidatedFlag`；工作台「快捷开单」与手机底部「开单」改回只认 `sales.create`（旧写法任一 `sales.return.create`/`sales.quote.create` 也放行，点进去 POST 403）；`SettingsView` 根容器挂 `containerRef`，两处 `onActivity` 先判 `closest('[hidden]')`，隐藏标签页不再续期 system-init / reauth 高权限会话；`WebEntry.byBarcode()` 入口清挂起防抖、回车待办与搜索态并取新序号，结果回来按序号作废，多规格分支清旧错误态；`back-button.ts` 栈监听器先认 `defaultPrevented`，`BiometricGate` 锁屏拦截补 `stopImmediatePropagation()`，返回键不再关掉遮罩下层弹层；`GET /api/superadmin/security` 的 `SETTINGS_UPDATE` 从 `action.in` 拆出、限定 `entityType: 'PlatformSetting'`；`SalesOrderEditor` 的占位客户欠款回填序号改为 `Map<customerId, seq>`（不同客户互不作废）；「取挂单」「查看历史单据」按 `sales.view` 门控；`erp-mobile-bridge.js` 的 `getServerUrl()` 只在拿到非空地址时缓存（空结果/异常清 `serverUrlPromise`，填好地址后无需重启 App）。验证（本机实跑）：见 CHANGELOG v2.2.10。**权限（本版主项）**：Web 与移动端大量入口由「仅管理员」改为真实权限键（`sensitive.purchasePrice|costPrice|grossProfit|customerDebt|supplierDebt|unpaidAmount`、`sales.create|edit|void|invoice|print|import|quickPrice.view`、`purchases.*`、`customers.*`、`finance.*`、`inventory.stocktake`、`products.create|edit|settings.edit`、`settings.edit|auditLogs.view|print.manage`、`suppliers.manage`），无权限不返回、不渲染假 `¥0.00`，统一 `***` / `—`；**移动端 `can()` 整体失效（高危）已修**——`GET /api/auth/me` 与账套登录响应补回 `permissions` / `roleLabel`，`can()` 缺 `permissions` 默认拒绝；新角色权限页、员工角色页签仍按 `isAdmin`（`settings.users.manage` 未放开）。**并发与闸门**：`PUT /api/finance/accounts` 先锁后读；盘点与销售/进货改单拦停用规格；`PATCH /api/settings` 先写全局注册表再写账套、409/400 映射与补偿回滚；`unpaid-orders` 钳制 `[0, totalAmount]`；进货规格名先解密再写明细；删员工审计只解密原生 SQL 路径。**响应与导出**：登录 22 处、审计/角色/设置/账套/通知统一 `noStoreJson`/`withNoStore`，备份与导出补 `no-store`/`nosniff`；新增 `src/lib/spreadsheet-text.ts`，Excel、对账导出与销售 CSV 统一防公式注入；金额 schema 补 `.finite()` 与 `9_999_999_999.99` 上限，文本补长度上限。**前端与移动端**：30 余处 `res.json()` 兜底、`res.ok` 校验、防重复提交锁与按钮禁用；打印 `markPrinted` 返回结果、失败不再伪造已打印，多规格按 `variantId` 取税码/图片，欠款缺值印 `—`；业务日期全量 `formatBusinessDate`（UTC+8），截止日期补 `.999`；移动端各新建页入口校验、按权限过滤功能与菜单、金额统一 `<Amount>` 脱敏。**桌面与 iOS**：`print-sandbox.js` 路径大小写/win32 修复、`lastPrinter` 移到成功回调后写入、`will-redirect` 拒绝跨源、iOS `testServer` 禁重定向；登录防爆破 `lockKey` 归一化（主账号与邮箱共桶）、计数事务 `maxWait 10s / timeout 15s` 与 503 映射。验证（v2.1.92 本机实跑）：类型检查 0 错误（首次报出并修复 `FinanceView.tsx` 1 处类型错误）、lint 0 错误（2 条既有警告）、TS 单测 1178 项 = 1148 通过 + 30 跳过、Node 单测 179 项 = 178 通过 + 1 跳过、0 失败（分批复跑；单批跑完时本机 `RLIMIT_DATA` 2GB 会让 esbuild 服务被杀）；**v2.1.93（本版）**：复核确认的 12 项权限脱敏、缓存与输入上限问题——客户「校准欠款」入口与 `POST /api/customers/recalc-debt` 同口径（`customers.recalcDebt` + `sensitive.customerDebt`）；收付款单详情附件上传入口补 `canMutate`，`uploadFiles('detail')` 自身对无权限早退（不再先上传再 403 留孤儿文件）；消息中心「今日经营」按 `sales.view`/`analytics.view` 显隐、`unpaidAmount` 被 `serializeForRole` 剔除时显示 `***`，首页「最近单据」无 `sales.view` 时不给「全部 ›」且卡片不可点；Web 销售单详情「本单待收」按 `sensitive.unpaidAmount` 显示 `***`，客户对账单弹窗期初/期末/口径/表尾与每行结欠按 `sensitive.customerDebt` 显示 `—`（新增 `stmtDebtText`）；对账单导出的 4 个错误分支补 `withNoStore`；新增 `src/lib/order-amount-limits.ts`（`MAX_DECIMAL_12_2` / `MAX_DECIMAL_12_4` 与 `assert*WithinLimit`）与 `src/lib/order-text-limits.ts`，销售/进货建单改单、采购退货、商品辅助单位换算率补有限值与上限，超限 400 而不是 PostgreSQL 22003 → 500；`RolePermissionsManager` 的员工/角色保存补防重入、`res.json().catch()` 与 `catch` 提示；新增 `src/lib/print-template-limits.ts` + `print-template-schema.ts`，打印模板新建/导入/PATCH 共用一套范围（name≤80、width 20–600、height 20–1000、margin/footer 0–150），导出的模板必能导回来。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、TS 单测 1192 项 = 1162 通过 + 30 跳过、Node 单测 179 项 = 178 通过 + 1 跳过、mobile 单测 110 项全通过，0 失败。**v2.1.94**：全仓 35 项清单最后 19 项收口（第 17–24 项移动端/原生中危 + 低危 11 项）——移动端盘点入口只看 `requiresAny`（`inventory.stocktake` 或 `inventory.view`），经营分析按 `finance.view`/`purchases.view` 门控请求、缺 `sensitive.supplierDebt` 时进货金额 `***`，切换区间先同步清空其他收支/进货统计并让三路请求并行受同一序号约束，401 与超管退出统一 `bridge()?.clearAuthContext?.()`（桥内连带清 `imageBlobCache`），供应商编辑页补 `loadError`/`ErrorBox` 且只读不提交，商品编辑页无 `products.view` 不发详情请求也不跳详情/列表，「存并打印」要求 `sales.print`+`sales.view`，`ConfirmSheet` busy 时拦遮罩/返回键；Android `onReceivedSslError` 只放行单纯 `SSL_UNTRUSTED` 的局域网自签证书并对 `getUrl()` 判空，双端 `isLocalNetworkHost` 排除纯十进制/`0x` 十六进制主机名，`shareFile` 的清理与写盘迁入 `io.execute` 且 `zipShareTransfers` 换 `ConcurrentHashMap`；后端 7 个接口（系统初始化活动、Excel/PDF 导出、收付款导出、备份与导入、附件读取）全部响应走 `noStoreJson`/`withNoStore`，跨账套恢复按账套名字典序同时锁源与目标账套（`withTenantBackupLocks`）；Web 邀请码列表补 `!res.ok`、有效期改 `formatBusinessDateTime`（UTC+8），四处异步提交补 `useRef` 同步锁、两处列表加载加请求序号、打印合计不再印 `¥***`；桌面 `save-print-options`/`save-printer-mappings` 补 `assertClientUnlocked()`。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、221 个 TS 测试文件逐个单进程全通过（0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 156 项全通过、mobile `tsc` 0 错误，并做了 5 处反向破坏验证（改回旧写法后对应用例逐一转红、改回即恢复全绿）。新增 `tests/v2.1.94-low-risk-19.test.ts` 与 `mobile/tests/v2.1.94-mobile-native.test.mjs`。**v2.1.95（本版）**：31 项清单剩余 15 项收口（Web/移动端 11 项中危 + 4 项低危）——Web 侧备份恢复、客户收款核销、新增资金账户、内部转账、其他收支、销售单导入与单笔/批量开票作废、收付款单作废、进货单作废、盘点提交、打印模板保存、商品保存、员工与角色写操作全部补同步 `useRef` 防重入闩（确认型操作的锁一律在 `appConfirm` **之前**拿、`finally` 复位）；10 处列表/弹窗异步查询统一 `AbortController` + 递增 `useRef` 序号（列表、客户详情、对账单、收付款单据、转账记录、进货/供应商/开单供应商搜索、商品、快速查价、操作日志），只让最新请求写回数据、错误与 loading；`SuperAdminWorkspace.openTenantUsers` 同样加序号与中断；邀请码「指定截止时间」改走新增的 `parseBusinessDateTimeLocal()`（`src/lib/business-date.ts`，对 datetime-local 显式拼 `+08:00` 并校验非法值，取代按浏览器本地时区解释的 `new Date(值)`）；`SettingsView.handleReauthSubmit` 补 `catch`；移动端 `refreshSession()` 的 401/403 分支补齐 `setSettings(null)` + `resetSessionCaches()` + `bridge()?.clearAuthContext?.()`，`ConfirmSheet` 与移动端盘点 `submit()` 补 `busyRef` / `submitRef`，收付款单与日常收支保存后按 `finance.view` 决定跳列表或 `back('/')`，`SupplierEditorPage` 补 `alive` 取消标志并在 `id` 变更时重置 `loaded`，`CustomerDetailPage` 补 `loadSeq`，`DocumentActions` 用 `contextGen` 代次丢弃旧单据的在途预览结果，商品 `CategorySheet` 先判 `products.view` 再请求。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、224 个 TS 测试文件逐个单进程跑通（累计 1255 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 174 项全通过、mobile `tsc` 0 错误，并做了 5 处反向破坏验证（改回旧写法后对应用例逐一转红、改回即恢复全绿）；新增 `tests/v2.1.95-web-locks-race.test.ts`（12 项）与 `mobile/tests/v2.1.95-mobile-locks-race.test.mjs`（8 项）。**v2.1.96**：21 项清单（1 高危 + 14 中危 + 6 低危）收口——`parseCidrList` 校验前缀分段数与纯十进制格式（`10.0.0.0/`、`/0x0`、`/1e1` 不再被 `Number()` 静默解析成 `/0`）；销售开单持锁后复查 `products.is_active` 与 `product_variants.is_disabled`（非退货单）；商品档案的 `sumStock` / `totalVariantStock` / `InventoryLog.changeQty` 与 Excel 导入的 `num()` / `parseRate()` / 多规格 `totalStock` / `remainingStock` 按 `MAX_DECIMAL_12_2` / `MAX_DECIMAL_12_4` 拦上限（`MAX_DECIMAL_12_4_TEXT` 已导出）；`deleteTenantBackup` 锁内 `deleteMany` + `count === 0 → null`，`rotateAutoBackups` 只统计真正删掉的，`runDueTenantBackups` 的轮换单独 `try/catch`；Web 端 `SuperAdminReauthDialog`、`FinanceOrderManager`（详情/编辑 `detailSeq` + `AbortController`、待核销 `unpaidSeq`、往来单位 `partiesSeq`）、`TenantBackupPanel`、`CustomersView`（5 处）、`EmployeeAccountSecurityManager`、`InviteCodePanel`、`ProductsView`、`SalesOrderEditor` 快速建客户、`PrintTemplatesManager`、`SuperAdminWorkspace`（4 处）、`DeviceSessionsManager`（含「确认踢下线」按钮 `disabled`）补同步 `useRef` 闩，确认型操作的锁一律在 `appConfirm` 之前；移动端 `CustomerEditorPage` 补 `loadSeq` 并在卸载时自增，五个开单/建档页（`SalesEditor`/`Purchases`/`Finance` 两页/`ProductEditor`/`Parties`）的 `save()` 补 `savingRef`，客户与供应商保存后按 `customers.view` / `suppliers.view` 决定跳转还是 `back('/')`，`ImageUploader` 用 `urlsRef` 读最新列表；双端原生 `unescapeCssEscapes` 的 `digits == 0` 分支改为丢掉反斜杠输出字面字符（`ur\l(` → `url(`）并在 CSS 清洗前剥离注释（`u/**/rl(`），`printHtml`/`allowInlinePrintResource`/`PrintNavigationGuard` 的内联图片白名单从 `data:image/` 收窄到位图 `data:image/(?:png|jpeg|jpg|gif|webp|bmp)[;,]`（剔除 `data:image/svg+xml`），Android `shareFile` 与 `printPdf`（含 `%PDF-` 头校验）的 base64 解码移入 `io.execute` 后再回主线程调起分享/打印。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、225 个 TS 测试文件逐个单进程跑通（累计 1276 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 185 项全通过、mobile `tsc` 0 错误，并做了 6 处反向破坏验证（改回旧写法后对应用例逐一转红、改回即恢复全绿）；新增 `tests/v2.1.96-backend-web-locks.test.ts`（21 项）与 `mobile/tests/v2.1.96-mobile-native-locks.test.mjs`（11 项）。**v2.1.97（本版）**：19 项清单（0 高危 + 8 中危 + 11 低危）收口——`device_sessions` 加入 `TENANT_BACKUP_EXCLUDED_TABLES`，恢复步骤 4 用未过滤的 `allTables` 判断该表存在并把所有未撤销会话置为撤销（旧备份不再能复活已踢下线的设备），与既有 `session_version + 1` 同口径；销售开单持锁读到的商品名先 `decryptResultDeep` 再用（错误提示不再漏 `enc:v1:` 密文）；商品导入 `num()` 改按绝对值拦上限（库存列 `min = -Infinity` 的负向溢出）并在单/多规格库存调整流水写库前拦差值；商品档案多规格分支与新建规格期初库存、盘点的 `diffQty`/`actualQty`/父库存汇总、销售导入的行级 `costAmount`/`grossProfit`、单据级成本与毛利、`changeQty` 与多规格 `parentQty` 全部按 `MAX_DECIMAL_12_2` 落库前拦（超限 400 而不是 22003 → 500）；开单与改单在 `applyRoundingRule` 之后对 `receivableAmount` 再拦一次；`PurchasesView` 的开单/查看/改单共用 `orderDetailSeq` + `orderDetailAbortRef`（入口递增序号并 abort 旧请求，每个 `await` 后比对），`CustomersView.openCollect` 补 `collectSeq` + `collectAbortRef` 并把取消/右上角/核销成功统一走 `closeCollect()`（卸载时也 abort）；`FinanceOrderManager` 的 `uploadFiles`/`saveDetailRemark`、`IpDatabaseManager` 的删除（`appConfirm` 之前）/`call`（`alreadyLocked`）/`upload`、`SettingsView` 的二次验证与双重验证/改密码/全量备份、登录页的 4 个提交入口与设备恢复、`SuperAdminWorkspace` 的平台开关与账套备注（`appPrompt` 之前）、`NotificationCenterPanel` 的保存与测试、`PlatformBackupSettings` 的保存、`ProductEditor.saveFieldConfig` 全部补同步 `useRef` 闩并在 `finally` 复位；移动端 `ImageUploader` 用 `uploadingRef` 把在途张数算进额度并改增量计数，`ShopEdit.save()` 与 `SalesDetail` 的开票/作废补 `savingRef`/`actionBusyRef`；iOS `printPdfInternal` 把 64MB 上限的 base64 解码与 `canPrint` 派发到 `DispatchQueue.global(qos: .userInitiated)`，新增不回调的 `decodeFileDataOffMain(_:) -> Result<Data, String>`，`decodeFile` 委派给它并保留失败 `resolve` 语义。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、226 个 TS 测试文件逐个单进程跑通（累计 1292 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 190 项全通过、mobile `tsc` 0 错误，并做了反向破坏验证（改回旧写法后对应用例逐一转红、恢复即全绿）；新增 `tests/v2.1.97-backend-web-locks.test.ts`（16 项）与 `mobile/tests/v2.1.97-mobile-native-locks.test.mjs`（5 项）。iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）；移动端修复要等下一次打 App 包才生效。**v2.1.98（本版）**：15 项清单（0 高危 + 10 中危 + 5 低危）收口——iOS `printPdfInternal` 在主线程取出 `jobName`/`base64`，后台队列只调用纯 Swift 的 `decodeBase64OffMain(_:)` 做 Base64 解码、64MB 上限与 `%PDF-` 头校验，`@MainActor` 的 `UIPrintInteractionController.canPrint(data)` 移回 `DispatchQueue.main.async`，`guard let self` 失败时也以错误对象 resolve；销售导入补 `assertQtyWithinLimit(totalQty, '销售单总数量')` 与多规格/单规格 `afterQty` 的 `MAX_DECIMAL_12_2` 拦截；进货开单、改单回滚/重新入库与作废回滚新增 `assertPurchasePostingWithinLimit`（校验 `afterQty`、`unitBasePrice`、`weightedCost`）并在各分支校验多规格 `totalStock`；销售开单/改单/作废与采购退货/作废的 `afterQty`、多规格汇总库存补上限，`toBaseUnitPrice` 对折算后的基准成交价拦截（写入 `CustomerPrice` 的 `Decimal(14,4)` 前）；Web `AttachmentUploader`、`ProductMultiSpecEditor`、`PrintTemplateEditor` 补同步 `uploadingRef`/`uploadBusyRef` 与 `urlsRef`/`variantsRef`/`elementsRef` 最新值回写，`CustomersView` 新增 `closeCustomerView()` 统一作废客户详情请求，`FinanceOrderManager` 新增 `invalidateDetail()` 在 `openCreateForm`/返回列表/卸载调用，`PurchasesView` 新增 `invalidateOrderDetail()` 在返回列表/切换供应商与采购退货子标签/卸载调用，`DesktopIdleLockGate` 与 `DesktopIdleLockSettings` 的解锁/保存设置/PIN/Hello 注册与移除补同步 `busyRef`；移动端 `DocumentActions` 打印与分享补 `printingRef`/`sharingRef`，`Login` 的 submit 与生物识别共用 `loginBusyRef`、设备恢复撤销用 `revokeBusyRef`，客户列表启用/停用补 `togglingRef` 并在失败时 `toast(describeError(err, '操作失败'))`；双端原生 `@import\s+` 改为 `@import(?:\s+|(?=['"]))` 覆盖无空白引号写法。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、227 个 TS 测试文件逐个单进程跑通（累计 1304 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 195 项全通过、mobile `tsc` 0 错误，反向破坏验证 15/15 处转红；新增 `tests/v2.1.98-limits-locks.test.ts`（12 项）与 `mobile/tests/v2.1.98-mobile-native-locks.test.mjs`（5 项）。iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）；移动端修复要等下一次打 App 包才生效。**v2.1.99（历史）**：12 项清单（0 高危 + 5 中危 + 7 低危）收口——桌面端新增 `assertSetupPage(event)`（`event.senderFrame === event.sender.mainFrame` 且 `isSetupFileUrl(event.senderFrame.url, setupFilePath)`），`save-server-url` 由 `assertTrusted` 改为它，服务器页面（被注入/被劫持时）不再能改 `serverUrl` 把客户端下次启动指向别的源；`src/lib/product-cost.ts` 抽出 `weightedVariantCost(…, decimals)`，只对 `stockQty > 0` 的规格加权、全无正库存回退调用方给定值，导出 2 位的 `calculateWeightedVariantCost` 与 4 位的 `calculateWeightedVariantCost4`，进货开单（`purchases/route.ts`）与进货改单回滚/重新入库/作废回滚（`purchases/[id]/route.ts` 3 处）4 处父商品成本统一改走它（负库存不再把分母拉小/拉负，回退值分别为 `unitBasePrice`、`posting.weightedCost`、`0`），`VariantCostInput` 放宽到可直接接收 Prisma `Decimal`；`validateMailHost` 改为先 `isIP` 再判域名，带 `[...]` 严格要求 `isIP(host) === 6`（旧正则 `[\s/:?#@]` 在 isIP 之前就把带冒号的 IPv6 全拒了，合法 `[2001:4860:4860::8888]` 永远存不进去），`normalizeSmtpHost` 同步补 `if (hasOpen && isIP(stripped) !== 6) throw`（`[1.2.3.4]`、`[smtp.example.com]` 一律拒绝）；`CustomersView` 补 `stmtAbortRef` + `closeStatement()`（关窗/失败/卸载统一递增 `stmtSeq`、abort、清 `statementCustomer` 与 `stmtData`），`loadStatement` 带 `signal`；`PaperPrinterSettings` 的 `save` / `testNativePrint` 补 `saveBusyRef` / `nativeTestBusyRef`（`finally` 复位），`savePrintOptions` 补 `printOptionsSeqRef` 丢弃过期响应并在失败且仍为最新序号时回滚到保存前的选项；`FinanceOrderManager` 新增 `closeUnpaidPicker()`（× / 取消 / 确认选择都走它），卸载 cleanup 一并作废并 abort `detailSeq/listSeq/unpaidSeq/partiesSeq` 四路；`QuickPriceModal` 在 `!open` 与 cleanup 时作废在途查价并 `setLoading(false)`；`SuperAdminWorkspace` 新增 `closeTenantUsersModal()` 并在卸载时中止在途用户列表；`ReconciliationView` 切 `kind` 与返回汇总（`selectedPartyId` 变 null）时递增 `detailSequenceRef`、abort、清 `detail` 并复位 `detailLoading`，`loadDetail()` 同样收口而不是裸 return；`SalesOrderListView.openExportHistory` 改 `res.json().catch(() => ({}))` + `res.ok` 校验 + `exportHistorySeq` 序号，新增 `exportHistoryLoading` / `exportHistoryError` 在弹窗内显示「加载中…」与失败原因（403/500 不再显示成「暂无导出记录」）；移动端 `Mine.tsx` 的 `BiometricSettings` 与 `BiometricLoginSettings` 各补 `busyRef` 同步闩（`toggle` / `setGrace` / `enable` / `disable`，`finally` 复位），宽限时间按钮补 `disabled={busy}`；`Finance.tsx` 对账单导出补 `exportingRef` + `exporting` 状态与按钮置灰（文案「导出中…」）。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、228 个 TS 测试文件逐个单进程跑通、Node `.mjs` 179 项、mobile 198 项全通过、mobile `tsc` 0 错误，并做反向破坏验证 12/12 处转红；新增 `tests/v2.1.99-audit-fixes.test.ts`（11 项）与 `mobile/tests/v2.1.99-mobile-native-locks.test.mjs`（3 项）。同时按新行为收紧了被替换掉的旧断言（`tests/v2.1.93-batch3-backend-high-risk.test.ts` 的 SMTP 方括号用例、`tests/v2.1.91-reconciliation-sort-received-stocktake-barcode.test.ts` 的空 id 用例、`tests/v2.1.91-orphan-sweeper-quickprice-mobile-perms.test.ts` 的移动端导出按钮、`tests/v2.1.98-limits-locks.test.ts` 的卸载 cleanup 正则）。移动端修复要等下一次打 App 包才生效。**真库集成、E2E、Windows/iOS 实机未在本机执行**，生产构建仍未完成（`RLIMIT_DATA` 2GB OOM）。**v2.2.00（上一版）**：10 项清单（1 高危 + 6 中危 + 3 低危）收口——`ReconciliationView` 修正 v2.1.99 写反的 `selectedPartyId` 分支（仅 `!selectedPartyId` 时清理明细并 `void loadSummary()`，选中往来方直接返回）；`toChineseMoney` 先 `Number.isFinite` 兜底再 `Math.round(Math.abs(n) * 100)` 转整数分、`cents === 0` 返回「零元整」，整数拆分角/分/元，消除 19.99 浮点少 1 分与 -0.001 的「负零元整」；`ReconciliationView` 卸载 cleanup 先递增 `summarySequenceRef`/`detailSequenceRef` 再中止并置空两个 controller；`InventoryView` 卸载 cleanup 递增 `listSequenceRef` 并中止、置空 `listRequestRef`；`PurchasesView.loadEditorBaseData(signal, seq, ...)` 透传 signal 给两个 fetch、写 state 前比对 `orderDetailSeq`、`AbortError` 静默退出，开单/改单/新建供应商后 3 处调用同步传参；`QuickPriceModal` 关闭复位与卸载 cleanup 拆为两个独立 `useEffect`（卸载 `[]` 始终注册，递增 `searchSeq`、中止并置空 `searchAbortRef`、`setLoading(false)`）；`PrintOrderModal`、`FinanceOrderPrintModal`、`ReconciliationView` 各增 `actionBusyRef` 同步闩覆盖 4 个打印/导出处理器（`finally` 复位，共 12 个）；`CustomersView` 对账单「高清图片发微信」抽为 `handleShareStatementImage`（`statementShareBusyRef` + `try/catch/finally` + `appAlert`）；`SalesOrderListView` 导出记录新增 `exportHistoryAbortRef` 与 `closeExportHistory()`（递增 `exportHistorySeq`、abort 并置空、复位 `exportHistoryLoading`、关弹窗），`openExportHistory` fetch 带 signal 且 `AbortError` 静默退出，关闭按钮与卸载 cleanup 统一调用；移动端 `ui.tsx` 的 `ScanButton` 补 `busyRef` 同步闩。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、229 个 TS 测试文件逐个单进程跑通（累计 1326 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 199 项全通过、mobile `tsc` 0 错误，反向破坏验证 10/10 处转红；新增 `tests/v2.2.00-audit-fixes.test.ts`（11 项）与 `mobile/tests/v2.2.00-mobile-native-locks.test.mjs`（1 项）。版本号按要求为 `2.2.00`（`unified-version` 正则与 `parseAppVersion` 均接受，无严格 semver 校验拦截）。**v2.2.01（本版）**：全仓最后 3 项 Web 前端异步请求生命周期与错误态隔离收口——`PurchaseReturnManager` 把 `error` 拆为列表 `error` 与新建表单 `createError`（列表页只看 `error`、新建表单只看 `createError`），`startCreate()` 补 `createAbortRef` / `createSeqRef` 并把 signal 透传给供应商与可退采购单两个请求、写状态前比对序号、`AbortError` 静默退出，新增 `closeCreate()`（先递增 `createSeqRef` / `supplierSequenceRef`、再 abort 并置空两路句柄、清 `createError`、`setCreating(false)`），「返回列表」与创建成功后退出统一走它；两处卸载 cleanup 补「先递增序号再 abort 并置空」。其余视图卸载/切栏一律「先递增序号 → abort → 置空」：`CustomersView` 补主列表 `listSeq` / `listAbortRef`，`ProductsView` 补 `productListSeq` / `productListAbortRef`，`PurchasesView` 补 `orderListAbortRef`、`supplierListAbortRef`、`editorSupplierSeq`、`searchAbortRef` / `searchTimerRef` 并新增 `switchSubTab()`（四个切标签入口统一走它，切走时作废前一子页在途列表与单据详情），`AnalyticsView` 补 `loadAbortRef` 与卸载 cleanup（先判 `signal.aborted` 再报错），`FinanceView` 的 `loadAccounts`（此前无中止无序号）/`loadTransfers`/`loadFlows` 三路补 `AbortController` 与序号、卸载作废三路、切栏作废转账与流水两路（账户列表不随切栏作废，避免挂载时在途被丢弃后再无重拉、账户下拉框空着），`AuditLogsView` 与 `SalesOrderListView` 补卸载 cleanup。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、229 个 TS 测试文件逐个单进程跑通（累计 1339 项用例通过、0 失败）、Node `.mjs` 单测与 mobile 单测/`tsc` 全通过，反向破坏验证 3/3 处转红；新增 `tests/v2.2.01-async-lifecycle.test.ts`（13 项）。真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。**v2.2.02（本版）**：9 项全仓审查清单（0 高危 + 6 中危 + 3 低危）收口——`order-search-cache.ts` 的 `OrderIndexStore.refresh()` 把 `needFull` 补齐为与 `search-cache.ts` 的 `needFullReload()` 同口径（索引为空但库里已有单据、指纹最大 `updated_at` 比水位更旧即备份导入/回填、行数变多但最大 `updated_at` 未前进即补录旧单，三种情形增量都读不到，一律全量重载；正常新增仍走增量）；`SuperAdminWorkspace.openTenantUsers` / `closeTenantUsersModal` 补 `setTenantUsers([])`，`FinanceOrderManager.openUnpaidPicker` / `closeUnpaidPicker` 补 `setUnpaidDocs([])`（切主账号、切往来方或请求失败时不再残留上一家的列表）；移动端 `DocumentActions` 新增 `activeTemplateIdRef`（渲染期记当前模板，`write()` 与 `await waitForRender()` 后各比对一次，换模板就 `delete jobs.current[key]` 并中止，旧模板画面不再写进新模板的 key），`ui.tsx` 的 `usePagedList` 在 `reset` 时同步清 `items/total/page/totalPages/extra`（换筛选后不再用旧的 `hasMore` 拼上一组的第二页），`Finance.tsx` 收付款编辑页新增 `unpaidError` + `loadUnpaid()` 与 `ErrorBox` 重试（待核销单据加载失败不再显示成「没有未结清的单据」），对账页 `ReconciliationPage` 的 Tab 与 `ReconciliationDetailPage` 都补 `finance.view` 门控（详情缺任一权限直接「权限不足」、不发请求），客户详情「最近单据」/商品详情「库存流水」（同时补 `loadSeq`）/网页同款开单的客户与商品搜索各补局部错误态 + 重试、不再把错误折叠成空数组，`erp-mobile-bridge.js` 在非 `/api/uploads` 与 URL 解析失败分支清 `jhMobileImageSource` 标记。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、231 个 TS 测试文件逐个单进程跑通、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 207 项全通过、mobile `tsc` 0 错误，反向破坏验证 9/9 处转红；新增 `tests/v2.2.02-index-and-list-reset.test.ts`（6 项）与 `mobile/tests/v2.2.02-mobile-native.test.mjs`（8 项），并按新行为收紧 5 处旧断言（详见 CHANGELOG v2.2.02）。移动端修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。**v2.2.03（本版）**：9 项全仓审查清单（1 高危 + 4 中危 + 4 低危）收口——`erp-mobile-bridge.js` 新增 `internalImageSrc`（WeakMap）记录桥接自己写入的占位图与 blobUrl，`processImage` 入口命中内部值直接跳过清理，只在外部写入非 `/api/uploads` 或 URL 解析失败时同时清 `jhMobileImageSource` 与 `internalImageSrc`（修 v2.2.02 回归：图片永远停在占位图）；`DocumentActions` 抽出 `clearStaleLoading()`，模板切换丢弃结果时（等帧后 / 渲染与 PDF 阶段 / catch）同步摘掉 `jobs[key]` 与仍为 loading 的预览；`search-cache.ts` 的 `CacheState<T>` 增加 `generation` 与 `backgroundReload`，三处前台提交与 `invalidateSearchCache` 递增 generation，后台全量校正单飞且仅在 generation 未变且缓存仍是同一 state 时提交 `rows/count/maxUpdatedAt`（参照 OrderIndexStore）；`InventoryView` 切标签（仅真正切换）、从盘点单返回流水及 `/api/inventory` 请求前同步清空 items/total/totalPages；`QuickPriceModal` 客户下拉 onChange 递增 searchSeq、abort 并清空 items/error/hasQueried/loading，`if (!open)` 清理 effect 同步清空 items/error/hasQueried；`ReconciliationView` 切 kind 清 `allParties`，档案下拉请求补 `AbortController` + `cancelled` 标志与 cleanup abort；iOS `getBiometricLoginCredential` 校验失败的清理条件扩为 `errSecSuccess || errSecItemNotFound || errSecDecode`，`shareFileInternal` 在 zipTransferQueue 块开头调用 `cleanupExpiredZipShareTransfers()`；Android 新增 `releasePrintWebView()`（stopLoading + destroy + 置 null）并在创建新 printWebView 前、onFinish 回调、manager == null 与 catch 分支统一调用。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、232 个 TS 测试文件逐个单进程跑通（累计 1351 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 212 项全通过、mobile `tsc` 0 错误，反向破坏验证 11/11 处转红；新增 `tests/v2.2.03-audit-fixes.test.ts`（6 项）与 `mobile/tests/v2.2.03-mobile-native.test.mjs`（5 项），并按新行为收紧 2 处旧断言（详见 CHANGELOG v2.2.03）。移动端与原生修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。**v2.2.04（本版）**：8 项全仓审查清单（0 高危 + 5 中危 + 3 低危）收口——`src/lib/search-cache.ts` 的三处刷新函数新增 `incremental` / `changed` 判定，`state.generation += 1` 只在真的写了缓存（`needFull` 或增量分支）时执行，无变更查询不再推进代次（旧写法每次查询都推，按代次记忆化的下游结果每轮都失效），并把「每 `FULL_RELOAD_MS` 一次的定期全量校正」的 `scheduleBackgroundReload(...)` 从前台增量之前挪到 `maxUpdatedAt` / `count` / `generation` 提交之后（旧顺序下后台快照被自己这一步推进的代次判过期、整份丢弃）；新增 `src/lib/below-purchase-guard.ts`（`BELOW_PURCHASE_PERMISSION`、`belowPurchaseEffectiveUnitPrice`、`firstBelowPurchaseLineNo`、`BelowPurchasePriceError`），`POST /api/sales` 与 `PUT /api/sales/[id]` 对 `SALE` 单逐行核算折后基础单位成交价 `unitPrice × 行折扣% × 单据折扣% ÷ unitRate`，`purchase_price > 0` 且低于进货价（容差 1e-4）而无 `sensitive.belowPurchase` 时返回 403，文案只带行号、不回传进货价，`RETURN` / `QUOTE` 沿用原口径豁免（开单侧逐行记 `linePurchasePrices`，改单侧取 `variantMap` / `stockMap.unitConfig.purchasePrice`）；`FinanceView.loadFlows` 的 `direction` 只在 `section === 'flows'` 时附加，发起流水请求前与顶部子导航切栏时同步清空 `flows` / `flowTotal` / `flowTotalPages` / `flowSummary`；`PlatformBackupSettings` 与 `PaperPrinterSettings` 各新增 `loaded` 状态（仅读取成功置 `true`），`save()` 入口与保存按钮同时校验，`PlatformBackupSettings` 未读取时在表单顶部给出提示与「重新读取」（旧写法读取失败后表单仍是 `DEFAULT_SETTINGS` / `EMPTY_MAPPINGS`，保存一次就把默认白名单、PDF 参数或本机四类纸型分配盖掉）；`ReconciliationView` 的「打印」「分享账单」收进 `detailTab === 'ledger'` 条件，切到欠款单据时 `setShareOpen(false)`；Android `JHNativePlugin.java` 的 `releasePrintWebView(WebView target)` 改为按实例校验（`target != null && printWebView != target` 直接返回），`startPrint(...)` 增加 `WebView ownedPrintView` 参数（`printHtmlInternal` 的 `onPageFinished` 传当前 `view`，`printPdfInternal` 传 `null`），`manager == null` / `onFinish` / `catch` 三处按实例回收，新增 `handleOnDestroy()` 在主线程 `releasePrintWebView(null)` 后 `super.handleOnDestroy()`（旧写法不区分实例，A 的 `onFinish` 会拆掉 B 正在打印的 WebView）。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、233 个 TS 测试文件逐个单进程跑通、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 单测 215 项全通过、mobile `tsc` 0 错误，反向破坏验证 10/10 处转红；新增 `tests/v2.2.04-audit-fixes.test.ts`（12 项）与 `mobile/tests/v2.2.04-mobile-native.test.mjs`（3 项），并按新行为收紧 2 处旧断言（`tests/v2.2.03-audit-fixes.test.ts` 的 generation 收尾、`mobile/tests/v2.2.03-mobile-native.test.mjs` 的 `releasePrintWebView(WebView)` 签名）。后端按**基本单位**比价，与前端「低于进货价」红字预警（按所选单位单价粗比）口径不同，以后端为准；进货价未设置的行不参与校验。Android 原生打印修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。**v2.2.05**：全仓最后 5 项（0 高危 + 3 中危 + 2 低危）收口——`POST /api/sales/import` 的 `ProductImportInfo` 带上 `purchasePrice`（多规格取 `variant.purchasePrice`、单规格取 `product.purchasePrice`，本批新建档按 0），逐行进货价与 Excel 行号用并列数组 `linePurchasePrices` / `lineRowNos` 收集（与 `resolvedItems` 同下标；不能塞进那份最终交给 `salesOrderItem.create` 的对象，否则 Prisma 报 Unknown argument）；`applyLedger === '1'` 时先按单据编号前缀集合核 `sales.create`（其余）/ `sales.return.create`（`XST`）/ `sales.quote.create`（`BJD`）（重复单号与空单跳过，纯历史归档不额外要求），再在事务内对 `SALE` 单在没有 `sensitive.belowPurchase` 时复用 `src/lib/below-purchase-guard.ts` 的 `firstBelowPurchaseLineNo` 逐行核折后基础单位成交价（单价 × 行折扣% × 整单折扣% ÷ 换算率），违规抛 `BelowPurchasePriceError`、外层回 403 且只带 Excel 行号，批次 `catch` 先 `throw` 它再记 `failedBatch`（旧代码只查 `sales.import`——迁移账号拿一份 Excel 就能绕开开单权限建单、扣库存、挂欠款并绕过低进货价闸门）；Android `JHNativePlugin.java` 把「按实例释放」与「无条件释放」拆开：新增 `releaseAnyPrintWebView()` 只给 `printHtmlInternal` 创建新 WebView 前与 `handleOnDestroy()` 用，`releasePrintWebView(WebView target)` 在 `target == null || printWebView != target` 时直接返回，`startPrint` 的 `manager == null` / `onFinish` / `catch` 三处收尾只在 `ownedPrintView != null` 时按实例回收（旧写法 `null` 会「释放当前那份」，PDF 打印一收尾就拆掉 HTML 打印的 WebView）；iOS `presentPrint` 增加 `ownedWebView: WKWebView?`（PDF 传 `nil`、HTML 传自己的 view），`completion` 与 `installOfflineContentRules` 失败回调只在「当前 `printWebView` 仍是本次这张」时置空，`printHtmlInternal` 覆盖引用前先 `stopLoading()` 上一份；`SuperAdminWorkspace` 审计日志「时间」列改走 `formatAuditLogTime()` → `formatBusinessDateTime()`（UTC+8），解析不了回退原切片；Android `printHtmlInternal` 的 `main.post` 与 `startPrint` 开头校验 `Activity`（`null || isFinishing()` → 「当前界面不可用，无法打印」）并统一用局部变量，不再 `getActivity()` NPE 让调用方一直等。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、234 个 TS 测试文件逐个单进程跑通（累计 1369 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 221 项全通过、mobile `tsc` 0 错误，反向破坏验证 9/9 处转红；新增 `tests/v2.2.05-audit-fixes.test.ts`（6 项）与 `mobile/tests/v2.2.05-mobile-native.test.mjs`（6 项），并按新行为收紧 6 处旧断言（`tests/sales-import-bulk.test.ts`、`tests/targeted-regressions.test.ts`、`mobile/tests/v2.2.03|v2.2.04-mobile-native.test.mjs`、`mobile/tests/v2.1.94-b2|v2.1.97|v2.1.98-mobile-native*.test.mjs`）。Android / iOS 原生打印修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。
部署与升级步骤以 INSTALL.md 为准，历代变更见 CHANGELOG.md。

> **上一版概览（v2.1.91，历史）**：服务端/Windows 为 `2.1.91`；Android/iOS App 独立版本为 `2.1.53`（Build 2），最低兼容 App `2.1.38`。本版是「并发锁序 + 权限口径 + 报表/日期口径 + 前端与移动端交互」的集中收口，共 **102 项**，不改表结构、不改环境变量、不改数据库角色 schema（仍为 `8`），Next.js 固定 `16.5.1`。**并发与写入闸门**：收付款/改单/合作方改名/备份恢复/条码查重/用户删除/自动建品等链路补齐锁后重读、锁序统一与软删除拦截，销售导入与商品建档全面过滤 `isActive`；账套备份改 `RepeatableRead` 快照并排除/吊销 `device_sessions`。**权限**：多处「只认管理员」改为按权限键判定（`sensitive.purchasePrice`/`costPrice`/`grossProfit`/`customerDebt`/`supplierDebt`/`unpaidAmount`、`sales.edit|void`、`purchases.*`、`customers.*`、`finance.*`、`inventory.stocktake`、`suppliers.manage`、`products.create|edit`），前端显隐与服务端 403、脱敏三处对齐；结算账户接口允许单据权限读取（无 `finance.view` 只回 `id/name/type/isDefault`）。**报表与日期**：销售/进货列表表尾汇总统一「已完成、排除报价单、退货取负」，对账单退货合计取负，打印「此前欠款/累计欠款」改用接口回传的实时欠款并冻结快照（新增 `src/lib/print-debt.ts`，双端共用），业务日期全量走 `formatBusinessDate`（UTC+8）。**前端与移动端**：批量开票/作废汇总报错并清勾选、对账明细自动加载与表头排序、查看流水同步已提交筛选、商品清空与勾选导出 `ids`、桌面锁屏状态刷新、操作日志重置、打印明细按规格取税码/图片、移动端 9 处新建入口权限、实收清空按 0、盘点扫辅单位按换算率累加、条码生成防死循环（前缀 11 位）、登录手改输入清生物识别凭据。验证：类型检查 0 错误、lint 0 错误（2 条既有警告）、TS 单测 1178 项 = 1148 通过 + 30 跳过、Node 单测 179 项 = 178 通过 + 1 跳过、PGlite 全新库 27 个集成文件 30 个用例全通过且 0 残留；**生产构建未在本机容器完成**（`RLIMIT_DATA` 2GB，webpack 编译阶段 OOM），需在 ≥4GB 可用内存的机器上执行 `npm ci && npm run build`。部署与升级步骤仍以 INSTALL.md 为准，历代变更见 CHANGELOG.md。

> **v2.1.90 概览**：服务端/Windows 为 `2.1.90`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版是一次「报表口径 + 日期口径 + 写入闸门」的集中收口，共 30 项，不改架构、不改表结构、不改环境变量。**报表与日期**：`GET /api/analytics` 的 Top 15 商品/客户过去先对毛销售 `take: 15` 再扣退货，第 16 名之后净额再高也进不了榜、净额为负的商品永远消失（查询抽到 `src/lib/analytics-summary.ts`：全量聚合 → `SALE − RETURN` → 按净额降序 → 再取 15，名称只反查入选的 15 个 id）；`GET /api/dashboard` 今日/本月只聚合销售单，开店当天开单再退货后仍显示虚高的销售额与毛利（同一 helper 净额汇总，`returnOrderCount` 单独给出）；业务日期统一 UTC+8（`src/lib/business-date.ts` 的 `formatBusinessDate` / `parseBusinessDate` / `localDateInputValue`，替换 5 个文件 12 处 `.toISOString().slice(0, 10)` 与前端 4 处默认日期，凌晨单据不再记成前一天、月初不再区间倒挂）。**写入闸门**：作废销售/进货/采购退货/收付款单时若会改动已软删除客户/供应商余额一律拒绝（`voidPartyBlockReason`）；商品导入覆盖更新拒软删除商品与单/多规格跨形态互踩（客户导入同样拒软删除客户）；采购退货建单拒软删除供应商、软删除商品与规格形态变化；商品改档级联不再覆盖多规格明细的专属规格、盘点行保留「商品名 - 规格名」；非管理员不能再清空/伪造辅单位与规格辅单位进货价（`src/lib/product-purchase-prices.ts`），规格盘点流水成本回退既有成本；4 个编辑接口在无 `sensitive.customerAddress`/`sensitive.customerPhone` 权限时一律保留数据库旧备注/地址/电话。**安全与并发**：`GET /api/auth/me` 只返回公开设置字段（不再整行解密含通知凭据的 `SystemSetting`）、超管注册开关只回传两个布尔值；超管安全中心三方法全部 `Cache-Control: no-store`，改密与关闭 2FA 在同一事务内递增 `sessionVersion` 并撤销全部平台会话、清会话与二次验证 Cookie；`reauth` / `system-init/access` 的 POST 补 `no-store`；`PurchaseReturn`、`PurchaseReturnItem`、`CustomerOpeningDebt` 补入字段级加密白名单；`platform_admin_sessions`/`rate_limits`/`backup_alert_nonces` 排除出账套备份；采购退货退款权限键从不存在的 `finance.create` 改为真实存在的 `finance.pay`（与 `POST /api/finance` 的供应商付款口径一致），移动端 CORS 放行 `Idempotency-Key`；用户改名先按 id 升序锁齐历史主单据并补同步采购退货/期初欠款经办人，建号/改角色在事务内按 `roles → users` 取锁（角色被并发删除不再 500）；`PATCH /api/suppliers` 锁后重读、不存在返回 404；默认资金账户切换与默认客户改名都改为按 id 升序一次锁齐（新增 `lockSalesOrdersOfCustomers`）；打印模板设默认取 `docType` 事务级咨询锁、`paperType` 白名单校验、500 不再回显原始错误；设备会话续期只认未过期记录；上传孤儿清理把 `?w=` 图片变体也算引用；桌面端分块 ZIP 导出跨卷 `EXDEV` 降级 `copyFile`；打印文档 `<title>` 转义往来方名称；移动端开单保留 0% 折扣。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 19.0 / PGlite 0.6.1 WASM）全新库上的真库集成回归与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.89 概览**：服务端/Windows 为 `2.1.89`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版修三处账目与写入侧缺陷，都不改架构、不改表结构、不改环境变量：**① 高危：客户欠款对账单漏算抹零、预收抵扣与退货现金退款**——`GET /api/customers/[id]/statement` 旧口径只取 `flowType in (CUSTOMER_RECEIPT, SALE_RECEIPT) && direction = IN && amount > 0` 的流水，于是「全额抹零」（`amount = 0, discount_amount = 50`）、「纯预收抵扣」（`amount = 0, prepay_deduct = 100`）与「退货现金退款」（`SALE_REFUND`，`direction = OUT`）三种真实收付款在对账单上整行消失，本期收款永远对不上 `customers.debt_balance`（客户拿对账单来问，账上就是差一截）。现在口径抽到 `src/lib/customer-statement.ts`（`loadCustomerStatement` 查库 + `buildCustomerStatement` 纯计算），与 `finance/reconciliation`、`rollbackFlowEffects` 同一套结算规则：已结算 = `amount + discount_amount + prepay_deduct`；收款（`CUSTOMER_RECEIPT` / `SALE_RECEIPT`）欠款 −已结算，退货现金退款（`SALE_REFUND`）欠款 +已结算并单独一行标注；期末由「客户当前欠款 − 期末之后的一切变动」反推，期初 = 期末 − 本期，明细是一张统一流水账（销售单 / 销售退货单 / 收款单 / 退货现金退款 / 期初欠款单，字段分开写「应收、实收现金、抹零、预收抵扣、现金退款、欠款增减、结余」），逐行结余从期初滚到期末、任意区间恒等于 `customers.debt_balance` 在区间末的值；`CustomersView` 的对账单弹窗、打印与高清图片同步改为这张账（旧 `summary.periodSales/periodReturns/periodReceived/currentDebtBalance` 与 `orders`/`receipts` 字段保持兼容，缺字段时前端自动回退）。**② 中危：自动建品撞库命中已软删除商品被静默复用**——`resolveSalesOrderProductIds`（销售开单与改单共用）过去只按名称/规格/货号撞库，不读 `is_active`；商品名索引本身含已删除档案，于是新单据会挂到一份列表、开单选择器与对账单里都看不到的商品上（库存与成本全落在空档案）。现在候选查询补回 `is_active`，单规格与多规格两条命中路径命中已删除档案都直接报错「该商品已停用或删除，请先在商品档案中恢复后再使用」，既不静默复用也不顺手新建重复档案。**③ 中危：导入与盘点可以写入已软删除往来方/商品**——`POST /api/sales/import` 在 `applyLedger = true`（同步扣库存与客户欠款）时，持锁读完客户与商品的 `is_active` 后拒绝已删除档案（`applyLedger = false` 的纯历史归档保持兼容——它正是用来搬老系统已停用品项的历史单据）；`POST /api/inventory` 盘点在 `SELECT ... FOR UPDATE` 时一并读 `is_active`，已删除商品直接拒（旧代码只看商品存不存在，能给空档案盘盈盘亏）。两处判定收进 `src/lib/master-data-write-guards.ts`（`ledgerCustomerBlockReason` / `ledgerProductBlockReason` / `stocktakeProductBlockReason`）。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）全新库上的真库集成回归与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.88 概览**：服务端/Windows 为 `2.1.88`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版修两处写入侧漏洞，都不改架构、不改表结构、不改环境变量：**① 高危：`PUT /api/sales/[id]` 的「自动新建商品」没有任何保护**——改单旧代码对明细里没有 `productId` 的行直接 `tx.product.create`：不取 `jh-erp:product-identity-unique` 咨询锁（与商品建档 / 商品导入 / 销售开单的「咨询锁 → 行锁」反序，同一商品一边改单一边被引用时会 AB/BA 死锁）、不查重名与多规格冲突（撞库同名同规格会凭空多出一份重复档案）、同一张单里同一个新商品写两行就建两个档案、也不拦「新商品带 `variantId`」。现在开单与改单共用 `src/lib/sales-product-autocreate.ts` 的 `resolveSalesOrderProductIds`：`variantId` 守卫 → 未开启自动建档报错 → 新商品 1:1 单位限制 → 同单按 `productIdentityKey` 去重 → 撞库同名同规格直接复用、同名命中多规格商品的某个规格时要求先选规格 → 其余才建档；咨询锁在 `PUT` 事务的第一句、`sales_orders ... FOR UPDATE` 之前取（判断只看请求里有没有 `!productId` 的行，不看 `settings`——设置是在主单据行锁之后才读的，那时再取锁已经晚了）。**② 中危：可以向已软删除（`is_active = false`）的客户 / 供应商写入单据**——`POST /api/sales` 旧判定 `d.orderType !== 'RETURN' && !is_active` 让退货单可以开给已删除客户（应收冲减挂在一份已删除的档案上）；`PUT /api/sales/[id]` 把 `isActive` 与 `isEnabled` 合并成一个判断，退货单换客户时同样放行；`PUT /api/purchases/[id]` 换供应商只看存在性。现在口径收进 `src/lib/party-document-guards.ts`：已删除一律拒绝（含退货单，提示先恢复档案），停用保留 `RETURN` 豁免（新开单：非退货单拒绝；改单：只有原单本身是退货单才放行），进货改单切到已停用 / 已删除供应商一律拒绝。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）全新库上的真库集成回归与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.87 概览**：服务端/Windows 为 `2.1.87`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版修三件事，都不改架构、不改表结构、不改环境变量：**① 供应商对账单与导出漏掉采购退货（高危账目失真）**——`purchase_returns` 建单时会把应付直接写进 `suppliers.payable_balance`（减 `debt_offset_amount`），并按 FIFO 把被冲抵的每张 `purchase_orders` 的 `payable_amount`/`unpaid_amount` 同时冲小；旧对账 `GET /api/finance/reconciliation?kind=SUPPLIER` 却把进货单**当前** `payable_amount` 当本期应付、且完全不读 `purchase_returns`，于是跨月退货会把历史月份改写（三月进货 ¥1,000、四月退货冲抵 ¥300 后，回看三月变成「期初 0 / 本期 700 / 期末 700」），四月账上那 −¥300 更是凭空消失（期初 700/本期 0/期末 700）。现在口径统一抽到 `src/lib/supplier-reconciliation.ts`（汇总 `loadSupplierDebtMovements`、明细 `loadSupplierStatement`，导出复用明细）：进货单**原始应付 = 当前 `payable_amount` + 该单上未作废退货的冲抵分摊合计**；未作废 `purchaseReturn` 按 `orderDate` 计入本期或「期末之后」，本期 −`debt_offset_amount`、之后同样减，因此 期末恒等于 `suppliers.payable_balance`、任意区间期初+本期=累计闭合；明细新增 `docType: '采购退货单'` 行（应付 = −退货总额、实付 = −现金退款、欠款 = −冲抵额，并带退货商品明细），现金退款只走这一行、`SUPPLIER_REFUND` 流水不计入付款。导出渲染同时抽到 `src/lib/reconciliation-export.ts`，真库测试渲染的就是这份生产代码。**② 往来方改名锁序（死锁）**——`customers/[id]` PATCH、`suppliers` PATCH、`settings` PATCH（默认零售/批发客户改名）旧写法是「先 `customer/supplier.update` 持往来方行锁 → 再 `updateMany` 改历史单据的 `customerName`/`supplierName`」，与销售/进货改单作废的「先主单据、后往来方」相反，同一往来方一边改名一边改单会 AB/BA 死锁；现在统一「咨询锁 → `lockSalesOrdersOfCustomer`/`lockPurchaseOrdersOfSupplier`（单条 SQL，`WHERE … ORDER BY id FOR UPDATE`）→ `lockCustomers`/`lockSuppliers` → 才 update + updateMany」，`customers/import` 更新模式也改为按 `id` 升序排序后一次 `lockCustomers` 锁齐再逐条更新。**③ `customers/recalc-debt` 漏了 `prepay_deduct`**——扣减未核销 `CUSTOMER_RECEIPT` 时补上 `+ COALESCE(f.prepay_deduct, 0)`，与 `reconciliation`、`rollbackFlowEffects` 的「已收 = 金额 + 折让 + 预抵」口径一致，一键校准不再把有预抵的客户欠款算高。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更（沿用 `purchase_return_debt_allocations(purchase_order_id)`、`sales_orders(customer_id, order_date)`、`purchase_orders(supplier_id, order_date)` 索引）；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）全新库上的真库集成回归与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.85 概览**：服务端/Windows 为 `2.1.85`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版修复 4 项资金校验、管理员权限、主数据软删除与前端随机数缺陷，不改架构、不改表结构、不改环境变量：① **中危：`POST /api/finance` 接受错配的 `customerId`/`supplierId`**——作废路由（`PATCH /api/finance/orders/[id]` 的 `rollbackFlowEffects`）明确拒绝「其他收支带往来方」「收款单带供应商」「付款单带客户」，但建单路由过去原样落库，写进去的流水就永久作废不了（账户余额与客户欠款都退不回来，只能改库）。现在建单前用 `src/lib/fund-flow-party.ts` 的 `flowPartyMismatchReason` 按 `flowType` 返回 400，落库时再用 `normalizeFlowParty` 按类型把不相关字段归零。② **中危：账套管理员可自降级 / 改角色导致账套永久失去管理员**——`PATCH /api/users` 补上「当前操作人的最终角色（`resultingRole`，含 `customRoleId` 的 `baseRole`）必须是 ADMIN」，直接改 `role` 与绑 STAFF 角色两条路径都拦；`PATCH /api/roles` 把 `baseRole` 从 ADMIN 改成 STAFF 时，在事务内按全库锁序（咨询锁 → `roles` 行锁 → `users` 行锁）取锁，拒绝「降级当前操作人自己绑定的角色」与「改完账套内没有启用中的 ADMIN 用户」两类操作。③ **低-中危：客户/供应商软删除未在事务内加行锁、负应付漏检**——`DELETE /api/customers/[id]`、`PATCH /api/customers/[id] {isActive:false}`、`DELETE /api/suppliers` 统一进 `$transaction`，先 `lockCustomers`/`lockSuppliers` 持锁重读，再按 `Math.abs(余额) <= 0.005` 判定后写 `isActive:false`；旧代码用事务外读到的余额做判定（并发收款/进货会基于过期快照放行），供应商只拦 `payableBalance > 0`，负应付（预付/多付）直接放行。④ **低危：超管台「随机生成临时密码」用 `Math.random()`**——`SuperAdminWorkspace` 改用 `crypto.getRandomValues`（拒绝采样消除 `% 56` 的取模偏置、Fisher–Yates 洗牌、固定抽一枚大写/小写/数字/符号保证符合密码策略），环境没有 CSPRNG 时直接报错而不是退回可预测的伪随机。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）真实数据库上的集成对照与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.84 概览**：服务端/Windows 为 `2.1.84`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版修复 4 项并发与前端兜底缺陷，不改架构、不改表结构、不改环境变量：① **中危：统一全局/表级咨询锁与行锁顺序**——`jh-erp:product-identity-unique` 一律先于行锁：`PATCH /api/products/[id]` 旧代码先 `products FOR UPDATE`、后取咨询锁，与「商品建档 / 商品导入 / 销售开单自动建品」的「咨询锁 → 行锁」方向相反，同一商品一边改档一边被开单引用时会 AB/BA 死锁；现在咨询锁提到改档事务的第一句。`POST /api/sales` 在明细需要自动建品（`autoCreate` 开启且某行无 `productId`）时，把身份咨询锁提到锁 `customers` 之前，循环里不再重复取锁。全库巡检（`pg_advisory_xact_lock` 不得晚于同一文件里的任何 `FOR UPDATE`）已固化为单测。② **中危：`POST /api/purchases/returns` 的锁覆盖复查与幂等快路径脱敏**——路由套 `withAllocationRetry`，并在锁完候选进货单与供应商后立刻重查 FIFO 候选集，发现未锁单据（窗口里新增了未付进货单，或有单据被恢复成未付）就抛 `AllocationRetryError` 整笔重跑，杜绝「持供应商锁反向去抢 `purchase_orders` 行锁」；幂等快路径原先把未脱敏的 `purchase_return` 直接回传，无 `sensitive.purchasePrice` 的员工能从重放响应里看到进货单价与备注，现在与正常返回、异常重放统一走 `serializeForRole(..., PURCHASE_SERIALIZATION_OPTIONS)`。③ **低危：`POST /api/customers/recalc-debt` 的锁序与只读预览误锁表**——`dryRun=1` 预览是纯只读查询，旧代码同样带 `FOR UPDATE OF c`，会把整张 `customers` 表锁住、期间所有开单/收款/客户改档排队等锁；现在预览不带锁，正式执行改为 `ORDER BY c.id FOR UPDATE OF c`（与全库统一锁序一致）。④ **中危：工作台与供应商列表首载兜底**——`DashboardView` 旧写法 `fetch(...).then(r => r.json())` 在 5xx/HTML 错误页时抛未捕获异常、`data` 永远为 null，页面永久卡在「正在加载经营数据...」；现在改用 `src/lib/client-fetch.ts` 的 `fetchJson`，失败展示明确错误与「重试」按钮。`PurchasesView.loadSuppliers` 同样改用 `fetchJson`，失败时 `appAlert` 提示并保留原有供应商列表与应付合计，不再静默清空。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）真实数据库上的集成对照与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.83 概览**：服务端/Windows 为 `2.1.83`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版只修 v2.1.82 引入的两处细节缺陷，不改架构、不改表结构：① **中危：付款改单重复加回旧付款金额**——`PUT /api/finance/orders/[id]` 的 `rollbackFlowEffects` 回滚 `OUT` 流水时已把旧付款金额加回 `lockedBalance`，出账判定又叠加了一次旧拆分明细，「余额 100 + 原付款 80」的真实可用 180 被算成 260，改大到 250 会误放行并落库成 -70。现在余额回滚与出账判定抽到 `src/lib/payment-allocation.ts` 的 `applyRolledBackSplits` / `assertLockedBalancesCoverPayments`（改单与作废共用一套算法，判定只读回滚后的现值），`PUT` 里的重复加回已删除；收款（`IN`）只入账不出账、没有余额下限，不受影响；该路由本就只允许改收款单/付款单，`TRANSFER` 只出现在 `PATCH` 作废分支且按配对流水金额校验，不存在同类重复计算。② **低危：快捷收款加锁后没复查用户指定的核销单据**——`POST /api/customers/[id]/collect` 是「读候选 → 按 id 升序锁齐 → 加锁后复查候选集」，但复查只认得「集合变大」：用户点选的单据在窗口里被结清或作废后从 `targetOrders` 静默消失，本次收款就改成核销其余单据。现在锁后重查 `targetOrders` 之后补上与第一步完全相同的成员校验，指定单据失效直接抛「所选销售单不属于该客户、未完成或已结清」并整笔回滚。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）真实数据库上的集成对照与反向破坏验证。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.82 概览**：服务端/Windows 为 `2.1.82`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版只做一件事：**把收付款核销链路的行锁顺序并入全库统一锁序**。v2.1.81 统一了「单据与导入」路由的锁序，但 `src/lib/payment-allocation.ts`、`POST /api/finance/orders`、`PUT/PATCH /api/finance/orders/[id]`、`POST /api/customers/[id]/collect` 仍是「先锁往来方（`customers`/`suppliers`）→ 再锁核销单据（`sales_orders`/`purchase_orders`）」，与销售/进货改单作废的方向相反，同一客户一边收款核销、一边改单或作废时会 AB/BA 死锁（40P01）整单回滚。现在整条链路固定为「核销单据（按 `id` 升序）→ 往来方 → `fund_accounts` → `fund_flows`」：`row-locks.ts` 白名单新增 `sales_orders` / `purchase_orders` / `fund_flows` 与 `lockSalesOrders`/`lockPurchaseOrders`/`lockFundFlows`；`payment-allocation.ts` 拆成 `normalizeAllocations`（纯校验）、`lockAllocationOrderRows`、`lockAllocationParty`、`lockAllocationTargets`、`validateLockedAllocations`，并把「固定顺序 + 同表去重升序 + 分块」作为唯一取锁入口；收付款单改单/作废改为「先按快照算出锁集 → 按序锁齐 → 最后锁 `fund_flows` → 复查快照」，复查不一致就整笔重跑；「按日期 FIFO 自动核销」的「读候选 → 加锁」窗口改为「加锁后复查候选集，变大则抛 `AllocationRetryError` 由 `withAllocationRetry` 重跑」，杜绝倒序取锁。数据库角色 schema 仍为 `8`，无新增环境变量，无表结构或索引变更；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）真实数据库上的集成对照。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.81 概览**：服务端/Windows 为 `2.1.81`；Android/iOS App 独立版本为 `2.1.53`（Android/iOS Build 2），最低兼容 App `2.1.38`。本版（v2.1.81）修复 4 项并发与前端错误处理缺陷：① **统一全库单据与导入路由的 `FOR UPDATE` 行锁顺序**：新增 `src/lib/row-locks.ts`，锁序固定为「主单据 → `customers`/`suppliers` → `products` → `product_variants` → `fund_accounts`」，同表多行一律去重后按 `id` 升序、用一条参数化语句（`WHERE id IN (...) ORDER BY id FOR UPDATE`，200 行分块）一次锁齐；`POST /api/sales`（原先是先锁账户再锁商品）、`/api/sales/import`（改成两遍式：先建档与算金额，再按统一顺序一次锁齐，最后才建单并写库存/欠款/流水）、`/api/products/import`（单规格与多规格更新都先批量锁 `products` 再锁 `product_variants`）、`/api/sales/[id]` 与 `/api/purchases/[id]` 的改单/作废（旧流水账户 + 新账户合并去重后一次锁齐）都已改造，改造后这些文件里只剩「主单据 + 往来方」两类确定性行锁。② **销售退货单改单的负库存判定**：`PUT /api/sales/[id]` 不再按「回滚旧单」的中间态拒单，而是在应用完新明细后按**最终库存**统一判负（单规格看 `st.qty`、多规格逐规格 + 商品合计），既修掉「退货 10 件、现有 5 件、改成 8 件」被旧逻辑误拒，也补上「改草稿 / 删掉单规格商品」时终态为负的漏检。③ **作废与改单回滚随单收款未校验资金账户余额**：判定抽到 `src/lib/order-edit-guards.ts`，作废时对回滚 `IN` 流水按账户净变动校验 `balance - amount >= 0`，改单时按「旧流水回滚 + 新流水入账/出账」的净变动校验最终余额 `>= 0`，不足则整单拒绝并返回明确 400 文案。④ **前端列表页统一错误处理**：新增 `src/lib/client-fetch.ts` 的 `fetchJson`（网络异常、非 2xx、响应体不是 JSON 三种失败都收敛成结果对象），`ProductsView`、`CustomersView`、`FinanceView`、`FinanceOrderManager`、`InventoryView`、`ReconciliationView`、`AnalyticsView` 的列表加载全部改用，失败时弹出明确提示并保留当前已有列表，不再抛未捕获的 JSON 解析异常、也不把列表清成空状态。其余架构保持不变：v2.1.77~v2.1.79 的十万级单据解密检索索引（按账套 schema 分区、首次分批加载、之后用 `max(updated_at) + count(*)` 指纹增量同步，密文条件解析成精确且不截断的单据 ID 集合，总数/分页/排序/汇总仍由 PostgreSQL 按原语义计算；`src/lib/order-index-dirty.ts` 与 `prisma.ts` 写后钩子保证写后即时可见，v2.1.80 的提交代次快照消除了提交窗口内的误销账），单账套上限 500,000 单 / 1,200,000 明细，LRU 分区上限 16；运行时设置缓存、PDF 渲染调度器、prisma 连接池与搜索缓存统一挂在 `globalThis`。数据库角色 schema 仍为 `8`，无新增环境变量要求；Next.js 固定为 `16.5.1`。本版验证范围为类型检查、lint、单元测试、生产构建，以及 PGlite（PostgreSQL 17.5 WASM）真实数据库上的集成对照。部署以 INSTALL.md 为准，历代 INSTALL 原文在 CHANGELOG.md。
> **v2.1.75 ARM64 隔离验收（2026-12-13）**：独立 `jh-erp-v2175-test` Compose 项目以 PostgreSQL 18.7 合成数据库和 Next.js 16.5.1 ARM64 生产镜像完成 **123/123** 真实 API E2E。app 仅绑定 `127.0.0.1:33175`，测试数据库仅映射 `127.0.0.1:35435`，仅测试栈设置 `HTTP_ACCESS_GUARD=off`，未启动备份服务；应用、provisioner 与数据库健康，`/api/health` 返回 200，认证后的 `/api/version` 为 `2.1.75`，数据库角色 schema 为 `8`。覆盖敏感备注权限下的销售/采购/财务搜索与导出，以及收付款列表、未结收付、资金流水、商品 Excel 备注和相邻权限回归。测试后删除本轮容器、网络、卷、专属镜像、远端目录、一次性凭据并关闭 SSH 隧道；测试机原有 **16 个容器、8 个网络、14 个卷**测前/测后完全一致。未推送、未创建 Release、未部署生产，详见 `测试报告-v2.1.75.md`。
> **v2.1.74 ARM64 隔离验收（2026-12-13）**：在独立 `jh-erp-v2174-test` Compose 栈、PostgreSQL 18.7 合成数据库和 Next.js 16.5.1 ARM64 生产镜像上完成 **87/87** 真实 API E2E；app 仅绑定 `127.0.0.1:30874`，测试数据库仅映射 `127.0.0.1:35434`，仅测试栈设置 `HTTP_ACCESS_GUARD=off`，未启动备份服务。`/api/health` 返回 200、角色 schema 为 8；覆盖加密 dashboard 库存预警、销售混合筛选、导出权限/公式处理、桌面大小写解锁、会话撤销和 TOTP。收款与客户对账导出均返回 XLSX，`DATA_EXPORT` 审计各记录 1 条。验收后停止本地隧道并清理本轮容器、网络、镜像和 `/tmp` 数据；测前测后 测试机既有 **16 个容器、8 个网络、14 个卷**清单完全一致。详见 `测试报告-v2.1.74.md`；未推送、未创建 Release、未部署生产。
> **v2.1.73 ARM64 隔离验收（2026-12-13）**：在 ARM64 测试环境上用唯一 `jh-erp-v2173-test` Compose 项目、PostgreSQL 18.7 合成数据库和 Next.js 16.5.1 ARM64 生产镜像完成真实 API 验收；应用仅绑定 `127.0.0.1:30873`，测试数据库仅映射 `127.0.0.1:35433`，测试栈单独设置 `HTTP_ACCESS_GUARD=off`，未启动备份服务。旧专项回归 56/56、新审计专项 66/66 通过；覆盖供应商欠款/电话权限、对账与客户 Excel 手机号匹配、角色删除/改权会话撤销、超管重置密码/2FA/停用撤销、租户 TOTP 改密等。应用、Provisioner、数据库均健康，`/api/health` 返回 200，认证后 `/api/version` 为 2.1.73。E2E 夹具登出已完成用例的员工以遵守默认 5 台 PC 设备名额。测试后移除本轮容器、网络、镜像、合成数据库和临时密钥；既有测试机容器测前/测后 16 个 ID、名称、状态、镜像完全一致。未推送、未创建 Release、未部署生产，详见 `测试报告-v2.1.73.md`。
> **v2.1.72 ARM64 隔离验收（2026-12-13）**：在 ARM64 测试环境上以唯一 `jh-erp-v2172-test` Compose 项目、PostgreSQL 18.7 合成库和 Next.js 16.5.1 ARM64 生产镜像完成真实 API 验收；应用仅绑定 `127.0.0.1:30872`，测试数据库仅映射 `127.0.0.1:35432`，隔离栈临时设置 `HTTP_ACCESS_GUARD=off`，未启动备份服务。专项 E2E 56/56 通过，覆盖收付款权限隔离、欠款名单/分析、客户敏感字段导入、辅单位进货价保留、销售导入模板权限及目标服务端版本；`/api/health` 返回 HTTP 200，角色 schema 8。测试结束已清除本轮容器、网络、专属镜像、合成数据库及临时密钥目录；清理前后 测试机既有容器 ID/名称/状态一致。未推送、未创建 Release、未部署生产，详见 `测试报告-v2.1.72.md`。
> **v2.1.71 ARM64 隔离验收（2026-12-13）**：在 ARM64 测试环境的唯一 Compose 项目、独立 `/tmp` 数据目录及仅回环绑定 `127.0.0.1:31771` 上，以 Next.js 16.5.1 生产构建和 PostgreSQL 18.7 合成账套完成 14/14 真实 API E2E。覆盖员工详情授信脱敏、旧客户端默认提交 `creditLimit: 0` 仍可编辑普通资料且原额度保留、无权限员工直接提交非零越权额度仍保持原值，以及管理员可改额。loopback 验收栈单独设置 `HTTP_ACCESS_GUARD=off`（仅用于本机同源测试，服务只绑定回环）；未启动备份服务，未触碰现有 ERP 容器。验收后清理了本栈容器、网络、专属镜像、合成数据库/密钥与 `/tmp` 数据目录。详见 `测试报告-v2.1.71.md`。
> **v2.1.68 ARM64 隔离验收（2026-12-13）**：使用独立 Compose 项目、唯一容器/数据目录、仅回环端口及合成超管/账套完成真实流程；先将该账套 `system_settings.sales_price_hint_fields` 写为 SQL `NULL`，全量备份 API 导出为默认字段列表，再把备份 JSON 字段改回 `null`，真实导入 API 成功且读取到默认列表。因 loopback 来源不在默认 HTTP 白名单，临时验收栈单独设置 `HTTP_ACCESS_GUARD=off`；验收后已清理该栈、数据、专属镜像/网络与临时密钥，既有容器未改动。本版未推送或发布，详见 `测试报告-v2.1.68.md`。

> **v2.1.65 ARM64 隔离验收（2026-12-13）**：使用独立 Compose 项目、loopback 端口与合成数据完成真实流程。既有 E2E 套件分别为 110/110、23/23、3/3、23/23、16/16、18/18、64/64；专项 E2E 44/44，双 worker 14/14。云端 TypeScript 684 通过/0 失败/2 跳过、Node 135/135、typecheck 通过、lint 0 错误（2 条既有导航警告）；移动端 Node 107/107，`build:mobile-ui` 已成功重建并校验后清理生成 bundle。
> **覆盖边界**：F1 登录时序比较只有 3 组，dummy bcrypt 代码与功能路径已复核，但样本不足以作为统计性时序结论；F6 本轮未做真实 GeoLite 下载或 ARM MMDB 正向查询；F7/F8 属设计/权限观察项，本轮无对应专门端到端覆盖。逐项证据见单独交付的 `测试报告-v2.1.65-ARM复测.md`。
> **iOS 工作流与发布状态**：交付源码中的 `.github/workflows/ios.yml` 本地新增 `workflow_dispatch` Release（标签 `build-<run_number>`，资产 `UnsignedApp.ipa`），保留原 `ios-v*` tag Release。合并后需在仓库 Actions Workflow permissions 允许 Read and write；本轮未推送或发布。
> **Actions 加固状态（v2.2.13 已完成）**：Desktop、Android、iOS 三个 workflow 各自 7/7 外部 Action 引用均已固定到完整 40 位提交 SHA；顶层权限均已收紧为 `contents: read`，`contents: write` 仅限缩至各自的 `publish-release` job。

## 1. 项目定位与永久红线

* **产品名称**：**嘉恒进销存**（项目目录、容器前缀、文档与包名统一为 `JH-ERP` / `jh-erp`，数据库默认名为 `jh_erp`；全项目严禁出现任何第三方竞品名称）。

* **核心定位**：自托管、PC（浏览器 + Windows Electron 客户端）与移动端（PWA + iOS/iPadOS Capacitor 客户端）自适应的中文进销存系统，专为**批发贸易、老客历史报价记忆、赊销挂账、80 列针式打印机套打与多主账号独立隔离**深度优化。

* **【永久禁止项】任何二次开发均不得引入**：

  * 严禁开发：商城、云店、门店收银台（POS）、应用中心、以及任何 AI 功能。

  * 严禁引入：重型 ERP 多级审批流、生产制造 BOM、复杂复式会计凭证。

## 2. 技术栈与核心开发参数

| 维度 | 技术栈 / 版本 | 关键参数与配置说明 | 
| ----- | ----- | ----- | 
| 全栈框架 | Next.js `16.5.2` (App Router) + React `19.3.1` + TypeScript JS `6.0.3` / TypeScript 7 原生检查器 `7.0.2`（lockfile 版本） | Node.js `24` / npm `11.19.1`；`output: 'standalone'`，`poweredByHeader: false`，Tailwind CSS `4.3.5` |
| 数据库与 ORM | PostgreSQL `18.7` + Prisma `7.10.1`（`@prisma/adapter-pg` + `pg`） | `DECIMAL(12, 2)` 金额精度；PG18 卷挂载 `/var/lib/postgresql`；仅 Docker 内网通信，**严禁映射 5432 端口到宿主机** | 
| 多主账号隔离 | **PostgreSQL Schema-per-Tenant** + Node.js `AsyncLocalStorage` + 每 schema 一个 Prisma 连接池 | 初始主账套在 `public` Schema；每个非 public 租户使用数据库作用域独立 PostgreSQL `LOGIN` 角色，连接池直接以该身份认证；共享 runtime 角色不是租户角色成员，也无租户 schema 权限。请求缺少上下文或 schema 格式非法时拒绝处理，不回退到 `public`；平台操作须显式使用 `publicPrisma` 或绑定 `public`。每租户 Schema 为 `jh_t_<slug>_<hex6>`；池 max 随单进程预算动态收缩：public `min(10,max(1,floor(budget/2)))`，每租户 `min(5,max(1,budget-publicMax))`；默认预算 40 时池上限仍为 10/5；预算 2 时两池各 max 1，租户并行列表查询在池内排队；所有池共用 FIFO 许可闸门，空闲连接 1 秒回收；获准后 socket 建连超时 20 秒；许可等待 deadline 默认 15 秒（`PG_CONNECTION_WAIT_TIMEOUT_MS`，可配置 100–19999ms），超时/取消从 FIFO 队列移除；多 app 实例须将预算相加并为备份/运维连接留余量 |
| 认证与会话 | `bcryptjs` (12 轮) + `jose` (HS256 JWT HttpOnly Cookie) + `otplib` + `qrcode` | 业务登录先以主账号/邮箱定位租户，再使用其独立数据库身份验证；账套登录 Cookie `erp_session`（12h）。平台超管使用独立账号与服务端会话；超管登录审计前显式绑定 `public`。账号连续失败 5 次锁 15 分钟；可信 IP 连续失败 20 次锁 15 分钟；无可信 IP 时仅按账号锁定 |
| 应用层加密 | Node.js 原生 `crypto` **AES-256-GCM**（Prisma `$extends` 拦截器） | 密文前缀 `enc:v1:<iv>:<tag>:<cipher>`；加密密钥以不可逆指纹绑定并在 app/seed 启动校验，错钥 fail-closed；透明加密用户 TOTP/电话、客户/供应商隐私字段及销售收货信息 | 
| Web 安全防护 | `src/proxy.ts` + `src/lib/csp-policy.ts` + `next.config.ts` | 请求级随机 nonce CSP；`script-src` 不含 `'unsafe-inline'`；主策略与 PDF 策略均设 `style-src-attr 'none'`，动态样式经白名单转 nonce stylesheet class；只有通过共享密钥认证的 HTTPS 代理才读取 `X-Forwarded-For` 最右侧地址并忽略 `X-Real-IP`；另含 CSRF、限流、`no-store`、HSTS 与安全响应头 |
| 真实矢量 PDF | 服务端 Alpine `chromium` + `font-noto-cjk`；Windows 端 Electron `printToPDF` | 服务端先以 `parse5` HTML5 解析及标签/属性白名单净化，再内联受控本地上传图片；CSP 限定 `img-src data:`，禁止活动内容；保持中文矢量文字与精确纸张尺寸 |
| 打印与导图 | Pointer Events + `PrintRenderer` + `html-to-image` | 1:1 mm 毫米级画布、2mm 磁吸网格、固定行数/行高分页；编辑器拖动/缩放由 pointer events 驱动，打印与导图样式走 nonce stylesheet/class | 
| Excel 导入导出 | `exceljs` `4.4.0` + `pinyin-pro` `3.26.0` | 销售单明细导出支持**整单主信息列自动纵向合并单元格**、鼠标拖拽调整列顺序、按 Schema 隔离的 30 天导出记录 | 
| Windows 客户端 | Electron `45.7.0` + electron-builder `26.18.0` + `electron-store` | 系统打印机枚举、离屏微米级防旋转直打、原生矢量 PDF 导出、原生系统剪贴板复制图片与选择文件保存/下载 PNG |
| iOS/iPadOS 客户端 | Capacitor `9` + WKWebView（Bundle ID `com.jherp.mobile`） | App 内置静态 UI，服务器仅提供 API；Node.js `24`、iOS `16+`；扫码、系统分享与 AirPrint 经原生桥接；当前 `v2.2.78` Build 1（`ios-v2.2.78-1`）Release 提供未签名 IPA，不是 TestFlight/App Store 包 |
| 定时加密备份 | Alpine `3.25` + `postgresql18-client` + `openssl` + `rclone` | `pg_dump` + `gzip` + `AES-256-CBC (PBKDF2)` + HMAC-SHA256 `.mac` sidecar；附件归档排除 `.image-cache/`、`.upload-auth/` 和 `*.xlsx.meta.json`；恢复仅允许空数据库并以单事务执行；备份运行 UID/GID 默认 `1011:1011`，可由 `.env` 按数字改为宿主机现有身份，无需同名 NAS 用户；root 在降权前准备备份/恢复所需角色 SQL 私有副本；旧五字段监控状态兼容，Cron 指纹变化时更新期限且保留逾期补跑；远端故障通知按到期周期去重，恢复后新故障可再通知；远端清理仅限目标目录顶层的命名匹配备份 |

## 3. 主要环境变量参数清单（`.env`）

| 变量名 | 默认值 / 格式 | 作用与注意事项 | 
| ----- | ----- | ----- | 
| `APP_PORT` | `3000` | 应用对外映射端口 | 
| `TZ` | `Asia/Shanghai` | app/backup 使用本地展示与定时备份时区；PostgreSQL 会话固定 UTC，统一无时区 Prisma `DateTime` 与 SQL `now()` | 
| `POSTGRES_USER` | `erp_user` | PostgreSQL 用户名 | 
| `POSTGRES_PASSWORD` | 32 位以上强随机口令 | PostgreSQL 密码；Compose 入口使用 URL API 编码，可用特殊字符（`.env` 中含 `$`、`#` 或空格时用单引号包围） | 
| `POSTGRES_DB` | `jh_erp` | 数据库名（内含各主账号独立 Schema） | 
| `ERP_ROLE_SCHEMA_VERSION` | Compose 固定为 `8`；纯 Docker 的 db/backup 必须传入 | 数据库授权 metadata 版本；须与 `src/lib/role-schema-version.json` 的期望值一致，版本不匹配时 app 拒绝启动 |
| `ERP_RUNTIME_USER` / `ERP_RUNTIME_PASSWORD` | 独立角色名 / 至少 32 字符强随机口令 | app 运行时 ORM 读写使用；不可为 superuser、不得继承其他角色 |
| `ERP_MIGRATOR_USER` / `ERP_MIGRATOR_PASSWORD` | 独立角色名 / 至少 32 字符强随机口令 | 仅注入 db、backup 与内部 `provisioner`；app 不接收 migrator 口令。用于 Prisma DDL/schema 同步、租户 Schema 创建/归档及恢复授权；必须与 runtime、bootstrap 角色及口令区分 |
| `ERP_TENANT_LOGIN_SECRET` | 64 位十六进制随机密钥 | app、db、provisioner、backup 必须一致；用于按数据库名与 tenant schema 派生独立 LOGIN 密码。妥善保管，变更会轮换租户角色口令，需先完成数据库授权升级 |
| `DATABASE_URL` | Compose 入口可由 runtime 凭据构造；纯 Docker 手动提供 | app 的基础连接 URL：`public` 使用 runtime 身份；非 public 租户客户端会按数据库名、schema 与 `ERP_TENANT_LOGIN_SECRET` 构造对应 LOGIN 凭据 |
| `DATABASE_MIGRATOR_URL` | 仅 provisioner/backup | 数据库结构变更或恢复授权连接；app 不接收此变量。用户名必须匹配 migrator 角色，并与 `DATABASE_URL` 指向同一 host/port/database |
| `PG_CONNECTION_BUDGET` | `40`（1–90） | 单个 app 进程中所有 Schema 池共享的 PostgreSQL 物理连接上限；多 app 实例预算相加不得挤占数据库运维余量 |
| `PG_CONNECTION_WAIT_TIMEOUT_MS` | `15000`（100–19999ms） | FIFO 连接许可最大排队时间；超时/取消均退出队列并返回明确错误码 |
| `BACKUP_UID` / `BACKUP_GID` | `1011` / `1011`（正整数 1–2147483647） | 仅 backup 服务使用的数字身份；入口更新容器内 `backup` passwd/group、HOME、目录和 rclone 副本权限后再降权。NAS 无需创建同名账号；若 1011 不适用，填写宿主机已有用户 UID/组 GID，并授予 `backups`、`restore-uploads` 写入权限及 `uploads` 读取权限 |
| `BACKUP_RETENTION_DAYS` / `BACKUP_CRON` / `RCLONE_REMOTE` | backup 独占读取 `.env`；默认 `30` / `0 3 * * *` / 空值 | 启动时严格校验；app 与 provisioner 不接收；修改后重建 backup 容器。远端账号凭据只在 `backup/rclone.conf` |
| 超管「平台运行与备份设置」 | 数据库 `PlatformSetting`，无需写入 `.env` | 低盘阈值默认 85%；PDF 请求体 5 MiB、并发 2、排队 8、等待 20000ms、渲染 40000ms、净化 5000ms；孤儿上传清理默认开启，最短年龄 72 小时、回收站 30 天、检查间隔 6 小时；HTTP CIDR 默认 `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`。备份保留期/Cron/远端目标不再写入数据库。代理共享密钥可在此设置、轮换或清除；数据库仅存 SHA-256 摘要，页面/API 只回传是否已设置。普通 HTTP 仍由 CIDR 白名单与访问守卫判断；低盘阈值和其他平台参数动态读取。远端账号/密钥仅放 `backup/rclone.conf` |
| `JWT_SECRET` | 唯一随机 `openssl rand -hex 32`（≥32字符） | JWT 会话与提权 Cookie 签名密钥；生产拒绝已知示例占位值。轮换会使会话失效；当 `DATA_ENCRYPTION_KEY` 留空时，此值同时派生字段加密密钥，既有部署必须保留其加密密钥兼容性 |
| `DATA_ENCRYPTION_KEY` | `openssl rand -hex 32` | **AES-256-GCM 敏感字段独立加密密钥**；上线前定好并离线备份，切勿随意更换，勿含空格或 `$`；留空时自动从 `JWT_SECRET` 派生 |
| `COOKIE_SECURE` | `auto`（默认）/ `true` / `false` | v1.37：`auto` 跟随本次请求是否 HTTPS 决定 Secure |
| `HTTP_ACCESS_GUARD` | `on` | v1.37：访问守卫总开关，仅排障时 `off` | 
| `BACKUP_ENCRYPTION_KEY` | `openssl rand -hex 32` | 定时备份文件加密与 HMAC 完整性校验口令；必须与密文及 `.mac` sidecar 一起保管 | 
| `IP2REGION_DB_DIR` | `/app/geoip` | 可选离线登录地点数据库目录；Compose 将宿主机 `./geoip` 只读挂载到该路径。xdb 不随源码包或 Docker 构建上下文分发 | 
| `PROVISIONER_MAX_CREATES_PER_HOUR` | `20` | 每小时允许创建的租户数；仍通过 `.env` 配置，不在超管运行设置页管理 |
| `TENANT_BACKUP_CHECK_INTERVAL_MS` | 留空使用程序默认值 | 超管账套全量备份的后台检查间隔；仍通过 `.env` 配置 |

> 远端备份清理仅用 `rclone lsf --files-only --max-depth 1 --min-age` 枚举目标目录顶层的过期文件，再逐个对精确路径调用 `rclone deletefile`；`lsf` 不递归枚举子目录，`deletefile` 只删除单个文件。实现依据：[rclone lsf 文档](https://rclone.org/commands/rclone_lsf/) · [rclone deletefile 文档](https://rclone.org/commands/rclone_deletefile/)。

> v2.1.59 已移除 `TRUST_PROXY_HEADERS`；旧 `.env` 中若有该项请删除。未经共享密钥认证的代理不能让 `X-Forwarded-For` 参与来源判断。

## 4. 关键开发红线与历史踩坑记录（切勿回退！）

1. **PostgreSQL `$queryRaw` 显式类型转换**：`src/lib/sequence.ts` 中传入 `$queryRaw` 的 JS `number` 会被 Prisma 绑定为 `bigint`，`SUBSTRING(... FROM ${startPos}::int)` 等位置必须保留显式 `::int` 强转，否则会报 `ERROR 42883: function pg_catalog.substring(text, bigint) does not exist`。

2. **严禁在打印样式里写 `@page { size: 241mm 139mm; }`**（仅在服务端导出 PDF 时用）：打印时 Chromium 看到 `宽 > 高` 会强制自动旋转 90°，导致 80 列针打（如映美 FP-630KII Pro）出纸方向错误；Electron 打印通过 `pageSize` 微米 + `landscape: false` 直发驱动。

3. **导出记录双目录容错**：宿主机 bind-mount 的 `./uploads` 若属主非容器 UID `1001`，写入会报 `EACCES`；`src/app/api/export/excel/route.ts` 优先写 `${UPLOAD_DIR}/exports/${schema}`，失败自动降级写 `${os.tmpdir()}/jh-erp-exports/${schema}`，查询与下载同时扫描两目录。

4. **严格 TypeScript 检查**：`next build` 会执行完整 `tsc`，严禁写未标注类型的 `const arr = []`，必须写明确类型如 `const arr: Array<...> = []`。

5. **Docker Runner 与 Electron 打包约束**：

   * `Dockerfile` 的 `runner` 阶段必须拷贝完整 `node_modules`（Prisma 7 CLI 依赖 `effect` 等传递依赖），并安装 `chromium font-noto-cjk` 以支持真实矢量 PDF 导出。

   * `desktop/package.json` 必须保留 `"signAndEditExecutable": false`，且 `artifactName` 不可用 `${target}` 宏；所有 `.bat` 文件必须保持 CRLF 行尾。

6. **业务铁律**：

   * **零售客户默认不能欠账**：前后端双重强制，选中 `isDefaultWalkIn` 客户开销售单时自动 `receivedAmount = receivableAmount`、`unpaidAmount = 0`；批发客户（`isDefaultWholesale`）正常支持赊销欠账。

   * **新商品延迟建档**：开单输入未建档商品仅显示红色 `新` 标，仅在保存单据时于同一事务中建档。

   * **客户导入忽略历史欠款列**：欠款严格按库内实际单据计算（支持 `/api/customers/recalc-debt` 一键校准）。

   * **员工敏感字段脱敏**：所有商品、单据、分析 API 必须经 `serializeForRole()` 处理；按字段权限返回敏感数据时传入 `auth.user.permissions`，未传权限表时员工敏感字段默认隐藏。

## 5. 项目主要文件职责详解

### 5.1 根目录部署、构建与文档文件

| 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | 
| `package.json` | 定义项目包名 `jh-erp`、依赖与构建/数据库脚本；`allowScripts` 以精确包名与版本授权必需安装脚本。锁文件决定实际安装版本。 | 
| `.npmrc` | `strict-allow-scripts=true`：未进入 `package.json` 精确版本授权清单的依赖安装脚本会被 npm 11 阻止。 | 
| `next.config.ts` | 开启 `output: 'standalone'` 与 `poweredByHeader: false`，设置 HSTS、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy` 等安全响应头；CSP 不在此静态配置。 | 
| `tsconfig.json` | TypeScript 严格模式配置与 `@/*` -> `./src/*` 路径别名。 | 
| `tailwind.config.mjs` | Tailwind CSS 主题配置（定义 `brand` 品牌青蓝色系与扫描路径）。 | 
| `postcss.config.js` | PostCSS 插件配置（`@tailwindcss/postcss`，Tailwind CSS 4 内置前缀处理）。 | 
| `Dockerfile` | 三阶段构建：Node `24-alpine`，固定 npm `11.19.1` 并复制 `.npmrc`；`deps` 执行受严格授权控制的 `npm ci`，`builder` 执行 Prisma/Next 构建，`runner` 安装 `openssl tzdata chromium font-noto-cjk` 并以非 root `nextjs(1001)` 运行。 | 
| `docker-entrypoint.sh` | 容器启动入口脚本（v2.1.30 两种模式）：`ERP_SERVICE_MODE=provisioner` 时用迁移账号先运行幂等清理脚本删除旧备份策略列，再执行 `db push` 与 `sync-tenant-columns`，之后 `exec node scripts/schema-provisioner.mjs`；默认 app 模式必须设置 `ERP_SCHEMA_PROVISIONER_URL`，不接收 migrator 凭据，启动前检查角色 schema 版本 8 与租户 LOGIN 隔离；缺 provisioner 或检查失败时拒绝启动。只有显式 `ERP_ALLOW_LEGACY_SINGLE_CONTAINER=1` 才启用旧单容器兼容模式并输出警告。 |
| `scripts/migrate-backup-runtime-settings.mjs` | provisioner/schema 迁移路径用 migrator 连接在 Prisma `db push` 前执行事务性 `DROP COLUMN IF EXISTS`，移除 `platform_settings` 中保留期、Cron 与远端目标三列；重复执行安全。 |
| `docker-compose.yaml` | 编排 `app`、`provisioner`（v2.1.30，同镜像、无端口、唯一持迁移口令的常驻容器）、`db` 与 `backup`；app 依赖 provisioner healthy；仅 backup 收到 `.env` 中的保留期、Cron、远端目标；数据库入口在 PostgreSQL ready 后按 metadata 版本确保角色权限；db healthcheck、app 启动自检与健康检查均核验角色 schema 版本 8。PostgreSQL 仅在内部网络暴露 5432。旧 `db-roles` 服务描述仅为历史。 |
| `.env.example` | 全部环境变量配置模板与安全填写说明。 | 
| `.gitattributes` | 强制锁定 `*.bat` 为 CRLF、`*.sh`/`*.ts` 为 LF，防止 Windows 批处理乱码。 | 
| `启动嘉恒进销存-Windows客户端.bat` | 免编译 Windows 快捷启动器（纯 CRLF），调用本机 Edge/Chrome `--app` 模式无地址栏运行系统。 | 
| `README.md` / `INSTALL.md` / `AI-AGENT-HANDOFF.md` | 项目概览、通用 Docker & Docker Compose 全参数部署指南、本 AI 交接文档。 | 

### 5.2 加密备份容器与 Windows Electron 桌面端

| 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | 
| `backup/Dockerfile` | 基于 `alpine:3.25` 安装 `postgresql18-client`、`openssl`、`rclone`、`tzdata`、`su-exec`；不安装未使用的 `supercronic`，由 entrypoint 的轻量 Cron 匹配循环调度；入口以 root 准备 SQL 私有副本、按配置更新 backup 数字身份和挂载目录归属，再降权运行备份与恢复命令。 |
| `backup/backup.sh` | 启动时严格校验 `.env` 策略；执行 `pg_dump`（全库含所有租户 Schema）-> `gzip` -> `openssl enc -aes-256-cbc -pbkdf2`，为密文生成 HMAC-SHA256 `.mac` sidecar，密文最后发布；附件归档/计数均排除不可读的 `*.xlsx.meta.json`；远端失败按漏备到期周期去重告警，成功后重置周期状态；本地自动清理超期备份，远端按命名白名单逐个清理，并在成功后更新监测状态。 |
| `backup/backup-monitor.sh` / `remote-cleanup.sh` / `healthcheck.sh` | 漏备期限、Cron 指纹与通知状态保存在 `/backups` 卷，重启不重置；兼容旧五字段状态，Cron 变更时更新下一次期限，已有逾期状态保留补跑；过期两小时写简体中文日志并使 healthcheck 失败；远端只列举目标目录顶层，严格匹配 JH-ERP 备份文件后逐个 `deletefile`。 |
| `backup/entrypoint.sh` | 在 root 阶段从只读数据库挂载中复制 `apply-application-roles.sh`、`roles/application-roles.sql`、`roles/prov-registry.sql` 到 `/run/jh-erp-db`，目录为配置 backup UID/GID 私有、SQL 文件 `0600`；同步 backup passwd/group、整理挂载目录和 rclone 私有配置，再降权执行入口调度。 |
| `backup/restore.sh` | 默认从 `/run/jh-erp-db` 私有副本读取角色授权 SQL，校验同名 `.mac` 后解密；无 sidecar 的旧格式拒绝恢复；拒绝向已有业务表的数据库合并/覆盖，并在单事务中恢复到空库。 |
| `scripts/package-release.py` | 打包源码 ZIP 时显式设置普通文件 `0644`、可执行文件 `0755`、目录 `0755`，避免 Linux `unzip` 后普通文件变成 `0600`。 |
| `backup/rclone.conf.example` | S3/WebDAV 云端异地备份配置示例（首次部署复制为 `rclone.conf` 占位即可）。 | 
| `desktop/package.json` | Electron `45.7.0` / electron-builder `26.18.0` 应用配置（`appId: com.jherp.desktop`，`productName: 嘉恒进销存`，`signAndEditExecutable: false` 绕过非管理员软链权限错误，分别输出 NSIS 安装包与 Portable 免安装版）。 |
| `desktop/main.js` | Electron 主进程：记住服务器地址、窗口尺寸、上次打印机及按纸型的本机打印机映射；限制本地配置页/服务器主框架 IPC 来源、服务器导航 15 秒超时回退，并提供受信任退出 IPC；枚举 Windows 打印机 (`get-printers`)、离屏微米级防旋转直打 (`print-html`)、原生矢量 PDF 导出 (`export-pdf`)、原生剪贴板复制/选择文件保存 PNG；另提供 ZIP 临时文件会话，按序校验 4 MiB IPC 块、总量上限 1 GiB，失败/超时后清理。 |
| `desktop/zip-transfer.js` | Electron ZIP 前端分块助手：默认每块 4 MiB，顺序执行 begin/append/finish，任一块或完成失败时调用 abort。 |
| `desktop/trusted-sender.js` | Electron sender 来源校验：使用 `fileURLToPath()` 正确解析 Windows 盘符 URL，按平台路径规则比对唯一配置文件，并仅允许主框架调用 IPC。 | 
| `desktop/navigation.js` | Electron 服务器导航超时保护：远端页面加载超过指定时间时停止导航并回到本地配置页；调用方可标记旧导航无效，避免过期计时器覆盖当前页面。 | 
| `desktop/printer-profiles.js` | Electron 本机打印机分配配置白名单、旧数据归一化与打印机名称校验；配置仅写入本机 `electron-store`，不会同步到租户服务器。 | 
| `desktop/preload.js` | 安全上下文隔离桥接，向渲染进程暴露 `window.erpDesktop`；除打印、PDF 和 PNG API 外，提供 `copyImagePngBytes`、`saveImagePngBytes`、`saveImageZipBytes` 与 `saveImageZipBytesChunked`。 |
| `desktop/setup.html` | 首次启动或切换服务器地址的引导配置页；使用通用服务器访问地址文案，并提供受信任 IPC 的“退出客户端”按钮。 | 
| `desktop/打包Windows安装包.bat` | 纯 ASCII + CRLF 的 Windows 一键打包脚本（自动配置 npmmirror 镜像加速打包）。 | 

### 5.3 数据库模型、种子脚本与 PWA 静态资源

| 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | 
| `prisma/schema.prisma` | PostgreSQL 18 数据模型：平台管理与安全表包括 `Tenant`、`PlatformSetting`、`PlatformAdmin`/`PlatformAdminSession`、`RegistrationInvite`、`TenantBackupPolicy`/`TenantBackup`、`RateLimit`、`BackupAlertNonce`、`EncryptionKeyBinding`；另有租户账号/审计、系统配置、打印模板及进销存业务表。租户数据按独立 schema 使用同一 Prisma 模型定义。 |
| `prisma/seed.ts` | 人工执行的幂等初始化脚本，只面向 `public`；默认拒绝执行，必须显式设置 `MANUAL_SEED=1` 并提供至少 12 位的 `SEED_ADMIN_PASSWORD`。可选创建 `sales01`（需 `SEED_SALES_PASSWORD`）及示例数据（`SEED_SAMPLE_DATA=1`）；容器不会自动运行 seed。新租户管理员由 `provisionTenantAccount()` 初始化。 |
| `public/manifest.json` | PWA 应用清单（名称「嘉恒进销存」、standalone 显示模式、主题色）。 | 
| `public/sw.js` | 轻量 Service Worker（缓存名 `jh-erp-static-v4`，支持移动端添加到主屏幕）。 |
| `public/icon.svg` | 应用矢量图标。 |

### 5.4 核心工具库 `src/lib/`（主要文件）

| 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | 
| `src/lib/prisma.ts` | **多租户核心路由层**：基于 `AsyncLocalStorage` 维护请求的 `tenantSchema`，维护每 schema 一个 Prisma 连接池；public 使用 runtime 角色，非 public 租户连接以数据库作用域独立 `LOGIN` 角色直接认证。`prisma` Proxy 在上下文缺失或 schema 非法时拒绝访问，绝不回退到 `public`；平台访问使用显式 `publicPrisma` 或绑定 `public`。`$extends` 挂载 AES-256-GCM 透明加解密拦截器。 |
| `src/lib/tenant-login-credentials.mjs` | 按数据库名和租户 schema 派生 LOGIN 角色名与 HMAC-SHA256 口令；角色名与 SQL 迁移函数规则一致。缺少/格式错误的 `ERP_TENANT_LOGIN_SECRET` 或无效 schema 时直接报错，不回退共享 runtime 账号。 |
| `src/lib/pg-connection-budget.ts` | 单 Node 进程级 FIFO 连接许可闸门；自定义 `pg.Client` 在打开 PostgreSQL socket 前取得许可、socket 关闭时归还；预算默认 40、允许 1–90；等待 deadline 默认 15000ms、允许 100–19999ms，超时/取消分别以 `PG_CONNECTION_BUDGET_TIMEOUT` / `PG_CONNECTION_BUDGET_CANCELLED` 结束并移除排队项；`getPgPoolMax()` 按预算分配 public/租户池上限。 | 
| `src/lib/crypto-field.ts` | **AES-256-GCM 敏感字段加解密引擎**：从 `DATA_ENCRYPTION_KEY`（降级 `JWT_SECRET`）派生并缓存 32 字节密钥，提供 `encryptWriteData()`（按模型白名单加密写入）与 `decryptResultDeep()`（递归解密所有 `enc:v1:` 字符串，自动跳过 Date/Buffer/Decimal）；敏感字段明文或认证失败均按严格解密拒绝，不兼容旧明文持久化数据。 |
| `src/lib/tenant.ts` | **多主账号自动化建库引擎**：以 `public.tenants` 的主账号/邮箱映射到独立 schema；创建新租户时经 provisioner/migrator 建表并创建独立 LOGIN 身份，租户业务读写由对应 schema 的 Prisma 池直接认证，不使用共享 runtime 角色。删除入口执行归档（数据保留、撤回运行权限），不通过应用 API 物理清除数据；登记、回滚、归档共用 advisory transaction lock。 |
| `src/lib/prisma-migrator.ts` | 私有 migrator SQL 客户端及受限租户 schema 创建、独立 LOGIN 角色配置与归档辅助器；校验 `jh_t_*` 名称，用 advisory lock 防止登记/回滚竞态，并保证归档与租户登记删除原子提交；不导出通用任意 SQL 回调。 |
| `src/lib/auth.ts` | JWT 签发与校验（`erp_session` 12h；网页端 `erp_elevated` 60 秒、可信移动端 15 分钟；系统初始化专用 HttpOnly Cookie 60s）；业务会话必须携带有效 `tenantSchema`，平台超管使用独立 `PlatformAdminSession` 并显式绑定 `public`；防爆破锁定、TOTP、会话版本校验以及管理员状态复核。 |
| `src/lib/ip-location.ts` | 使用可配置的本地 IP 数据源链（默认 GeoCN → GeoLite2-City → ip2region），支持数据库上传/热加载及按来源回退；按可信 IP 规范化/识别 v4/v6 并过滤私网、保留网段。缺库、错库、无匹配或查询异常均回退“未定位”，不信任客户端地点头，也不把查询故障转成认证失败。 |
| `src/lib/permissions.ts` | 8 大功能模块三级联动权限树 (`PERMISSION_MODULES`)、3 组敏感数据权限 (`SENSITIVE_PERMISSIONS`)、4 个内置预设角色（管理员/销售/仓管/财务）及菜单可见性判断 `hasModuleAccess()`。 | 
| `src/lib/security.ts` | `serializeForRole(data, role, permissions)`：递归解密并将 Prisma `Decimal` 转为 `number`；按敏感权限剔除员工无权查看的进货/成本/毛利、客户电话/联系人/地址/备注、欠款/授信、应收、账户余额及配送信息等字段。 | 
| `src/lib/sequence.ts` | `generateDocNo(tx, prefix, date)`：在事务中结合 `doc_sequences` 与目标业务表当日最大流水号做 `GREATEST(...) + 1`（带 `::int` 显式转换），彻底防撞号。 | 
| `src/lib/money.ts` | `round2()`、`applyRoundingRule()`（不抹零/抹分/抹角/四舍五入到元）、`calcPaymentStatus()`、`parsePagination()`（强制后端分页 20/50/100）。 | 
| `src/lib/pinyin.ts` | 基于 `pinyin-pro` 生成中文拼音首字母简拼，用于商品/客户/供应商极速搜索。 | 
| `src/lib/audit.ts` | `writeAuditLog()` 经当前 `prisma` 上下文写审计；业务日志写当前租户，平台级审计调用者必须先显式 `enterTenantSchema('public')`。平台表查询/写入使用 `publicPrisma`。 |
| `src/lib/upload.ts` | 真实 **Magic Bytes** 文件格式校验（仅放行 JPG/PNG/WEBP/PDF，≤10MB，最多 5 个）、UUID 重命名与 `isSafeUploadFilename()` 路径穿越防护；新上传文件记录租户内上传者 sidecar，仅允许上传者在 12 小时内预览未关联附件。 | 
| `src/lib/upload-access.ts` | 图片/PDF 附件资源级读取授权：根据当前租户 Schema 中的实际业务引用，检查商品/规格、销售单、进货单、资金流水、系统设置或打印模板对应权限；查询失败默认拒绝，不根据客户端传入的 scope 授权。 | 
| `src/lib/image-variants.ts` / `image-variant-constants.ts` / `image-variant-url.ts` | Sharp 服务端图片变体生成、尺寸白名单、Accept 协商 AVIF/WebP、按租户/源文件/尺寸/格式隔离缓存，以及仅为本地上传资源创建受控变体 URL；不转换二维码、外部 URL 与打印画布。 | 
| `src/lib/print-template.ts` | 打印模板数据结构、17 项标准商品列 + 自定义商品属性列定义 (`DEFAULT_TABLE_COLUMNS` / `ensureAllTableColumns`)、内置二等分 (241×139.7mm) 与 A4 (210×297mm) 布局、固定行数/行高精确毫米分页引擎 (`paginatePrintTemplate`)。 |
| `src/lib/sales-grid-prefs.ts` | 销售开单页与查看销售单页共享的列显隐、列前后顺序、鼠标拖动列宽配置（持久化于 `localStorage`，并通过自定义事件实时跨标签同步）。 | 
| `src/lib/product-stock-validation.ts` / `src/lib/sales-variant-picker.ts` | 共用负库存策略、显式库存参数有限数值归一化，以及销售多规格选项上下键边界移动。 | 
| `src/lib/workspace-tabs.ts` | 子标签去重与来源排序：已有子标签重开时移到来源后，首页保持固定在首位。 | 
| `src/lib/export-pdf.ts` | 调用 `POST /api/export/pdf` 获取服务端 Chromium 生成的真实矢量 PDF，并在现代浏览器中拉起 `showSaveFilePicker` 选择文件保存（不支持时自动回退下载）。 |
| `src/lib/share-image.ts` | 2 倍高清白底 PNG/ZIP 导出：多页文档按页码每段最多 6 页；图片克隆捕获时用 `display:none!important` 隔离非目标页，恢复原显示状态，并仅给导出图加分页虚线；支持剪贴板复制与选择文件保存/下载。 |
| `src/lib/png-stream.ts` | 将多段同宽 RGBA 图像编码为单张 PNG；按约 1 MiB 有界 scanline 批次压缩，避免构造随总页数增长的超高 Canvas，并在完成或失败时释放分段资源。 |
| `src/lib/mobile-bridge.ts` | 移动端原生桥接与分享；ZIP 超过旧 64 MiB 整包桥接时按 1 MiB Base64 块顺序传输，native 会话总量上限 1 GiB，追加/完成失败会取消临时会话；保留旧客户端兼容提示。 |
| `src/lib/types.ts` | 全站共享 TypeScript 类型（`CurrentUser`、`SystemSettings`、`ProductItem`、`CustomerItem`、`SalesOrderRow`、`ProductFieldConfig`）及金额格式化 `fmtMoney()`、中文大写金额 `toChineseMoney()`。 | 

### 5.5 路由中间件与前端入口页面 `src/app/`

| 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | 
| `src/proxy.ts` | Next.js 16 全局 `proxy`：生成每请求 CSP nonce，连同 CSP 与 `x-nonce` 转发给 Next.js，并给直接响应加 CSP；执行来源守卫、请求体上限、CSRF、移动端 CORS/版本校验、内存限流、会话校验及 API `no-store`。历史变更记录中的 `src/middleware.ts` 是旧路径。 |
| `src/app/layout.tsx` | 强制动态渲染的根布局（读取请求 headers 以供 nonce CSP 注入；标题「嘉恒进销存」、引入 `globals.css` 与 `PwaRegister`）。 | 
| `src/app/globals.css` | 全局基础样式、16px 根字号（配合动态等比缩放）与打印辅助规则。 | 
| `src/app/page.tsx` | SSR 首页入口：调用 `getCurrentUser()`（未登录跳转 `/login`），读取当前租户 `SystemSetting`，渲染 `<ErpWorkspace />`。 | 
| `src/app/login/page.tsx` | 包含业务租户三行登录、独立平台超管登录与新建租户注册入口；业务登录为主账号/邮箱 + 员工用户名 + 密码/按需 2FA，超管单独使用平台管理员凭据；注册表单仅在平台开放注册时出现。 |

### 5.6 核心 REST API 路由速览 `src/app/api/`

> 下表列出主要路由而非完整文件清单；新增或已变更路由以当前 `src/app/api/` 源码为准。

| 路由分组 | 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | ----- | 
| **认证与二次验证** | `auth/login/route.ts` | 两条独立登录路径：超管分支在平台读取与凭据校验前执行 `enterTenantSchema('public')`；密码错误与登录成功路径写入 public 审计。业务分支用 `findTenantByAccount` 以主账号/邮箱定位租户，再由对应 schema 的独立 LOGIN 连接池验密、验证 2FA 并签发绑定该 `tenantSchema` 的会话。 |
|  | `auth/logout/route.ts` | 撤销平台管理员或租户设备的服务端会话记录，写退出审计并清除 `erp_session` 与 `erp_elevated` Cookie。 |
|  | `auth/me/route.ts` | 返回当前登录用户信息、角色标签与权限集合。 | 
|  | `auth/2fa/route.ts` | 生成 TOTP 密钥与二维码、验证 6 位动态口令开启或关闭 2FA。 | 
|  | `auth/reauth/route.ts` | `GET` 查询是否已完成二次验证与是否开启 2FA；`POST` 校验管理员密码 + 2FA，网页端签发 60 秒（无活动失效）`erp_elevated` Cookie，可信移动端签发 15 分钟 Cookie。 |
| **多主账号管理** | `tenants/route.ts` | 平台超管专用：`GET` 查主账号与注册设置；`POST` 建立新租户及独立 schema；`PATCH` 管理注册开关、邀请码、备注与启停；`DELETE` 先按策略保留最终备份，再归档非主租户、撤回运行权限并保留数据，物理清除仅限维护人员流程。 |
|  | `tenants/register/route.ts` | 公开接口：`GET` 返回是否开放注册与是否需邀请码；`POST` 仅在开关开启且邀请码匹配时创建新主账号及独立 Schema。 | 
| **员工与角色** | `users/route.ts` | `?options=1` 供开单页查业务员列表；其余 `GET/POST/PATCH/DELETE` 均需 `requireElevatedAdmin()`，管理员工账号、手机号、邮箱、绑定角色、重置密码与停用/删除。 | 
|  | `roles/route.ts` | 需 `requireElevatedAdmin()`：自动初始化 4 个内置角色，支持自定义角色增改删与权限矩阵保存，并同步更新绑定用户的 `roleLabel`/`role`。 | 
| **商品与查价** | `products/route.ts` | 商品分页查询（名称/简拼/货号/条码/低库存筛选，支持按客户带出历史价）与新建商品（含扩展字段、自定义属性、多单位、初始库存流水）。 | 
|  | `products/[id]/route.ts` | 单个商品详情、编辑（支持直接改库存并自动补写 `STOCKTAKE` 流水）、软删除（`isActive: false`）。 | 
|  | `products/quick-price/route.ts` | 顶部「快速查价」接口：返回商品档案价、客户上次成交价与历史最高/最低价。 | 
|  | `products/import/route.ts` | 先受限读取上传文件，再由 `xlsx-guard` 验证 XLSX ZIP/XML 结构及 worksheet 行列范围，之后用 ExcelJS 受控解析并执行商品数据校验与导入；异常文件拒绝处理。 |
| **客户与核销** | `customers/route.ts` | 客户分页查询（自动同步默认零售客户与默认批发客户，按欠款/默认排序）与新增客户（支持自定义账期 `paymentTerms`）。 | 
|  | `customers/[id]/route.ts` | 客户详情与未结清欠款单列表、编辑客户档案（含自定义账期）、设置客户专属价、软删除（保护默认零售/批发客户）。 | 
|  | `customers/[id]/collect/route.ts` | 客户收款核销：事务内加行锁，支持指定单据或按日期 FIFO 自动核销欠款单，扣减客户欠款、增加资金账户余额并写 `FundFlow` 与 `PaymentAllocation`。 | 
|  | `customers/[id]/statement/route.ts` | 生成指定日期区间的客户往来欠款对账单数据。 | 
|  | `customers/import/route.ts` | 兼容 2 行合并表头与单行表头的客户 Excel 导入（严格忽略导入文件中的欠款列）。 | 
|  | `customers/recalc-debt/route.ts` | 按数据库内实际有效的未结清销售单/退货单，一键重算并校准全部客户累计欠款。 | 
| **销售单** | `sales/route.ts` | `GET` 支持 `?facets=1`（业务员/制单人下拉）、全套 3 行高级条件查询、CSV 导出与汇总统计；`POST` 事务内加行锁开单（自动建档新商品、强制零售客户全款不可欠账、扣库存、更新客户报价与欠款、写资金流水）。 | 
|  | `sales/[id]/route.ts` | 单据详情、`PUT` 改单（事务内先精确回滚原单库存/欠款/收款再应用新单）、`PATCH` 标记开票/打印或作废回滚。 | 
|  | `sales/import/route.ts` | 按单据编号自动合并跨行商品明细的历史销售单 Excel 导入，自动建档缺失客户/商品并学习历史成交价。 | 
| **进货与供应商** | `purchases/route.ts` | 进货单分页查询；`POST` 多行进货入库（事务内行锁加库存、重算移动加权成本与最新进货价、记应付欠款与随单付款流水）。 | 
|  | `suppliers/route.ts` | 供应商完整 CRUD（分页查询+累计应付汇总、新增、编辑、欠款为 0 时软删除）。 | 
| **库存、资金与分析** | `inventory/route.ts` | 库存流水查询与盘点调账（生成 `StocktakeOrder` + 写 `InventoryLog`）。 | 
|  | `finance/route.ts` | 资金账户列表与资金流水查询、新增其他收支记录与账户余额变动。 | 
|  | `dashboard/route.ts` | 首页今日/本月核心指标、待收欠款 Top 客户与低库存预警汇总。 | 
|  | `analytics/route.ts` | 经营分析报表（销售趋势、热销商品排行、客户贡献排行；员工角色自动脱敏毛利）。 | 
| **打印与导出** | `print-templates/route.ts` | 按单据类型查询打印模板（为空自动补建二等分/A4 默认模板）与新建模板。 | 
|  | `print-templates/[id]/route.ts` | 编辑打印模板、切换默认模板与删除模板。 | 
|  | `export/excel/route.ts` | 销售单（**单据主信息列自动纵向合并单元格** + 自定义列顺序 + 全套高级筛选条件）、商品列表、客户欠款表 `.xlsx` 导出；内置按租户 Schema 隔离的近 30 天导出记录（`?history=1` / `?download=`）与权限受限自动降级目录容错。 | 
|  | `export/pdf/route.ts` | **服务端真实矢量 PDF 生成接口**：用 `parse5` HTML5 解析后按标签/属性白名单重建文档（危险子树整体丢弃），受限图片来源、CSS 与 CSP，再调用无头 Chromium + Noto CJK 按精确毫米纸张尺寸输出矢量 PDF。 |
| **系统设置与运维** | `settings/route.ts` | 读写 `SystemSetting`；修改 `orgAccount`/`orgEmail`/`shopName` 时同步更新全局 `public.tenants`；修改默认零售/批发客户名称时立即同步 `customers` 表。 | 
|  | `settings/system-init/access/route.ts` | `GET` 查询初始化专用授权状态；`POST` 仅管理员校验密码及按需 TOTP，签发仅限 `/api/settings` 的 HttpOnly Cookie。 | 
|  | `settings/system-init/access/activity/route.ts` | 对页面活动进行授权续期；每次续期重新核对当前管理员、账套与会话版本，撤权或登出后拒绝。 | 
|  | `settings/backup/route.ts` | 全量导出前服务端要求系统初始化专用授权；操作完成后，仅当管理员会话仍有效时续签 60 秒授权。 | 
|  | `settings/backup/import/route.ts` | 全量恢复先校验 JSON 结构、账套与大小，再事务替换业务数据并写审计；失败保持事务回滚契约，动作响应完成后按当前管理员状态续签。 | 
|  | `settings/system-init/route.ts` | 服务端要求系统初始化授权，在单事务内清空当前账套业务数据并写审计；前端保留风险勾选/二次确认。 | 
|  | `uploads/route.ts` & `uploads/[filename]/route.ts` | Magic Bytes 校验与权限控制上传；读取附件时按当前租户的实际引用对象做资源级鉴权，普通图片可协商返回 Sharp 生成并缓存的 AVIF/WebP 变体，PDF 原样读取且 API 保持 `no-store`。 | 
|  | `audit-logs/route.ts` | 安全审计日志分页查询。 | 
|  | `health/route.ts` | 容器健康检查接口。 | 

### 5.7 前端核心组件 `src/components/`

| 分组 | 文件路径 | 具体作用与开发细节 | 
| ----- | ----- | ----- | 
| **工作台与通用组件** | `ErpWorkspace.tsx` | 顶栏（嘉字徽标、店铺名、快速查价、当前角色与姓名、退出）、PC 左侧 9 项导航（按角色权限动态过滤）、多标签页管理、移动端底部 4 Tab 与全局字号缩放恢复。 | 
|  | `PrintOrderModal.tsx` | 打印/导出预览弹窗：切换打印模板、**导出真实矢量 PDF**、**复制图片到剪贴板**、**选择文件保存/下载 PNG**、选择打印机与份数直打；内置双 `PrintRenderer`（预览用 `mode="print"`，导出 PDF/图片用离屏严格居中的 `mode="image"`）。 |
|  | `QuickPriceModal.tsx` | 顶部全局「快速查价」弹窗。 | 
|  | `AttachmentUploader.tsx` | 支持拖拽与 Ctrl+V 粘贴上传图片/PDF 附件（最多 5 个，≤10MB）。 | 
|  | `PaginationBar.tsx` | 通用后端分页条（20/50/100 条每页 + 页码跳转）。 | 
|  | `PwaRegister.tsx` | 客户端注册 `/sw.js` Service Worker。 | 
| **打印设计器** | `print/PrintRenderer.tsx` | 毫米级精准渲染器：`mode="print"` 映射 80 列针打物理可打宽；`mode="image"` 按整纸宽度数学居中且隐藏定位孔；支持 17 项标准商品列、自定义属性与商品缩略图渲染。 |
|  | `print/PrintTemplateEditor.tsx` | 三栏可视化模板设计器：pointer events 磁吸拖拽/缩放、2mm 网格、0.5mm 键盘微调、85% 适屏缩放、pointercancel 清理与画布边界夹限、右侧「打印设置」与「表格设置」（自动同步商品自定义属性、支持固定行数与行高）。 | 
|  | `print/PrintTemplatesManager.tsx` | 打印模板列表（设为默认、编辑、复制、删除、新建）；按单据类型提供导入入口与单模板导出，不再显示重复的全局导入按钮。 | 
|  | `print/PaperPrinterSettings.tsx` | Windows 客户端本机打印机设置：列出系统打印机并为 A4、针式、小票、标签纸型保存独立映射；浏览器端说明由浏览器打印对话框选择设备。 | 
|  | `src/lib/printer-routing.ts` | 按纸张预设、商品标签文档类型及自定义尺寸推断打印机类别；活动模板自动匹配本机打印机，映射设备不可用时安全回退到上次/默认可用打印机。 | 
| **业务模块页面** | `modules/DashboardView.tsx` | 首页经营概览、快捷入口、欠款提醒与库存预警。 | 
|  | `modules/ProductsView.tsx` | 铺满宽屏的 3 块式商品新建/编辑、右侧滑出「商品设置」抽屉（字段显隐 + 自定义下拉/文本属性）、批量导入/导出与删除。 | 
|  | `modules/SalesOrderEditor.tsx` | 类 Excel 多行开单（销售单/退货单/报价单/挂单）：空白行单位留空、新商品红「新」标、与详情页共享列显隐/顺序/拖动列宽、零售客户强制全款不可欠账、`Alt+S`/`Alt+D` 快捷键。 | 
|  | `modules/SalesOrderListView.tsx` | 销售单列表：快捷日期预设 + 完整 3 行高级条件查询（含客户拼音联想下拉）、左侧多选与批量操作、整单合并单元格自定义导出（支持鼠标拖拽调列顺序）、30 天导出记录弹窗、历史销售单导入。 | 
|  | `modules/SalesOrderDetailView.tsx` | 独立单据详情页（与开单页同步自定义列与拖动列宽）、一键导出 PDF / 分享 / 打印 / 修改 / 作废 / 开票。 | 
|  | `modules/CustomersView.tsx` | 客户列表（含「账期」列，未填自动展示默认账期）、新增/编辑（支持自定义账期）、收款核销、客户对账单、导入导出与一键按单据校准欠款。 | 
|  | `modules/PurchasesView.tsx` | 双标签（进货入库单 + 供应商管理）：供应商完整增删改查；点击新增进货单进入类 Excel 多行开单界面（自动带出商品进货价、快捷新建供应商、`Alt+S` 入库）。 | 
|  | `modules/InventoryView.tsx` | 库存流水查询与盘点调账界面。 | 
|  | `modules/FinanceView.tsx` | 资金账户余额总览、资金流水与记一笔收支。 | 
|  | `modules/AnalyticsView.tsx` | 经营分析可视化报表（销售趋势与商品/客户排行）。 | 
|  | `modules/SettingsView.tsx` | 9 大设置子页；系统初始化仅管理员可进入，进入时校验密码与按需 TOTP，授权闲置 60 秒失效；键鼠/触屏操作续期，导出/恢复/初始化期间暂停前端倒计时并在动作完成后重新计时；密码/TOTP 不保存到本地存储，恢复与初始化保留风险勾选及二次确认。 | 
|  | `modules/RolePermissionsManager.tsx` | 用户管理表 + 三段式角色权限矩阵编辑器（一级/二级/功能三级联动勾选 + 敏感数据权限）。 | 
|  | `SuperAdminWorkspace.tsx` | 超级管理员专属主账号管理台：自主注册总开关 + 邀请码、手动开通独立 Schema 主账号、停启用与删除归档子账套；归档保留数据，物理清除不由此界面执行。 |

## 6. 接手开发检查清单

1. **新增或修改 API 路由时**：确认调用对应级别的鉴权；普通超级管理员身份检查使用 `requireSuperAdmin()`，危险操作必须显式调用 `verifySuperAdminReauth()` 完成密码与 2FA 二次验证（不得依赖别名或空壳守卫）。员工响应使用 `serializeForRole()` 脱敏。

2. **新增数据库字段或表时**：修改 `prisma/schema.prisma` 后，启动入口先用 `DATABASE_MIGRATOR_URL` 同步 `public`，再由 `prisma/sync-tenant-columns.mjs` 遍历 `public.tenants` 对每个合法 `jh_t_*` 执行 Prisma 7 CLI `prisma db push`（不要使用已移除的 `--skip-generate`）；任一租户同步失败会阻止应用启动。v2.1.57 在 public 同步前运行 `scripts/backfill-login-attempt-window-start.mjs`，只幂等填补既有 NULL 窗口起点，缺表/缺列时跳过。该启动路径不自动播种账号、不使用 `--accept-data-loss`；遇到数据丢失风险应先人工审查与备份，不能为了启动而强制接受。

3. **新增敏感隐私字段时**：若该字段不需要模糊检索或 `SUM` 聚合，可直接加入 `src/lib/crypto-field.ts` 的 `ENCRYPTED_MODEL_FIELDS` 白名单，即可自动获得透明 AES-256-GCM 加密保护。

### PostgreSQL runtime/migrator 角色隔离（历次设计记录；当前基线见 v2.1.57/v2.1.59）

* **历史（v2.1.24–2.1.27）**：曾使用 `db-roles` 与 `database/init/10-application-roles.sh`；该操作已不适用于当前版，脚本已删除。当前源码使用角色版本 8：每个登记租户使用数据库作用域独立 LOGIN 角色，应用直接以该角色认证；共享 runtime 不是租户角色成员，不能 `SET ROLE`，也没有租户 schema 直接权限。`database/db-entrypoint.sh` 等待 PostgreSQL TCP ready 后对照 `jh_erp_meta.role_schema_metadata` 与 `ERP_ROLE_SCHEMA_VERSION=8`；marker 仅在版本匹配时快速通过，否则事务性重做 grants+metadata，成功后写 marker。角色授权撤销所有涉及 runtime/migrator 的成员关系，对象只接受当前 bootstrap 或 migrator 所有；未知 owner fail-closed，当前配置不再支持 `LEGACY_DATABASE_USER`，也不保留 v7 跨数据库成员关系。DB healthcheck 核验 metadata，app entrypoint 与 `/api/health` 核对代码内期望版本；错配时阻止 app 启动/报告 unhealthy。全量 restore 默认恢复后重授权；`RESTORE_GRANTS_ONLY=1` 只为 `PGDATABASE` 授权，不读备份、不执行 restore。backup 容器需只读挂载 database 目录及角色/version 环境变量。
* 迁移脚本连接 `POSTGRES_DB` 并核对实际数据库名；活动租户 schema 必须与 `public.tenants` 登记清单完全对应且符合 `jh_t_*` 格式。业务访问只授予 `public` 与登记租户；`jh_d_*` 归档 schema 作为受限清理范围纳入 owner/ACL 收敛，确保 runtime、PUBLIC 与租户角色均无访问权。角色/权限 SQL 通过 psql 单事务执行，失败会回滚该事务并阻止 app 启动。`public` schema 与数据库本身的 owner 不在迁移目标内。
* migrator 凭据只在 provisioner（及 db/backup）中，供 schema 变更、启动 `db push`、租户创建/归档使用，常驻 app 不持有；通用 SQL 客户端回调不导出。升级前仍须先备份：角色初始化 SQL 事务回滚不等于应用随后独立执行的 Prisma schema sync 可整体回滚；若后者失败，应停止开放流量并从经验证的数据库备份恢复或按差异人工修复，不要盲目强制同步或删除 schema。
* **历史首启认证日志说明（v2.1.36/schema 6）**：当时 Compose 的 db healthcheck 会确认角色/schema 元数据版本 6 后才允许 provisioner 启动；纯 Docker 安装也轮询版本 6。该旧版本号不适用于当前部署；当前 role schema 为 8。若复查旧部署日志时遇到 `FATAL: password authentication failed for user "erp_migrator"`，按当时的版本和启动顺序判断；当前安装/升级操作见 `INSTALL.md`（v2.1.59，schema 8）。PostgreSQL 默认 `log_connections=off`，因此首启日志没有成功认证行属正常。

### v2.1.25 变更记录（安全修复 N1–N11、部署修正、真机验收）

* **PDF 导出（v2.1.25 实现记录；当前净化器已使用 parse5，见第 5.6 节）**：`src/lib/pdf-html-sanitizer.mjs`（纯 JS 净化器，迭代实现）+ `src/lib/pdf-sanitize-worker.mjs`（worker_threads，超时 `PDF_SANITIZE_TIMEOUT_MS`，默认 5000，范围 500–30000，超时 422）；`src/lib/pdf-render-limiter.ts`（`PDF_RENDER_CONCURRENCY`/`PDF_RENDER_QUEUE_MAX`/`PDF_RENDER_QUEUE_TIMEOUT_MS`/`PDF_RENDER_MAX_PER_USER`，排满 429）；路由单独限制请求体 `PDF_EXPORT_MAX_BODY_BYTES`（默认 5MB，413），预扫描元素数 6 万 / 深度 256（400）。内联 `style` 属性会被剥离，版式必须走 `styleCss` 的 `.jh-pdf-N` 类（打印模板已如此）。
* **数据库角色（v2.1.25 历史实现，已由 v2.1.28 替换）**：当时 `database/db-entrypoint.sh` 以 root 复制 initdb.d 角色脚本，`db-roles` 与 restore 共用授权 SQL；v2.1.28 已删除旧脚本/服务，现状与升级说明见本文件「PostgreSQL runtime/migrator 角色隔离」及文末 v2.1.28 记录。
* **客户 / 商品 PATCH**：`src/lib/customer-patch.ts` 校验布尔类型并复用 DELETE 的软删除阻断原因；`isActive` 需 delete 权限。
* **JWT**：`scripts/check-jwt-secret.mjs`（镜像内 `./check-jwt-secret.mjs`）与 `src/lib/jwt-secret-config.ts` 规则一致；`docker-entrypoint.sh` 在 db push 前调用，失败 `exit 1`。
* **超管初始化**：`src/lib/superadmin-bootstrap.ts`，`pg_try_advisory_xact_lock` 争用 → 409。
* **客户导入 I5**：`src/lib/import-summary-row.ts`，`customers/import` 跳过导出表的「合计」汇总行（名称为「合计」且其他文字列全空）。
* **验收**：v2.1.23 → v2.1.25 升级（弱 JWT + 空 DATA_ENCRYPTION_KEY）全表计数与 md5、附件哈希一致；全新安装一次 `up -d --build` 成功；单测 TS 475 过 / 0 失败 / 2 跳过，Node 39/39。详见交付包外的《修复与验收报告》。
## 历史版本记录（v1.x；仅用于追溯）

> 以下 v1.x 更新记录保留原貌供定位历史变更，不代表 v2.0.3 当前技术栈或操作要求。当前版本参数以本文第 2 节及文末最新修复与复核记录为准；v2.0.3 按 PostgreSQL 18 全新空数据目录部署，不提供 1.x 数据迁移。

### v1.16.1 更新记录（资金模块全面重构：收款单/付款单核销与对账体系）

* **数据库 Schema 扩展（`prisma/schema.prisma`）**：

  * `FundFlowType` 枚举新增 `TRANSFER`（账户内部转账）。

  * `FundFlow` 新增 `status`（支持作废与隐藏作废单据）、`discountAmount`（优惠金额）、`prepayDeduct`（预存款抵扣）、`receiptMode`（`BY_ORDER` 按单收/付款 vs `DIRECT` 直接收/付款）、`accountSplits`（多账户拆分收付款 JSON）、`salespersonId`/`salespersonName`（业务员）、`category`（其他收支科目）、`transferGroupNo`（转账关联单号）、`attachments`（最多 5 个附件）、`voidedAt`、`updatedAt`。

  * `PaymentAllocation` 将 `salesOrderId` 改为可选并新增 `purchaseOrderId`，同时支持销售单核销与进货单核销。

  * `src/lib/sequence.ts` 单号生成器新增 `ZZD`（转账单）、`QTS`（其他收入）、`QTZ`（其他支出）。

* **新增后端 API（7 个路由）**：

  * `src/app/api/finance/accounts/route.ts`：资金账户列表、新增、编辑与总余额统计。

  * `src/app/api/finance/transfers/route.ts`：账户间内部转账（原子扣减转出账户、增加转入账户并生成关联流水）。

  * `src/app/api/finance/orders/route.ts`：收款单（`SKD`，增加账户资金）与付款单（`FKD`，减少账户资金）的列表筛选/排序/汇总与事务开单（支持多账户拆分、优惠金额、按单核销与直接收付款）。

  * `src/app/api/finance/orders/[id]/route.ts`：收付款单详情、事务修改（先全量回滚旧账户/往来/核销状态再重算）、事务作废回滚、行内修改备注与附件。

  * `src/app/api/finance/unpaid-orders/route.ts`：查询指定客户/供应商的未结清销售单/进货单（供「选择欠款单据」弹窗使用，编辑时自动临时加回本单原核销金额）。

  * `src/app/api/finance/orders/export/route.ts`：收款单/付款单列表 `.xlsx` 导出（含汇总行）。

  * `src/app/api/finance/reconciliation/route.ts`：客户对账与供应商对账汇总及按时间范围明细流水。

* **前端资金模块全面升级**：

  * `src/components/modules/FinanceOrderPrintModal.tsx`：收款单/付款单专用打印预览、矢量 PDF 导出、复制图片与导出 PNG 图片弹窗。

  * `src/components/modules/FinanceOrderManager.tsx`：统一承载收款单与付款单全流程（日期筛选/隐藏作废/搜索/排序/汇总/导出；新增/修改支持客户/供应商搜索、实时欠款显示、「选择欠款单据」弹窗多选核销、快捷优惠、多账户拆分「添加」、附件拖拽与粘贴上传、`Alt+S` 保存、`Alt+D` 保存并打印；详情页支持修改、作废、行内改备注、传附件、分享/PDF/打印）。

  * `src/components/modules/FinanceView.tsx`：顶部按「账户（账户概览/转账）」「收支（收款单/付款单/其他收入/其他支出）」「对账（客户对账/供应商对账/资金流水）」三大分组集成 9 个子功能。

  * `src/components/ErpWorkspace.tsx`：左侧导航「资金」按钮新增悬浮三列分组快捷菜单（收款/付款旁提供 `+` 快捷开单入口）。

* **v1.16.1 修复**：修复 `$queryRaw` 绕过 Prisma `$extends` 导致首页「低库存预警提醒」及原生 SQL 锁定查询显示 `enc:v1:...` 密文的问题（在 `src/lib/security.ts` `serializeForRole` 统一兜底 `decryptResultDeep`，并在 `dashboard`、`inventory`、`sales`、`purchases`、`customers/[id]/collect` 原生 SQL 查询点显式解密）。

* **v1.16.1 全量加密深度排查修复**：修复 `src/app/api/analytics/route.ts` 的 `groupBy` 按随机 IV 加密名称（`productName`/`customerName`）分组导致同名商品/客户被拆分的问题（改为仅按 `productId`/`customerId` 分组再反查解密名称）；在 `src/lib/prisma.ts` 拦截器中补齐 `aggregate` 遇到加密 `where` 检索条件时的自动内存解密汇总，避免带搜索词筛选时销售/进货/客户/资金列表底部合计行归零。

* **v1.16.1 设置与店铺 Logo 精简优化**：移除「设置 → 打印设置」中的「单据打印抬头与电子印章」重复区块（单据抬头统一取自基础设置店铺信息，需要印章/图片时直接在打印模板编辑器内添加）；在 `SystemSetting` 新增 `shopLogoUrl` 字段，并在「基础设置 · 店铺信息」支持上传店铺 Logo 图片（上传后自动显示在系统左上角顶栏，并接入打印模板 `{{shop_logo}}` 占位符）。

* **v1.16.1 打印模板编辑器与纸张边界全面校准**：

  * 画布元素右键菜单：右键任意元素（特别是图片/印章）弹出「复制 / 置于顶层 / 置于底层 / 删除」菜单，通过 `PrintElement.zIndex` 在编辑器、预览、打印与 PDF/导图中统一生效；选中图片时右侧提供「上传 / 更换图片」及「置于顶层 / 置于底层」快捷按钮。

  * 画布缩放比例：默认改为 `100% (1:1)`，提供 `75%`、`100% (1:1)`、`125%` 三档（不设 150% 以避免 241mm 宽纸张溢出常规视口）。

  * 标准纸张尺寸与 14mm 定位孔边界校准：一等分 `241×280mm`、二等分 `241×140mm`、三等分 `241×93mm` 统一配备两侧 14mm 撕边定位孔虚线及 `左右 18mm` 默认安全边距（有效可打宽 205mm）；A4 `210×297mm`（四边 10mm）；80mm 小票 `80×200mm`（四边 4mm）。

  * 彻底修复编辑与预览不一致：`PrintRenderer` 在 `print`/预览模式下取消额外 `offsetY` 强制偏移，严格 1:1 按画布 `(x, y)` 渲染；编辑器与渲染器统一表格行高/内边距/字体并取消编辑器表格高度裁切，确保所见即所得。

* **v1.16.1 单据合计列对齐与分享/打印职责分离**：

  * 查看销售单（`SalesOrderDetailView.tsx`）与查看进货单（`PurchasesView.tsx`）明细表底部合计行改为原生 `<tfoot>` 列对齐，数量总和严格对齐「数量」列、金额总和严格对齐「金额」列。

  * 单据详情页右上角精简为「分享」与「打印/预览」两个入口（同步收付款单详情页）；`PrintOrderModal` / `FinanceOrderPrintModal` 严格按模式分离职责：**分享模式**专职选模板 + 导出 PDF / 复制图片 / 导出图片（无打印控件），**打印/预览模式**专职选模板 + 选打印机 / 份数 / 打印（无导图与 PDF 按钮）。

  * `PrintRenderer.tsx` 与 `PrintTemplateEditor.tsx` 表格的「本页小计」和「合计」行改为动态定位「金额」列（`amount`），将小写金额精准落入「金额」列下（备注列留空），且编辑器画布同步展示 `¥#本页小计` / `¥#合计金额` 占位列，保证编辑与预览完全一致。

* **v1.16.1 全单据自查统一**：同步将「新增/修改销售单」「查看进货单」「新增/修改进货单」的明细表底部数量/金额汇总全部改为原生 `<tfoot>` 列对齐；移除「查看进货单」顶栏残留的独立「导出 PDF」按钮；将销售单列表与进货单列表操作列的 `PDF` 统一调整为 `打印`（与 `分享` 职责彻底分离：打印专职打印，分享专职导出 PDF / 复制图片 / 导出图片）。

* **v1.16.1 分享弹窗文案精简**：`PrintOrderModal.tsx` 分享模式标题改为「单据分享与导出」，模板选择标签改为「模板：」，并隐藏底部针式打印机边距提示。

* **v1.16.1 修复模板图片与收付款附件上传**：修正 `PrintTemplateEditor.tsx` 与 `FinanceOrderManager.tsx` 调用 `/api/upload`（单数）导致 404 未写入图片 URL 的问题，统一改为 `/api/uploads` 并正确解析 `d.files[0].url`，确保上传图片立即显示于编辑器画布、打印预览、分享图片与矢量 PDF 中。


* **v1.16.1 全项目图片上传点自查与店铺 Logo 预览打通**：确认商品图片、销售单附件、店铺 Logo 均经由 `AttachmentUploader` 调用 `/api/uploads` 正常落盘；同时打通 `SettingsView → PrintTemplatesManager → PrintTemplateEditor` 的 `shopLogoUrl` 透传，使打印模板画布及编辑器预览中的 `{{shop_logo}}` 实时渲染已上传的店铺 Logo。
- **v1.16.1 修复 `/app/uploads` 挂载权限 `EACCES` 报错**：保持容器严格非 root（`USER nextjs` UID 1001）运行；`src/lib/upload.ts` 在写入 `/app/uploads` 遇到 `EACCES`/`EPERM`/`EROFS` 时自动降级写入 `os.tmpdir()/jh-erp-uploads`，`src/app/api/uploads/[filename]/route.ts` 与 `src/app/api/export/pdf/route.ts` 通过 `readUploadedFile` 统一双路径读取。
- **v1.16.1 根治多页打印/PDF 叠加错位与页边距失效**：
  - **多页叠加根因修复**：此前 `.erp-print-sheet` 仅靠 Tailwind 类名 `relative overflow-hidden` 定位，在未加载 Tailwind 的服务端 Chromium PDF、浏览器隔离打印 iframe 与 Electron 离屏打印窗口中退化为 `position: static`，导致第 2 页及后续页的所有绝对定位元素全部叠加在第 1 页 `(0,0)` 上；现已在 `PrintRenderer.tsx` 内联样式以及 `export/pdf/route.ts`、`PrintOrderModal.tsx`、`desktop/main.js` 的 CSS 中强制写入 `position: relative !important; display: block !important; overflow: hidden !important; page-break-inside: avoid;`。
  - **上下左右页边距实时生效 + 80 列针打右侧防切边**：`PrintRenderer.tsx` 恢复完整的 `[safeLeft, widthMm - safeRight]` 与 `[safeTop, heightMm - safeBottom]` 映射（修改上/下/左/右边距均实时生效，内容超宽时自动等比收窄进可打区，分享/PDF 模式仍保持自动居中）；`PrintTemplateEditor.tsx` 右侧面板新增实时有效打印宽显示及「一键适配 80 列针打（左 2 / 右 42）」快捷按钮。
- **v1.16.1 针式连续纸默认参数固化**：将 241mm 针式连续纸（一等分 / 二等分 / 三等分）默认页边距统一固化为实测最佳的 `左 2 / 右 42`（有效打印宽 197mm，开箱即居中不切边）；A4 独立保持 `10/10/10/10`，80mm 小票独立保持 `4/4/4/4`，且分享/PDF（`mode="image"`）仍自动左右对称居中，互不干扰。
- **v1.16.1 全库主数据修改事务级联同步与读取实时一致性**：
  - **客户名称变更**：`PATCH /api/customers/[id]` 与 `PATCH /api/settings`（修改默认零售/批发客户名）在事务内级联更新 `SalesOrder.customerName`。
  - **商品资料变更**：`PATCH /api/products/[id]` 在事务内级联同步 `SalesOrderItem`（`productName`、`barcode`、`skuCode`、非多规格行 `spec`）、`PurchaseOrderItem`（`productName`、`skuCode`、`spec`）与 `StocktakeItem.productName`。
  - **供应商名称变更**：`PATCH /api/suppliers` 在事务内级联更新 `PurchaseOrder.supplierName`。
  - **员工/管理员姓名变更**：`PATCH /api/users` 在事务内级联更新 `SalesOrder`（`salespersonName`/`creatorName`）、`PurchaseOrder.creatorName`、`FundFlow`（`salespersonName`/`operatorName`）、`InventoryLog.operatorName` 与 `StocktakeOrder.operatorName`。
  - **历史单据读取实时映射**：`GET /api/sales`、`GET /api/sales/[id]`、`GET /api/purchases`、`GET /api/purchases/[id]` 同步优先映射关联主表的最新名称、条形码、货号与规格，升级前已修改过的历史单据也能立即显示最新资料。
- **v1.16.1 默认首页落地、打印预览视觉居中与单据紧凑行高**：
  - `ErpWorkspace.tsx`：默认进入系统仅打开并停留在「首页」，不再默认跳到「新增销售单」。
  - **视觉居中与物理针打补偿分离**：`PAPER_PRESETS` 针式连续纸默认边距回归直观的 `上 5 / 下 6 / 左 5 / 右 5`（以两侧 14mm 定位孔内侧为基准），`PrintTemplateEditor` 与 `PrintRenderer(mode="print")` 在编辑器与预览弹窗中均自然对称居中展示；`PrintOrderModal` 实际执行打印时通过 `PrintRenderer(mode="hardware_print")` 自动对针式连续纸套用 80 列针打硬件补偿（默认 `左 5 / 右 5` 自动映射为物理 `左 2 / 右 42`，且微调上/下/左/右均按 1mm 同步生效，A4 纸保持 `10/10/10/10` 互不影响）。
  - `SalesOrderDetailView.tsx` 与 `PurchasesView.tsx`：查看销售单与查看进货单明细表行高统一由 `py-3`/`py-2.5` 收紧为 `py-1.5`，一屏可清晰浏览更多商品行。
- **v1.16.1 打印模板行高解耦与图片尺寸精确输入**：`PrintTemplateEditor.tsx` 表格设置中的「表格行高 (mm)」独立展示，取消勾选「固定每页行数」时依然可自由设置行高；选中图片/印章元素时自动切换至设置面板并支持直接输入「宽 (mm) / 高 (mm)」精确调整尺寸。
- **v1.16.1 新商品单位留空修复与全模块商品图片悬停放大**：
  - `SalesOrderEditor.tsx`：手动输入新商品名称时不再自动填充默认单位「件」，保持单位为空供直接输入。
  - 新增通用组件 `src/components/ProductThumb.tsx`（32×32 缩略图 + `position: fixed` 智能定位 240×240 鼠标悬停放大浮层，绝不被滚动表格裁切），已全面接入 **查看销售单**（`SalesOrderDetailView.tsx`）、**销售单列表底部商品明细**（`SalesOrderListView.tsx`）、**商品列表**（`ProductsView.tsx`，无图显示浅灰占位图标）与 **查看进货单**（`PurchasesView.tsx`）。

### v1.17.0 变更记录（独立超级管理员控制台 + 全量租户隔离初始化 + 打印模板导入导出）
- **独立平台超级管理员（`PlatformAdmin`）**：新增 `platform_admins` 表（`name`/`totpSecret` 纳入严格 AES-256-GCM 加密），与业务主账号彻底解耦。登录页新增「超级管理员入口」，超级管理员登录后仅进入 `SuperAdminWorkspace` 独立控制台（不含任何销售开单/商品/库存/资金模块），专注：自主注册开关与邀请码、主账号添加/停用/删除、跨租户账号查看与密码找回/强制修改/解绑 2FA/解除登录锁定（`/api/tenants/[id]/users`）、超管自身密码与 2FA 及平台审计日志（`/api/superadmin/security`）。普通业务主账号（含 `jiaheng`）设置页移除「主账号与注册管理」。
- **当前租户全量系统初始化**：升级 `/api/settings/system-init` 与 `SettingsView.tsx`，默认同步将**当前主账号**的全部系统设置（保留 `orgAccount`/`orgEmail` 登录绑定）与打印模板恢复为出厂默认状态（二等分 241×140 上5下6左5右5 + A4 标准），严格隔离在当前租户独立 Schema 内，绝不影响其他主账号。
- **打印模板导入导出**：新增 `/api/print-templates/import`（Zod 严格校验 + 同名自动追加 `(导入)` 不覆盖原有模板），在 `PrintTemplatesManager.tsx` 支持单模板导出、一键导出全部模板及 `.json` 导入，并在 `PrintTemplateEditor.tsx` 工具栏新增「导出」按钮。

### v1.17.1 安全加固（零 `.env` 账号密码 + 一次性超管网页引导 + 不可查看原密码隐私约束）
- **彻底移除 `.env` / `docker-compose.yml` 中的全部账号与明文密码参数**：删除 `INIT_ADMIN_PASSWORD`、`INIT_STAFF_PASSWORD`、`RUN_SEED_ON_BOOT`、`SUPER_ADMIN_USERNAME`、`SUPER_ADMIN_PASSWORD`，`docker-entrypoint.sh` 不再自动注入任何硬编码默认账号或演示数据；已有老库（含既有 `public` 租户数据）升级完全兼容无损。
- **独立超管首次一次性网页引导（`/api/superadmin/setup`）**：当 `platform_admins` 为空时，登录页显示「首次初始化超级管理员」，允许自定义超管账号名、设置 ≥10 位含字母数字强密码，并支持当场扫码绑定 2FA 双重验证（防止仅凭密码登录）；首位超管创建完成后该接口永久返回 `403` 锁死。若超管遗忘密码，仅限 NAS 宿主机通过 `docker exec -it jh-erp-app node prisma/reset-superadmin.mjs` 重置。
- **全系统隐私安全（仅支持强制重置，绝不可查看任何原密码）**：全系统密码均以 bcrypt（12 轮）不可逆单向哈希存储，所有 API（含备份与超管跨租户接口）均严格禁止返回 `passwordHash` / `totpSecret`，超级管理员仅可强制重置新密码、解绑 2FA 与解除登录锁定。

### v1.17.2 隐蔽超级管理员入口
- **登录页彻底隐藏超管入口**：移除登录页所有可见的「超级管理员入口」按钮与未初始化提示横幅，防止普通用户误触或未初始化阶段暴露入口。
- **双隐蔽进入方式**：在登录页**静默连续点击「主账号」三个字 15 次**（无任何计数提示，2.5 秒内连点有效），或直接访问 `/login?mode=superadmin` 即可进入超级管理员初始化/登录界面；超级管理员退出登录后自动返回普通 `/login` 页面。

### v1.17.3 表格缩放与列宽拖拽全局修复 + 打印模板列宽数值输入
- **修复打印模板表格高度只能拉大不能缩小**：移除画布元素 `minHeight: el.h` 锁定，改为 `height: el.h`（表格 `overflow: visible`），上下拖拽 Moveable 边框可自由放大与缩小。
- **全系统表格相邻两列互补拖拽（其他列纹丝不动）**：全面修复 `PrintTemplateEditor`（拖动列分隔线时锁定 Moveable 拖拽、阻止 `onPointerDown`/`onMouseDown` 冒泡并互补调整左右相邻两列 `widthMm`）以及 `SalesOrderEditor`（销售单/退货单/报价单）、`SalesOrderDetailView`（查看销售单）、`PurchasesView`（进货入库单/查看进货单），拖动分隔线时先快照实际渲染像素宽，再仅互补联动相邻两列，彻底消除整个表格跟着跑/所有列联动漂移的问题。
- **打印模板单元格精确列宽参数**：在右侧「表格设置」选中列名称下方新增「选中列宽度 (mm)」数字输入框，并在列设置列表每列右侧显示当前 `mm` 宽度。

### v1.17.4 打印模板保存修复与单模板导入导出优化
- **修复打印模板保存失败**：前后端统一安全数值转换与范围放宽（边距 `0~150mm`、名称最多 80 字、去除 `undefined`/`NaN`），审计日志移出事务避免回滚，前端 `handleSave` 补充完整 `try/catch` 错误提示。
- **单模板优先导入导出**：移除强行导出全部模板按钮；每个模板卡片均直接展示「导出」按钮支持单模板导出，每种单据类型行均新增「导入」按钮支持单模板导入；若导入文件包含多个模板则自动弹窗供用户勾选需要导入的单个/指定模板。

### v1.17.5 全 6 类单据专属内置默认打印模板
- **每类单据均配齐开箱即用的专属默认模板**：在 `src/lib/print-template.ts` 新增 `getBuiltinDefaultTemplates()` 与 `createDefaultLayoutForDocType(docType)`，为**销售单**（二等分 + A4）、**报价单**（`【报价单】` 二等分 + A4）、**进货单**（`【进货入库单】` 二等分）、**收款单**（`【收款单】` 二等分）、**客户对账单**（`客 户 对 账 单` A4）与**商品标签**（80×50mm 标签）全部提供专属默认模板，标题与字段文案严格独立、绝不复用「销售单」字样。
- **新建与升级自动补齐**：新建模板自动匹配对应单据类型专属布局；`GET /api/print-templates` 自动检测并补齐老账套缺失的单据类型默认模板（绝不覆盖用户已有自定义模板）；新开主账号与系统初始化同步写入全套 8 个内置模板。

### v1.17.6 全量修复非 `public` 独立租户写接口 AsyncLocalStorage 上下文丢失（根治「管理员账号状态异常」与「打印模板保存失败」）
- **根因**：在 Next.js 15 App Router 中，`requireAuth()`/`requireAdmin()` 内部调用 `AsyncLocalStorage.enterWith(tenantSchema)` 后，若紧接着执行 `await req.json()` 或 `await req.formData()`，Undici Web Stream 回调会恢复请求初始上下文，导致 `tenantStorage.getStore()` 回落为 `undefined`（默认命中 `public` Schema）。在全新部署中通过独立超管创建的业务主账号位于独立 Schema（`jh_t_...`），从而引发 `reauth` 查不到用户报「管理员账号状态异常」、`print-templates` 保存 404/FK 异常等跨 Schema 漂移问题。
- **全量根治**：在全部 31 个业务写/上传 API 路由的 `await req.json()` / `await req.formData()` 之后立即重新执行 `enterTenantSchema(auth.user.tenantSchema || 'public')`，彻底锁死当前请求的多租户 Schema 上下文。

### v1.17.7 彻底根治 Server Component 与全量 GET/写 API 多租户 Schema 上下文隔离
- **修复 `src/app/page.tsx` 读取到默认 `public` 设置（显示 `jiaheng`）**：Server Component 直接通过 `getPrismaForSchema(session.tenantSchema || 'public')` 查询当前独立租户的 `system_settings`，不再依赖子函数 `getCurrentUser()` 内部的 `enterWith()` 跨 `await` 回传。
- **全量 API 顶层句柄锁定租户 Schema**：在全部 37 个业务 API 路由（覆盖所有 `GET`/`POST`/`PATCH`/`PUT`/`DELETE`）鉴权通过后立即于当前路由顶层帧调用 `enterTenantSchema(auth.user.tenantSchema || 'public')`，并在每次 `req.json()`/`req.formData()` 后再次锁定，彻底杜绝任何独立主账号回落至 `public` Schema。

### v1.17.8 全库多租户与异步边界深度审计加固
- **全量动态 `[id]` 路由锁定**：在全部动态参数路由（销售单/进货单/商品/客户/对账/收款/打印模板/财务单据）的 `await context.params` 之后补充 `enterTenantSchema(...)` 锁定，彻底杜绝异步参数解析阶段上下文漂移。
- **鉴权与超管审计显式绑定**：`getCurrentUser()` 改为直接调用 `getPrismaForSchema(tenantSchema)` 核验用户；超级管理员路由写入审计日志前显式锁定 `public` Schema。
- **全库审计确认**：已核验全部 `$queryRaw` 文本结果均经 `decryptResultDeep` 解密、全部主数据改名（客户/供应商/商品/员工）均事务级联同步历史单据、所有销售/进货/盘点/收付款单据均采用行级锁（`FOR UPDATE`）+ 单事务原子提交。

### v1.18.0 专属「操作日志」模块与细粒度授权
- **独立「操作日志」视图（`AuditLogsView.tsx`）**：在「设置 → 操作日志」提供全员操作审计中心，按中文标签与颜色徽章高亮展示全部人员对销售单/退货单/报价单、进货单、商品档案、客户/供应商、库存盘点、资金收支、打印模板及系统敏感设置（含登录/2FA/权限变更/备份/初始化）的增删改查记录。
- **支持管理员授权给指定角色**：在 `src/lib/permissions.ts` 新增 `settings.auditLogs.view`（「查看全员操作日志」）权限项，默认仅管理员可见；管理员可在「员工与角色权限」中勾选授权给指定角色/员工。
- **多维筛选与加密兼容检索**：升级 `GET /api/audit-logs`，支持按业务模块、操作人员、起止日期及关键词（单号/商品/客户/操作人/IP/摘要）实时筛选与分页，兼容全库 AES-256-GCM 严格加密。

### v1.22.0 单据并发编辑乐观锁防覆盖 + 一键回退我的修改与强制覆盖
- **后端事务级乐观锁（409 Conflict）**：销售单（`PUT /api/sales/[id]`）、进货单（`PUT /api/purchases/[id]`）、收付款单（`PUT /api/finance/orders/[id]`）在事务开头先对单据行加 `FOR UPDATE` 行级锁并比对 `expectedUpdatedAt` 与数据库最新 `updatedAt`，检测到并发修改即拦截保存并返回 HTTP `409` 及最新完整单据；传入 `forceOverwrite: true` 时强制覆盖并在操作日志中记录「强制覆盖并发冲突版本」。
- **前端冲突核对、回退与强制覆盖闭环（`ConflictResolutionModal.tsx`）**：触发冲突时自动暂存用户本地完整草稿，支持「加载最新单据查看」核对对方修改；若确认对方改错，顶部横幅可一键「回退到我刚才的修改」并点击「强制覆盖保存」，也可在双方版本间自由来回切换对比。

- **v1.20.0（客户管理列对齐修复 + 账期显示规范 + 联系人/电话拆分 + 客户/商品列表自定义列显示与顺序）**：
  - 新增通用组件 `src/components/ColumnConfigModal.tsx`（含 `TableColumnPref`、`loadTableColumns`、`saveTableColumns`、`startAdjacentColumnResize`），支持勾选显示/隐藏列、↑/↓ 调整列顺序、一键恢复默认顺序（自动保存至 `localStorage`）以及相邻两列互补拖拽调宽。
  - 修复 `src/components/modules/CustomersView.tsx` 原表格 `<tbody>` 漏渲染 `账期` 列导致「授信额度 / 当前累计欠款 / 操作」全部左移错位的问题；改为基于 `visibleColumns` 动态渲染表头与表体，彻底杜绝列错位。
  - 客户列表 `账期` 与 `授信额度` 未设置时统一显示为 `未设置`（不再显示易产生歧义的 `不限`）；将原 `联系人 / 电话` 拆分为独立的 `联系人` 和 `电话` 两列；表头左上角齿轮与工具栏均支持打开「自定义客户列表列显示与顺序」。
  - 同步升级 `src/components/modules/ProductsView.tsx`，支持「自定义商品列表列显示与顺序」（管理员可选进货价，普通员工自动屏蔽进货价）与相邻列互补拖拽调宽，并将商品名称、规格、货号、条形码、品牌、商品类别等拆分为可独立显隐与排序的列。

- **v1.21.0（默认零售客户置顶 + 销售单多行合并导入彻底修复 + 导入标准示例模板 + 改单客户漂移与单人误报并发冲突修复）**：
  - `src/app/api/customers/route.ts` 与 `src/components/modules/SalesOrderEditor.tsx`：新增 `all=1&sort=picker` 全量客户下拉模式（突破原 100 条分页截断），自动补齐并置顶「零售客户」(#1) 与「批发客户」(#2)；新开单及清空表单默认选中「零售客户」；编辑已有单据时保底注入原单据客户，彻底修复改单时客户名称漂移为其他客户的 bug。
  - `src/app/api/sales/import/route.ts`：修复 ExcelJS 读取纵向合并单元格时重复返回主单元格 `orderNo` 导致多行单据被拆散丢行（仅剩第 1 行但表头总额仍为整单金额）的严重 bug，改为按 `Map<string, ParsedOrderGroup>` 归组并严格以商品明细汇总校验折后金额与应收金额；同时新增 `GET /api/sales/import?template=1` 下载含多行示例与填写说明的《销售单导入标准示例模板.xlsx》，并在 `SalesOrderListView.tsx` 导入弹窗提供一键下载；同步为客户导入模板与解析补全 `账期` 字段。
  - `src/app/api/sales/[id]/route.ts`、`SalesOrderEditor.tsx`、`ErpWorkspace.tsx`：`PATCH` 仅切换开票/打印标记时保留原 `updatedAt`；打开改单页面时自动向后端拉取最新单据与最新 `updatedAt`，保存改单后同步关闭旧的查看单据标签页，彻底消除单人操作误报并发冲突。

- **v1.22.0（商品多规格全链路完善 + 多规格导入/标准模板 + 全项目去除「编号/货号」改用「税收分类编码」与「条形码」）**：
  - 扩展 `prisma/schema.prisma`（`Product.specLabel` 及 `ProductVariant.taxCode/image/initialStock/initialCost/subPrices/isDisabled/sortOrder`）；容器启动时先同步 `public`，再逐个同步 `public.tenants` 登记的 `jh_t_*` Schema，任何同步失败会阻止应用启动。
  - 新增 `src/components/ProductMultiSpecEditor.tsx` 并集成到 `ProductsView.tsx`：支持规格名称（尺寸/型号/容量/颜色等）、规格值批量添加/排序/删除、规格独立图片上传、多单位价格切换（如主单位/辅单位）、税收分类编码批量填充、条形码一键自动生成、进货价/零售价/批发价批量设价、规格停用开关以及分规格库存与初始成本管理；商品列表展示「多规格(N)」标签，开单联想下拉支持直接按启用规格带出对应价格、条码与库存。
  - 升级 `/api/products/import`：新增含单规格与多规格/多单位示例及填写说明的《商品导入标准模板（支持多规格）.xlsx》；导入解析同时兼容新标准模板与 38 列全量商品导出表，自动按同名多规格归组并落库 `ProductVariant`，且自动将旧导出表中的「编号/货号」列识别映射到「税收分类编码」。
  - 全项目移除「编号/货号」界面、搜索项、列配置、打印模板列与导出表列（涉及商品、销售开单、销售列表、进货、库存、快速查价、首页预警及 Excel 导出），统一以「条形码」与「税收分类编码」替代。


### v1.22.0 最终缺陷修复与真实 PostgreSQL 集成测试（2026-11-28）

> 本节记录按本交接指南完成的最终修复和测试；后续维护应保留这些校验、隔离与拒绝路径，不要为使启动或业务流程“看起来成功”而移除安全检查。

- **收付款核销与往来余额保护**：统一检查收款/付款类型、客户或供应商归属、订单状态、重复核销、可核销未结余额及核销金额合计；直接收款、直接付款及旧财务 API 同样拒绝超过实际应收/应付的金额，避免欠款被扣成负数。调整事务内行锁顺序以降低并发死锁风险；改单和作废时回滚旧资金流水与核销，再按新数据重算。报价单不应生成实际收付款记录。
- **权限与敏感数据**：补齐业务路由权限检查；员工 API 响应依据权限脱敏成本、毛利及敏感配送信息。销售改单继续执行单据类型、权限和结算边界校验。
- **租户 Schema 启动同步**：启动迁移只从 `public.tenants` 读取租户，并校验 Schema 名称后逐个执行 `prisma db push --skip-generate`；任一租户同步失败必须阻止应用启动。该路径不得自动播种账号，也不得使用 `--accept-data-loss`。入口用 Node `URL` API 构造数据库连接串，确保含 `@`、`#`、`:`、`/`、`?`、`&`、`%` 等特殊字符的密码能正确编码。
- **真实 PostgreSQL 下的超管初始化**：PostgreSQL advisory lock 函数返回 `void`，Prisma 6 无法将其反序列化；锁查询现返回布尔值且保持在同一事务内。首次初始化成功、重复初始化被拒绝均已实测。
- **超管租户管理路由**：中间件只为受 `requireSuperAdmin` 保护的 `/api/tenants` 管理路由放行，不再把超管请求误拦为普通账套 API；该路由自身仍执行超管鉴权，超管访问普通业务 API 仍拒绝。
- **加密备份与恢复原子性**：备份先生成密文与 HMAC-SHA256 `.mac` 校验文件，校验文件成功写成后才发布密文。恢复必须提供同名 `.mac` 并通过完整性校验，只允许恢复到空数据库，并在单事务中执行；篡改 MAC、缺少 MAC、错误密钥、非空目标均须拒绝。备份密文、`.mac` 文件与 `BACKUP_ENCRYPTION_KEY` 必须一起保管。没有 `.mac` 的旧格式备份不兼容此恢复流程。
- **生产启动与交付安全**：Standalone 生产构建需包含静态资源。交付包不得包含 `node_modules`、`.next`、真实 `.env`、测试库、业务数据或 rclone 凭证；原始用户上传归档不应被覆盖。
- **验证结果（此前实测）**：在 Docker Compose + PostgreSQL 16 环境通过 **61/61 项 API 集成断言**、**16/16 项离线单测**；覆盖新建/重复超管初始化、CSRF、注册开关与邀请码、租户创建和停用、双租户 Schema 与数据隔离、收付款边界和记账、加密备份/真实恢复及对应拒绝路径。TypeScript、Prisma 校验、Docker 生产镜像构建、健康检查和 ZIP CRC 检查均通过。两套独立租户在应用重启后完成 Schema 同步。
- **尚未实测与运维提示**：Windows Electron 安装/图形界面、真实打印机输出和目标生产环境配置未在 Windows 设备上实测。该阶段 lint 曾有 22 条非阻断警告，后续在下节记录中清零；Next.js 15 的 `next lint` 命令已弃用，升级 Next.js 16 前需迁移到 ESLint CLI。
- **测试环境记录**：使用 Docker Engine 29.1.3、Compose 2.40.3、Compose PostgreSQL 16.16，并检查宿主 PostgreSQL 16.15。此前测试用 Compose 容器、镜像、临时数据库和凭证目录已清理；测试库未打入项目 ZIP。

### v1.22.0 前端图片迁移与 lint 告警清理（较早阶段记录，2026-11-28）
- **图片告警与显示兼容**：将原先触发 `@next/next/no-img-element` 的 17 个 `<img>` 改为 `next/image`，并一并迁移此前已单独抑制告警的商品规格缩略图；共统一 18 处图片组件。所有图片均设为 `unoptimized`，继续直接读取原始上传路径或二维码 Data URL，不经过图片代理/重写；显式保留原有像素尺寸、CSS 裁切/包含、自然比例悬浮预览和毫米级打印布局。源码不再含原生 `<img>` 标签。
- **失效员工管理旧代码**：`SettingsView.tsx` 中旧式用户列表/新建/启停状态和操作，以及不可达的旧编辑弹窗均已移除；员工管理仍由现用 `RolePermissionsManager` 提供，没有变更其权限与业务流程。
- **遗留参数提示**：中间件本地 `getClientIp()` 删除未使用的请求参数，继续固定返回 `untrusted-peer`、不信任可伪造转发头；`exportOrShareHdPng()` 保留第三个 `_title` 参数以兼容既有调用签名，并显式标记目前不使用。
- **复测（此前前端清理阶段）**：当时 `npm run lint` 0 条 ESLint 警告/错误、TypeScript/Prisma/生产构建通过、`npm run test:unit` 16/16 通过。该阶段未改 API，未重跑 PostgreSQL 集成测试；后续服务端图片 API 权限与变体改动、以及本轮单据风险复核见下方最新记录。

### v1.22.0 服务端图片变体与单据数据风险复核（前一阶段记录，2026-11-28）
- **存储现状与范围**：核对当前实现后确认，原图位于按租户 Schema 分隔的本地上传目录；目录不可写时回退到系统临时目录。数据库保存 URL/文件名而非图片二进制。本轮保留既有存储方式，不做数据库迁移，不接外部图片服务。
- **服务端图片变体**：新增直接依赖 `sharp@0.35.5`；`src/lib/image-variants.ts` 使用白名单尺寸、按 `Accept` 协商 AVIF/WebP，并按租户/原文件/尺寸/格式缓存；`src/lib/image-variant-url.ts` 仅为本地上传资源拼受控尺寸 URL。通过原 `/api/uploads/{filename}` 路径鉴权服务，图片响应继续 `private, no-store`。二维码、外部 URL、打印模板图片和打印渲染画布保持原样。
- **附件权限**：`src/lib/upload-access.ts` 查询当前租户内实际引用文件的商品/规格、销售单、进货单、资金流水、系统设置和打印模板，并要求相应模块权限；数据库授权查询失败时拒绝访问。上传 API 要求对应业务写权限；刚上传未关联业务对象时只允许上传者在 12 小时会话窗口内预览，上传者 sidecar 存于同租户上传目录。
- **本轮验证**：`npm run test:unit` 19 项 TypeScript + 3 项 Node 测试 **22/22 通过**；`npm run lint` 0 警告/错误；`npx tsc --noEmit --pretty false` 通过；设置临时占位 `DATABASE_URL` 后 `npx prisma validate` 通过；`npm run build` 的 Prisma Client、Next.js 生产构建、46 个静态页与 standalone 资源准备通过；`npm audit --omit=dev` 报告 0 个生产依赖漏洞。
- **数据库测试边界**：本轮没有连接或写入业务数据库；当前 Sandbox 的 Docker Socket 不可用，因此未重跑 PostgreSQL API 集成测试。历史 61/61 API 断言为此前实测结果，覆盖范围有限，不能替代本轮新增单据逻辑审查，也不能证明所有改单/作废/导入/对账/导出分支无误。
- **只读审查发现，尚未修复或运行时复现**：销售导入退货/报价的台账与金额校验、导入原子性和改单版本戳存在缺口；进货改单/作废成本回算、供应商初始应付非负约束有风险；作废收款仍计入客户对账、未结单筛选先截断；财务作废方向/转账配对回滚、付款与转账余额校验、预存抵扣来源有风险；多规格库存与父商品同步、负库存调整、空盘点单、多规格期初流水、商品条码冲突及批量导入原子性有缺口；对账/Excel 导出分页和筛选范围不一致，以及财务/通用导出权限检查缺口。相关结果已逐项写入 `JH-ERP-v1.22.0-测试报告.md`。
- **阶段说明**：上列待修复项是前一阶段只读审查结论；已在下方“单据逻辑缺陷修复与隔离 PostgreSQL 全链路复测”逐项处理并按对应范围回归。早先“全部单据均使用行锁/事务”及历史集成测试的描述仍不应被当作覆盖所有当前分支的保证。

### v1.22.0 单据逻辑缺陷修复与隔离 PostgreSQL 全链路复测（2026-11-28，本轮收尾）
- **库存与商品导入**：多规格商品导入初始库存流水改为直接使用事务中新建商品/规格对象，不再用已透明加密的商品名二次检索；避免库存已写入而 `INIT` 流水缺失。商品导入拒绝重复/冲突条码、负库存及事务中途失败，且验证父商品汇总库存、规格库存与逐规格流水一致。
- **盘点与供应商期初应付**：拒绝负实际库存、空盘点、重复商品/规格行、跨商品规格及未发生变化的盘点；成功盘点同步更新规格及父商品库存并记录精确差额。供应商新增校验期初应付必须是有限非负金额。
- **销售与进货逻辑**：销售导入以明细校验应收金额，正确处理销售、退货和报价的资金/欠款台账，整批导入保持原子性；进货新增、改单、超额付款拒绝、作废均核对库存、移动成本、供应商应付与账户余额。改单/作废边界与并发版本要求已纳入 API 或单元回归。
- **资金与对账**：其他收入/支出作废按实际现金方向反向入账；转账须使用存在且启用的不同账户、金额精确至分且不超过转出可用余额，配对流水保持同额、方向相反并在作废时原子回滚。无法证明余额来源的预存抵扣被拒绝。作废收款不再进入客户对账/往来流水；超额收付款及不能安全反冲的流水保持余额不变并返回业务拒绝。
- **对账与导出**：对账分页及全量导出筛选回归验证覆盖超过 200 条未结单，不在截断后才筛选；销售导出 ID 与页面筛选取交集。财务订单及客户/供应商对账导出要求 `finance.export`，应收/应付与客户欠款导出另校验敏感权限；通用 Excel 按模块权限和敏感列权限导出，历史文件按创建者和当前敏感权限限制列表及下载。另修复默认管理员权限映射为空时通用导出遗漏进货价、成本价等敏感列的问题，敏感字段改用统一服务端权限判断。
- **API 回归**：隔离 PostgreSQL 完整链路覆盖库存盘点、父子规格同步、商品导入流水/条码冲突/原子回滚、供应商初始应付、其他收支作废、转账配对与余额保护、收款作废后的对账重算及销售冲销；另复跑销售导入 **15 项**、进货改单/作废 **6 项**、对账/导出 **8 项**，财务/通用导出权限与管理员敏感列 **13 项**断言，全部通过。销售、进货、商品、规格、账户、客户/供应商余额均恢复到测试前 fixture；临时商品、单据、角色、用户、导出文件及对应测试审计清理完成。该环境仅为隔离 QA PostgreSQL，不含生产业务数据。
- **最终静态与构建检查**：`npm run test:unit` **43/43**（40 项 TypeScript + 3 项 Node）通过；`npx tsc --noEmit --pretty false`、`npx prisma generate`、`npx prisma validate` 均通过；`npm run lint` 0 警告/错误（仅 Next.js 15 `next lint` 弃用提示）；`npm run build` 生产构建及 46 个静态页、standalone 资源准备通过；`npm audit --omit=dev` 生产依赖漏洞 0。构建前已停止共享 `.next` 的 QA 开发服务。
- **边界说明**：上述数据库回归使用隔离 fixture，结论不代表目标生产库或 Windows/Electron/实体打印机的运行验证；Windows 安装与真实打印仍未实测。此前历史测试记录保留，禁止为清理 fixture 删除既有已作废历史单据。

### v1.22.0 加密字段搜索优化与隔离规模测试（2026-11-28）
- **关联搜索正确性修复**：`src/lib/crypto-field.ts` 现在会正确拆解 Prisma relation filter（`some` / `every` / `none` / `is` / `isNot`），并递归识别加密字段；修复销售/进货通过 `items.some` 搜索时 `count` 与 `aggregate` 因明细未纳入应用层过滤而返回 0、但列表已有匹配单据的问题。
- **无迁移扫描优化**：`src/lib/prisma.ts` 对加密 where 先按条件生成最小字段投影，只读取过滤字段及必要关联；列表先解密匹配、排序分页，再只为当前页按 ID 取回原有完整 include/select。AES-256-GCM 密文字段、严格解密与租户 schema 保持不变；未新增明文影子字段或数据库结构迁移。
- **隔离数据与性能结果**：生产模式本地 API 使用独立数据库/租户 schema，含 2 万商品、2 千规格、2 万客户、2 万销售单及 4 万明细、2 万进货单及 4 万明细。单路观测时延：商品约 2.77s→0.98s、客户约 1.35s→0.69s、销售明细约 6.53s→2.28s、进货明细约 5.64s→1.75s；四路并发均 HTTP 200，最长约 2.89s。八路同时执行四类搜索的 8 个请求均 HTTP 200，耗时约 6.04–7.30s，未复现 P2024。销售与进货明细搜索分别正确统计 19,800 条有效单据并返回 20 条分页结果，汇总与合成数据一致；第 1 页与第 10 页各 20 条、单号交集为 0。
- **验证**：新增 `tests/crypto-field.test.ts` 4 项关联过滤回归；`npm run test:unit` 共 47/47 通过，`npx tsc --noEmit --pretty false`、`npm run lint`（0 警告/错误，保留 Next.js 15 弃用提示）、`npx prisma validate` 与 `npm run build` 均通过。
- **性能边界与后续方向**：含 AES 加密字段的任意子串 `contains` 仍需扫描候选集并在应用层解密，复杂度仍随租户数据量增长；当前改进降低了扫描字段/关联负载，但不是索引查询。若需在更大数据量或 8 路以上并发下接近亚秒响应，可另行设计 keyed HMAC n-gram 盲索引/倒排表、按租户增量双写和限速回填；不得对敏感字段保存明文副本，且需评估盲索引的词频/相等性侧信道、独立密钥和轮换策略。本轮未加表、未做回填，也未接触生产库。
### v1.22.0 商品导入、商品身份与主档唯一性复核（2026-11-28，本轮）
- **2 万行商品导入**：以用户提供的 `test-import-data/QA真机测试-商品-20000条.xlsx` 通过隔离 QA 环境真实 API 完整导入；HTTP 200，新增 20,000 件商品，无跳过及警告，约 29 秒。相同文件复导 HTTP 200，新增 0、跳过 20,000，约 9 秒，证明可幂等复导；该工作簿本身可用，失败并非由这些商品行的数据导致。修复商品导入的批处理/库存流水写入与去重路径，2 万行流程不再触发此前失败。
- **库存核对**：导入后商品总数 20,000、`INIT` 库存流水 20,000 条；逐商品当前库存、期初库存与流水数量合计均为 5,990,000，与工作簿期初数量总和一致。
- **商品身份唯一性**：统一以规范化后的商品名称、规格、型号、品牌作为身份；单规格和多规格导入/新增均按完整身份判重，型号、品牌或规格不同仍可分别新增。多规格重复变体及重新创建会拒绝；并发导入相同身份最终仅新增一条。商品编辑接口也使用一致判重逻辑。
- **销售开单选择**：桌面端和移动端候选先列商品名称与规格名称；选定后再展示具体规格/型号，保留具体型号选项，同时增加源级结构回归测试。
- **其他主档重复创建检查**：客户新增、默认客户同步、客户 Excel 导入、供应商、资金账户和角色新增/改名均增加规范化名称冲突检查。API 冲突返回 HTTP 409；并发创建每类均为一个 HTTP 201、一个 HTTP 409；客户 Excel 重复行会跳过，复导全跳过。资金账户与角色写入使用事务级 advisory lock 防止并发穿透。另修复管理员二次验证令牌补带 `sessionVersion`，并有结构回归断言。
- **验证**：最终 `npm run test:unit` 共 54 项 TypeScript + 3 项 Node，57/57 通过；TypeScript、`npm run lint`、Prisma validate 通过。标准 `NODE_ENV=production npm run build` 通过（Next.js 15.5.29，46 个静态页，standalone 资源准备就绪）；lint 无警告/错误，仅显示 Next.js 15 `next lint` 弃用提示。
- **测试边界与清理**：2 万行 API 与并发唯一性回归均在单独 QA PostgreSQL 数据库和临时管理员上运行，没有连接或修改生产库。回归完成后已删除本轮数据库 `jh_erp_qa_import_20261128_18957`、同名角色及本轮 `/tmp/jh-*` 合成夹具/响应/cookie，并清除测试终端的隔离 DB/JWT/加密密钥环境变量；原始用户 QA 工作簿保留在 `test-import-data/`。

### v1.23.0 销售开单允许重复选择同一商品及具体规格（2026-11-28）
- **桌面端与移动端手工选品**：`SalesOrderEditor.tsx` 不再按父商品 `productId` 把新选择合并进已有行；同一普通商品、同一多规格商品及同一具体型号均可在销售单中分别添加多行，保留原来的“先选商品、再选具体规格/型号”两步流程。
- **扫码合并范围收窄**：新增 `src/lib/sales-product-selection.ts`。仅当管理员开启“扫码商品条形码时，若商品相同时，进行合并”，且当前输入与已选商品/具体规格条码完全一致时，才合并数量；多规格按商品 ID、规格、型号和条码共同匹配，不会把同商品的不同规格合并错行。
- **回归测试**：新增 `tests/sales-product-selection.test.ts`，覆盖普通商品手工重复选择、多规格同商品/同型号重复选择、多规格条码扫码只合并相同具体型号、合并开关关闭和桌面/移动端调用链。
- **验证**：`npm run test:unit` 共 59 项 TypeScript + 3 项 Node，62/62 通过；`npx tsc --noEmit --pretty false`、`npm run lint`、Prisma validate 与标准生产构建均通过。Prisma 校验与构建使用仅供 CLI 解析的占位 `DATABASE_URL`，没有连接数据库；未修改 Prisma schema 或执行数据库迁移。`next lint` 仅显示 Next.js 15 弃用迁移提示，无 lint 警告/错误。
- **测试边界**：本轮以纯函数和源级回归验证选品/扫码分支，不代表浏览器真机、Windows/Electron 或生产数据库的运行验收；本轮没有访问生产数据。

### v1.24.0 采购/收货多规格选型与移动加权成本回归（2026-11-28）
- **采购编辑器两步选型**：`src/components/modules/PurchasesView.tsx` 先选商品，再选择具体规格/型号；选择型号后同步填入该变体的 SKU、条码及进价，保存明细携带对应 `variantId`。多规格行没有选择具体型号时会阻止保存。新建、改单及冲突恢复均重置旧候选状态并还原变体选项。
- **查询与回显**：`src/app/api/purchases/route.ts` 和 `src/app/api/purchases/[id]/route.ts` 按明细变体回显规格、SKU 与条码；改单还原时使用该商品的变体列表，避免编辑已有采购单时规格丢失。
- **库存与成本过账**：新增 `src/lib/purchase-inventory.ts`，将数量单位换算与移动加权成本计算拆为可测的纯函数，并接入采购创建 API 的实际入库路径。按具体变体逐项更新库存、库存流水和成本；测试覆盖同一型号连续入库、不同型号独立库存/成本、首笔入库成本初始化及进货单位换算，并核对父商品汇总库存/成本。
- **回归保护**：`tests/purchase-variant-inventory.test.ts` 覆盖采购变体 ID 提交、后端归属校验、变体级库存流水及成本过账；继续验证 v1.23.0 销售的手动重复选品和扫码精确合并规则，并确认销售、退货、报价共享重复多规格选择流程。
- **版本与数据库**：`package.json` 与 `package-lock.json` 递增为 `1.24.0`。未改 Prisma schema、未执行数据库迁移，也未访问生产数据。
- **验证结果**：`npm run test:unit` 共 64 项 TypeScript + 3 项 Node，67/67 通过；`npx tsc --noEmit --pretty false` 通过；`npm run lint` 零警告/错误（仅保留 Next.js 15 的 `next lint` 弃用提示）；Prisma validate 通过；`npm run build` 生产构建通过，Next.js 15.5.29 生成 46 个静态页，standalone 资源就绪。Prisma 校验与构建使用占位数据库 URL，不连接业务数据库。
- **测试边界**：新增回归以离线单元/源码链测试为主；本轮未运行 PostgreSQL API 集成测试。Sandbox 的 Docker Socket 调用被拒绝，且未使用或写入已有用途未确认的 QA 数据库。浏览器真机、Windows/Electron、生产数据库及实体打印机未作运行验收。


### v1.25.0 销售多规格选型 ID 保存链路修复（2026-11-28）
- **问题根因**：销售开单的规格选择器把所选规格名称、SKU、条码及价格写入显示行，但没有保存具体规格的 `variantId`；创建/改单请求因此只带文本规格，触发后端“必须选择具体规格”校验。销售单类型与后端 API 已有 `variantId` 字段及商品归属校验，断点在前端行状态和请求映射。
- **修复范围**：`src/components/modules/SalesOrderEditor.tsx` 的 `GridRow` 加入 `variantId`；桌面与移动端选择规格时传入变体 ID，保存负载显式提交；更改商品名会清空旧 ID。打开改单、刷新回填及从挂单载入均恢复原明细 `variantId`。`src/lib/types.ts` 为销售明细类型补充该字段。
- **回归保护**：扩展 `tests/sales-product-selection.test.ts`，覆盖两端 picker、保存负载、改单/挂单回填、切换商品清除旧关联及创建/改单 API 的 ID 接收、归属验证与落库契约；保留销售/退货/报价共用选择和重复选品行为。
- **版本**：`package.json`、`package-lock.json` 与本交接指南版本标题统一更新为 `1.25.0`。
- **验证结果**：`npm run test:unit` 为 67 项 TypeScript + 3 项 Node，**70/70 通过**；`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过且 0 条 ESLint 警告/错误（保留 Next.js 15 `next lint` 弃用提示）；使用占位 URL 的 `npx prisma validate` 通过；`npm run build` 通过，生成 46 个静态页面并完成 standalone 资源准备。详细结果见 `测试报告-v1.25.0.md`。
- **真实验收边界**：未连接真实 PostgreSQL、未执行 API 集成测试、未在浏览器中进行登录后开单验收。当前没有 `DATABASE_URL`，Docker API 返回权限拒绝；占位 URL 仅用于 Prisma schema 解析和构建，不建立连接。未执行数据库迁移，未访问生产数据。上述离线检查和构建不等同于生产数据库/浏览器验收。


### v1.26.0 商品高级筛选与查询手动提交（2026-11-28）
- **商品高级筛选**：新增 `src/lib/product-search.ts`，按现有商品档案字段构造筛选条件，覆盖商品名称、型号、条码、规格、类别、供应商、品牌、重量、产地、税收编码、主单位、库存/售价范围、多规格、库存状态及停用状态；商品列表 API 与 Excel 导出复用筛选条件。进货价条件仍由服务端权限控制；非法数值及超出 `Decimal(12,2)` 范围的筛选输入会被拒绝/忽略，避免无效 Prisma 查询。同步修正商品导出税收分类编码列误取 `skuCode` 的字段映射。
- **查询仅显式提交**：将客户、销售单、采购单/供应商、对账汇总与详情、资金流水、收付款单、经营分析、操作日志列表筛选改为草稿条件与已提交条件分离；仅点击查询按钮后请求，翻页/刷新沿用最近提交条件。移除销售客户候选输入时的网络查询，改为本地匹配；快速查价改为输入后不请求、点击放大镜才查询。开单商品联想选品仍按交互需要即时搜索。
- **回归保护**：新增 `tests/product-search.test.ts` 覆盖真实筛选字段、数值边界、进货价权限与导出字段映射；更新 `tests/manual-query-submit.test.ts` 覆盖多个列表/详情仅按已提交条件请求及快速查价点击行为，并检查客户输入不触发候选网络请求。
- **版本与数据库**：`package.json`、`package-lock.json` 及本指南版本标题递增为 `1.26.0`。未修改 Prisma schema、未执行数据库迁移，也未访问生产数据。
- **验证结果**：`npm run test:unit` 共 76 项 TypeScript + 3 项 Node，**79/79 通过**；`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过且无 ESLint 警告/错误（Next.js 15 的 `next lint` 弃用提示仍会显示）；占位 `DATABASE_URL` 下 `npx prisma validate` 通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，Prisma Client 生成、Next.js 15.5.29 生产构建、46 个静态页面与 standalone 资源准备成功。构建和校验没有连接数据库。详见 `测试报告-v1.26.0.md`。
- **真实验收边界**：本轮没有真实 PostgreSQL/API 集成测试、浏览器登录后的界面验收、Windows/Electron 安装运行或生产验收；没有执行迁移或访问生产数据。离线回归、schema 校验和生产构建不能替代以上运行验收。


### v1.27.0 销售单大批量导入事务优化与商品/客户列表多选（2026-11-28）
- **导入超时根因与修复**：旧实现把全部销售单放入一个 Prisma interactive transaction，默认事务时限 5 秒，且在事务内存在重复主档读取与逐明细成交价 upsert。现在按 100 张单据切分独立事务，设置 `maxWait: 15s`、`timeout: 30s`；现有客户/商品主档先预加载，每批仅重查本批客户及未命中的条码；成交价先在内存聚合后通过参数化 SQL 批量 upsert（每次最多 500 项），去掉逐明细成交价查询/写入。长文件因此不会被单个默认 5 秒事务覆盖；事务耗时限制仍按每批设置，而不是无限延长整文件事务。
- **一致性与重传语义**：单批事务原子提交；失败时当前批次整体回滚，之前提交的批次保留，计数和缓存只在该批提交成功后更新。遇到首个失败批次后停止并返回批次范围、失败原因及重传提示；有前序提交时 HTTP 207，否则 HTTP 400。重传按单号跳过已有单据。销售页现明确展示部分完成与失败批次，并在部分成功时保留已选 Excel 文件供处理原因后重传。销售/退货库存、客户欠款、资金流水与报价排除逻辑保持原业务语义。
- **商品/客户列表**：`ProductsView.tsx`、`CustomersView.tsx` 增加当前页行勾选、全选、选中数量与清除选择；列表刷新时清空选择。`src/lib/list-selection.ts` 提供纯函数，未新增批量删除或其他破坏性操作。
- **回归测试**：新增/更新 `tests/sales-import-bulk.test.ts`、`tests/sales-integrity.test.ts`、`tests/list-selection.test.ts`，覆盖 20,000 张单据与 40,000 行明细按批切分、成功批次保留/失败批次回滚契约、计数与缓存提交时机、成交价批量 upsert、部分成功前端提示与重传，以及商品/客户列表当前页选择。
- **版本与数据库**：`package.json`、`package-lock.json` 与本指南标题正常递增为 `1.27.0`；未修改 Prisma schema，未执行数据库迁移。环境没有 `DATABASE_URL`，Docker API 访问被拒绝，因此未运行 PostgreSQL/API 集成测试，也未实际导入 20,000 张销售单；占位 URL 仅用于 Prisma validate 和生产构建，不连接数据库。
- **验证结果**：`npm run test:unit` 共 86 项 TypeScript + 3 项 Node，**89/89 通过**；`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过且无 ESLint 警告/错误（显示 Next.js 15 `next lint` 弃用提示）；占位 `DATABASE_URL` 下 `npx prisma validate` 通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，Next.js 15.5.29 生成 46 个静态页面并完成 standalone 资源准备。详见 `测试报告-v1.27.0.md`。
- **交付**：源码更新包为 `JH-ERP-v1.27.0-source.zip`，位于项目目录上级 `erp-qa/`；不包含 `node_modules`、`.next`、上传数据、备份或真实 `.env`。

### v1.28.0 销售导入成交价 upsert SQL 修复与列表跨页选择保持（2026-11-28）
- **销售导入 SQL 列值数量修复**：根因为 `INSERT INTO customer_prices` 目标列含 8 列（包括 `updated_at`），而每条 `VALUES` 仅生成 7 个表达式，导致 PostgreSQL 42601 `INSERT has more target columns than expressions`。新增 `src/lib/sales-import-prices.ts`，统一生成参数化成交价 upsert SQL；每条记录现在包含 UUID、客户/商品 ID、最近成交价/折扣、最低/最高价及 `NOW()` 共 8 个表达式。最多每条 SQL 500 组；同一客户/商品在批次中先聚合为唯一冲突键，保留最后成交价/折扣并累计最低/最高价。冲突时继续更新最近价与折扣、保留全历史最低/最高价并刷新时间戳。
- **单批原子性复核**：SQL flush 在 `prisma.$transaction` callback 内，异常未被 callback 吞掉；只有事务成功返回后才更新导入计数、缓存和已存在单号集合。因此 `$executeRaw` 失败会令当前 Prisma 事务回滚，之前已提交批次保留，失败批次的单据/主档/库存/欠款/资金/成交价写入均随事务回滚。此结论来自实现与契约回归检查；本版未连接 PostgreSQL，未实测数据库回滚。
- **商品/客户列表选择**：`ProductsView.tsx`、`CustomersView.tsx` 移除列表加载时的选择清空，翻页、换每页条数及普通刷新均保留已选 ID，返回原页继续显示勾选。仅当提交的规范化商品筛选参数或客户筛选条件实际变化时才清空旧选择。全选/取消全选复用 `togglePageSelection`，只处理当前页，其他页已选项不会被清除；行取消只移除对应 ID。
- **销售/退货/报价列表选择**：三种单据共用 `SalesOrderListView`，现以同样规则保留跨页选择，当前页表头全选/取消只影响该页；真正提交不同筛选条件时清空旧范围。选中范围为当前已提交筛选条件下用户跨页明确勾选的单据 ID；没有新增批量删除、批量作废等破坏性动作。
- **回归测试**：扩展 `tests/sales-import-bulk.test.ts`，直接生成 Prisma SQL 并覆盖 0、1、2、499、500、501、1000、1001 组边界，逐条检查目标列/VALUES 表达式数量、绑定参数数量、分块上限、冲突更新字段及重复客户商品聚合；检查成交价 SQL 位于批次事务内、错误向外传播且成功计数在提交后更新。扩展 `tests/list-selection.test.ts`，覆盖跨页行勾选/取消、页内全选/清除不影响其他页、筛选变化重置和三类销售单据共用选择路径。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南标题递增为 `1.28.0`。`npm run test:unit` 共 89 项 TypeScript 测试 + 3 项 Node 测试，92/92 通过；`npx tsc --noEmit --pretty false`、`npm run lint`、占位 URL 下 `npx prisma validate`、占位 URL 下 `NODE_ENV=production npm run build` 均通过。Lint 无规则警告/错误，仅提示 Next.js 15 的 `next lint` 即将弃用；生产构建生成 46 个静态页面并完成 standalone 资源准备。
- **验收边界**：当前环境未配置 `DATABASE_URL`。没有运行真实 PostgreSQL/API 集成测试，没有实际导入首批 `QAXS20261128-00001` 至 `QAXS20261128-00100`，也没有登录浏览器操作验收；没有执行迁移或访问生产数据。SQL 测试验证生成的参数化 SQL 结构和代码级事务契约，不等于数据库端到端导入成功。
- **交付**：源码更新包为 `JH-ERP-v1.28.0-source.zip`，位于项目目录上级 `erp-qa/`；排除 `node_modules`、`.next`、上传数据、备份及真实 `.env`。

### v1.29.0 商品联想相关度、列表排序与销售入口拆分（2026-11-28）
- **商品联想候选相关度**：新增 `src/lib/product-relevance.ts`，商品快速查价/开单候选先匹配并按相关度排序，再截取有限候选并加载完整详情；完整名称、前缀、较早位置包含、拼音、商品/变体货号、条码及规格均参与评分，精确条码/货号与名称匹配优先于弱包含。补充单测覆盖相关度顺序、变体字段与单规格字段。
- **销售单列表**：打开时默认筛选包含今天在内的最近 30 个本地日历日；日期、单号、客户、应收/实收/待收、收款/开票、备注和打印状态列可点击切换升降序。销售 API 对请求排序字段实行白名单与稳定次序；客户名在解密后排序再分页。
- **商品/客户列表**：可排序表头复用 `SortableColumnHeader`，覆盖各列表中实际可见的商品名称、规格、条码、品牌、类别、库存及价格字段，以及客户名称、联系人、电话、地址、账期、授信和欠款字段。列表 API 对字段实行白名单；加密文本在应用层排序后再分页，排序结果保持稳定。
- **敏感字段排序权限**：销售待收金额排序受 `sensitive.unpaidAmount` 控制，备注排序受 `sensitive.customerAddress` 控制；商品进货价/备注分别受 `sensitive.purchasePrice` / `sensitive.customerAddress` 控制；客户联系人/电话、地址/备注、欠款/授信分别受 `sensitive.customerPhone`、`sensitive.customerAddress`、`sensitive.customerDebt` 控制。无权字段的排序请求会被忽略；客户默认欠款排序和选客排序不会再按不可见欠款值改变顺序。商品/客户列表使用权限序列化，新增回归覆盖联系人及授信字段的拒绝/授权返回。
- **销售入口与新建单据**：工作区将销售单、销售退货单、报价单拆为三个独立导航与列表入口；各列表固定对应单据类型，新建入口将该类型传给开单编辑器。共享的列表筛选、导出和跨页选择行为保留。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南标题更新至 `1.29.0`。最终 `npm run test:unit` 为 95 项 TypeScript 测试与 3 项 Node 测试全部通过；`npx tsc --noEmit --pretty false`、`npm run lint`、占位 `DATABASE_URL` 下 `npx prisma validate`、以及占位 URL 下 `NODE_ENV=production npm run build` 均通过。Lint 无警告/错误（显示 Next.js 15 `next lint` 弃用提示）；生产构建生成 46 个静态页面并完成 standalone 资源准备。
- **验收边界**：本次未连接真实 PostgreSQL、未运行真实 API/数据库集成验收、未执行 Prisma 数据库迁移，也未在登录页面进行人工 UI 验收。排序与过滤变更通过单测、静态类型检查和生产构建验证。
- **交付**：源码包为 `JH-ERP-v1.29.0-source.zip`，位于项目目录上级 `erp-qa/`；排除 `node_modules`、`.next`、上传/备份数据、日志及真实环境密钥文件，保留 `.env.example`。

### v1.30.0 开单商品联想异步响应竞态修复（2026-11-28）
- **问题根因**：开单输入每次变化都会请求 `/api/products/quick-price`，此前无请求序号保护；较早的宽泛查询（如 `78`）若比最新查询（如 `789`）更晚返回，会覆盖当前候选。v1.29.0 已在服务端排序，但无法阻止前端旧响应覆写新结果。
- **修复**：`SalesOrderEditor.tsx` 为每次商品搜索递增请求序号，响应只有在仍属最新请求时才更新候选；开始新查询时先清空旧列表并显示“正在搜索商品...”，选择商品时令尚未结束的搜索失效。这样旧的 `78` 结果不能再覆盖最新的 `789` 结果或被误选。
- **回归覆盖**：`tests/manual-query-submit.test.ts` 增加开单联想请求序号、旧响应忽略、请求期间清理旧候选和加载提示断言；`tests/product-relevance.test.ts` 既有相关度排序用例继续通过。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南标题更新至 `1.30.0`。`npm run test:unit`：96 项 TypeScript 测试 + 3 项 Node 测试全部通过；`npx tsc --noEmit --pretty false`、`npm run lint`、占位 `DATABASE_URL` 下 `npx prisma validate`、以及占位 URL 下 `NODE_ENV=production npm run build` 均通过。Lint 无警告/错误；Next.js 15 提示 `next lint` 将来弃用。生产构建生成 46 个静态页面并完成 standalone 资源准备。详见 `测试报告-v1.30.0.md`。
- **验收边界**：本次未连接真实 PostgreSQL、未运行 API/数据库集成测试或迁移，也未在浏览器中进行人工端到端操作验证；回归用例检查前端竞态保护契约，不能替代真实环境 UI 验收。

### v1.31.0 商品/客户只读详情、多单位开单换算与多标签表单保活（2026-11-28）
- **商品与客户只读详情**：商品列表和客户列表每条记录新增清晰的「查看」入口，和「编辑」操作区分。两类详情均通过独立 GET 加载只读弹层，不复用可编辑表单；商品详情展示档案字段、库存、价格、多单位换算及多规格概要，客户详情展示档案、专属价格及 API 提供的未结销售单。GET API 保留对应查看权限与员工敏感字段序列化。
- **销售/退货/报价多单位**：新增 `src/lib/order-units.ts`，仅从商品已保存单位配置生成选项，并允许已选规格的 `subPrices` 覆盖换算率、条码和单价。销售、销售退货、报价共享单位下拉与明细恢复逻辑，切换单位时按现有单位定价模型更新单价并提交 `unitRate`。销售创建/改单 API 校验单位与换算率，单据金额按选定单位数量及单价计算，成本/库存数量按换算后的基础数量记账，退货方向保持相反。
- **采购/收货多单位**：进货表格单位列改为已配置单位下拉，不再允许任意文本单位；切换单位同步带出对应进价和 `unitRate`，历史明细改单/冲突恢复时保留原单位。采购创建/改单 API 校验当前配置或 unchanged 历史单位，金额按单据单位数量与单价结算；库存按 `qty × unitRate` 入账，基础单位成本按单位单价除以换算率计算并参与移动加权成本。
- **多标签未保存状态**：新增 `PersistentTabPanes.tsx`，工作区只隐藏非活动 pane 而不卸载，已打开标签各自保留本地编辑状态；关闭标签会卸载，重新打开创建新表单。未引入自动提交或未保存内容持久化；成功保存仍按既有回调重置/关闭流程处理。
- **回归测试**：新增单位配置/变体覆盖/价格与基础数量换算测试；增加销售、退货、报价及采购的单位负载、API 校验与明细恢复契约测试；新增 `react-test-renderer` 组件用例，实测切换标签后状态保留且不自动提交、关闭后重开状态重置。最终 `npm run test:unit` 为 104 项 TypeScript 测试 + 3 项 Node 测试，107/107 通过。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南标题正常递增至 `1.31.0`。`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过、无 ESLint 警告/错误（Next.js 15 仍提示 `next lint` 将来弃用）；占位 `DATABASE_URL` 下 `npx prisma validate` 通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，生成 46 个静态页面并完成 standalone 资源准备。详见 `测试报告-v1.31.0.md`。
- **验收边界**：环境未配置真实 `DATABASE_URL`，Docker API 访问被拒绝；因此未连接 PostgreSQL、未运行 API/数据库集成测试或迁移。未完成浏览器端到端业务操作验证；未安装/运行 Windows 或 Electron 客户端。单元与组件测试、类型检查、Prisma schema 校验和生产构建不等于真实数据库及目标设备验收。
- **交付**：源码包 `JH-ERP-v1.31.0-source.zip` 位于项目目录上级 `erp-qa/`，排除 `node_modules`、`.next`、上传/备份数据、日志及真实环境密钥文件，保留 `.env.example`。

### v1.32.0 操作日志汉化、全量 JSON 备份恢复与商品详情调整（2026-11-28）
- **操作日志中文展示**：新增统一事件码中文标签并用于业务账套与平台操作日志；覆盖当前及历史常见事件，未识别事件显示“其他系统操作”。数据库中的原始事件码保持不变，筛选仍使用原事件码，并补齐相关分类映射。
- **全量备份恢复**：在“系统初始化”加入全量 `.json` 备份选择、覆盖风险勾选和恢复前二次确认。新增 `/api/settings/backup/import`，按现有导出 JSON 格式校验全部集合、记录 ID、单据明细与账套标识，限制文件不超过 100 MB；恢复前必验当前管理员密码，管理员启用 2FA 时必须通过 TOTP。业务数据删除与重建在同一事务内完成，失败回滚；员工账号、角色、登录认证配置和历史审计不被备份覆盖，并在同一事务内记录 `DATA_RESTORE` 审计。全量 JSON 不包含 `uploads` 中的图片/附件实体，跨设备迁移仍须单独备份该目录。未修改 Prisma schema、未执行迁移。
- **商品详情**：商品详情弹窗标题改为通用“商品详情”；商品名称移入详情字段网格首项，移除商品级 SKU 编码行，在规格后增加来自商品编辑配置的规格名称，基本信息显示在商品图片之前。管理员进货价仍位于零售价之后。
- **回归测试**：`tests/backup-restore.test.ts` 覆盖备份格式、账套匹配、密码/按需 TOTP、事务及日志事件映射；新增 `tests/product-details.test.ts` 检查商品详情字段顺序与展示。`npm run test:unit` 共 113 项 TypeScript 测试 + 3 项 Node 测试，**116/116 通过**。
- **版本与检查**：`package.json`、`package-lock.json` 与本指南标题正常递增为 `1.32.0`。`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过且无 ESLint 警告/错误（Next.js 15 的 `next lint` 弃用提示仍会显示）；占位 `DATABASE_URL` 下 `npx prisma validate` 通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，Next.js 15.5.29 生成 47 个静态页并完成 standalone 资源准备。
- **真实验收边界**：环境未配置真实 `DATABASE_URL`，Docker 服务不可用；因此未连接 PostgreSQL、未运行真实数据库/API 恢复集成测试或数据库迁移。未完成登录后的浏览器端到端操作验收。占位连接串只用于 Prisma schema 校验与构建，不连接数据库；离线回归和生产构建不等于真实数据库或浏览器验收。
- **交付**：源码更新包 `JH-ERP-v1.32.0-source.zip` 位于 `erp-qa/`；排除依赖、构建产物、上传/备份数据与真实密钥文件。测试报告为 `erp-qa/JH-ERP-v1.32.0-测试报告.md`。

### v1.33.0 系统初始化一次验证与一分钟闲置门禁（2026-11-28）
- **管理员进入门禁**：系统初始化入口只允许业务账套管理员进入；进入时校验管理员密码，已启用 TOTP 时强制校验有效动态口令。验证成功后签发路径限于 `/api/settings` 的 HttpOnly 专用 Cookie，不使用通用提权权限；密码/TOTP 不写入 localStorage。
- **一分钟闲置与服务端保护**：授权 JWT 与 Cookie 均为 60 秒。指针/键盘/触屏/滚轮/输入活动重置页面闲置计时并通过活动接口续签；导出、导入恢复、初始化工作期间暂停页面倒计时，响应完成后重新开始 60 秒。服务端每次续签及敏感 API 调用均核对管理员、账套和会话版本；登出清授权 Cookie，撤权/版本变化/授权过期后请求被拒绝。导出/恢复/初始化成功与异常完成路径均处理授权续签，且不会再次索取密码或 TOTP。
- **数据安全与防误触**：全量恢复继续检查不可信 JSON 结构、数据集合和账套标识，在事务中替换业务数据并写审计；初始化重置和审计同事务，失败回滚。初始化风险提示、勾选及最终确认仍保留。未修改 Prisma Schema，未执行迁移。
- **回归测试与验证**：`npm run test:unit` 为 119 项 TypeScript + 3 项 Node，122/122 通过；覆盖管理员凭据、错误密码、2FA 开关、授权主体/账套/会话版本、过期/登出/权限变更、活动续期、操作暂停/完成计时及敏感 API 入口。`npx tsc --noEmit --pretty false` 通过；`npm run lint` 通过且无 ESLint 警告/错误（显示 Next.js 15 `next lint` 弃用提示）；占位 `DATABASE_URL` 下 `npx prisma validate` 通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，生成 49 个静态页面并完成 standalone 资源准备。详见 `erp-qa/JH-ERP-v1.33.0-测试报告.md`。
- **验收边界**：环境无真实 `DATABASE_URL`，未连接真实 PostgreSQL、未执行真实数据恢复/系统初始化、未运行数据库/API 集成或迁移，也未完成浏览器端到端人工验收。占位 URL 不连接数据库；单测与生产构建不等于真实数据库或浏览器验收。本工作目录无 Git 元数据，未提供 Git diff/提交。
- **交付**：源码更新包 `erp-qa/JH-ERP-v1.33.0-source.zip`；排除依赖目录、`.next` 构建产物、上传/备份数据、日志及真实 `.env`，保留 `.env.example`。测试报告路径如上。

### v1.34.0 系统初始化审计时效文案与商品详情规格/图片展示修正（2026-11-28）
- **系统初始化二次验证审计**：新增 `src/lib/system-init-access.ts` 的 `buildSystemInitAccessAuditSummary()`，由 `/api/settings/system-init/access` 在创建 `SECURITY_REAUTH` 事件时生成摘要，写明“闲置 1 分钟后需重新验证，活跃操作期间自动续期”，并保留按需 2FA 说明；不再写固定“15 分钟有效”。不回写或批量改动审计历史，已落库旧事件仍保留其当时存储的摘要。全项目复查后，剩余的 15 分钟文案属于员工/角色管理二次验证、通用高危权限二次验证或登录防爆破锁定，与系统初始化门禁无关。
- **商品详情**：在详情网格中移除独立“规格名称”字段，将多规格名称与值组合显示为“尺寸：18cm / 20cm / …”；没有规格值时回退为变体名称，普通单规格不附加多规格名称。新增“图片”详情项，在字段格内显示商品图片，无图时显示“—”。
- **回归测试**：系统初始化摘要测试覆盖闲置重新验证、活跃期间续期、含/不含 2FA 及不含“15 分钟”，并确认访问 API 使用该生成函数。商品详情测试覆盖规格组合与变体回退、普通规格、图片详情项及图片渲染。`npm run test:unit` 为 121 项 TypeScript + 3 项 Node，124/124 通过。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南正常递增至 `1.34.0`。`npx tsc --noEmit --pretty false`、`npm run lint`（零 ESLint 警告/错误；仍有 Next.js `next lint` 弃用提示）、占位 URL 下 `npx prisma validate` 均通过；占位 URL 下 `NODE_ENV=production npm run build` 通过，生成 49 个静态页并完成 standalone 资源准备。详见 `erp-qa/JH-ERP-v1.34.0-测试报告.md`。
- **验收边界**：未改 Prisma Schema、未执行数据库迁移。占位数据库 URL 仅用于 Schema 校验/构建，不连库；Docker API 权限拒绝，因此未运行 PostgreSQL/API 集成测试。未做浏览器人工端到端验收；离线测试、类型检查和生产构建不能替代真实数据库/浏览器验收。本工作目录无 Git 元数据，未提供 Git diff/提交。
- **交付**：源码包 `erp-qa/JH-ERP-v1.34.0-source.zip`；排除 `node_modules`、`.next`、上传/备份数据、日志与真实 `.env`，保留 `.env.example`。测试报告路径如上。

### v1.35.0 单据保存后转详情与未保存表单关闭确认（2026-11-28）
- **创建后详情导航**：销售单、销售退货单、报价单保存成功后，将当前新增标签改为对应的刚创建详情标签，详情按创建响应 ID 回载；重复详情会去重更新，失败保存不离开表单，错误单据类型不会被显示。采购单按返回 ID 加载详情，库存盘点展示本次保存的盘点单；收款/付款单延续保存成功后查看详情的流程。
- **关闭草稿确认**：销售/退货/报价、采购、收款/付款、转账、其他收入/支出及库存盘点创建表单均上报有效未保存输入状态。关闭含草稿标签时先 `window.confirm`；取消时不关闭标签，表单和输入保持挂载状态。空白表单及普通列表/详情标签无需确认。默认商品空行、默认客户/供应商/账户、账面库存、零金额及默认日期不会单独触发提示。
- **回归测试**：`tests/document-creation-navigation.test.ts` 覆盖销售/退货/报价转换、采购/收付款/盘点创建详情、保存失败分支、详情去重与 ID 回载、多标签状态保留，以及空表单直接关闭、有草稿需确认、取消确认保留标签状态。`pnpm test:unit` 为 131 项 TypeScript 测试与 3 项 Node 测试，134/134 通过。
- **版本与验证**：`package.json`、`package-lock.json` 与本指南正常递增至 `1.35.0`。`pnpm exec tsc --noEmit` 通过；`pnpm lint` 通过且无 ESLint 警告/错误（Next.js 15 仍提示 `next lint` 将来弃用）；占位 `DATABASE_URL` 下 `prisma validate` 通过；占位 URL 下生产构建通过，Next.js 15.5.29 编译成功、生成 49 个静态页面并完成 standalone 资源准备。详见 `erp-qa/JH-ERP-v1.35.0-测试报告.md`。
- **验收边界**：未连接真实 PostgreSQL，未运行真实 API/数据库集成测试或迁移；Docker API 访问不可用。未进行登录后的浏览器人工 UI 验收。占位 URL 仅用于 Prisma Schema 校验与构建，不连接数据库；自动化测试和构建不等于真实环境验收。本工作目录无 Git 元数据，未提供 Git diff/提交。
- **交付**：源码更新包 `erp-qa/JH-ERP-v1.35.0-source.zip`；排除 `node_modules`、`.next`、上传/备份数据、日志与真实 `.env`，保留 `.env.example`。测试报告路径如上。


### v1.36.0 搜索性能、账务一致性与公网安全加固（2026-11-28）

* **加密字段检索红线**：商品/客户/单据的名称、规格、货号、拼音等为随机 IV 密文，`src/lib/prisma.ts` 拦截器对其 `contains/equals` 条件只能「全表读出 + 逐行解密 + 内存过滤」，15 万单时单次搜索 43 秒、4 GB 内存。**新增接口严禁直接对加密字段写 where 条件**，必须先通过 `src/lib/search-cache.ts`（`searchProducts` / `searchCustomers` / `findProductIdsByExactName` / `listCustomerNames`）解析为 ID，再以 `id/productId/customerId IN (...)` 交给 SQL。
* `search-cache.ts`：按 Schema 的进程内已解密轻量索引；查询前执行 `max(updated_at), count(*)` 指纹 SQL 做增量刷新，行数减少时全量重载，每 30 分钟后台全量校正。依赖所有写入都会更新 `updated_at`（Prisma `@updatedAt`）；如有绕过 Prisma 的原生 SQL 更新商品/客户检索字段，必须同时更新 `updated_at`。
* 已改造：`products/quick-price`、`products?q=`、`customers?q=`、`sales` 列表关键字/客户名/商品名条件、开单新商品与新建商品/客户的重名校验、`customers` GET 默认客户同步快速路径；销售单综合关键字不再包含备注（备注走高级条件）。前端开单联想 150ms 防抖 + AbortController。
* 账务：多规格明细同样记录客户历史成交价；指定单据收款的超额部分继续 FIFO 核销；`customers/recalc-debt` 扣除未核销到单据的 `CUSTOMER_RECEIPT`（`amount + discount_amount - allocations`）。
* 安全：`src/lib/pdf-sanitize.ts` 白名单净化 + `default-src 'none'` CSP + `--blink-settings=scriptEnabled=false`，修复 PDF 导出读取容器文件/SSRF；不可信 IP 时登录锁定只按账号维度；已登录请求按会话分桶限流；当时曾有一个转发头信任兼容开关（仅在代理会覆盖 `X-Real-IP`/`X-Forwarded-For` 时启用，现已移除）。
* 压测与端到端脚本：`scripts/bench/`、`scripts/e2e/`（不参与构建类型检查）。详见 `测试报告-v1.36.0.md`。

### v1.37.0 历史价按规格/单位、期初欠款单、排序走索引与访问来源守卫（2026-11-29）

* **访问来源守卫**：`scripts/peer-stamp.cjs` 以 `node -r` 预加载，在 Node HTTP 层把 `socket.remoteAddress` 写入 `x-jh-peer`（先删除客户端同名头）；`src/lib/access-guard.ts` + `src/middleware.ts` 判定：带正确 `X-JH-Proxy-Secret`（至少 24 位，常数时间比较）的请求视为 HTTPS；其余明文 http 仅放行 `HTTP_ALLOWED_CIDRS`，否则整站 403（`/api/health` 除外）。中间件把判定结果写入内部头 `x-jh-https`、`x-jh-client-ip`（覆盖客户端同名头），`auth.ts` 的 `getClientIp` 与 `cookieSecureForCurrentRequest` 只读这两个头。**启动入口必须带 `-r ./peer-stamp.cjs`**，否则生产环境缺 `x-jh-peer` 会被全部拒绝。`next dev` 下缺 peer 时放行。
* Cookie 写入函数（`setSessionCookie` 等）改为 async，需 `await`。生产环境中间件缺 `JWT_SECRET` 时不再回退开发密钥。
* **客户历史价**：`customer_prices` 新增 `variant_key`（多规格=variantId，单规格=''），唯一键改为 `(customer_id, product_id, variant_key)`；`last/min/max_sale_price` 改为 `numeric(14,4)` 的**每基本单位**价格。统一经 `src/lib/customer-price.ts` 的 `recordCustomerSalePrice` 写入（新开单、改单 PUT）；导入走 `sales-import-prices.ts`。`quick-price` 返回 `customerPrice`（单规格）与 `variantCustomerPrices`（按 variantId），历史最低/最高价也按基本单位折算；开单界面切换单位时，客户价按「基本单位价 × 换算率」。
* **结构预迁移**：`prisma/pre-push-migrations.mjs` 在 `db push` 前对 public 与所有租户 Schema 执行幂等 SQL（加列、换唯一索引、放宽精度），否则 db push 会因唯一约束变更要求 `--accept-data-loss` 而拒绝启动。后续若再改唯一键/类型，照此模式追加。
* **期初欠款单**：新表 `customer_opening_debts`（每客户至多一张，单号前缀 `QCQ`），新建客户填写的期初欠款（可负=预收）生成单据；`recalc-debt` 口径 = 期初欠款单 + 有效销售/退货未收 − 未核销收款，支持 `?dryRun=1` 预览（前端校准前先展示将被改动的客户）；对账单列出期初欠款单；全量备份/恢复（可选集合，兼容旧备份）与系统初始化已覆盖。v1.37 之前新建客户时直接填写、没有单据的期初欠款，校准仍会清除——升级后先看预览。
* **排序**：`search-cache` 条目新增 `sortKeys`（商品/客户加密列的已解密值），`pageIdsBySortKey` 只对 ID 排序取本页；销售单按客户名排序用 `customerNameRanks`。明文列排序直接 SQL `ORDER BY` + 分页。不再有全量读入解密的排序路径。
* **错误出口**：`src/lib/api-error.ts` 的 `safeErrorMessage`：业务中文提示原样返回，Prisma/SQL/子进程输出只记日志。开通主账号用 `TenantInputError` 区分可展示错误。
* **CSP**：生产去掉 `'unsafe-eval'`（已核对客户端包无 eval/new Function，并用无头浏览器验证页面与开单流程无 CSP 报错），新增 `object-src 'none'`；`'unsafe-inline'` 仍保留（App Router 内联水合脚本，去掉需改 nonce + 全站动态渲染）。
* 限流计数仍在进程内存（见上表），单实例可接受。
* 测试：`tests/access-guard.test.ts`；`scripts/e2e/e2e-full.mjs` 已更正 v1.36 的错误期望（已有 FIFO 核销的单据改单/作废被拒属既定规则）并加入 v1.37 用例；`scripts/bench/bench-sort.ts`。详见 `测试报告-v1.37.0.md`。

### v1.38.0 第三方评估采纳项：条码并发、导入分批、联想与采购搜索（2026-11-29）

* **条码唯一性**：新增 `src/lib/barcode-guard.ts` 的 `assertBarcodesAvailable(tx, codes, excludeProductId)`，商品新建/编辑都改为在 `jh-erp:product-identity-unique` 咨询锁内校验（原先在事务外，并发建档可写入相同规格/单位条码）。主条码与 JSON 中的单位条码用 SQL 精确匹配，规格条码（密文）只读非空规格条码列；不再把全部商品连同规格读进内存。
* **重要修复（v1.36 引入）**：持锁事务内调用 `findProductIdsByExactName` / `listCustomerNames` 时，缓存刷新会向连接池再借连接；并发时持锁事务占满连接池，互相等待到超时（并发建档全部 500）。`search-cache` 的这些函数现在接受事务客户端参数，事务内必须传 `tx`。商品新建/编辑、客户新建事务设置 `maxWait 15s / timeout 30s`。
* **红线补充**：`src/lib/prisma.ts` 的加密字段 where 拦截器会改用**连接池上的基础客户端**全表读取解密——在事务里写 `tx.xxx.findMany({ where: { 加密字段 } })` 既读不到本事务内的数据，又会在并发持锁时耗尽连接池。事务内一律用 ID/明文列条件，或用原生 SQL 取列后 `decryptField`。
* 商品编辑的同名校验原来用 `where: { name }`（密文字段），销售导入每批用 `where: { name: { in } }` 查客户（每 100 单一次 3 万客户全表解密），均已改为事务内经检索索引解析 ID。
* **客户导入**：每 500 家一个小事务提交，失败批次回滚、其余保留，返回 `failedBatches`（HTTP 207）；已有客户名改从检索索引读取；同一事务内不再 `Promise.all` 并发更新。
* **采购开单商品搜索**：请求编号 + AbortController，选中商品后作废在途请求。
* **开单联想 `quick-price`**：改为 `select` 必需列（不取备注、图片、拼音、期初等），减少传输与解密。
* **依赖**：删除过期的 `pnpm-lock.yaml`（Docker 用 `npm ci` + `package-lock.json`，`npm audit --omit=dev` 0 个漏洞）。今后以 npm 与 `package-lock.json` 为准，不要再混用 pnpm 锁文件。


### v1.38.1 条码、客户历史价、多规格成本与开单响应优化（2026-11-29）

* **条码规范化与查重**：新增 `src/lib/barcode-normalize.ts`，商品创建、编辑及 Excel 导入在写入前规范化主条码、多单位条码、规格条码与嵌套辅单位条码；查重逻辑兼容历史主条码和 JSON 条码字段中已存在的首尾空白，避免修剪后重复写入。覆盖同商品主/辅单位重复条码与跨商品重复条码校验。
* **作废销售单后重算客户历史价**：在销售单作废事务内，按受影响客户、商品及规格重算最近成交价与最低/最高价；作废后仍有成交时恢复剩余有效成交统计，无剩余成交时清空成交统计，客户自定义价保留。
* **多规格父商品成本**：新增 `src/lib/product-cost.ts`，按各规格库存数量计算库存加权父成本；规格总库存为零时沿用指定回退成本。商品创建、编辑以及 Excel 新建/更新均使用一致口径。
* **开单客户与商品联想**：开单客户选择支持名称/拼音检索，最多显示 50 项；商品联想使用轻量 `mode=suggest`，跳过全局历史价聚合并省略非必要字段，同时保留当前客户历史价；顶部完整快速查价继续返回历史最低/最高价及库存警戒值。隔离回归样本中完整与轻量响应分别为 2344 与 2177 字节（减少 167 字节，约 7.12%，仅代表该样本）。
* **standalone 租户开通修复**：真实生产模式测试发现 Next.js standalone 的工作目录未包含 Prisma CLI 与 schema；新增 `src/lib/prisma-cli-path.ts`，从应用目录及父目录同时定位 CLI 和 schema，并在 `prisma db push` 中显式传入 `--schema`，修复 standalone 下新建租户失败。
* **测试脚本依赖与失败状态**：`pg` 明确加入 `devDependencies`，供 E2E 直接读取隔离 PostgreSQL；`scripts/e2e/lib.mjs` 失败断言设置非零退出码，避免失败用例误报为成功；E2E 登录密码仅通过环境变量提供，源码不含固定测试密码。
* **版本与验证**：`package.json`、`package-lock.json` 与本指南标题正常递增至 `1.38.1`。`npm run test:unit` 为 144 项 TypeScript 测试与 3 项 Node 测试，147/147 通过；`npx tsc --noEmit --pretty false`、`npm run lint`、`npx prisma validate`、最终 `npm run build` 均通过。最终生产构建连接专用临时 PostgreSQL，完整 API/数据库 E2E 为 70/70 通过，实际覆盖销售开单/收款与库存流水、历史价作废回滚、多规格成本、条码并发/旧空白冲突、完整与轻量查价、真实 Excel 商品导入与更新，以及租户 schema 初始化。详见 `测试报告-v1.38.1.md`。
* **验收边界**：使用本机专用临时 PostgreSQL 库和合成数据，未连接用户或生产账套；本轮完成的是 API/数据库端到端验证，未另做人工浏览器视觉验收或 Windows/Electron 设备验收。测试服务已停止，测试数据库、角色、临时环境凭证文件和健康检查临时文件均已清理。
* **交付**：源码包为 `erp-qa/JH-ERP-v1.38.1.zip`，排除 `node_modules`、`.next`、临时测试数据、上传/备份数据及真实环境密钥文件；随包保留本报告与本交接记录。

### v1.39.0 商品编辑/查看改为独立标签页并按参考图重做（2026-11-29）

* **修复**：商品列表点「编辑」原先在同一标签内把列表替换成编辑表单；现在「新增 / 查看 / 编辑 / 复制」都在工作区新标签打开（键：`product-new`、`product-view-<id>`、`product-edit-<id>`、`product-copy-<id>`），列表保留。保存后关闭编辑标签、刷新列表与已打开的查看页（`productRefresh`）。编辑页有未保存内容时关闭标签会确认。
* **编辑页** `src/components/modules/ProductEditor.tsx`（从 ProductsView 拆出，含「商品设置」字段抽屉）：顶部「基础信息 / 商品价格 / 商品库存」锚点；主单位 + 启用多单位（最多 2 个辅单位，`MAX_AUX_UNITS`）+ 开单默认单位（销售 / 进货）；规格名 + 规格值标签（回车或逗号添加、自定义排序、规格图片）；价格表按「规格 × 单位」逐行编辑货号、条码、进货价、零售价、批发价，表头「批量」「自动生成」；规格停用开关；库存表按规格。修改已有规格时期初库存原样回传，不再被当前库存覆盖。
* **查看页** `src/components/modules/ProductDetailView.tsx`：左图右信息（主单位、辅单位换算、开单默认单位、备注、商品属性）；价格表按「规格 × 单位」；当前库存可切换单位显示；初始库存；库存预警；底部「返回列表 / 复制 / 编辑」。
* **数据**：`Product` 新增 `defaultSalesUnit`、`defaultPurchaseUnit`（可空，空 = 主单位；服务端只接受已配置的辅单位）。`multiUnits` 校验补上 `purchasePrice`。`db push` 自动加列，无数据迁移。
* **开单**：销售开单按 `defaultSalesUnit`、采购开单按 `defaultPurchaseUnit` 默认选中单位（`pickDefaultUnitOption`）。单位价格为 0 视为未设置，按「主单位价 × 换算率」计算（`getSalesUnitPrice` / `getPurchaseUnitPrice`）。
* 未做：参考图中的「批量打印标签」、当前库存旁的快捷盘点按钮（系统暂无对应功能）。

### v1.50.0 第三方 v1.39 测试报告采纳项（2026-11-29）

* **附件纳入备份**：backup 容器只读挂载 `./uploads:/uploads:ro`；`backup.sh` 每次生成同一时间戳的 `jh_erp_<ts>.uploads.tar.gz.enc` + `.mac`（与数据库同口令加密、HMAC 认证，跳过可再生成的 `.image-cache`），本地保留期与 rclone 异地同步一并处理。`restore.sh` 自动找同时间戳的附件包，先校验两份 MAC，再恢复数据库，附件解包到空目录 `/restore-uploads`（宿主机 `./restore-uploads`，非空拒绝），由人工停 app 后整体替换 `./uploads`。v1.50 之前的备份不含附件，恢复时给出提示。备份镜像加装 GNU tar。
* **辅单位上限统一**：`MAX_AUX_UNITS = 2` 定义在 `src/lib/order-units.ts`，编辑页、新建接口（zod，含规格 subPrices）、修改接口（新增校验）共用；导入模板本身只有 1 个辅单位。
* **采购开单联想**：改调 `/api/products/quick-price?for=purchase`（按 `purchases.create`/`purchases.edit` 放行，强制联想模式，不返回客户历史价与全局历史价）。
* **客户下拉**：销售开单不再 `all=1` 拉取最多 5000 个客户；首屏取默认客户 + 前 50 位，输入后防抖 200ms 到服务端 `q=` 搜索（取消旧请求），结果合并进本地缓存。
* 删除残留的 `pnpm-workspace.yaml`。
* 未采纳：原生 `alert/confirm/prompt` 换成应用内弹窗（体验优化，改动面大，单独排期）。

### v1.51.0 应用内弹窗 + 导入模板重做（2026-11-29）

* **应用内弹窗**：`src/lib/app-dialog.ts` 提供 `appAlert / appConfirm / appPrompt`（Promise），`src/components/AppDialogHost.tsx` 挂在根布局渲染：排队显示、Enter 确定、Esc 取消、删除/作废等危险操作确认按钮为红色。全站 86 处原生 `alert/confirm/prompt` 已全部替换（`tests/v1.51-dialogs-imports.test.ts` 扫描源码防回退）。**新代码不要再用原生弹窗**；`confirm` 改为 `if (!(await appConfirm(...))) return;`，所在函数需 async。工作区关标签 `closeTab` 已改为 async。
* **客户导入**：模板列「期初欠款」真正生效——只对新建客户，生成期初欠款单（与手工新建一致，需客户欠款权限），已存在客户只给提示不改欠款；逐行校验长度/电话/数字，任何一行有错整份拒绝并列行号；更新模式只改填了值的单元格（原先会把空列清空）；模板示例行自动跳过；附填写说明。
* **商品导入**：模板与档案一致——`编号/货号（型号）` 映射 skuCode（旧导出表的「编号/货号」仍按税收编码，兼容）、最多 2 个辅单位（`辅单位2/换算率2/条形码（辅单位2）/三种价格（辅单位2）`）、`默认销售单位/默认进货单位`、`自定义价`、`预警下限`；数字填错、辅单位缺换算率、单位重名、默认单位不在本行单位里都整份拒绝并列行号（原先静默当 0 或丢掉辅单位）。
* **销售单导入**：明细单位按商品档案解析换算率（原先一律按 1，辅单位行会扣错库存、记错成本和客户历史价）；单位留空 = 主单位，档案里没有的单位拒绝；日期只接受明确年月日（原先识别不了就改成今天）；单号字符校验；写库前整体预检（单位、多规格、金额勾稽、零售客户必须结清）；没填货号/品牌时可宽松匹配档案里唯一的同名同规格商品（原先会重复建档），有歧义报错；模板示例单号 `EXAMPLE` 开头自动跳过，修正了原模板「零售客户挂账」示例必然导入失败的问题。
* 模板的数据验证用区域方式添加（`addRangeValidation`），不预生成空行。
* 新增 `scripts/e2e/e2e-templates.mjs`：下载三个模板→按模板填写→导入，覆盖正确导入与各类填错拒绝（22 项）。

### v1.51.1 实测回归修复与开单、盘点体验完善（2026-11-29）

* **客户欠款权限统一**：客户对账单欠款汇总与客户资料欠款字段统一受 `customerDebt` 权限控制；无此权限的员工响应不包含 `currentDebtBalance` 与 `customer.debtBalance`，管理员仍可查看欠款汇总。
* **商品 Excel 更新的空值/零值语义**：区分空白单元格或未提供列与显式输入 `0`。仅填写名称更新商品时，未填写的价格、成本、库存及单位字段保留原值；明确填写 `0` 时按更新值写入。
* **销售开单可靠性与移动端行展开**：`SalesOrderEditor.tsx` 使用同步保存锁，防止慢请求期间连续按 `Alt+S` 重复创建单据，并在请求结束后释放以便失败重试；保存成功且选择「保存后继续开单」时清空收货人、电话和地址。移动端点击「添加一行商品」每次只展开一行，避免一次显示所有预留空行。
* **多规格库存盘点**：盘点表单选择具体规格并将对应 `variantId` 提交给 API，按该规格库存读数和更新。原生 SQL 锁定查询绕过 Prisma 解密拦截器，已在写入盘点明细前对查询结果调用 `decryptResultDeep`，详情显示明文规格名。新增 `tests/inventory-stocktake-variants.test.ts` 回归断言。
* **版本与验证**：`package.json` 与 `package-lock.json` 正常递增到 `1.51.1`。全量单测 169/169 通过；`npx tsc --noEmit --pretty false`、`npm run lint`、最终 `npm run build` 通过。专用合成数据库 API/DB E2E 为 70/70，真实 Excel 更新及员工欠款权限检查为 7/7。生产构建上的 Playwright 浏览器回归为 11/11：390px 移动端逐行展开、延迟保存时仅一次销售 POST、续开清空配送字段，以及多规格红色库存 4→6、蓝色保持 7、父商品库存 13；盘点详情规格名为明文且无 `enc:v1:` 前缀。测试使用专用合成账套，未连接用户生产数据。
* **Prisma 与 Docker Compose 部署实测**：`npx prisma validate` 通过。将源码复制到独立临时目录，以随机数据库/JWT/字段加密/备份凭证和仅绑定 `127.0.0.1` 的临时端口执行 `docker compose up -d --build`；应用、PostgreSQL、备份三个服务均正常启动，PostgreSQL health 为 healthy，`/api/health` 返回 `status: ok`。确认应用宿主机映射仅为 loopback、数据库 `5432` 没有宿主机端口绑定；重启应用后健康检查仍通过。验证后执行 Compose 清理，移除容器、卷、临时源码与随机凭证，未遗留测试部署资源。

### v1.51.2 上传失败修复 + Node 24（2026-11-29）

* **上传全部失败的根因**：`.dockerignore` 的 `**/uploads` 和 `.gitignore` 的 `uploads/` 会匹配任意层级名为 uploads 的目录，把上传接口 `src/app/api/uploads` 一起排除——Docker 镜像里没有该接口（POST /api/uploads 返回 404 的 HTML 页面），前端 `res.json()` 抛错后统一显示「上传网络异常」，http / https 都一样。v1.51.1 源码包本身也缺这个目录（已从 v1.51.0 恢复）。两个忽略文件改为只排除根目录 `/uploads`、`/restore-uploads`、`/backups`、`/data`；Dockerfile 构建前后检查上传接口存在；单测防回退。
* **附件目录权限**：容器原先直接 `USER nextjs`，宿主机挂载的 `./uploads` 归 root 时写入失败，`saveValidatedUpload` 会静默改写到容器 /tmp（重建即丢、不在备份里）。现在入口脚本以 root 启动→`chown -R nextjs:nodejs $UPLOAD_DIR`→`su-exec` 降权；生产环境不再静默回退临时目录（`UPLOAD_ALLOW_TMP_FALLBACK=1` 可手动开启），改为明确报错；启动时检测目录可写并打印提示。
* **其他上传点**：新增 `src/lib/upload-client.ts`（`uploadFilesToServer`），按 HTTP 状态给出具体原因（404 接口缺失、413 被代理拦截、401/403 等）。附件上传组件、财务单据附件（原先失败不提示）、打印模板图片、旧规格图片组件（原先请求不存在的 `/api/upload`）全部改用它。
* **Node 24 LTS**：Dockerfile 三个阶段改为 `node:24-alpine`；用 Node 24.22.3 实测 `npm ci`、tsc、lint、单测、构建、e2e 全部通过。

### v1.51.3 负库存设置与来源标签排序（2026-11-29）

* **负库存设置生效**：商品新增 `src/app/api/products/route.ts` 与编辑 `src/app/api/products/[id]/route.ts` 均读取 `SystemSetting.allowNegativeStock`；开启时允许负数库存，关闭时拒绝。`ProductEditor.tsx` 保留负数输入，并在设置关闭时阻止提交；服务端校验为最终防线。共用校验逻辑位于 `src/lib/product-stock-validation.ts`，覆盖单规格与多规格商品。
* **标签按来源插入**：`src/lib/workspace-tabs.ts` 提供按父标签插入子标签的逻辑；`ErpWorkspace.tsx` 在商品、销售单、详情及首页快捷入口等打开标签时传入来源标签。首页始终固定在首位，其他子标签紧跟来源标签，例如“销售单、查看销售单、商品列表、查看商品”。
* **版本与验证**：`package.json`、`package-lock.json` 及本指南标题正常递增至 `1.51.3`。全量单元测试 174 项、负库存和标签顺序定向回归 5 项通过；TypeScript、Lint、Prisma schema 校验/客户端生成、生产构建及 E2E 脚本语法检查通过。生产构建使用占位 `DATABASE_URL`，不代表已连接数据库。
* **部署验收与合成数据库 E2E**：首次 Compose 构建在 Alpine 解包 `librsvg` 时遇到 `I/O error`；同一隔离配置重试后 Docker Compose 的 app、backup、PostgreSQL 镜像均构建成功并启动，PostgreSQL 为 healthy，`GET /api/health` 返回 `{"status":"ok"}`。确认测试应用端口仅绑定 `127.0.0.1`，数据库 `HostConfig.PortBindings` 为 `{}`。生产容器内运行 `scripts/e2e/e2e-full.mjs`，83/83 通过，覆盖允许负库存开关关闭/开启时单品与多规格商品的新增和编辑，以及库存流水与其他合成 API/数据库工作流。测试使用随机临时凭证和合成账套，结束后已移除容器、网络、凭证及数据库目录，确认无测试资源残留；详见 `测试报告-v1.51.3.md`。

### v1.51.4 Excel 库存策略、商品库存校验、子标签排序与规格键盘选择（2026-11-30）
* **P3-1 Excel 商品导入库存策略与流水**：导入按租户 `SystemSetting.allowNegativeStock` 决定是否接受负库存，并复用 `hasForbiddenNegativeStock`；创建与覆盖更新继续整批预校验，任何行不合规则整批不写入。单品/规格 INIT 流水写入真实期初数；更新既有库存写入实际前后数量与 STOCKTAKE 调整差额，新增加的规格单独记 INIT。
* **P3-2 商品 PATCH 库存参数**：父商品与规格库存统一使用共享数值归一化及校验；显式 `null`、非有限或非法数字返回 HTTP 400 和清晰参数错误；有限数字字符串归一化为数值；省略 `stockQty` 保留当前值且不生成伪流水，并继续遵守租户负库存设置。
* **P3-3 工作区子标签顺序**：重复打开已存在的子标签时先去重，再将该标签移到来源标签之后；首页固定首位，其他标签顺序保持合理。新增/更新回归覆盖已有/新标签、缺失来源、首页与重复项。
* **P3-4 销售多规格键盘选择**：桌面和移动端独立选择器均可用上下键移动规格、Enter 确认、Escape 返回；当前项有可见高亮并自动滚入可视区域。保持父商品建议的键盘导航及商品/规格 ID、单价映射。
* **回归测试与版本**：新增/更新库存策略、导入原子校验与库存流水、PATCH 数值边界、标签顺序和桌面/移动选项行为测试；`package.json`、`package-lock.json` 与本指南标题递增至 `1.51.4`。
* **自动化检查**：`npm run test:unit` 共 173 项 TypeScript + 3 项 Node 测试，**176/176 通过**；本轮定向回归 **17/17 通过**；`npx tsc --noEmit`、Lint、Prisma schema 校验/客户端生成、生产构建及 E2E/UI 脚本语法检查通过。
* **隔离部署与真实流程验收**：使用新建的隔离 PostgreSQL 数据库、随机合成超管/租户及生产模式 standalone 应用（仅绑定 `127.0.0.1`），未连接生产数据。`scripts/e2e/e2e-full.mjs` 共 **103/103 通过**：覆盖负库存设置开/关、单规格/多规格、导入创建/覆盖更新、整批拒绝无副作用、INIT/STOCKTAKE 实际数量，以及父商品/规格 PATCH 非有限参数与省略库存字段。实际核对流水中的 before/after/change 数量，例如单品从 -3 调整至 -8 记 -5，多规格的各规格按各自实际差额记 STOCKTAKE，新规格记 INIT。
* **浏览器验收**：Chromium 在桌面与 390px 手机视口实际操作销售单，共 **9/9 通过**；两端均确认父商品建议键盘导航、Escape 返回、规格高亮/滚动，以及选中规格批发价映射为 37。详见 `测试报告-v1.51.4.md`。
* **交付**：源码 ZIP 为 `JH-ERP-v1.51.4.zip`；排除 `node_modules`、`.next`、TypeScript 构建缓存和本次隔离环境凭证。
* **测试资源清理**：本机生产模式应用已停止，专用隔离数据库与角色已删除并确认不存在；临时测试凭证和 Chromium/Playwright 辅助文件已清除，3000 端口已关闭。


### v1.51.5 核查 v1.51.3 测试建议并修复（2026-11-30）

* **I1 seed 密钥兼容性**：在 `src/lib/seed-encryption-check.ts` 与 `prisma/seed.ts` 增加首笔写入前的密文兼容性检查；seed 从项目根目录加载 `.env`，要求明确授权与有效管理密码，当前密钥无法解开既有业务密文时以非零状态退出并说明原因，不写入或覆盖数据。INSTALL 补充与应用共用密钥、不要直接轮换历史加密密钥的说明。隔离 seed 数据库验证正确密钥运行成功；换错密钥时明确失败，密文/设置/用户行数前后不变。
* **I2 坏密文影响范围**：核对 v1.51.4 与 v1.51.5 的登录路由及平台初始化路径相同；超管登录认证阶段会初始化/核对平台设置与租户登记、统计 public 用户并查询 PlatformAdmin，不读取 Customer（成功后另写审计日志）。真实 HTTP 复现中，在同一隔离数据库的 `public` 与租户 Schema 放入格式损坏的 Customer 密文后，超管登录仍为 200，普通租户登录也为 200；对应租户的客户列表读取为 500。故报告所称“坏客户数据导致超管登录 500”不成立，但严格解密会使确实读取坏行的业务列表失败。本轮不把密文解密异常全局吞掉或静默改为空值，避免损坏的商品/单据/金额字段被误当成正常业务数据；需保留隔离范围内的坏行修复/迁移能力。
* **S1 Docker 单测运行目录**：v1.51.4 的 `.dockerignore` 排除 `.gitignore`，而上传回归测试读取该文件。Docker 构建上下文已增加 `!.gitignore`，保留原始忽略规则验证。源码树单测确认相关测试通过；Docker daemon 当前不可访问，容器内复跑未能执行，不能声称已完成容器实测。
* **S2 双批测试汇总**：`scripts/test-unit.mjs` 先后独立运行 TypeScript 与 Node.js 两批并聚合退出码，不再由 `&&` 短路；新增 runner 回归测试。最终 TypeScript 176/176、Node.js 3/3。
* **S3 登录页缓存**：登录页设置动态渲染并由 middleware 给 HTML 返回 `Cache-Control: private, no-store, max-age=0`。最新生产构建的 `/login` 返回 200，实测响应不含 `s-maxage`；健康接口返回 `{"status":"ok"}`。
* **S4 HTTP CIDR 部署说明**：INSTALL 补充 Docker/反代场景的按实际来源核验方式，建议仅添加可信且最窄网段；明确不应为消除 403 无差别放行整个 `172.16.0.0/12`，公网仍走 HTTPS 与代理共享密钥。
* **S5 容器化测试入口**：新增 `Dockerfile.test` 与 `docker-compose.test.yml`，使用 `npm ci` 提供统一单测镜像入口；`docker compose -f docker-compose.test.yml config` 解析通过。因 Docker API 返回 `permission denied`，本轮未能构建/运行测试容器；后续在可用 Docker daemon 环境执行该入口。
* **T1–T3 未证实或长期项**：未做 50+ 租户压测（T1，仍为架构风险）；CSP 的 `unsafe-inline` 仍保留，作为长期加固项（T2）；T3 的 install-scripts 授权风险本轮未实测/未做广泛策略改造，Dockerfile 采用锁文件 `npm ci` 且移除了不锁定回退；当前本机复用依赖生成 Prisma Client 与构建成功，不等于验证了依赖脚本授权行为。
* **版本与自动化检查**：`package.json`、`package-lock.json`、本指南标题已正常递增至 `1.51.5`。最终单测 TS 176/176、MJS 3/3；Prisma validate/generate、TypeScript 检查、Lint、生产构建全部通过。登录响应头与健康接口在生产模式复核通过。
* **隔离业务验收**：专用合成数据库中完成 103/103 生产模式 API/数据库 E2E，覆盖超管初始化、租户创建、进货、销售、收款、库存、Excel 导入及数据一致性。另以合成 PNG 实际验证 POST `/api/uploads` 返回 201、GET 附件返回 200、68 字节与原文件一致、`image/png` 且 `no-store`。全程未连接生产数据库；详细结论见 `测试报告-v1.51.5.md`，源码交付为 `JH-ERP-v1.51.5.zip`。


### v1.51.6 Seed 空库密钥校验与坏密文按字段隔离（2026-11-30）

* **空库 seed 密钥门槛**：`src/lib/crypto-field.ts` 增加 seed 专用有效密钥检查；`prisma/seed.ts` 在任何数据库读取/写入前先运行 `src/lib/seed-encryption-check.ts`，没有历史密文样本的空库也必须提供应用共用的 `DATA_ENCRYPTION_KEY`（至少 32 字符）或 `JWT_SECRET`，拒绝开发回退密钥。现存 public 加密列会逐列抽样并校验当前密钥可解密；不匹配时在首笔写入前拒绝继续。seed 仍要求显式 `MANUAL_SEED=1` 和人工提供的足够长度管理密码。
* **单条坏密文隔离**：`decryptResultDeep()` 捕获字段级解密异常并返回显式 `[JH-ERP 加密数据异常：密钥不匹配或密文损坏，无法解密]` 标记，不再因单一字段损坏中断整条列表/认证响应；底层严格 `decryptField()` 仍保留抛错语义。`encryptField()` 拒绝将异常标记写回，避免错误值覆盖数据库原密文；解密过滤也会把异常标记视为不匹配。
* **版本与回归**：`package.json`、`package-lock.json`、`INSTALL.md` 与本指南标题递增到 `1.51.6`。网络隔离环境单测 TypeScript **180/180**、Node.js **3/3**；Next.js/TypeScript 生产构建通过。ARM64 合成 API/DB E2E **109/109**，覆盖损坏客户字段、普通用户显示名及启用中的 TOTP 密钥相关场景。
* **空库负向验收**：在独立空 PostgreSQL 数据库中清空 `DATA_ENCRYPTION_KEY` 和 `JWT_SECRET` 后，生产 app 镜像中的 seed 按预期以非零状态拒绝，日志说明需要有效字段加密密钥；失败后核对 `public` 业务表为 0、租户 Schema 为 0。另一次运行的 Docker `die` 事件确认 seed 进程 exit 1，E2E 运行容器 exit 0。
* **ARM64 部署实测**：ARM64 测试机 `aarch64` / Ubuntu 26.04，PostgreSQL **16.16**；app 与 backup 镜像架构均为 `linux/arm64`。容器内 `GET /api/health` 为 HTTP 200、`{"status":"ok"}`。隔离数据库 E2E 后有 26 张 public 表和 1 个租户 Schema，均为合成数据。
* **未解决的部署阻塞**：Docker Compose 配置声明 app 仅发布至 `127.0.0.1:48139`，但容器运行状态未显示任何主机端口映射（仅 `3000/tcp`），测试机本机访问 `127.0.0.1:48139` 被拒；容器内健康接口仍正常，未放宽网络隔离。另一次完整 Compose 构建在 BuildKit 导出阶段因磁盘空间不足 (`no space left on device`) 失败；随后使用已有 ARM64 app/backup 镜像以 `--no-build` 启动并完成 E2E，本轮未重试 Compose 构建。
* **隔离与清理**：测试仅使用唯一项目 `jh51arm-v1515-20261130-7c3e2a`、internal 网络和合成数据库；验证后已按该项目执行 Compose down，移除本轮 app/backup 专用镜像及 `/tmp/jh51arm-v1515-20261130-7c3e2a`。确认项目容器、网络、卷均无残留；共享 `postgres:16-alpine` 保留。清理后根盘可用 7.8 GB、inode 使用 4%。完整结果见 `测试报告-v1.51.6.md`；源码包为 `JH-ERP-v1.51.6.zip`。


### v1.51.7 字段加密密钥绑定与损坏 TOTP 拒绝（2026-11-30）

* **不可逆密钥绑定**：新增 `EncryptionKeyBinding` Prisma 模型，每个 public / 租户 schema 单独保存版本号、64 位十六进制 HMAC-SHA256 指纹与创建时间；指纹由实际 AES 派生密钥通过领域分隔标签计算，数据库绝不保存原始密钥或 AES 密钥。`src/lib/encryption-key-binding.ts` 使用固定 schema 名校验、常数时间比较和 `INSERT ... ON CONFLICT DO NOTHING` 后重读，保证并发应用启动只能同意同一密钥。
* **启动次序与旧库迁移**：`docker-entrypoint.sh` 先同步 schema；Next.js 扫描 `src/instrumentation.ts`，该 Edge-safe entry 依据 `NEXT_RUNTIME=nodejs` 条件式加载 `src/instrumentation-node.ts`，由 Node-only worker 在开始接收请求前绑定/校验 `public` 及登记的租户 schema。无绑定旧 schema 会按每个加密字段最多抽样 16 个历史密文；若发现密文但没有任何一个能由当前密钥解开，则拒绝建立绑定、不写绑定记录并提示恢复旧密钥。空 schema 无历史密文时由 app 建立初始绑定。新租户的创建流程在该租户 `db push` 后、第一笔基础业务写入前绑定。
* **Seed 只读门槛**：`prisma/seed.ts` 的第一笔业务写入前只读取并比较 public 绑定；无绑定、密钥错配或记录版本/格式无效时非零退出，seed 无权创建或替换指纹。`INSTALL.md` 明确部署顺序、旧库升级、备份与受控重加密恢复方式，禁止手动更改绑定记录。
* **损坏 TOTP 拒绝**：共享 `verifyTotpCode()` 拒绝解密错误标记；系统初始化凭据校验也在调用 verifier 前拒绝标记；管理员 reauth 修复了「2FA 已启用但 secret 为空」可绕过的问题，并对缺失或损坏 secret 失败关闭。保留登录路径的损坏 TOTP 拒绝。
* **自动化检查**：Node v24.22.1 / npm 11.19.1 下 `npm ci --no-audit --no-fund` 完成；`npm run test:unit` TypeScript **187/187**、Node.js **3/3** 通过；`npx prisma validate` 通过；用合成 URL / 密钥运行 `npm run build`，Prisma Client 生成、Next.js 编译、类型检查、静态页面和 standalone 资源准备全部通过。Next.js Node/Edge 双 runtime 的构建通过，instrumentation entry 仅按 Node runtime 条件加载 `src/instrumentation-node.ts`；已核实 `.next/standalone/.next/server/instrumentation.js` 实际含 worker 与密钥绑定代码，Edge 入口不含 Node worker。首次测试的一条旧密文 mock 用例因 mock 未覆盖单个 SELECT 而失败，修正 fixture 后最终全量通过。
* **ARM64 验收最终状态**：v1.51.7 ARM64 构建、隔离部署和请求项复测已完成；最终结果、明确未验证项与精确清理记录见下方“v1.51.7 ARM64 最终验收补充”。


### v1.51.7 ARM64 最终验收补充（2026-11-30）

* **部署与自动化结果**：ARM64 测试机 `aarch64` / Ubuntu 26.04；生产 app 镜像 `linux/arm64` 构建成功；PostgreSQL 16.16 为 healthy。隔离生产模式 API/DB E2E **109/109** 通过。ARM64 `Dockerfile.test` 容器以 `--network none` 运行，TypeScript **187/187**、Node.js **3/3**，共 **190/190**；本地同套单测 190/190，Prisma validate（合成占位 URL）和生产构建通过。
* **密钥绑定与 seed**：长度合规错误 app 密钥未通过启动密钥门槛，原绑定/业务计数不变；恢复正确密钥后健康。错误密钥 seed 非零退出，未写业务表或覆盖绑定；正确密钥下 seed 守卫读绑定成功，Prisma SQL 事件为 **2 SELECT、0 写入**。用 v1.51.5 原始 `crypto-field.ts` 生成的历史格式密文通过 v1.51.7 绑定/解密验证。
* **坏密文、TOTP 与附件**：损坏客户字段及用户显示字段以异常标记返回，列表 HTTP 200；登录态 PATCH 写回标记 HTTP 400，原始密文、其他字段和审计计数不变。损坏 TOTP 登录 HTTP 401、无会话。真实合成 PNG 上传 API HTTP 201，受保护读取 HTTP 200、`image/png` 且字节完全一致。
* **健康与端口边界**：PostgreSQL `HostConfig.PortBindings={}`，app `HostConfig.PortBindings={}`，Compose 网络 `internal=true`。本轮临时转发器仅监听 `127.0.0.1:49152`，loopback `/api/health` HTTP 200；`/login` 为 `private, no-store, max-age=0`。此结果证明本机 loopback 访问有效，**不代表 Compose app 端口映射已修复**。
* **旧项状态**：v1.51.5 I1/I2 与 v1.51.6 S1–S5 已按报告列项核对；T1（50+ 租户负载）、T2（CSP `unsafe-inline` 加固）及 T3（install-scripts 授权策略）本轮未完成/未证明，不声称通过。未做公网反代、完整浏览器 UI、备份恢复或 Windows 客户端测试。详细测试矩阵见 `JH-ERP-v1.51.5-repair/测试报告-v1.51.7.md`。
* **清理与安全边界**：已仅对项目 `jh51arm-v1517-20261130-caa5e7` 执行 Compose down，项目容器/网络/卷均无残留；精确删除本轮 app 镜像，并对 `postgres:16-alpine` 做非强制精确删除且成功；远端 `/tmp/jh51arm-v1517-20261130-caa5e7`、临时转发器与 49152 监听均已清除。`/home/ubuntu/.ssh/authorized_keys` 移除与本轮公钥对应的唯一授权行，剩余 2 行且其他条目字节未变；本地临时公私钥与三个隐藏探针已删除。测试环境清理后根盘可用约 16 GiB。未运行 prune，也未触及生产容器、数据、卷或网络。


### v1.51.8 请求级 CSP、npm 安装脚本授权与租户容量验证（2026-11-30）

* **CSP nonce**：`src/lib/csp-policy.ts` 为每次请求生成随机 nonce；`src/middleware.ts` 将 nonce CSP 与 `x-nonce` 一并转发给 Next.js，并给中间件直接返回的响应设置 CSP。`src/app/layout.tsx` 强制动态渲染；移除 `next.config.ts` 的静态 CSP。生产 `script-src` 与 `style-src` 均无 `'unsafe-inline'`；考虑到 React 动态 `style` 属性仍依赖内联样式，`style-src-attr 'unsafe-inline'` 是唯一保留的明确例外，不应描述为全站彻底移除 `unsafe-inline`。打印 iframe/PDF 样式块使用 nonce，PrintRenderer 动态样式已移入 `globals.css`。
* **npm 安装脚本授权**：`.npmrc` 启用 `strict-allow-scripts=true`；`package.json` 只对精确版本 `@prisma/client@6.19.3`、`@prisma/engines@6.19.3`、`prisma@6.19.3`、`esbuild@0.28.2`、`fsevents@2.3.3` 授权。Dockerfile 与 Dockerfile.test 固定 npm `11.19.1` 并复制 `.npmrc`。隔离副本 `npm ci` 安装 566 个包；Linux 实际执行 4 个已批准安装脚本，未留未审脚本。`fsevents` 是 macOS optional dependency：独立 fixture 验证精确版本审批后 pending 清零，但未在 Linux 执行其原生脚本；registry 元数据与锁定 tarball manifest 有 install 字段差异，升级时应重新核查。官方资料见 Next.js CSP 指南及 npm v11 `approve-scripts`、`ci`、配置和 `package.json` 文档。
* **自动化验证**：Node.js `24.22.1` / npm `11.19.1`；TypeScript 单测 `190/190`、Node.js 单测 `3/3`，合计 `193/193`；Prisma schema validate 与生产构建通过。生产模式 CSP 实测：两次 `/login` nonce 不同，每次 13 个 script 标签均与该响应 nonce 一致；`/login` 为 `private, no-store`，health API 与无效登录 API 为 `no-store`，无效登录 API 为 401 且带 nonce CSP。
* **合成租户容量验收**：通过本地隔离生产应用真实调用 `/api/superadmin/setup` 和 `/api/tenants` 串行创建 55 个合成租户，API 创建 `55/55` 成功、0 失败；独立只读 SQL 核验 55 个注册项、55 个唯一 schema。每个 schema 均有 1 个设置、1 个管理员及管理员角色绑定、4 个预设角色、4 个资金账户、1 个默认散客、8 个打印模板、1 个密钥绑定；销售单与明细均为 0；`org_account` 与注册表一致，店铺名/管理员显示名为密文且 schema 间 ciphertext 独立。容量基线数据库 `9,329,687` bytes，最终只读核验 `101,522,455` bytes，增长 `92,192,768` bytes；0.5 秒采样连接峰值 5，最低磁盘余量 `9,740,587,008` bytes。未触及停止门槛（磁盘 <2 GiB、数据库增长 >1 GiB、连接 >20、连续两次租户失败）。
* **本机执行器说明与边界**：容量执行器已写出 55 个成功结果后，因临时 Python 脚本末尾误留 `PY` 退出码为 1；未重跑创建脚本，独立只读 SQL 断言随后全部通过。本机测试为单机串行容量检查，不是并发压测、长稳测试或完整业务吞吐；0.5 秒采样可能错过短峰值。ARM64 测试环境实际验收见下方补充。
* **本机交付/清理**：本轮测试报告为 `测试报告-v1.51.8.md`，源码包为 `JH-ERP-v1.51.8.zip`。已停止仅监听 `127.0.0.1` 的本地 v1.51.8 应用与临时 PostgreSQL，确认 `43118` 与 `55432` 无监听；删除仅本机本轮创建的隔离数据库目录、socket、日志及 `/tmp` 测试脚本/结果。测试环境精确清理与 SSH key 保留状态见下方补充。


### v1.51.8 ARM64 真机验收补充（2026-11-30）
* **主机与隔离部署**：ARM64 测试机为 ARM64/aarch64、Ubuntu `26.04.1`、Docker `29.10.1`、PostgreSQL `16`。在 internal Compose 网络中构建并启动测试/生产镜像，大小分别为 `1,764,946,349` 与 `2,771,484,903` bytes；app/DB 均 healthy，DB 未映射宿主端口，容器内 `/api/health` HTTP 200。全程仅用本轮隔离项目和合成数据。
* **自动化与 Web 安全**：ARM64 Dockerfile.test 单测 TypeScript `190/190`、Node `3/3`（合计 `193/193`），隔离 API/DB E2E `109/109`；测试环境 `npm ci` 安装 566 个包、`npm audit` 0 漏洞。npm 11 strict fixture 验证未授权脚本 `ESTRICTALLOWSCRIPTS` 拒绝且 marker 不存在，官方 pin 授权后脚本执行成功。两次 production `/login` HTTP 200、nonce 不同、13/13 script 标签匹配各自 nonce；`script-src`/`style-src` 无 `'unsafe-inline'`，保留 `style-src-attr 'unsafe-inline'` 例外，缓存 `private, no-store`。
* **租户容量与阈值**：经隔离 app API 串行创建 `cap1518b001` 至 `cap1518b055` 共 55 个合成租户，`55/55` 成功、0 失败。只读审计确认 55 条 registry、55 个唯一 schema、无孤立 schema；每个 schema 初始化有系统设置、启用管理员及角色、4 个资金账户（1 个默认）、散客、打印模板。55/55 密钥绑定为 version 1、64 位十六进制，跨 schema 指纹一致；任何指纹值均未输出。峰值 DB 增长 `93,462,528` bytes、连接 `11`；最低根盘余量 `11,526,443,008` bytes，均未触发停止线。
* **密钥绑定负向验证**：production app 使用随机长度合规错密钥时日志报“已绑定到另一把字段加密密钥”，内部 `/api/health` HTTP 500；进程在观察窗口仍 running。因此健康服务被拒绝，但不能称进程已退出。seed 错密钥实测使用仅有 CONNECT、public USAGE、binding SELECT 的临时角色，并强制 `default_transaction_read_only=on`；绑定不匹配发生在 seed 初始化标记前，public 所有表行数与绑定记录逐字节均未变化。临时角色、凭证和探测资源已删除。
* **部署端口阻塞**：Compose 与 HostConfig 声明只绑定 `127.0.0.1:45569`，Docker `NetworkSettings.Ports` 为 null、`docker port` 无结果、宿主机无监听/NAT，loopback 访问被拒绝。没有改为 `0.0.0.0`/公网监听；内部容器健康不能证明宿主端口映射已修复。该项为后续需定位的部署阻塞。
* **精确清理与凭证保留**：仅对项目 `jh-erp-v1518-20261130-b713a4` 执行 Compose `down --volumes --remove-orphans`；项目容器、卷、网络、runner/探测容器及本轮 app/test 镜像标签均无残留，专属 `/tmp/jh-erp-v1518-arm64-20261130-b713a4` 已删除。原有 12 个运行容器仍在，清理后根盘可用 `16,015,118,336` bytes，45569 无监听。本地 SSH keypair 与 测试机 `authorized_keys` 中对应指纹均保留（远端恰好 1 条）；没有全局 prune，未归属的共享 BuildKit 缓存保持不动。详细结果见 `JH-ERP-v1.51.5-repair/测试报告-v1.51.8.md`。

### v1.52.0 超级管理员三项新功能（2026-11-30）

* **注册邀请码**：新表 `registration_invites`（code 唯一、max_uses 可空、used_count、expires_at 可空、is_active）；`platform_settings.require_invite_code` 控制是否必须邀请码。旧字段 `registration_invite_code` 由 `ensurePlatformBootstrap` 一次性迁移为一条不限次数永久邀请码后清空。扣次数用单条带条件 UPDATE（`src/lib/registration-invite.ts`），注册失败退还。邀请码错误按 IP 单独计数（`invite-ip:<ip>`，10 次锁 15 分钟），不与登录锁定混用。接口 `/api/superadmin/invites`。
* **超管二次验证**：`src/lib/superadmin-reauth.ts`（密码 + 已开启时 2FA，失败写 `SUPERADMIN_REAUTH_FAILED` 审计并计入 `superadmin:<username>` 锁定）。用于删除账套（`DELETE /api/tenants` 需 body：id、confirmAccountCode、password、totpCode、keepFinalBackup）、恢复/删除账套备份。只带 `?id=` 的旧删除方式已不可用。
* **账套备份**：`src/lib/tenant-backup.ts`。备份在 RepeatableRead 事务里按表 `jsonb_agg` 分页（2000 行/页）导出数据库原值（加密字段保持密文），gzip + AES-256-GCM（`deriveSubKey('tenant-backup-v1')`）写入 `<TENANT_BACKUP_DIR>/<schema>/<id>.jhbak`，附件 link/copy 到 `<schema>/files/` 去重，`<id>.files.json` 记清单供删除后回收。排除表见 `TENANT_BACKUP_EXCLUDED_TABLES`（审计、登录锁定、平台级表）。恢复：先完整解密校验，再另存 PRE_RESTORE，然后单事务：普通表按外键逆序整表删除；被审计日志引用的 users/roles（`computeUpsertTables`）只删备份中没有的行并按主键 upsert，保证 audit_logs 外键不断；按外键正序 `jsonb_populate_recordset` 写回两边共有的列；最后 users.session_version +1 强制重新登录。恢复到其他账套时把 system_settings.orgAccount/orgEmail 改为目标账套。
* 只有 AUTO 参与轮换（`rotateAutoBackups`）；PRE_INIT（系统初始化前）、PRE_IMPORT（JSON 导入前）、PRE_RESTORE、PRE_DELETE、MANUAL 永不自动删。初始化/导入前备份失败则拒绝执行。
* 定时任务在 `instrumentation-node.ts` 启动（`startTenantBackupScheduler`，进程内单例 + 每 schema 串行锁；多实例部署需改成数据库锁）。失败后 30 分钟重试，错误写入 policy.lastError。
* Docker：compose 挂载 `./tenant-backups:/app/tenant-backups`，入口脚本 root 阶段 chown 后降权；忽略规则与打包脚本排除根目录 `/tenant-backups`。
* 测试：`tests/v1.52-superadmin.test.ts`（7 项）；`scripts/e2e/e2e-superadmin.mjs`（60 项，需服务端 `TENANT_BACKUP_CHECK_INTERVAL_MS=30000`，脚本会临时开启超管 2FA 并在结束时关闭）。顺带修正 `tests/csp-policy.test.ts` 把 base64 nonce 直接拼进正则导致的偶发失败。

### v1.52.0 依赖与底层升级（2026-11-30）

* Next.js 15.5.29 → 16.x（15 的安全维护期到 2027-01-31）：`src/middleware.ts` 改名 `src/proxy.ts`、导出函数改名 `proxy`（Next 16 规定）；`next lint` 已被移除，改为 `eslint src` + `eslint.config.mjs` 扁平配置（删除 `.eslintrc.json`）；eslint-plugin-react-hooks v7 新增的 React Compiler 规则（set-state-in-effect 等，存量约 100 处）先关闭，经典 hooks 规则照旧。构建改为 `next build --webpack`：Next 16 默认的 Turbopack 会因上传/备份目录的动态文件访问把整个项目（含 src、tests、文档）追踪进 standalone，产物从 71M 变 123M；改用 webpack 与之前产物一致。以后要换 Turbopack，需先处理 image-variants.ts / tenant-backup.ts 里的动态路径追踪。
* jose 5 → 6、bcryptjs 2 → 3（自带类型，删除 @types/bcryptjs；兼容旧 $2a/$2b 哈希）、lucide-react 0.469 → 1.x、sharp 0.35.5 → 0.35.6、autoprefixer 10.7.1、@types/node 22 → 24（与运行时 Node 24 对齐）。
* backup 容器基础镜像 alpine:3.20（已于 2026-04-01 停止支持）→ alpine:3.24（支持到 2028-06-01），postgresql16-client 照旧。
* 未升级（需要单独一版做迁移）：Prisma 6 → 7（改用 driver adapter + prisma.config.ts，多租户按 schema 建客户端的方式要重写）、Tailwind 3 → 4（配置与样式体系重写）、TypeScript 5 → 7、ESLint 9 → 10（eslint-config-next 尚需验证）、otplib 12 → 13（API 重写，涉及全部 2FA）。PostgreSQL 保持 16（支持到 2028-11-09；跨大版本需 dump/恢复或 pg_upgrade，不能直接改镜像标签）。

## v2.0.0 底层全面升级（2026-11-30）

在 v1.52.0 基础上把全部依赖升到最新稳定版。用户确认目前为测试阶段、旧数据可丢弃，因此**不提供 1.x → 2.0 的数据迁移**，部署 2.0 请使用全新的数据目录。

| 组件 | 版本 | 要点 |
| --- | --- | --- |
| Prisma | 6.19 → 7.10 | 生成器改为 `prisma-client`，客户端生成到 `src/generated/prisma`（不入库、不进发布包，构建与 `npm run test:unit` 前自动 `prisma generate`）；连接改用 `@prisma/adapter-pg` + `pg`，每个账套一个连接池（public 10、账套 5），并用 `options: -c search_path=...` 与适配器 `schema` 选项固定 Schema；CLI 连接地址在 `prisma.config.ts`；`db push` 不再支持 `--skip-generate`；Prisma.dmmf 已移除，加密绑定校验改用 `ENCRYPTED_MODEL_TABLES` 静态映射（单测对照 schema 校验）。浏览器端会用到的库只能从 `@/generated/prisma/enums` 引枚举，引 `client` 会把 node 模块打进前端导致构建失败（单测已防回退）。`instrumentation.ts` 改为 `await import()`（ESM 客户端下 `require` 会在运行时报 “a is not a function”）。运维脚本（sync-tenant-columns、reset-superadmin）改用 `pg` 直连；删除旧数据专用的 `pre-push-migrations.mjs`。 |
| PostgreSQL | 16 → 18（18.7） | 18 的官方镜像把 PGDATA 改为 `/var/lib/postgresql/18/docker`，卷必须挂 `/var/lib/postgresql`；compose 挂命名卷 `pg18_data`（v2.1.79 起；此前为 bind 挂载 `./data/pg18`，NAS 上常因宿主机目录权限无法改写而启动失败）。backup 容器改装 `postgresql18-client`（pg_dump 版本须 ≥ 服务器）。未选 19.0：2026-11-19 刚发布，Prisma 7.10 与周边尚未验证。 |
| Tailwind CSS | 3.4 → 4.3 | `@import "tailwindcss"` + `@config "../../tailwind.config.mjs"`（配置改为 .mjs）；PostCSS 插件改为 `@tailwindcss/postcss`，移除 autoprefixer；按官方升级规则批量改名 756 处（rounded→rounded-sm、shadow→shadow-sm、shadow-sm→shadow-xs、outline-none→outline-hidden 等）；globals.css 加 v3 兼容层（默认边框色 gray-200、占位符 gray-400、按钮手型）。截图比对 9 个页面与 v1.52 基本一致（最大像素差 29/255，来自 v4 的 oklch 调色）。 |
| TypeScript | 5.9 → 7.0.2 + 6.0.3 | TS 7（Go 原生编译器）不提供 JS API，Next.js 构建期类型检查和 typescript-eslint 仍需 JS 版，所以 `typescript` 装 6.0.3（最后一个 JS 版），TS 7 以 `typescript7` 别名安装，`npm run typecheck` 用 TS 7 做全量类型检查。两者均 0 错误。 |
| ESLint | 9 → 10 | eslint-config-next 16 内含的 eslint-plugin-react 声明的 peer 上限是 ESLint 9（npm 会有 peer 警告），实测 `npm run lint` 正常。 |
| otplib | 12 → 13 | API 重写：`generateSecret / generateURI / verifySync`；新密钥 20 字节；13 默认要求密钥 ≥16 字节，用 guardrails 放宽到 10 字节以兼容 12 生成的旧密钥。 |

## 8. v2.0.0 ARM64 全量验收补充（2026-11-30）

完整中文报告：`JH-ERP-v2.0.0-run/测试报告-v2.0.4.md`。以下记录只反映本轮证据，不代表未覆盖项已通过。

### 结果摘要

* 发布 ZIP 289 项 CRC 通过；原始包和测试机测试副本 SHA-256 均为 `03d039ca415e65724773cebcf1d73f78aa1e66a25be6a14262ab86bba6b357fb`；未修改发布源码。
* ARM64/aarch64、Ubuntu 26.04.1、Docker 29.10.1、PostgreSQL 18.7 真机全新部署与构建通过。npm ci、依赖安装脚本允许/拒绝夹具、lint、npm audit（0 个已知漏洞）、202 个 TS 单测、3 个 Node 单测、类型检查及 48/48 页面生产构建通过。
* ARM64 业务 E2E 110/110、模板 E2E 23/23、客户导入 E2E 3/3；浏览器核验商品创建/详情、未保存销售单跨工作区保留、关闭确认、保存后新建标签转详情。合成销售单 `XSD202611300281` 为 1 件、¥8、已结清。
* 安全与隔离检查：未登录/错误登录 401；CSP nonce 与安全响应头符合检查结果；两账套内访问 200、跨账套 404、跨站 POST 403。`style-src-attr 'unsafe-inline'` 保留，详见验收报告。
* 降速短测 120.6 秒 700/700 成功（销售 175、采购 175、商品读取 175、客户读取 175）；库存及单号一致性复核通过。首轮 620 请求有 23 个失败、未留失败状态，归因未知，不报为产品缺陷。
* 55 个合成租户串行创建 55/55 成功，共 57 schemas；不是 55 用户并发测试。全库加密备份恢复到隔离空库通过，错误密钥、MAC 篡改和非空目标均拒绝，附件哈希匹配。

### 容量观察、未完成专项与测试器纠正

* 55 租户串行容量测试期间 PostgreSQL 连接峰值 14；另一次超管专项 app 重建并同步 57 schemas 后，API 断言开始前观察到 67 条连接（PG 上限 100，超过预设 60 停止线）。停 app 后回落至 9。未验证连接拒绝或长期耗尽，按**容量风险观察**处理；不因单次值声称发生服务故障。严禁为重跑测试放宽既定停止线。
* 较早的一次超管 runner wrapper 放在容器 `/tmp`，不能解析镜像内 `/app/node_modules/pg`，以 `ERR_MODULE_NOT_FOUND` 退出；同次尝试还因 67 个 PostgreSQL 连接超过 60 条停止线而未到 API 断言。这与后续独立 fresh-only 专项不同。fresh-only 专项实际结果为原始 runner 58/62；剩余 4 项已诊断为测试器时区构造错误，并做了 focused 调度/轮换复测，详见文末专项补充；完整修正版 runner 未重跑，不宣称 62/62。
* 55 租户脚本首次 TOTP 种子不一致属测试器问题；修正为外部注入隔离 DB 中的合成 TOTP 后 55/55 成功。首轮负载失败未记录 HTTP 状态，不能可靠归因。
* 随附文档已确认残留：README 写 Next 15/PG16、`.env.example` 与 INSTALL 写 PG16、INSTALL 使用 v1.3 包名、README 旧库升级保留数据与 INSTALL 的 v2 全新数据目录说明矛盾。用户明确不要求旧版兼容，因此没有执行旧数据迁移测试，也不把迁移不兼容作为缺陷。

### 清理与未覆盖

* 精确本轮 Compose 项目容器、专属网络、测试目录、测试 app/backup 镜像已清理，项目资源计数 0；测试机恢复为 12 容器、7 网络、0 卷，历史 v1.51.9 网络保留。共享 PostgreSQL 基础镜像与归属不明的 BuildKit 缓存保留；没有全局 prune。两个本地隧道关闭，持久 SSH key 保留且权限 600。
* 清理后可用磁盘 `17,423,216,640` bytes。没有向生产/运行库恢复；测试数据所在隔离目录已删除。
* 未覆盖公网 HTTPS 反代、Windows 客户端、真实打印、长期 soak、55 用户并发及 1.x 数据目录迁移。超管专项实际结果与追加清理另见下节；详见上述报告及 `JH-ERP-v2.0.0-evidence/` 证据目录。

## v2.0.0 fresh-only 超管 2FA／账套备份专项续测（2026-11-30）

* **隔离和范围**：只在一次性合成数据库、Compose 项目及专属备份/上传目录 `jh-erp-v2sa-e2e-20261130-1916` 执行。使用新合成超管/TOTP 安全注入；未触碰生产/共享数据库与真实文件目录。发布源码未修改。
* **原始 E2E 与通过范围**：fresh-only 官方 runner 为 `58/62`。超管密码+TOTP 登录、2FA 状态、注册邀请码及并发用量、加密手动备份/附件、PRE_INIT、恢复二次验证、删除账套、跨账套恢复和审计等断言通过；4 项失败涉及三次自动备份与轮换保留断言。
* **测试器根因和 focused retest**：`TenantBackupPolicy.lastRunAt` 映射 PostgreSQL `timestamp without time zone`。原 runner 用 `now() - interval '2 hours'` 回拨，测试机 `Asia/Shanghai` 把本地墙钟写入列，而 Prisma/API 按 UTC 读取，测试 API 得到未来时间（`2026-11-30T17:36:14.464Z`，当时应用时间 `2026-11-30T11:38:20.041Z`），scheduler 因此认为策略尚未到期。修正测试器为 `last_run_at = (now() AT TIME ZONE 'UTC') - interval '2 hours'`；独立调度复现成功，随后 3/3 AUTO 成功，保留两份并删除最早一份，`lastError=NULL`。修正版完整 runner 未重跑，应报告为“原始 58/62 + focused scheduler/rotation retest”，不得记为 62/62。此项是测试器错误，不是已确认的产品缺陷。
* **最终隔离状态与阈值**：注册/邀请码开关 `false/false`；合成超管 2FA 仍启用；策略禁用；备份记录 AUTO 2、PRE_DELETE 1、PRE_INIT 1、PRE_RESTORE 2；`/api/health` HTTP 200。517 个监控样本最低可用磁盘 `16,763,822,080` bytes，PG 连接峰值 24；磁盘 2 GiB 与 PG 60 连接停止线均未触发。早先 57-schema 同步时观测的 67 条连接仍单独保留为容量风险，不能与本次 fresh DB 峰值混为一谈。
* **精确清理**：删除该专项 2 个容器、专属网络、app 镜像 `jh-erp-v2sa-e2e:20261130` 和 `/home/ubuntu/jh-erp-v2sa-e2e-20261130-1916` 测试目录；共享 `postgres:18-alpine` 保留。项目容器/网络/卷均无残留；测试机回到 12 个容器、7 个网络、0 个卷，可用磁盘 `18,855,931,904` bytes，测试端口 45575 无监听。持久 SSH key 保留且权限 600；未全局 prune。
* **证据**：详见专项说明 `JH-ERP-v2.0.0-evidence/e2e-superadmin-2fa/RUN-SUPERADMIN-E2E.md`；原始 runner 日志 `e2e-superadmin-v2-fresh-rerun.log`、诊断 `scheduler-timezone-diagnose-run.log`、UTC 轮换结果 `scheduler-rotation-utc.log`、最终隔离状态 `post-run-final-state-rerun.txt`、停止线记录 `monitor-thresholds-final-rerun.log`。主报告：`JH-ERP-v2.0.0-run/测试报告-v2.0.4.md`。


## v2.0.1 修复与复核（2026-11-30）

* 发布版本在 `package.json` / `package-lock.json` 从 2.0.0 按 patch 正常提升为 2.0.1。README、INSTALL、`.env.example`、Compose 已统一说明 PostgreSQL 18、正确 ZIP 名和全新空数据目录范围；没有旧版原地迁移承诺，也没有要求删除旧数据的安装步骤。
* `src/lib/pg-connection-budget.ts` 新增进程级 FIFO socket 许可闸门及 `BudgetedPgClient`：默认 `PG_CONNECTION_BUDGET=40`、允许 1–90；客户端在打开连接前取许可，在物理 socket 关闭后归还。`src/lib/prisma.ts` 将自建 `pg.Pool` 交给 PrismaPg 管理并固定每个 schema 的 `search_path`；public/租户池上限保持 10/5，连接超时 20 秒、空闲超时缩短为 5 秒，以使排队许可可从其他空闲租户池释放。多 app 实例预算相加必须为 PG 备份、管理和其他客户端留出余量。
* `tests/pg-connection-budget.test.ts` 覆盖连接数上限、FIFO 移交、取消等待及幂等释放。验证结果：TypeScript 单测 205/205、Node 单测 3/3，TypeScript 7 typecheck、ESLint、Next.js 16 生产构建通过（48/48 页面）。
* 真实驱动集成检查使用一次性 PostgreSQL 18 容器与四个合成 schema；设置连接预算为 2 时峰值恰为 2，四个池的固定 `search_path` 均正确，结束后物理连接归零。standalone 应用另在全新合成数据库以预算 2 启动，健康检查 200，不存在的合成用户登录 401。
* `scripts/e2e/e2e-superadmin.mjs` 与证据副本改用 UTC wall-clock 构造 `timestamp without time zone` 的过期值；`conservative-load.mjs` 失败汇总增加 worker、方法、路径、HTTP 状态、耗时、原因。本次没有重跑整套超管 E2E 或负载测试；勿将历史 58/62 改记为 62/62。
* CSP 的 `style-src-attr 'unsafe-inline'` 本次暂不移除：约 58 处 React 内联样式依赖它，尤其是打印模板/PDF；`script-src` 仍不含 unsafe-inline。此为待专项重构的兼容性观察，不是已确认漏洞。完整复核见 `测试报告-v2.0.4.md` 末尾的“v2.0.1 修复复核补充”。
* 本轮未使用 ARM64 测试环境；本地 PostgreSQL 18 容器为易清理的无持久卷测试实例，测试使用合成数据。整套生产/业务 E2E、负载和 ARM64 重跑仍不在本次声明的通过范围内。
* 修复版 ZIP `JH-ERP-v2.0.1.zip` 含 291 个源码/文档条目，打包器 UTF-8 文件名自检与 ZIP CRC 检查通过；不包含 `node_modules`、`.next`、`src/generated/prisma`、本地密钥或增量编译缓存。


## v2.0.3 ARM64 全新安装验收续测（2026-11-30）

* **版本与代码状态**：当前包版本为 `2.0.3`，按正常 patch 版本迭代。`src/lib/pg-connection-budget.ts` 实现 Node 进程级 FIFO 物理 socket 许可、public/租户池预算分配及可取消等待；`src/lib/prisma.ts` 将其接入按 schema 隔离的 pg.Pool，空闲回收 1 秒，连接超时 20 秒；预算默认为 40、允许 1–90。该预算只约束单个 Node 进程，多进程部署额度会相加，必须保留 PG 管理/备份连接。
* **本地验证**：`npm run test:unit && npm run typecheck && npm run lint && npm run build` 全部通过；TypeScript 单测 206/206、Node.js 单测 3/3、TS 7 类型检查与 ESLint 通过，Next.js 16 构建生成 48/48 页面并产生 standalone 产物。原始输出：`JH-ERP-v2.0.0-evidence/v203-local-validation.log`。
* **ARM64 fresh-only 超管 E2E**：专属 Compose 项目、全新 PostgreSQL 18 目录（UID:GID 70:70）、合成超管/TOTP 与合成业务数据；数据库无宿主机发布端口，app 仅绑定 loopback。完整 runner 62/62 通过、0 失败；容器内 health 200，匿名商品 API 401。宿主机转发观察到的 403 为 `HTTP_ACCESS_GUARD` 对 Docker 桥接源的拒绝，不应误报成容器内接口异常。
* **负载根因与复测**：新增失败状态日志后，15.36 秒/618 请求复现 21 个失败，均为 HTTP 429、无超时；`src/proxy.ts` 对每会话每分钟限额 600 次，故根因是压测超过会话限流，非 ARM64 慢请求或预算失效。700ms/操作节流复测 120.53 秒，835/835 成功。审计库存 100,000→99,995 与 416 条流水总变动一致；210 个销售单号和 205 个采购单号各自唯一，跨类型无重复。
* **连接预算 ARM64 观测**：负载服务设 `PG_CONNECTION_BUDGET=2`，应用物理连接峰值 2；监控查询自用一条连接，因此 PostgreSQL 总连接峰值 3。E2E 的 PG 峰值 6。负载/E2E 的 2 GiB 磁盘和 60 PG 连接停止线，以及 E2E 额外 2 GiB 内存停止线均未触发。监控、延迟及数据审计详情见验收报告末尾和 `JH-ERP-v2.0.0-evidence/` 下 `arm64-v203-*`、`e2e-superadmin-v203-*` 证据。
* **CSP 未关闭项**：`src/lib/csp-policy.ts` 保留 `style-src-attr 'unsafe-inline'`；当前 TSX 约 50 处 `style={{...}}`，打印编辑器动态毫米尺寸/缩放/列宽/行高与拖拽定位依赖 style 属性。现在移除会有破坏 UI、打印预览和导出的风险，故记录为“本版无法安全移除”，不是已修复漏洞。后续先迁移至 class/受控 CSS 变量或 nonce 样式表，并完成打印/导出回归，再收紧。`script-src` 仍保持 nonce 且不含 `'unsafe-inline'`。
* **剩余工程限制**：FIFO 许可等待没有独立可配置 deadline；池连接超时为 20 秒、等待支持取消，但长队列饥饿/超时交互未专项压测。后续建议增加等待者 deadline 与取消回归。未覆盖长期 soak、55 用户并发、公网 HTTPS 反代、Windows 客户端实机、真实打印机/NAS；未做 1.x 迁移（符合本次用户范围）。
* **精确清理与安全边界**：只删除本轮命名的 E2E Compose 资源、临时 v2.0.3 镜像和一次性目录；保留既有服务及合成负载项目，后者恢复到 v2.0.2 镜像且 health 200。SSH key 保留并复核仍可认证，未读取/改动；未运行全局 prune。最终测试机为 14 容器、8 网络、0 卷，剩余磁盘 `12,813,271,040` bytes。
* **发布交付已完成**：`scripts/package-release.py` 已生成 `JH-ERP-v2.0.3.zip`。`package.json`/`package-lock.json` 均为 2.0.3；ZIP 291 个条目、CRC 通过、关键中文文件存在，未发现 `.env`、本地数据目录、依赖/构建产物、Prisma 生成客户端、日志或增量缓存。最终 ZIP 的 SHA-256 与文件大小见独立核验记录 `JH-ERP-v2.0.0-evidence/v203-release-verification.txt`。最终验收报告：`JH-ERP-v2.0.0-run/测试报告-v2.0.4.md`。

## v2.0.4 CSP 内联样式收紧与 FIFO 许可 deadline（2026-11-30）

* **版本**：从 v2.0.3 正常递增至 v2.0.4；`package.json` 与 `package-lock.json` 均同步。v2.0.3 段落里的 CSP/等待期限未关闭项仅记录当时历史状态；本节及最新报告覆盖并关闭这两项。
* **CSP 样式**：主 CSP 与 PDF 独立策略均为 `style-src-attr 'none'`，不再允许 style 属性 inline。44 个 TSX/JSX 文件经 TypeScript AST 扫描，JSX style 属性为 0；源码没有 DOM `.style` 写入。静态 JSX 样式用 class；动态值经 `CspStyled` 属性/值白名单映射为请求级 nonce stylesheet 中的生成类。导出序列化 computed style 为独立 `.jh-pdf-N` 类，HTML 清洗剥离 style 标签/属性，允许的 CSS 再以 nonce 样式表注入。
* **打印编辑器**：`PrintTemplateEditor` 不再使用 Moveable 的 DOM 样式交互，改用 pointer events；支持单选/Shift 多选拖动、四角缩放、边界与最小尺寸夹限、表格列宽调整、打印预览，并补上 `pointercancel` 清理。组件合成测试通过，见 `JH-ERP-v2.0.0-evidence/v204-editor-pointer-smoke.log`。
* **打印/PDF/PNG 浏览器回归**：Chromium strict-CSP 合成页直接调用项目导出序列化、PDF 清洗和 `html-to-image`；nonce CSS 及打印 iframe 样式可用，未观察到 CSP violation。实际输出 1 页 90×50mm PDF（可提取文字）与 320×105 PNG。摘要和成品：`JH-ERP-v2.0.0-evidence/v204-export-browser-smoke.txt`、`v204-export-browser-smoke.pdf`、`v204-export-browser-smoke.png`。本地合成 DOM 不等于登录态 ERP、真实打印机、Windows Electron 或 NAS 打印链路 E2E。
* **PostgreSQL FIFO deadline/取消**：`PG_CONNECTION_WAIT_TIMEOUT_MS` 默认 15000ms，可设 100–19999ms；排队超时和 AbortSignal 取消分别返回 `PG_CONNECTION_BUDGET_TIMEOUT` 与 `PG_CONNECTION_BUDGET_CANCELLED`，均从队列移除，许可可由后继等待者取得，不泄漏。覆盖 FIFO、公平移交、超时、取消、参数范围和幂等释放。
* **验证**：TypeScript 单测 211/211、Node 单测 3/3；TypeScript 7 typecheck、ESLint、Next.js 16 生产构建通过，静态页 48/48 并生成 standalone 产物。`docker compose --env-file .env.example config --quiet` 仅解析配置并通过，服务未启动。日志 `JH-ERP-v2.0.0-evidence/v204-local-validation.log`。
* **ARM64 历史基线与范围**：v2.0.3 的 ARM64 合成数据超管 fresh-only 62/62、节流负载 835/835 继续保留为历史证据；本轮没有在 v2.0.4 ARM64 上重跑，不能表述为 v2.0.4 新验证。本轮没有访问远端测试环境、生产服务/数据或 SSH key；未做完整登录态业务 E2E、打印机硬件验证或长期 soak。
* **报告与发布交接**：v2.0.4 当时的验收报告 `JH-ERP-v2.0.0-run/测试报告-v2.0.4.md`；对应发布 ZIP `JH-ERP-v2.0.4.zip`。CRC、条目、排除项、SHA-256 和大小记录 `JH-ERP-v2.0.0-evidence/v204-release-verification.txt`。

## v2.0.6 ARM64 fresh-only 验收与 PDF 空白尾页修复（2026-12-01）

* **版本与 PDF 修复**：版本正常递增并同步 `package.json` / `package-lock.json` 至 2.0.6。v2.0.5 销售单和进货单真实 PDF 均复现为 2 页，第二页无非空文本；根因是导出快照根容器的 `inline-flex`、固定整页高度与 `gap` 共同影响 Chromium 分页。v2.0.6 在 `src/lib/print-layout.ts` 汇总分页 CSS，并供服务端 PDF、浏览器打印 iframe、全局打印和桌面 PDF/打印路径复用；ARM64 实测两类单据均输出 1 页且非空。
* **本地质量门**：TypeScript 单测 212/212、Node.js 单测 3/3；TypeScript 类型检查、ESLint、Next.js 生产构建通过，静态页面 48/48。日志 `JH-ERP-v2.0.0-evidence/v206-local-validation.log`。
* **ARM64 fresh-only**：Compose 项目 `jh-erp-v206-arm64-20261201-0055`，全新合成数据库 `jh_erp_v206_fresh`，app 镜像元数据 `linux/arm64` 且包内版本 2.0.6，PostgreSQL 18.7/aarch64；应用仅映射宿主机 `127.0.0.1:45732`，数据库无宿主机端口。健康检查 200，核心业务 E2E 110/110 通过。完整输出 `JH-ERP-v2.0.0-evidence/v206-arm64-fresh-20261201/run-v206-arm64-tests-console.log`。
* **真实 PostgreSQL 预算集成**：350ms 等待 deadline 在 351ms 以 `PG_CONNECTION_BUDGET_TIMEOUT` 结束；取消返回 `PG_CONNECTION_BUDGET_CANCELLED`；超时/取消后许可可复用。运行连接峰值 12（低于 60 停止线）；最低可用磁盘 6,904,590,336 bytes（高于 2 GiB 停止线）。
* **登录态 UI 与导出**：strict CSP 明确 `style-src-attr 'none'`，0 个 CSP violation、业务 DOM style 属性计数 0。六类打印模板加载/预览通过，拖动与缩放通过；销售/进货真实合成单据的打印 iframe 布局与打印调用通过。UI smoke 30/30；销售/进货 PDF 各 1 页且非空，PNG 签名有效。日志及导出物见 `JH-ERP-v2.0.0-evidence/v206-arm64-fresh-20261201/`。
* **精确清理**：v2.0.6 项目容器/网络/卷为 0/0/0，专属 app/backup 镜像及唯一远端测试目录均删除，远端 45732 与本地隧道均无监听。共享 `postgres:18-alpine`、其他服务及历史 v2.0.1 后续栈保留；未运行全局 prune。清理后总盘点 14 个容器、8 个网络、0 个卷，可用磁盘 8,144,793,600 bytes。SSH key 保留、权限 600、认证成功；未读取或输出密钥内容。
* **发布与报告**：最新报告 `JH-ERP-v2.0.0-run/测试报告-v2.0.6.md`；最终包 `JH-ERP-v2.0.6.zip`；CRC、版本、排除项和 SHA-256 核验记录 `JH-ERP-v2.0.0-evidence/v206-arm64-fresh-20261201/v206-release-verification.txt`。最终状态与覆盖边界见 `JH-ERP-v2.0.0-evidence/v206-arm64-fresh-20261201/v206-arm64-final-state.txt`。

## v2.0.7（2026-12-01）
* **登录/退出改为整页跳转**：`router.replace` 软跳转会让根布局拿到新的 CSP nonce，之后运行时 `<style nonce>` 被拒，打印预览/PDF/缩略图失去样式直到刷新。新增 `src/lib/full-page-navigation.ts`（`window.location.replace`），`app/login/page.tsx`、`ErpWorkspace`、`SuperAdminWorkspace` 不再引用 `next/navigation`。测试 `tests/v2.0.7-auth-navigation.test.ts` 禁止 `src` 中出现 `router.replace/push`。
* `tests/pg-connection-budget.test.ts` 加 ref 保活计时器，修复 Node 22 下 4 个用例 cancelled。
* `docker-compose.yml` 可选透传 `TENANT_BACKUP_CHECK_INTERVAL_MS`；`e2e-templates.mjs` 不再内置默认密码；INSTALL/README 版本号与 `chmod 777 uploads` 说明更正；Dockerfile 注释改为 Prisma 7。详见 `测试报告-v2.0.7.md`。


## v2.0.8 审查修复、通知/设备/采购退货（2026-12-01）

* **版本**：`package.json` 与 `package-lock.json` 为 `2.0.8`，在隔离工作副本 `JH-ERP-v2.0.8-work` 中修改；原 v2.0.7 ZIP 与旧版目录未写入。
* **数据与权限修复**：销售导入强制 `sales.import`；导入销售单号尾号做有界解析；商品编辑不覆盖打开表单后发生的库存变化；多规格父库存汇总规格数量；销售导入拒绝可能被数据库舍入为零的超精度数量；新账套/seed 默认禁止负库存；客户收款核销不接受退货单；销售改单重建客户/商品规格历史价；条码加密字段使用解密投影/内存匹配，不进入 SQL where。新增/修订的回归断言见 `tests/`。
* **通知中心**：超级管理员与账套管理员分别配置 Telegram Bot、Webhook、默认模板、通知事件与紧急度；添加登录、销售/采购改单、采购退货、盘点、用户/角色、设置/初始化等通知派发。无可信代理 GeoIP 时地点标注未定位。配置序列化不得泄露 Bot token、chat ID 与 webhook URL；备份告警接口使用签名与 nonce 防重放。通知消息的真实外部送达没有测试凭据，因此未验证。
* **设备并发**：默认每账套电脑 5 台、手机/平板 10 台；在每个租户 schema 使用 advisory transaction lock 串行化设备计数与新会话创建；上限后拒绝新设备登录；管理员可按设备类别查看并撤销。数据库级多 worker 竞争尚未集成验证。
* **供应商采购退货**：新增 UI/API 创建和作废；先 FIFO 冲减供应商欠款，超额退款到指定资金账户；创建使用语义请求摘要与幂等键，验证重复明细/数量精度；采购单稳定 ID 锁序；退款 `FundFlow` 由唯一 `purchaseReturnId` 关系定位和回滚。单测覆盖计算、规范化请求摘要、幂等键、锁序、退款关系；尚无真实 PostgreSQL 并发重试验证。
* **采购成本未完全关闭**：采购过账与历史成本 helper 保留四位小数，并新增精度断言；但采购作废/改单对后续库存流水的移动加权成本还没有可验证的安全逆算/重放方案。不得将审查报告中此项标为端到端已修复；真机 E2E 前需先确定安全行为并覆盖后续销售/盘点/退货组合。
* **Chromium 检查**：Chromium 151 headless DOM 烟测确认聚焦选择完整数字框值，替换值在失焦后保持并恢复 `number` 类型；滚轮输入时数值不变。测试为独立 DOM 烟测而非登录态 ERP 端到端浏览器验收。
* **最终本地质量门**：`npx prisma validate` 通过；TypeScript 单测 264/264，Node 单测 8/8；`npm run typecheck` 与 `npm run lint` 均退出 0；`npm run build` 成功并准备好 Next.js standalone 资源。最终命令输出摘要记录于 `/tmp/v208-unit.log`、`/tmp/v208-typecheck.log`、`/tmp/v208-lint.log`（这些临时日志不打包）。
* **x86 Ubuntu fresh-only 尚未验收**：可用设备目录未列出 x86 Ubuntu；Sandbox 只读 IP/路由检查未见本机 `.5` / `.6` 地址，但远端 `.6` 是否冲突无法验证。未找到可用的 EasyTier network name/secret（保存秘密搜索无匹配）；因此未启动 overlay、未 SSH、未部署，未接触目标服务或业务数据。需取得 EasyTier network name/secret 后，先确认远端连通和目标 `.6`，再只读盘点主机资源/磁盘/容器/网络，并在隔离 Compose 项目和全新 PostgreSQL 18 数据卷上做合成数据全新安装验收。继续使用已保留 SSH 测试密钥；不做旧版迁移，不运行全局 Docker prune。
* **交付**：更新报告为 `测试报告-v2.0.8.md`；发布 ZIP 为工作区外 `JH-ERP-v2.0.8.zip`。ZIP 条目/CRC/SHA-256 与文件大小见 `JH-ERP-v2.0.8-release-verification.txt`。报告明确区分本地通过项与尚未验证项，不将低危 14 项笼统宣称全部关闭。

## v2.0.9 修复与验收记录（2026-12-01；以下为测试前快照，最终结果见文末更新）

* **版本规划**：下一版按 patch 递增为 `2.0.9`。独立副本 `JH-ERP-v2.0.9-work`；v2.0.8 源码树与 ZIP 保持未修改。
* **已实施、尚未验证**：设备会话 advisory lock 查询改为返回布尔值，避免 Prisma 7 adapter 反序列化 PostgreSQL `void`；Webhook 固定 DNS lookup 兼容 Node 24 `all: true` 数组回调并设置 `autoSelectFamily: false`；`/api/settings` GET/PATCH 响应改为显式安全字段投影；通知新增 `login_failed` 和平台级 `disk_low` 事件。
* **依赖安全**：锁文件原有 `cross-spawn 7.0.6` 命中 GHSA-ghv9-86vm-4v8m / CVE-2026-137199（Windows batch 文件命令注入，critical）；`package.json` 已增加 override 到官方修复版 `7.1.0`，`package-lock.json` 已更新，复审生产依赖 audit 待执行。官方公告：<https://github.com/advisories/GHSA-ghv9-86vm-4v8m>。
* **Webhook 保存校验**：平台与账套通知 PATCH 在新增/更改地址或启用渠道时做 DNS 查询，拒绝空解析或任一解析到非公网地址；发送时仍保留 DNS 检查与目标 IP 固定，防止仅靠保存阶段校验。新增可注入 resolver 的单元测试，待执行。
* **其他审查项**：Compose 将 PostgreSQL 会话时区固定为 UTC，邀请过期 SQL 显式按 UTC wall time 比较；子账号创建/重置与平台超管改密统一要求 8–64 位且含字母和数字；带会话 Cookie 的写 API 缺少 Origin 时拒绝，备份 HMAC 接口无 Cookie 时仍能工作；模板 E2E 日期文案断言改为匹配当前服务端响应。
* **报告表述更正**：登录失败和邀请码猜测计数读写 `public.login_attempts` 数据库表，不是 Node 进程内存；邀请码失败计数代码仍采用读后写，上线前需关注并发尝试的原子性，不能称为跨 worker 并发已压测通过。
* **登录失败告警**：各平台/账套失败分支仅在 `recordLoginFailure()` 返回 `lockedNow`（现有 5 次/15 分钟锁定阈值）时 best-effort 派发 `login_failed`，不带密码/密钥且不等待通知结果；需测试锁定边界及派发失败不改变认证响应。
* **低磁盘告警**：备份脚本按 `BACKUP_DISK_LOW_USED_PERCENT` 检查备份目录文件系统，默认已用 85% 触发；复用 HMAC、短时戳和数据库 nonce 的 `/api/internal/backup-alert`，严格校验 disk_low 指标。告警未送达只记录警告并继续备份；需做脚本和签名路由回归验证。
* **新增测试**：`tests/v2.0.9-settings-response.test.ts`、`tests/v2.0.9-notifications-security.test.ts`；补充 `backup-script.test.mjs` 与 `backup-alert-signature.test.ts`。截至本记录尚未运行本轮测试。
* **采购成本边界**：后续库存流水存在时的采购作废/改单移动加权成本逆算仍无安全实现和 E2E 证据，继续列为未解决，不得报告关闭。
* **ARM 只读盘点**：SSH 可达，aarch64；可用内存约 14 GiB、根分区可用约 12 GiB、已建立连接 12；只读 `sudo docker` 显示无容器、Compose 项目或卷，现有镜像与约 17 GiB Docker 构建缓存保留。宿主机另有 `127.0.0.1:5432` 监听；后续唯一可接受的测试栈须使用隔离 Compose 项目/新数据目录且数据库不映射宿主端口。当前未部署、未改动 ARM。
* **x86 状态**：v2.0.8 构建此前在依赖安装阶段 SSH 超时退出；近期只读探测仍不可达。尝试前必须先只读核查本地 EasyTier 进程/网络；目标仍不可达则停止，不重启目标机或重复构建。


## v2.0.9 当前验收状态（2026-12-01；ARM 部署前）

* **本地质量门已通过**：Prisma schema 校验通过；TypeScript 单测 277/277、Node.js 单测 9/9；类型检查、ESLint、Next.js standalone 生产构建、以虚拟值执行的 Docker Compose 配置校验均退出 0；基于当前 lockfile 的生产依赖 `npm audit --omit=dev` 为 0 项漏洞。生产构建与测试运行时为 Node.js 24.22.1 / npm 11.19.1。`cross-spawn` 锁定 7.1.0；官方 GHSA-ghv9-86vm-4v8m 已在 v2.0.8 报告中记录，见 <https://github.com/advisories/GHSA-ghv9-86vm-4v8m>。
* **v2.0.9 修复回归**：advisory lock 查询返回布尔值；Node 24 Webhook DNS lookup 使用 `all:true` 数组形式且禁用 autoSelectFamily；设置 API 使用明确 allowlist；新增登录锁定与平台低磁盘告警；通知 Webhook 保存阶段拒绝无解析/私网 DNS；Cookie 会话写请求校验 Origin；PostgreSQL 会话时区固定 UTC、邀请码过期按 UTC 比较；账号密码强制字母与数字；模板 E2E 日期断言同步更新。单测验证仅代表代码与脚本自动化结果，仍需结合 ARM 真机行为判断。
* **ARM 只读盘点**：使用持久 SSH 测试 key 直连成功，目标为 aarch64。可用内存约 14.5 GiB，根盘约 40 GiB 可用；当前 12 条 established TCP 连接，低于 60 条停止线。主机已有 12 个运行容器，包括 OpenResty、MySQL 等服务，以及既有 `jh-erp-v1519-20261130-1426_default` 网络；不改动其容器、镜像、网络、构建缓存或数据。Compose 测试须使用全新项目和目录、独立内部网络并且数据库 5432 只 `expose`、不发布到宿主机。预定目录 `/home/ubuntu/jh-erp-v2.0.9-acceptance-20261201` 尚不存在；部署前仍须再次复核资源和端口。
* **ARM 真机状态**：截至此处只做只读盘点，尚未上传 ZIP、构建或启动任何测试容器；后续真机结果由文末最终更新记载。用户最新指示为先在 ARM 验收，x86 暂缓。
* **未关闭/未验证边界**：采购作废/改单在后续库存流水后的移动加权成本安全逆算仍未实现；邀请码猜测失败计数虽然保存在 `public.login_attempts`，其读后写更新的并发原子性未验证；不得宣称审查报告中低危 14 项全部关闭。真实 Telegram/Webhook 送达、远端备份故障通知及真实高并发设备竞争仍待相应集成验证。


## v2.0.9 ARM64 fresh-install 合成数据验收最终记录（2026-12-01）

* **部署基线**：ARM64 `aarch64` 主机；使用独立 Compose 项目 `jh-erp-v2-0-9-arm-acceptance`、测试目录 `/home/ubuntu/jh-erp-v2.0.9-acceptance-20261201` 与全新 PostgreSQL 18 数据目录。测试源码归档 `JH-ERP-v2.0.9-arm-test-source.zip`，SHA-256 `7b1882aa6620d5d87c4a4bf41f7172c3cd1f9ed3453bf731940f89c192d0c8e7`；319 个归档条目与 v2.0.9 工作树对应文件核对一致。安装时 PostgreSQL healthy、应用 `/api/health` 为 200；应用仅映射 `127.0.0.1:38109 -> 3000`，数据库 5432 仅 Compose 内部可达，不发布宿主机。全程仅合成数据，不做旧版迁移。
* **ARM E2E 通过**：主业务 110/110（`JH-ERP-v2.0.9-arm-evidence/e2e-full.log`）；通知/设备 32/32（`e2e-notifications-devices.log`）；客户导入 3/3（`e2e-import.log`）；模板导入与销售流程 23/23（`e2e-templates.log`）；平台超管/邀请码/备份恢复等 62/62（`e2e-superadmin.log`）；账套及平台超管登录锁定 8/8（`e2e-login-lockout.log`）。六套合计 238/238。通知/设备套件覆盖平台/账套权限隔离、配置脱敏、PC/移动默认上限 5/10、超额拒绝、管理员查看/踢设备及单 app 实例上限为 1 时一次成功/一次拒绝。
* **登录锁定测试器误报**：首轮为 6/8，两个失败断言将 PostgreSQL 无时区 UTC 时间按上海时区解释；API 的 5 次失败锁定与第 6 次 429 已符合预期。直接按 PostgreSQL UTC 比较确认 `login_attempts` 已锁，修正断言后重跑为 8/8。该问题属于测试器时区解析，不是产品代码缺陷。
* **备份告警分支（非外发通过）**：受控触发低磁盘告警与远端同步配置失败；没有填满系统盘。日志显示本地加密备份成功生成，但远端同步失败后整项以退出码 1 结束，未误报成功；增加 2 条有效签名 nonce。Telegram/Webhook 未配置启用，低磁盘及平台告警均未送达；证据 `JH-ERP-v2.0.9-arm-evidence/e2e-backup-alert.log`。不宣称真实 Telegram/Webhook 送达通过。
* **资源观察**：停止线为 MemAvailable < 2 GiB 或 established TCP >= 60。整个 E2E 过程中最低 MemAvailable `14,158,768 KB`、established 峰值 `20`，均未触线。
* **精确清理**：删除本轮 3 个 Compose 容器、唯一测试网络、经容器引用核对后确认仅供本轮使用的 app 镜像 `sha256:e77c16c23e799e5040d369a58c2fab300022a15f2671428f1141223bbaa1d9de`、backup 镜像 `sha256:3bbf7c8c3fa413b16f7af86183abc9541953cff6dd4fb8d894bfac1bc6e25c38` 与独立目录。未运行全局 prune；共享 `postgres:18-alpine`、构建缓存、其他服务和既有数据未清理；持久 SSH key 保留。清理前后 12 个既有容器的 ID/名称/镜像/端口映射一致且全部仍运行；7 个既有网络 ID/名称/驱动一致；Docker 卷均为 0。38109 已解绑。清理对比 `JH-ERP-v2.0.9-arm-evidence/cleanup-comparison.md`，完整快照见同目录 `pre-cleanup-state.txt`、`pre-cleanup-invariants.txt`、`post-cleanup-final-state.txt`。
* **本轮最终报告**：`JH-ERP-v2.0.9-work/测试报告-v2.0.9.md`。已覆盖路径没有发现需新增产品代码修复的缺陷；本轮最终只更新报告与 handoff，没有修改产品代码。
* **明确未验证/未解决**：真实 Telegram/Webhook 外发；设备上限在多 app worker/进程下的竞争；邀请码失败计数读后写更新的并发原子性；采购退货 FIFO 抵供应商欠款与超额退款到指定账户的真实 PostgreSQL API 完整事务。本地 `tests/purchase-return-accounting.test.ts` 仅覆盖计算与源码契约，不能替代此 E2E；当前验收没有运行该 API 流程。采购作废/改单在后续库存流水存在时的移动加权成本安全逆算仍未解决。未做 x86 验收、旧版迁移；不声明低危 14 项全部关闭。
* **发布包报告取舍**：当前 ZIP 保留 v2.0.8 验收报告、v2.0.9 最终报告及本 handoff；更早独立测试报告仅从本次发布 ZIP 排除，不删除工作树中的文件。保留的历史维护说明继续见本 handoff 历史章节。最终发布 ZIP `JH-ERP-v2.0.9.zip`；文件数、CRC 与 SHA-256 记录在 `JH-ERP-v2.0.9-release-verification.txt`。

## v2.0.10 企业微信 Webhook 与测试渠道修复（2026-12-01）
* **版本**：在 v2.0.9 基础上正常递增为 `2.0.10`；`package.json`、`package-lock.json`、README、INSTALL 与本 handoff 主标题同步更新。
* **根因与修复**：`src/lib/notifications.ts` 原先对所有 Webhook 发送通用 JH-ERP JSON，企业微信机器人端点要求 `msgtype=text` 与 `text.content`。现在对 `qyapi.weixin.qq.com/cgi-bin/webhook/send` 使用企业微信文本 payload，其他 Webhook 继续使用既有通用格式；对于企业微信 HTTP 200，再校验 JSON `errcode === 0`，非零/无效回执按失败处理。
* **测试按钮串发**：两个通知中心前端原本已提交 `channel`；平台和账套两个 POST API 忽略请求体并发送全部已启用渠道。现要求请求显式提供 `telegram` 或 `webhook`，非法/缺省值返回 HTTP 400，所选渠道单独投递；未启用或配置不全也直接报错，不回退其他渠道。普通事件通知仍可向所有启用渠道发送。
* **回归覆盖**：新增 `tests/v2.0.10-notifications-webhook.test.ts`，覆盖企业微信 payload、通用 Webhook 兼容、企业微信业务回执检查、严格渠道解析/过滤及平台/账套 API 参数传递。本地 TypeScript 单测 283/283、Node 单测 9/9、`npm run typecheck`、`npm run lint`、`npm run build` 均通过。Next build 对 27 个位于工作树外的依赖追踪文件给出提示；根因为当前 `node_modules` 是指向 v2.0.8 工作树的符号链接，构建仍成功并生成 55/55 静态页面与 standalone 资源。
* **未验证边界**：用户消息中企业微信 key 已脱敏，本轮没有真实企业微信/Telegram 外网送达测试，也未将 v2.0.10 部署到 ARM/x86 服务器。不要把 payload/回执单测描述为实际送达证明。
* **阶段包说明**：此前仅含通知修复的 345 条目 ZIP 已被本节认证修复后的最终发布包替代；不得使用旧阶段包作为交付件。


## v2.0.10 认证退出安全修复与最终验收记录（2026-12-01）
* **新增问题与根因**：用户报告超管点击退出后移除 `/login` 或访问根路径，会在无需密码的情况下重新进入超管台。超管 JWT 有效期内原先没有数据库会话行可撤销，旧退出逻辑清 Cookie 后旧 JWT 仍可重放；同时客户端没有检查退出请求结果，工作台挂载及 BFCache 恢复也没有重新向 `/api/auth/me` 校验。
* **逐设备修复**：新增 `PlatformAdminSession` 数据模型。超管每次登录创建随机 session ID 对应的服务端会话记录，认证时检查撤销状态和过期时间；退出仅撤销当前超管会话，不使所有设备会话失效。兼容无 session ID 的旧版超管 JWT：仅按令牌摘要撤销当前旧令牌（注：自 v2.2.74 起已收紧为 fail-closed，无 `sessionId` 的旧版超管 JWT 升级后直接返回 401 失效、需重新登录，退出接口仍可正常清理 Cookie）。账套退出撤销当前 `DeviceSession`。退出 API 清理 Cookie；会话撤销失败返回错误，审计写入失败不阻断退出。审计按当前用户 `tenantSchema` 明确选择 Prisma client，避免异步请求上下文落到 `public`；平台超管 ID 不属于账套 `users`，故超管审计保留用户名/动作/摘要但 `userId` 置空；账套审计仍关联本 Schema 的用户 ID。两个工作台只在退出成功后跳转，挂载和 `pageshow.persisted`（BFCache 恢复）时重新请求 `/api/auth/me`；受保护文档、身份复核和代理直接返回的认证错误均 `no-store`，SSR 根路径重新认证失败时跳转 `/login`。
* **通知修复保留**：本版同时保留此前企业微信机器人 `msgtype=text` payload 与 `errcode === 0` 回执校验；平台/账套通知测试 API 强制显式渠道并只向所选渠道发送，不回退其他渠道。通用 Webhook payload 与普通事件向多个启用渠道广播行为保持兼容。
* **最终验证**：`tests/v2.0.10-auth-logout-security.test.ts` 定向回归 10/10；最终全量 TypeScript 单测 287/287、Node 单测 9/9；`npm run typecheck`、`npm run lint`、`npm run build` 均通过。最终 standalone 构建生成 55/55 静态页。此前 React renderer 的 TSX `require` 互操作在测试 worker 中偶发缺少 `act()`；改用 `createRequire` 并将 TypeScript 测试文件串行化后，本轮 `npm run test:unit` 全套稳定通过。构建有 27 个 trace 路径在工作树外提示，系 `node_modules` 指向 v2.0.8 工作树的符号链接，构建成功。
* **合成 HTTP E2E**：最终构建 + 临时 PostgreSQL + 合成账号/账套 **23/23**。新式超管会话 A 退出后重放旧 Cookie 请求 `/` 得到 `307 /login`；独立会话 B 仍为 `200`。旧版无 `sessionId` 超管 JWT 升级后仍可登录，退出重放得到 `307 /login`。账套用户退出后重放旧 Cookie 请求 `/` 得到 `307 /login`，`/api/auth/me` 为 `401` 且 `no-store`；退出前的工作台响应均明确 `no-store`，退出响应均清除 Cookie。E2E 直接核验超管退出审计写入 public 且不违反用户外键，账套退出审计写入自身 Schema。
* **未验证边界**：企业微信 key 已脱敏，未做企业微信/Telegram 实际网络送达；BFCache 仅做代码/契约校验，没有真实浏览器前进/后退恢复测试；未部署用户远端服务，也未做 ARM64/x86 实机验收。临时 HTTP 测试仅使用合成数据。
* **最终报告/发布**：验收报告 `测试报告-v2.0.10.md`；最终源码包 `JH-ERP-v2.0.10.zip`，348 条目，CRC、版本、关键文件与排除项均通过；文件大小和 SHA-256 见独立校验记录 `JH-ERP-v2.0.10-release-verification.txt`。


## v2.0.10 发布配置补充：PostgreSQL 镜像固定（2026-12-01）

* **用户授权的生产镜像**：`docker-compose.yml` 固定为官方精确标签 `postgres:18.7-alpine3.24`；`INSTALL.md` 的独立启动命令同步此标签，升级配置回归测试也检查该精确值。官方 Docker Hub 支持标签页面及 Docker Official Images 索引均列出 `18.7-alpine3.24`，索引包含 amd64 与 arm64v8：<https://hub.docker.com/_/postgres>、<https://github.com/docker-library/official-images/blob/master/library/postgres>。
* **静态校验**：使用仅供解析的占位环境变量执行 `docker compose config --quiet`，通过；`npx tsx --test tests/v2.0-upgrades.test.ts` 为 5/5 通过。未启动容器、未拉取镜像、未部署或改动远端。
* **发布 ZIP 更新**：重打包后条目数、CRC、排除项、文件大小和 SHA-256 记入独立校验文件 `JH-ERP-v2.0.10-release-verification.txt`；包为 `JH-ERP-v2.0.10.zip`。


## v2.0.10 采购库存历史修复与最终合成验收补记（2026-12-01）

* **采购快照与安全回滚**：`prisma/schema.prisma` 为 `PurchaseOrderItem` 增加 `inventoryQtyBefore`、`stockCostBefore`、`purchasePriceBefore`；`src/app/api/purchases/route.ts` 在新采购入库前保存快照；`src/app/api/purchases/[id]/route.ts` 在改单/作废时检查库存流水链尾、当前数量和快照的数量/成本连续性，只有能证明回滚安全时才恢复原库存、成本、采购价。存在后续库存流水、库存与流水不符、快照不完整/顺序异常或旧数据缺少可证明的成本基线时 fail closed，提示通过当前期间的采购退货/库存调整处理。商品 Excel 库存覆盖前增加商品行锁，见 `src/app/api/products/import/route.ts`。
* **真实业务 E2E**：新增 `scripts/e2e/e2e-purchase-inventory-history.mjs`。以合成管理员经 HTTP API 建供应商、期初商品、采购单；在临时 PostgreSQL 验证快照和移动加权成本、成功改单、后续同商品采购造成的旧单改单/作废拒绝且状态不变、链尾单作废恢复库存/成本/采购价及供应商应付。最终生产构建运行 **16/16**。认证退出脚本 `scripts/e2e/e2e-auth-logout.mjs` 在同一最终构建和临时 PostgreSQL 上复跑 **23/23**。
* **最终质量门**：TypeScript 单测 **295/295**、Node.js 单测 **9/9**；Prisma format/validate/generate、`pnpm typecheck`、`pnpm lint`、`pnpm build` 通过。Next.js 生产构建生成 55/55 静态页并完成 standalone 准备。27 个依赖 trace 位于工作树外的警告来自 `node_modules` 符号链接到相邻 v2.0.8 工作树；最终构建及两个 HTTP E2E 均通过。PostgreSQL 镜像配置回归 5/5，Compose 静态解析通过。
* **测试环境与边界**：实际拉取官方 `postgres:18.7-alpine3.24`（digest `sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71`），仅在 Sandbox 以临时容器和合成数据库完成验收；数据库映射到本机临时端口，测试后停止容器并移除本次镜像。未连接或更改用户远端服务，未向企业微信/Telegram 发送真实通知；BFCache 未做真实浏览器前进/后退测试，未做 ARM64/x86 验收或数据库升级迁移。
* **报告与发布包**：最终报告为 `测试报告-v2.0.10.md`。先前的 348 条目 ZIP 是采购验收前阶段包，已由包含本次采购 E2E 与最新 handoff/报告的当前工作树发布包替代；最终条目、CRC、排除项、大小和 SHA-256 以 `JH-ERP-v2.0.10-release-verification.txt` 为准。


## v2.0.10 旧缺口证据复核补记（2026-12-01）

* **设备上限多 worker 竞争仍未验证**：`src/lib/device-sessions.ts` 通过 PostgreSQL advisory transaction lock 串行化创建；历史 ARM 证据 `JH-ERP-v2.0.9-arm-evidence/e2e-notifications-devices.log` 的 32/32 含上限为 1 时两次并发 PC 登录一成功、一拒绝，但该记录验证的是单个 app 实例内的并发请求，不是多个 app worker/进程。v2.0.10 本轮 16/16 采购库存 E2E、23/23 退出安全 E2E 均未启动多 app 实例，跨 worker 竞争不据此宣称通过。
* **邀请码失败计数原子性尚无并发集成证据**：当前 `src/lib/login-attempts.ts` 在同一 PostgreSQL 事务中先确保行存在，再 `SELECT ... FOR UPDATE` 并更新失败状态；`tests/login-attempt-lockout.test.ts` 测状态机和 SQL/调用源码契约。历史 `JH-ERP-v2.0.9-arm-evidence/e2e-login-lockout.log` 的 8/8 是账套与平台密码失败锁定流程，不包含邀请码注册接口，也不是并发请求。因此实现采用数据库行锁，但错误邀请码竞争时的 PostgreSQL HTTP 行为仍未实测。
* **采购退货完整 API 事务仍未验证**：`src/app/api/purchases/returns/route.ts` 有按 FIFO 冲减应付、超额部分进入所选资金账户的实现；`tests/purchase-return-accounting.test.ts` 是纯计算与源码契约断言，并未调用 Prisma/API。`scripts/e2e/e2e-purchase-inventory-history.mjs` 的 16/16 验证采购入库历史、改单和作废，不覆盖采购退货；历史 ARM E2E 日志没有该退货事务证据。必须保持报告为未验收，不将采购库存 E2E 误作退货流程通过。
* **交付同步与校验完成**：上述边界已补入 `测试报告-v2.0.10.md` 和本 handoff；随后从当前源码工作树重建 `JH-ERP-v2.0.10.zip`。最终为 354 个唯一条目，CRC 和工作树逐文件一致性均 354/354，通过版本、必要文件与运行时/密钥/生成物排除检查；实际大小和 SHA-256 以 `JH-ERP-v2.0.10-release-verification.txt` 为准。


## v2.0.10 最终三项验收缺口闭环与发布复核（2026-12-01）

* **状态覆盖说明**：本节与 `测试报告-v2.0.10.md` 是截至本轮的当前最终结论，覆盖上文 v2.0.10“设备多 worker、邀请码并发、采购退货未验证”的历史阶段记录；旧条目保留仅为说明当时证据边界，不代表当前状态。
* **测试环境**：在 Sandbox 以固定 PostgreSQL `18.7-alpine3.24` 建立一次性本地数据库，运行生产构建的两个独立 Next.js app 进程（3011/3012）共用该数据库。管理员、供应商、商品、采购单、邀请码与资金交易全部为合成数据；未连接/改动用户远端或发送真实通知。结束时停止两个 app 进程，删除临时数据库容器，并在确认没有其他容器引用后删除本轮 PostgreSQL 镜像标签。
* **设备多进程竞争**：`scripts/e2e/e2e-multiworker-device-invite.mjs` 结果 **9/9**。PC 设备上限设为 1，两个进程同时登录恰好一条 200、一条 409；数据库仅一个有效会话，获胜 Cookie 可跨另一进程验证为 200。
* **邀请码计数缺陷与修复**：首轮 E2E 复现 Prisma 在计数行不存在时并发 `upsert` 的唯一键 `P2002`，导致请求 500。`src/lib/login-attempts.ts` 现于同一事务先调用 `pg_advisory_xact_lock(hashtextextended(key, 0))` 串行化建行，再执行 upsert 与 `SELECT ... FOR UPDATE`，并保留状态更新逻辑；查询以布尔投影返回，兼容 Prisma pg adapter。`tests/login-attempt-lockout.test.ts` 新增锁与 upsert 顺序断言。全新 app 进程最终并发 24 个未知邀请码请求均到达 API 并返回 403；`public.login_attempts` 的 `fail_count=10` 且 PostgreSQL UTC 比较确认 `locked_until` 在未来；锁定后 API 返回 429 且计数不再变化。结果 **9/9**。验收脚本区分邀请码锁定 429 和 proxy 每进程每分钟 20 次的代理限流 429；以数据库 UTC 比较无时区列，避免 Node pg 客户端本地时区造成误报。
* **采购退货 FIFO 与指定账户退款**：`scripts/e2e/e2e-purchase-return-accounting.mjs` 真实 HTTP + PostgreSQL 结果 **18/18**。用 $20、$10 两笔未付单与 $100 全额付款来源单，API 退货 $100；数据库分配 $20+$10 至 FIFO 欠款，超额 $70 进入选定资金账户、仅生成一条 `SUPPLIER_REFUND` 入账流水；供应商应付归零，库存减少 5 并有退货流水，详情分摊正确，幂等重试不重复入账。
* **最终质量门**：TypeScript 单测 **295/295**、Node.js 单测 **9/9**；`pnpm typecheck`、`pnpm lint`、最终 `pnpm build` 退出码为 0；Next.js 55/55 静态页及 standalone 资源准备完成。既有采购库存历史 E2E **16/16**、认证退出安全 E2E **23/23**；PostgreSQL 镜像配置测试 **5/5**，Compose 配置静态解析通过。构建提示的 27 个外部依赖 trace 路径来自 `node_modules` 指向相邻 v2.0.8 工作树的符号链接，不影响构建或上述 E2E。
* **当前未验证边界**：企业微信/Telegram 真实外发；真实浏览器 BFCache 前进/后退；用户远端部署；本轮 ARM64/x86 实机；既有生产数据库升级迁移。三项并发/退货缺口已由本轮真实流程覆盖，不再标记未验证；除此之外不扩大验收声明。
* **发布同步**：最终源码 ZIP 已从本工作树重建，含两支新 E2E 脚本、修复代码、回归断言和本次报告/交接记录。最终条目数、CRC、逐文件一致性、关键文件/排除项、大小和 SHA-256 见 `JH-ERP-v2.0.10-release-verification.txt`；不得继续使用此前 354 条目旧包作为最终包。


## v2.1.0 版本号同步与 ARM 安全门记录（2026-12-01）

* **版本确定**：按用户最新指示，将 `package.json` / `package-lock.json` 从 `2.0.10` 调整为 `2.1.0`；README、INSTALL、handoff 当前标题和新验收报告同步。产品业务源代码未改动，v2.0.10 历史章节保留为阶段记录。
* **既有测试的证据范围**：本 handoff 的“v2.0.10 最终三项验收缺口闭环”与 `测试报告-v2.1.0.md` 中的 9/9、9/9、18/18 以及质量门结果，均来自 v2.0.10 阶段的 Sandbox 生产构建 + 一次性 PostgreSQL 验收。由于 v2.1.0 只是版本元数据/文档同步，本轮未重新构建或重跑；不得把这些结果描述为 v2.1.0 ARM 实机通过。
* **ARM 安全门**：只读检查未发现可选择的 ARM 执行环境，现有资料也未能明确识别目标 SSH 主机地址/别名。为避免碰错主机或现有服务，没有尝试 SSH、上传 ZIP、运行 Docker/Compose 命令或修改任何远端状态。按用户要求停止 ARM 操作。
* **当前待验收对象**：发布目标版本是 `JH-ERP-v2.1.0.zip`；本轮 ARM 实机验收仍为未验证。若后续恢复执行，必须使用独立 Compose 项目和数据目录、只在项目内部网络开放数据库且不发布宿主机 5432 端口，并全程使用合成数据。发布 ZIP 的条目核对和 SHA-256 见 `JH-ERP-v2.1.0-release-verification.txt`。


## v2.1.0 ARM64 实机验收与最终发布记录（2026-12-01；覆盖上文部署前状态）

* **发布对象与部署**：测试前 `JH-ERP-v2.1.0.zip` SHA-256 为 `1e0ec6cd9a371b9b97efc697a50ea5ade463ed3dbb0ade4535274ecd92f51de4`。在 ARM 测试环境 使用独立 Compose 项目 `jh-erp-v210-arm-20261201`、隔离内部网络、全新合成 PostgreSQL 目录部署；PostgreSQL 固定为 `18.7-alpine3.24`，账套 schema 为 `jh_t_jiaheng_16ae01`。应用镜像为 ARM64，ID `sha256:e3916b046013f4bd9e5db6acd8f343f66ed5a71f9446b0ba9a267b503164a526`；app1/app2/DB 健康，项目网络内健康接口 HTTP 200。数据库无宿主机端口映射，宿主机 5432 未监听。
* **ARM E2E**：主业务 110/110、超管/账套退出 23/23、客户导入 3/3、模板导入/销售 23/23、采购库存历史 16/16、采购退货 FIFO/资金账户 18/18、超管备份/恢复 62/62、双 app 设备限制/邀请码并发 9/9。日志及校验清单位于 `JH-ERP-v2.0.9-work/arm-v2.1.0-evidence-20261201/`。
* **并发证据**：设备 PC 限额 1 时两个独立 app 同时登录结果为 HTTP 200/409；数据库只有一个有效设备会话，获胜 Cookie 跨 app 进程有效。24 个并发错误邀请码到达业务校验；`public.login_attempts` 实际 key 为 `invite-ip:172.22.0.5`，`fail_count=10` 且锁定时间在未来；随后重试 HTTP 429，计数仍为 10，未触发代理限流。
* **采购退货证据**：FIFO 抵欠 `$20 + $10`，超额 `$70` 入指定资金账户；资金余额 `$25 → $95`、库存减 5、幂等重放不重复入账（18/18）。采购库存历史/改单作废回归 16/16。
* **测试副本修正，不是产品代码改动**：原采购 E2E 的业务表断言误查 `public`，原多 worker 脚本把租户设备表误查 `public`，并把邀请码来源 key 固定为 loopback `127.0.0.1`。实际业务在租户 schema、邀请码全局表 key 使用 E2E 容器 IP `172.22.0.5`。临时副本已分别更正 schema 与实际 key 查询，最终结果如上；首轮 0/1 采购断言及 7/9 多 worker 断言是测试器假设错误，原始日志仍保存在证据目录。临时副本分别见 `arm-v2.1.0-e2e-corrected/`，未进入发布包；多 worker 副本最终 SHA-256 `4f39012191a74cfc3a57554fb0356891bc8c8ac18a71bc47a06ec56d96d66870`。
* **端口观察**：临时验收 Compose 预期绑定 `127.0.0.1:39110`，但 `docker inspect` 的 app1 HostPort 实为 `null`，宿主机 39110 无监听；因此仅确认项目内网络访问，不声明宿主机端口可用。未调整防火墙、Docker 网络或既有服务。
* **精确清理**：日志先复制并逐项校验 SHA-256，再只清理本项目 3 个容器、1 个内部网络、合成 PostgreSQL bind 数据目录、临时 `.env` 和专属 app 镜像标签；项目资源清零。共享 PostgreSQL 镜像、持久 SSH 测试 key、旧版 JH-ERP 网络及其他用户服务保留；未运行全局 prune。前后快照证明 12 个项目外容器、7 个项目外网络未变。清理记录见证据目录 `cleanup-comparison.md`。
* **最终发布包同步**：本次产品业务源代码没有改动。更新后的 ZIP 与实测原包仅 `测试报告-v2.1.0.md` 和本 handoff 两个文档条目不同，其余文件逐项字节一致；最终 ZIP 条目、CRC、版本、排除项、大小与 SHA-256 见 `JH-ERP-v2.1.0-release-verification.txt`。
* **仍未验证**：企业微信/Telegram 实际外发、真实浏览器 BFCache、x86 实机、旧生产数据库迁移以及宿主机 39110 端口访问；本轮未升级任何线上生产实例。


## v2.1.0 对用户补充的 v2.0.9 复测报告之逐项复核（2026-12-01）

* **复核结论**：对补充报告中的 12 类风险/建议逐项对照当前源码、测试及 ARM 原始日志；没有发现新的确证产品缺陷，因此本次不修改业务源代码。用户报告中采购成本回滚、采购退货 FIFO、邀请码失败计数并发、多 worker 设备上限等“仍待验证”陈述已被 v2.1.0 ARM E2E 覆盖，应更新为已验证；以下已明确标注的 coverage gap 仍保持未验证。
* **已关闭的旧缺口**：采购库存历史/安全回滚 16/16；采购退货 FIFO 抵供应商欠款、超额进入指定资金账户及幂等性 18/18；设备限额跨 app 竞争及邀请码并发失败计数 9/9。依据及详细说明见 `测试报告-v2.1.0.md` ARM 实测章节及 `JH-ERP-v2.0.9-work/arm-v2.1.0-evidence-20261201/`。
* **报告中的过时陈述**：v2.0.9 所称 PostgreSQL 会话时区未固定已不适用于当前 Compose，当前固定为 UTC；但 `timestamp without time zone` 的跨 UTC/Asia/Shanghai 数据往返与调度矩阵仍未实测。v2.0.9 所称 ARM/PG18/Compose 均未验证也需细化：v2.1.0 ARM64 + PostgreSQL 18.7 + 内网隔离已实测，x86、完整生产 Compose backup 容器与宿主机 39110 访问尚未验证。
* **通知边界**：显式渠道选择、Telegram/Webhook 分开测试、企业微信 payload/回执已有 14/14 单测；真实接收端外发仍未验证。
* **备份边界**：ARM 超管 E2E 62/62 是应用层账套备份/恢复与账套级轮换，不等价于生产 `backup` 容器真实 cron、`pg_dump`、加密归档/sidecar、附件恢复、`restore.sh` 空库恢复和故障注入；容器级完整流程仍需隔离 Docker/PG18 实测。v2.0.9 的 62/65 与本轮 62/62 属不同环境/脚本，不能互相替代。
* **仍需覆盖的场景**：真实浏览器 BFCache、多标签与完整点击走查；Windows Electron x64 构建/安装/升级/配置保留/服务不可达；密钥/schema 绑定在真实 PostgreSQL 下的同钥、错钥、多 schema、启动拒绝与恢复换钥；长时间多 schema 连接池/许可队列、真实 cron 窗口和故障恢复；x86_64 与宿主机应用端口访问。源码/单测存在不等于这些实机路径已通过。
* **发布同步**：本次仅更新报告和 handoff，产品源码不变。最终 ZIP 继续从原 ARM 测试 ZIP 重建/更新 Unicode 路径安全的文档条目；报告与 handoff 的差异以 `JH-ERP-v2.1.0-release-verification.txt` 的最终对照结果为准。


## v2.1.0 x86_64 既有 EasyTier relay 路由检查记录（2026-12-01）

* **执行范围**：仅核实已授权 x86 测试机 `ARM测试机私网地址（已省略）` 是否能通过既有 EasyTier relay 访问；不部署 JH-ERP，不安装/重配 EasyTier，不启用 P2P，不改旧测试栈、既有服务或组网。
* **本机网络证据**：Sandbox 执行 `ip route get ARM测试机私网地址（已省略）` 返回经默认网关 `169.254.0.22`、`eth0`（源地址 `169.254.0.21`）；`ip -brief address` 仅列出 `lo`、`eth0`、`docker0`，没有 EasyTier 隧道接口；TCP/22 探测不可达。环境未安装 `ping`，故未执行 ICMP 测试。该结果不能证明流量经过目标已有 relay。
* **停止及影响**：因 relay 路径及 SSH 连接均未确认，立即停止，没有使用用户提供的 SSH 密码、没有 SSH 登录、没有远端命令；未安装 EasyTier v2.7.1，未设置 `cue` hostname，也没有改动目标机网络/服务。测试机旧 JH-ERP 栈和既有 EasyTier 配置按要求保留。
* **验收结论**：x86_64 实机部署和真实业务流未开始，仍属未验证；这不是产品测试通过，也不是产品缺陷证据。ARM64 实机验收结论及所有既有未验证项见 `测试报告-v2.1.0.md`。本轮无业务源代码修改。


## v2.1.1 通知中心职责拆分与设置文案修正（2026-12-01）

* **事件范围按实际职责分开**：平台超管只配置平台登录成功/锁定失败、整库备份失败、异地备份同步失败及备份磁盘空间不足；账套管理员配置账套登录、销售/进货/采购退货单据、库存盘点、用户/角色与账套设置变更。平台侧不再出现业务单据/账套用户事件，账套侧不再出现平台备份运维告警。备份告警来自全库备份容器，界面与默认消息明确标为“整库备份失败”，避免与超管管理的单个账套备份混淆。
* **服务端强制隔离**：`src/lib/notifications.ts` 增加平台/账套事件清单；两套配置 API 分别按 scope 序列化、校验允许事件，拒绝跨范围事件；事件派发器使用范围化类型和运行时白名单，避免仅依赖前端隐藏。旧配置中越权范围的事件不再下发或显示，正常通过 UI 保存后仅保留当前管理范围的事件。Telegram/Webhook 与原有登录通知、单据通知、备份签名校验逻辑保持不变。
* **库存设置文案**：`src/components/modules/SettingsView.tsx` 将“允许负库存（默认开）”改为“允许负库存”；仅移除括号提示，不更改 `allowNegativeStock` 的数据默认值或业务行为。
* **版本与兼容**：从 v2.1.0 按 patch 规则递增至 v2.1.1；同步 `package.json`、`package-lock.json` 根包版本、README、INSTALL 与本 handoff 标题。没有数据库 schema 变更；INSTALL 已说明 v2.1.0 到 v2.1.1 保留现有数据目录升级，1.x 仍不支持迁移。
* **自动化验证**：TypeScript 单测 **299/299**、Node.js 单测 **9/9**；`npm run typecheck`、`npm run lint`、`npm run build` 均通过。构建完成 Prisma Client、55/55 静态页与 standalone 资源。Next.js 提示 27 个外部 trace 文件在 `node_modules` 符号链接目标 `JH-ERP-v2.0.8-work` 之外，构建仍成功；真实 Telegram/Webhook 收件端投递未在本轮验证。

## v2.1.2 新建商品默认主单位空值修复（2026-12-01）
* **根因**：设置接口可以保存并返回空字符串；新建商品编辑器仍在初始状态、单位选项、价格表显示及提交 payload 中多处用“件”兜底，商品创建 API 的 Zod schema 也会在请求缺少 `primaryUnit` 时默认成“件”。因此账套设置留空后，新建表单仍会静默填入“件”。
* **修复**：新建表单改为使用 `defaultUnit` 原值，包含设置异步更新时仅在主单位字段尚未手动编辑的同步；空值保持空白，单位选项和提交 payload 不再注入“件”。主单位原有必填校验保留，未填写时提示“请填写主单位”；商品创建 API 现在要求显式提供非空主单位，缺省请求返回参数错误，不再使用“件”兜底。数据库结构未变。
* **兼容范围**：不改商品 Excel 导入的既有默认“件”行为，也不改已有商品更新逻辑；复制/编辑的商品单位仍来自原商品数据。README、INSTALL、`package.json` 与锁文件版本均同步至 v2.1.2。
* **验证**：新增回归测试确认默认值为空时新建表单保持空白、前端仍必填、API 不再有“件”默认值，并确认 Excel 导入仍沿用既有默认单位行为。TypeScript 单测 **300/300**、Node.js 单测 **9/9**；`npm run typecheck`、`npm run lint`、`npm run build` 均通过，生产构建完成 **55/55** 静态页面并准备好 standalone 资源。构建中有 27 个依赖 trace 路径落在 `node_modules` 符号链接目标 `JH-ERP-v2.0.8-work` 之外的提示；构建成功。未做真实浏览器点击验收、未部署用户远端或执行 ARM64/x86 实机测试。

## v2.1.3 x86 v2.1.0 复测报告审查与测试资产修正（2026-12-01）
* **报告与 F1 结论**：复核用户报告 `/home/ubuntu/upload/edQp1Hs6sUN8gFMJlMhtTD/测试报告-v2.1.0-x86复测.md`。报告中的三套 E2E 脚本错用 `public` 读取账套表的问题真实，但属于测试资产，不是产品业务缺陷：采购、库存、资金、`system_settings` 与 `device_sessions` 属于租户 schema；`public.tenants`、`public.platform_settings`、`public.login_attempts` 则是平台层，必须继续查 `public`。新增 `tenantDb(accountCode)`，从 `public.tenants` 解析并校验 schema 后设 `search_path`；修正采购库存、采购退货、双实例脚本。邀请码失败计数键包含实际来源 IP，不能固定为 `127.0.0.1`，改为按 `invite-ip:%` 查询。报告所述补丁版 E2E 结果是 v2.1.0 x86 环境的既有证据，本轮未重新执行真实 HTTP E2E。
* **F2 / F3 结论**：F2 真实；`Dockerfile.test` 基于 Alpine 未安装 Bash，但备份脚本单测调用 `bash -n`，现已安装 Bash。F3 是真实的测试前置条件遗漏，不是备份调度产品逻辑缺陷：超管 E2E 每轮最多轮询 40 次、每次 2.5 秒（约 100 秒），需在被测 app 启动前设 `TENANT_BACKUP_CHECK_INTERVAL_MS=30000`；脚本头注释原已写明，INSTALL 现补齐。测试说明也提醒连续套件需清理测试产生的设备会话/登录限流状态，采购退货重跑前重置资金余额或测试库。
* **F4 与告警结论**：F4 是权限边界/操作指引，不应放宽安全权限；`/backups` 的 root-only 目录及 `700`/`600` 文件权限是为保护备份而设。INSTALL 已补充用 `sudo cp` 或逐个 `sudo docker cp` 安全取回归档和对应 `.mac`，不得 `chmod 777`。未配置通知渠道时低磁盘告警投递失败而备份继续是合理的非阻断行为；INSTALL 已说明记录 WARN、不影响备份。
* **版本与验证**：按正常 patch 规则由 v2.1.2 升至 v2.1.3；同步 `package.json`、`package-lock.json` 根包、README、INSTALL 和本 handoff 标题。新增 E2E 测试资产静态回归 5/5；修改后的 E2E helper/三套脚本/超管脚本及新增 Node 测试语法检查通过。完整单测 TypeScript **300/300**、Node **14/14**；`npm run typecheck`、`npm run lint`、`npm run build` 通过，生产构建生成 55/55 静态页并准备 standalone 资源。`sudo docker compose -f docker-compose.test.yml run --build --rm test` 官方测试入口亦通过（300/300 + 14/14），确认 Bash 缺失已修。构建仍有 27 个依赖 trace 指向 `node_modules` 符号链接目标 `JH-ERP-v2.0.8-work` 之外的既有提示，不影响成功结果。
* **通知与未验证边界**：用户反馈企业微信通知已实测正常，Telegram 上一版实测正常但当前版本未复测；本轮未发送真实通知，也未改通知业务代码。没有新建一次性 PostgreSQL，因此未在 v2.1.3 重新跑真实 HTTP E2E；没有连接或改动用户远端，也未重新做 x86/ARM 实机验收。


## v2.1.4 v2.1.3 x86 复测报告复核与 E2E 商品主单位修正（2026-12-02）

* **R1 定性**：复核 `/home/ubuntu/upload/edQp1Hs6sUN8gFMJlMhtTD/测试报告-v2.1.3-x86复测.md`。`POST /api/products` 要求显式非空 `primaryUnit` 是 v2.1.2 按“默认主单位空时仍须必填、不静默回填‘件’”的需求实施，并非 v2.1.3 新增回归；不恢复 API `.default('件')`。README 已说明 API 集成方必须显式传入主单位。
* **真实测试资产缺陷及修正**：全量扫描 21 个官方 E2E 商品创建请求，发现 18 个遗漏必填主单位（`e2e-full` 17 个、`e2e-superadmin` 1 个）。已在 `scripts/e2e/e2e-full.mjs`、`scripts/e2e/e2e-superadmin.mjs` 补入 `primaryUnit: '件'`，另在 `tests/e2e-test-assets.test.mjs` 增加静态守卫；官方 E2E 脚本 `node --check` 全部通过。API 契约及产品业务 API 未改。
* **新建商品表单证据**：`tests/product-editor-primary-unit.test.ts` 新增系统设置序列化与真实 React `ProductEditor` 回归：默认 `defaultUnit: ''` 被原样保留并显示空白；单位设置从“箱”变为空后仍显示空白；主单位空值提交提示“请填写主单位”、不发建档 POST。既有测试确认 Excel 导入仍缺省“件”。普通真实浏览器操作未复现用户反馈；本轮未改表单源码，以免设置更新时静默覆盖用户正在编辑的值。需要用户提供具体复现顺序才能进一步区分初次加载与既有草稿场景。
* **版本及发布过滤**：版本从 v2.1.3 按 patch 规则升至 v2.1.4；同步 `package.json`、`package-lock.json` 根包、README、INSTALL 与本标题。`scripts/package-release.py` 现排除 v2.0.0 之前的历史测试报告，新包仍保留 v2.0.0 及之后报告。
* **质量门**：`npm run test:unit` 的 TypeScript **302/302**、Node **15/15** 均通过；`npm run typecheck`、`npm run lint`、`npm run build` 均通过；生产构建生成 **55/55** 静态页面并准备 standalone 产物。构建保留 27 个 trace 文件指向相邻 `JH-ERP-v2.0.8-work/node_modules` 符号链接目录之外的提示，构建成功。
* **报告实测与当前复核边界**：x86 报告所列 F1–F4、E2E 110/110 与 62/62、备份/恢复对账和 MITM 探针是报告提供的原始主张，本轮未独立重跑。Sandbox 未连接 x86 EasyTier 主机或 ARM 测试环境；没有生产 Compose 部署、真实 HTTP + PostgreSQL E2E、浏览器/BFCache 走查、容器备份恢复、MITM/业务越权探针、真实通知投递或长时间连接池测试。工作盘约 2.3 GB 可用，且未找到固定 `postgres:18.7-alpine3.24` 镜像，因此未冒险进行容器构建部署。无用户远端被访问或改动。
* **交付**：当前验收记录为 `JH-ERP-v2.0.9-work/测试报告-v2.1.4.md`；源码包 `JH-ERP-v2.1.4.zip` 的 ZIP 条目、版本、CRC、旧报告过滤及 SHA-256 见 `JH-ERP-v2.1.4-release-verification.txt`。


## v2.1.5 商品结构化筛选提速与同设备登录 409 复核（2026-12-02）

* **根因与证据**：复核用户提供的 `/home/ubuntu/upload/edQp1Hs6sUN8gFMJlMhtTD/测试报告-v2.1.4-x86复测.md`。2 万商品时货号 226–352ms、条码 323ms、名称 110ms、类别 111ms，`q` 为 20–38ms。`src/lib/crypto-field.ts` 将商品及规格多项文本字段以随机 IV AES-256-GCM 加密；`src/lib/prisma.ts` 遇到密文 `where` 时剥除相关 SQL 条件、取候选行后逐条解密匹配。商品 GET 的分页查询和 `count` 分别触发该回退，原列索引不能对明文包含匹配起作用；`q` 已走进程内解密缓存，因此快得多。
* **实现**：`src/lib/search-cache.ts` 增加结构化文本字段缓存匹配，含变体货号/条码/规格/税码，复用 `q` 查询的同一解密索引；`src/app/api/products/route.ts` 将缓存匹配转成商品 ID SQL 条件，保留大小写不敏感包含、AND、`isActive` 与其他 SQL 条件。最多下推 20,000 个 ID，任何条件组合命中超限时恢复原 `q`/结构化条件走旧兼容路径，不截断宽泛结果。新增 `tests/product-structured-cache.test.ts` 覆盖 20,000 条合成商品、字段/变体、AND/大小写、与 q 组合和路由回退守卫。未改加密/密钥格式、持久化方式、schema 或权限。
* **同设备 409 定性**：`src/lib/device-sessions.ts` 只从 User-Agent 分电脑/移动端，不保存/比较设备指纹；在账套内统计全部用户同类、未撤销且未过期会话。`src/app/api/auth/login/route.ts` 在相应类别会话数达到账套配置上限时返回 409 并提示管理员踢下线。报告里的“同设备指纹”是观察相关性，不是代码判定条件。保留现有限额与退出/管理员撤销要求；若要支持收银台同机交班免退出，需先决定可信设备身份和可审计交接方案，不自动放宽或替换会话。
* **版本与质量门**：按 patch 从 v2.1.4 升至 v2.1.5；同步 `package.json`、`package-lock.json` 根包、README、INSTALL 与 handoff 标题。`npm run test:unit` TypeScript **306/306**、Node.js **15/15**；`npm run typecheck`、`npm run lint`、`npm run build` 均通过。构建生成 **55/55** 静态页面，保留 27 个由于 `node_modules` 指向相邻项目而未纳入 standalone 的 trace 警告。
* **验收边界**：合成单测不是 API 延迟或数据库 E2E；本轮没有重测优化后的接口耗时，没有真实 PostgreSQL + HTTP E2E、生产 Compose 部署或 x86/ARM 实机验收。没有连接或修改用户远端。工作盘约 2.3 GB 可用，本 Sandbox 无应用 `.env` 与当前版独立测试栈；此版无 schema 变更，无需迁移。
* **交付**：验收报告 `JH-ERP-v2.0.9-work/测试报告-v2.1.5.md`；源码发布包 `JH-ERP-v2.1.5.zip`；ZIP CRC、版本、报告过滤检查与 SHA-256 记录 `JH-ERP-v2.1.5-release-verification.txt`。

## v2.1.6 Windows Electron 客户端本地页信任与启动回退修复（2026-12-02）
* **报错根因**：用户截图显示在 Windows 客户端保存 `https://erp.example.com` 时，`save-server-url` IPC 报“拒绝来自不可信页面的调用”。旧版 `desktop/main.js` 以 `path.resolve(decodeURIComponent(fileURL.pathname))` 比较本地配置页。在 Windows 上 `file:///C:/...` 的 URL pathname 带 `/C:/` 前缀，不能直接当作普通平台路径解析，导致打包后的 `setup.html` 与发送者 URL 路径比对失败。
* **修复**：新建 `desktop/trusted-sender.js`，通过 `fileURLToPath()` 解析 file URL，Windows 路径按大小写不敏感比较且仍精确匹配唯一 setup 文件；IPC 要求发送者是主框架，并继续仅允许受信任服务器 origin。`desktop/package.json` 的显式打包清单已包含该模块及 `desktop/navigation.js`，避免安装包漏带运行依赖。
* **慢启动回退**：新建 `desktop/navigation.js`，自动连接已保存地址和手动保存地址均有 15 秒页面加载上限。超时会停止旧导航并回到本地配置页，地址仍保存在配置中；新导航会使过期计时器失效，不覆盖当前页面。该机制解决远端页面未响应时的长时间等待；首次 Electron 冷启动或 Windows Defender 扫描耗时未在本环境测量。
* **版本与文档**：根项目与 lockfile 从 v2.1.5 正常递增为 v2.1.6；桌面包从 1.2.0 递增为 1.2.1。README、INSTALL、handoff 当前标题和本版测试报告同步；`INSTALL.md` 标注无数据库结构变化，v2.1.5 数据可直接承接。
* **测试**：新增 `tests/desktop-client-security.test.mjs`，桌面端回归 **8/8**；`npm run test:unit` TypeScript **306/306**、Node.js **23/23**；`npm run typecheck` 与 `npm run lint` 通过。版本元数据及 Electron 显式打包白名单检查通过；Windows 批处理脚本仍为 ASCII + CRLF。
* **报告与边界**：测试报告 `测试报告-v2.1.6.md`。本轮未运行 Windows 打包批处理、安装新版 `.exe`、真实 Windows Electron 或 erp.example.com 网络连接；Windows 路径通过 Sandbox 中的 Windows 文件 URL 模拟测试，最终安装包需要在 Windows 设备运行 `desktop/打包Windows安装包.bat` 生成。


## v2.1.7 Windows 客户端可退出配置页与纸型打印机分配（2026-12-02）

* **服务器地址配置页**：`desktop/setup.html` 将提示统一为“请输入您的服务器访问地址”，新增“退出客户端”按钮；`desktop/preload.js` 仅暴露无参数 `quitApp()`，`desktop/main.js` 新增 `quit-app` IPC 且通过既有 `assertTrusted()` 校验后执行 `app.quit()`。系统菜单项改为通用“切换服务器地址”。根目录 Windows 启动 BAT 的提示亦已泛化，并保留 CRLF 行尾。
* **NAS 品牌范围**：移除启动器、Windows 客户端包描述、菜单、`.env.example` 和 README 中面向特定品牌/机型的限制表达；README 改为通用自托管 Docker Compose 指引，适用于 Linux 服务器、VPS、NAS 等主机。INSTALL 中 NAS 作为一种可选部署环境及其特有权限说明保留，不再把项目描述为仅供该环境使用。
* **模板纸型打印机路由**：新增 `src/lib/printer-routing.ts`，将 A4、HALF/FULL/THIRD 针式连续纸、RECEIPT_80 小票及 PRODUCT_LABEL 商品标签映射到四个稳定类别；CUSTOM 按文档类型和毫米尺寸归类。`src/components/print/PaperPrinterSettings.tsx` 在设置页列出本机 Windows 打印机，允许清空/更改四类分配；说明与映射仅保存在当前客户端。Electron `electron-store` 新增 `printerMappings`，`desktop/printer-profiles.js` 负责类别白名单、长度和已枚举设备校验，保存经受信任 IPC 执行。`PrintOrderModal` 按活动模板自动预选已配置且仍可用的打印机；设备失效时退回有效的上次选择或系统默认/首个可用设备，用户仍能在当前打印窗口临时改选。浏览器模式仍使用浏览器系统打印对话框。
* **模板管理器整理**：移除 `PrintTemplatesManager` 页眉右侧重复的全局单模板导入按钮，单据类型行内导入保持不变。
* **版本与兼容**：根项目及 lockfile 从 v2.1.6 递增至 v2.1.7，Windows Electron 包从 1.2.1 递增至 1.2.2；README、INSTALL、`.env.example` 和本 handoff 更新。无 Prisma/schema、服务器 API 或租户数据变更。
* **自动化验证**：`npm run test:unit` TypeScript **309/309**、Node.js **27/27** 通过；`npm run typecheck`、`npm run lint`、`npm run build` 与 `node --check`（Electron main/preload/printer profiles）通过。新增 `tests/printer-routing.test.ts`、`tests/desktop-printer-profiles.test.mjs`、`tests/desktop-client-settings.test.mjs`。生产构建保留 `node_modules` 相邻项目符号链接造成的 trace 路径警告，不影响构建。
* **验收边界与交付**：本 Sandbox 未运行 Windows 桌面打包脚本、未安装/启动新版 Electron、未接真实打印机出纸，也未做远端部署或 x86/ARM 实机验收；设备/驱动对自定义纸张方向的最终表现仍须 Windows 实测。源码包 `JH-ERP-v2.1.7.zip`；发布核验记录 `JH-ERP-v2.1.7-release-verification.txt`；本轮测试记录 `测试报告-v2.1.7.md`。


## v2.1.7 后续追加问题修复、复核与 GeoIP 诊断（2026-12-02）

* **最大化后滚动条位置**：`SettingsView.tsx` 原右侧滚动容器带 `max-w-5xl`，导致它在宽屏工作区内只占有限宽度，滚动条落在该窄容器边缘，看起来停在窗口中部。容器已去掉最大宽度限制，并添加 `min-w-0 min-h-0 w-full`，让它铺满可用工作区且正确参与 flex 收缩；该设置页承载通知中心与操作日志。新增布局契约测试确认容器保持铺满宽度与可收缩。
* **系统配置审计中文化**：根因是 `/api/settings` 将 `Object.keys(data)` 原始拼入审计 `summary`，持久化及日志 UI 都不转换。新增 `src/lib/system-setting-audit.ts` 为 API 当前允许的 31 个设置字段统一映射中文名；新日志和设置变更通知只记录标签，不保存配置值；`AuditLogsView.tsx` 对历史 `SETTINGS_UPDATE` 摘要也转换英文字段 key，非目标事件摘要保持原样。单测检查映射完整覆盖 API allowlist、顺序/组合、未知字段回退和历史日志格式。
* **通知 GeoIP 地点诊断（本版未接入定位数据源）**：`src/app/api/auth/login/route.ts` 只从 `x-vercel-ip-city` / `cf-ipcity`、`x-vercel-ip-country-region` / `cf-region`、`x-vercel-ip-country` / `cf-ipcountry` 取城市、地区、国家；不从 `X-Real-IP`、`X-Forwarded-For`、`REMOTE-HOST` 或 `X-Forwarded-Proto` 推导城市。真实 IP 只能作为本地 GeoIP 查询输入。`access-guard.ts` 经有效 `X-JH-Proxy-Secret` 后才采用 `X-Real-IP` 或最后一个 `X-Forwarded-For`；`src/proxy.ts` 覆盖客户端同名 `x-jh-client-ip` 并传给登录路由。当前登录地点函数未对 Cloudflare/Vercel GeoIP 头来源作独立验证，头只用于通知显示、从不用于认证授权；不得把普通客户端传来的自定义地点头直接作为可信值。
* **与现有代理架构的兼容建议**：`INSTALL.md` 记录的 VPS OpenResty `stream + ssl_preread` 是 TLS 透传，无法查看 HTTP 或注入 HTTP 头；该链路由 NAS 上 frpc `https2http` 解密后才到应用。本版没有本地 MMDB 数据库、也没有外部定位请求。保持现有隐私边界的建议是在应用侧挂载管理员取得的离线城市 MMDB，用内部可信客户端 IP 做本地查询；或在真正 TLS 终止后的 HTTP 层使用本地库并由代理主动清理/覆盖自定义 GeoIP 头，同时在应用侧建立代理来源约束。当前环境没有数据库或部署配置，故仅记录诊断与建议，未改用户反代/远端状态，也未声称城市定位通过。
* **最终验证**：`npm run test:unit` TypeScript **313/313**、Node.js **27/27** 通过；`npm run typecheck`、`npm run lint`、`npm run build` 通过，生产构建生成 55/55 静态页面并准备 standalone。Electron JS 语法检查通过，Windows BAT 文件 CRLF 检查通过。build 仍出现 27 个已有 `node_modules` 符号链接路径在 tracing root 外的警告，不影响构建。
* **验收边界与发布同步**：未在真实浏览器最大化窗口、Windows Electron、真实打印机、远端测试环境、x86 或 ARM 设备执行验收；未配置离线 GeoIP 数据库，现有反向代理头未现场抓包验证。最终测试记录为 `测试报告-v2.1.7.md`；源码 ZIP `JH-ERP-v2.1.7.zip`；条目、版本、CRC、历史报告过滤与 SHA-256 记录 `JH-ERP-v2.1.7-release-verification.txt`。重新打包需按 `scripts/package-release.py` 从当前工作树生成，不能沿用此前 ZIP。


## v2.1.8 登录通知接入 ip2region 离线地点库（2026-12-02）

* **实现范围**：新增 `src/lib/ip-location.ts`，依赖 `ip2region.js@3.1.8` 的本地 xdb API；按 IP 地址族分别打开 `ip2region_v4.xdb` / `ip2region_v6.xdb`，校验 xdb header 与地址族，缓存每族 Searcher。IPv4-mapped IPv6 先归一化；私网、保留及文档示例地址不查询。缺文件、错族/损坏、无匹配和读取异常均回退地点文案，不把定位结果用于认证，也不因定位异常改变登录结果。
* **认证通知路径**：`src/app/api/auth/login/route.ts` 明确运行于 Node.js。成功登录及登录失败达到既有锁定阈值时，只用 `getClientIp(req)` / 内部已解析的 `input.ip` 查询本地位置；不使用请求端提交的 Cloudflare/Vercel 地点头。失败锁定通知仍为后台异步发送。
* **部署和数据边界**：Compose 通过只读 bind mount 将宿主机 `./geoip` 挂至 `IP2REGION_DB_DIR`（默认 `/app/geoip`）；`.env.example`、README、INSTALL 已说明配置。纯 Docker app 命令也挂载该目录只读。`geoip/` 加入 `.gitignore`、`.dockerignore` 和 `scripts/package-release.py` 根目录排除项，不进入源码包或 Docker 构建上下文。用户从 <https://github.com/lionsoul2014/ip2region/tree/master/data> 取得原始 `.xdb` 并放入项目根目录 `geoip/`；raw URL 为 IPv4 <https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb>、IPv6 <https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb>。上游未提供准确度或更新 SLA；不要从代码许可证推断原始数据库可再分发。
* **版本与依赖**：版本按 patch 从 v2.1.7 升至 v2.1.8；同步 `package.json`、npm lockfile、pnpm lockfile、README、INSTALL 与本交接文档。没有 Prisma/schema 或 API 契约变化；Windows Electron 版本保持 1.2.2。
* **验证**：`npm run test:unit` TypeScript **320/320**、Node.js **27/27**；`npm run typecheck`、`npm run lint`、`npm run build` 均通过；`docker compose --env-file .env.example config --quiet` 通过。新增 `tests/ip-location.test.ts` 覆盖地址归一化、v4/v6 选择、私网过滤、缺库/异常回退、可信 IP 通知路径及 Compose/源码包规则。另从官方 raw URL 临时下载 xdb 到 `/tmp`，通过实际 app resolver 查询 `8.8.8.8` 和 `2606:4700:4700::1111` 成功，并确认 `10.0.0.8` 被过滤；`.next/server/app/api/auth/login/route.js` 含打包后的查询实现。
* **验收边界与交付**：未连接 PostgreSQL、用户远端或生产服务；未实测真实登录/通知投递、生产部署、Windows、x86 或 ARM 设备。验收记录 `测试报告-v2.1.8.md`；源码包 `JH-ERP-v2.1.8.zip`；ZIP 条目、版本、CRC、GeoIP 数据排除与 SHA-256 见 `JH-ERP-v2.1.8-release-verification.txt`。


## v2.1.8 GeoIP 目录权限缺陷（v2.1.9 已修复）

* **用户现场复现与根因**：v2.1.8 Compose 将宿主机 `./geoip` 以只读 bind mount 挂载到 `/app/geoip`，应用以 UID `1001` 的 `nextjs` 用户运行。NAS 上目录初始权限为 `770` 时，容器用户无权遍历目录，离线 IP 地点查询无法读取数据库；将目录改为 `775` 后定位恢复。当前每次部署需再通过 SSH 手工调整权限，部署体验不合预期。
* **v2.1.9 修复**：Compose 用无网络的一次性 root `geoip-init` 对目录设 `755`、对 `.xdb` 设 `644`，应用等待 helper 成功后以只读挂载启动；纯 Docker 指引加入同款 helper。没有使用 `chmod 777`，也不要求通过 SSH 手动改权限。
* **验收标准与本轮边界**：Compose 配置校验通过；宿主机合成目录从 `770`、文件从 `600` 经同款 shell 命令变为 `755`、`644`，且配置确认应用挂载只读、helper 无网络。resolver 单测覆盖地址族选择、中文格式化、缺库/异常回退和缓存，但本轮没有真实 `.xdb` 数据文件。Sandbox Docker socket 因权限被拒，未能运行容器并以 UID 1001 打开有效 xdb；容器级部署测试仍须在可运行 Docker 的环境补做。


## v2.1.9 单据提示、桌面返回、日志中文 GeoIP 与目录权限修复（2026-12-02）

* **单据提示配置**：`src/lib/sales-price-hint.ts` 为批发价、零售价、客户上次价、客户历史价区间、进货价定义 allowlist 和旧值默认完整显示；`SystemSetting.salesPriceHintFields` 为 nullable JSON，设置 API 校验未知键并拒绝非法类型，审计摘要用中文标签，公开设置响应沿用精确字段投影。`SettingsView.tsx` 在“单据设置”逐项勾选，`SalesOrderEditor.tsx` 根据设置显示浅蓝提示框；进货价仍按 `user.role === 'ADMIN'` 隐藏，管理员启用该项不会让员工越权。
* **IP 地点中文与日志展示**：`src/lib/ip-location.ts` 增加国家/地区/城市常见别名及 `Intl.DisplayNames('zh-CN')` 国家代码回退，并为进程内 resolver 增加按 IP 地址缓存；`Brazil|Pernambuco|0|0|BR` 返回 `巴西 伯南布哥州`。审计日志 API 对来源 IP 本地补充地点，`AuditLogsView.tsx` 显示于 IP 下方；通知继续复用同一离线函数，不调用外部定位服务。
* **Electron 配置误入返回**：`desktop/setup.html` 根据本机已保存地址显示“返回系统继续开单”；`desktop/preload.js` 只暴露无参数方法；`desktop/main.js` 经 `assertTrusted()` 后从本地 store 读取服务器 origin 并回到系统，不保存配置页输入。桌面包版本由 1.2.2 升至 1.2.3。
* **GeoIP mode 770 修复**：Compose 新增 `busybox:1.37.0`、root、`network_mode: none` 的一次性 `geoip-init`；只将 bind-mounted `./geoip` 设为 `755`、已有 `.xdb` 设为 `644`，Shell `$file` 用 `$$file` 防止 Compose 插值。`app` 等待 helper `service_completed_successfully` 后仍以只读方式挂载数据库。纯 Docker 安装说明加入同款 helper；不使用 `chmod 777`，`.xdb` 仍不随源码包/镜像分发。
* **版本和兼容性**：服务端由 v2.1.8 正常递增至 v2.1.9；`package.json`、npm `package-lock.json`、README、INSTALL 与本标题已同步。`pnpm-lock.yaml` 不记录根包版本且依赖无变化，因此不改。`prisma/schema.prisma` 新 nullable 设置列由标准 app schema sync 自动补齐既有 public/租户 schema；没有删除业务数据。PostgreSQL Compose 镜像复核仍为 `postgres:18.7-alpine3.24`。
* **测试**：最终 `npm run test:unit` TypeScript **325/325**、Node **27/27**；`npm run typecheck`、`npm run lint`、`npm run db:generate`、Electron `node --check` 均通过；`docker compose --env-file .env.example config --quiet` 通过，JSON config 确认 helper 无网络、app 等待 helper、PostgreSQL tag 固定。`npm run build` 通过，生成 **55/55** 静态页面并准备 standalone。构建有 27 个 trace 警告指向共享 `node_modules` 符号链接目标 `JH-ERP-v2.0.8-work` 之外，未阻断产物。
* **GeoIP 测试范围**：在临时目录以同一 shell 权限命令从目录 `770`、xdb `600` 合成转为 `755`、`644`。Sandbox 的 Docker socket 返回 `permission denied`，未能运行 helper 容器、以容器 UID 1001 打开有效 xdb 或完成 Compose/数据库部署；该部署验收仍需在可运行 Docker 的环境执行。未连接 PostgreSQL、远端测试环境、x86 EasyTier 或 ARM 设备；未做真实 HTTP E2E、真实通知、Windows `.exe` 安装/打印或真实 xdb 查询。未修改用户远端。
* **共享依赖环境**：本工作树 `node_modules` 指向 v2.0.8 工作树，缺少项目 manifest/lockfile 已声明的 `ip2region.js@3.1.8`。单测与构建期间将缓存中的该包放到隔离 `/tmp`，仅通过临时 `src/lib/node_modules` 链接供 TypeScript/Node 解析；打包前已删除该临时链接和隔离目录，未改动共享 `node_modules` 链接。
* **交付**：本版验收记录 `JH-ERP-v2.0.9-work/测试报告-v2.1.9.md`；源码发布包 `JH-ERP-v2.1.9.zip`；版本、条目 CRC、GeoIP 数据与旧报告过滤、SHA-256 见 `JH-ERP-v2.1.9-release-verification.txt`。

## v2.1.10 通知中心 SMTP 邮件发送（2026-12-02）
* **范围**：按用户澄清，邮件只需发送，不需要读取。平台超级管理员与每个账套管理员分别管理自己的邮件通知设置；本版本只实现 SMTP 发信，不包含 IMAP/邮箱读取能力。
* **配置与隔离**：`prisma/schema.prisma` 为 `PlatformSetting` 和 `SystemSetting` 增加邮件启用、SMTP 主机/端口/隐式 TLS/用户名/密码、发件地址、收件地址字段。平台配置只从 `publicPrisma.platformSetting` 读取与派发；账套配置经现有 `tenantSchema`/`getPrismaForSchema(schema)` 路由，只影响对应账套。标准 schema sync 会自动为既有数据库补齐字段。
* **实现与安全**：`src/lib/notification-mail.ts` 通过 Nodemailer 发送纯文本邮件，接收人可配置多个；非隐式 TLS 连接强制 STARTTLS，使用证书校验和 8 秒连接/问候/套接字超时，投递后关闭 transporter。SMTP 密码纳入 `src/lib/crypto-field.ts` 透明 AES-GCM 字段白名单；GET 仅返回密码已配置状态，不回显凭据。保存 SMTP 配置对主机、端口、邮件地址和账号/密码组合做校验；空密码表示保持原密码，显式清除需要用户勾选。
* **管理界面与 API**：账套通知中心和平台通知中心均能独立设置 SMTP/发件/收件信息、设置事件类型/紧急程度/模板，并分别投递测试邮件。现有鉴权和配置范围不变。运行依赖锁定 `nodemailer@10.6.2`，类型声明锁定 `@types/nodemailer@8.0.2`；未保留不需要的 IMAP 依赖。
* **验证**：最终 `npm run test:unit` 共 **359/359**（TypeScript 332/332、Node.js 27/27）；`npm run typecheck`、`npm run lint`、`npm run build` 均通过，生产构建生成 **55/55** 静态页并准备 standalone；`npm audit` 全量依赖审计为 **0 项漏洞**。构建仍有 27 条 trace 路径位于共享 `node_modules` 链接目标之外的警告，不影响产物。邮件专项覆盖 SMTP 配置校验、凭据脱敏/透明加密、STARTTLS、收件人投递、测试渠道与平台/账套配置隔离。
* **边界**：合成测试使用模拟 SMTP sender 验证投递内容和安全选项；未连接真实 SMTP 服务账户、未实际发送外部邮件，部署前须由管理员按邮件服务商信息配置并自行发送测试邮件。未连接或修改用户的远端服务器。
* **发布交付补齐**：最终测试报告 `测试报告-v2.1.10.md`；源码 ZIP `JH-ERP-v2.1.10.zip`；最终条目、CRC、版本一致性、排除项、文件大小和 SHA-256 见 `JH-ERP-v2.1.10-release-verification.txt`。

* **本轮 HTTP 部署验收补充**：使用本机临时 PostgreSQL 18.7、standalone 生产构建、本地 TLS SMTP 模拟器与合成凭据，完成空库超管初始化、登录、账套创建、分别保存配置、脱敏、两个测试邮件投递和跨范围访问拒绝，共 **12/12 项 API 断言通过**；模拟器恰收到平台和账套各一封，收件范围无串用。未连接真实 SMTP 或用户远端。Docker 应用镜像构建在低磁盘空间时未完成；改用 standalone 产物启动服务完成上述验收。
* **验收环境清理**：本轮临时 standalone 服务、PostgreSQL/SMTP 模拟器容器、合成账号/配置、`src/lib/node_modules` 临时链接与 `.next` 构建输出均已清理；npm 下载缓存从约 1.3GB 清至约 117MB。未对约 18GB 的共享 Docker BuildKit 缓存做全局 prune；本环境未安装 buildx CLI，避免用不明确的筛选器误删其他任务缓存。

## v2.1.11 销售客户历史价、动态打印页脚与 GeoIP 部署调整（2026-12-02）
* **基线与版本**：唯一基线为 `JH-ERP-v2.1.10.zip`（SHA-256：`64aaffa2f9b58281a44b0a926940244848105e6bb08f6eef06d31b0779c1e8a6`），基线 ZIP 保持不变；实施目录为 `JH-ERP-v2.1.10-next-work`。服务端按 patch 从 v2.1.10 升至 v2.1.11，已同步 `package.json`、`package-lock.json`、README、INSTALL 与本 handoff 标题；无数据库 schema 变化，没有新增移动端专属兼容改动。
* **销售客户切换**：`src/components/modules/SalesOrderEditor.tsx` 统一客户变更入口并取消旧客户商品搜索/历史价请求；按当前客户刷新已输入行的商品价格提示，响应应用前校验客户、商品、规格和行身份。`src/app/api/products/quick-price/route.ts` 支持按 `productIds` 精确查询并仍按当前客户返回价格；`src/lib/sales-customer-price.ts` 集中处理历史价选择、过期目标身份校验和零售自动实收清理。离开零售客户时仅清除值仍与系统自动零售金额一致的实收，手工更改保留。新增 `tests/sales-customer-price-regressions.test.ts`。
* **打印布局与纸高**：`src/lib/print-template.ts` 新增实际页脚偏移和页码脚注识别逻辑；`src/components/print/PrintRenderer.tsx` 测量表格 DOM 高度，仅在非固定行数时移动普通页脚，固定行数与页码/页数脚注不变。二等分纸预设与 Electron fallback 改为 140 mm，保留微米 `pageSize` 与 `landscape:false`，不添加 `@page size`。同步修正 `prisma/seed.ts` 旧纸高注释；新增 `tests/print-dynamic-footer.test.ts`。
* **GeoIP 与文档**：`docker-compose.yml` 移除 `geoip-init` 服务和 app 启动依赖，保留宿主机 `geoip/` 到容器 `/app/geoip/` 的只读挂载；`.xdb` 仍从源码 ZIP 排除。`INSTALL.md` 当前 Compose 与纯 Docker 指引统一为 NAS SSH 设置 UID/GID `1001:1001`、目录 `750`、xdb 文件 `640`，明确禁止 `chmod 777`；README 增加 v2.1.11 摘要。更新 `tests/ip-location.test.ts`，断言以当前操作指引为范围并允许历史版本记录保留原状。
* **质量门**：最终 `npm run test:unit` TypeScript **339/339**、Node.js **27/27**，总计 **366/366**；`npm run typecheck`、`npm run lint` 与 `npm run build` 通过，生产构建生成 **55/55** 静态页面并准备 standalone 产物。`docker compose --env-file .env.example config -q` 静态解析通过。构建后工作区仍有约 **1.7 GB** 可用空间。
* **部署/设备验收边界**：Docker daemon API 返回 `permission denied`，故未启动 Compose、未部署镜像或运行 PostgreSQL/HTTP 真实业务工作流。`ARM测试机私网地址（已省略）:22` 从 Sandbox 探测超时，Sandbox 未找到 SSH 身份密钥；`erp.example.com` DNS 可解析，但未取得 ARM 测试环境 的直接 SSH 条件。本轮没有登录或修改用户远端，也没有真实 `.xdb`、真实打印机或纸张撕纸位置验收；这些边界详见 `测试报告-v2.1.11.md`。
* **发布交付**：功能验收报告 `JH-ERP-v2.1.10-next-work/测试报告-v2.1.11.md`；源码 ZIP `JH-ERP-v2.1.11.zip`；ZIP 条目、版本、外置 GeoIP 与旧测试报告排除规则、文件大小及 SHA-256 见 `JH-ERP-v2.1.11-release-verification.txt`。

## v2.1.12 全应用移动端 UI 与操作体验优化（2026-12-03）
* **基线与版本**：从正式交付 v2.1.11 工作树 `JH-ERP-v2.1.10-next-work` 继续，未使用此前被拒绝的 v2.1.12 手机兼容包；按正常 patch 递增至 v2.1.12，同步 `package.json`、`package-lock.json`、README 与本 handoff 标题。工作树无 `.git` 元数据，无法输出仓库级 diff/status。
* **全局移动端基线**：`src/app/globals.css` 为 767px 以下视口增加横向溢出约束、输入/触控尺寸、表格局部横向滚动、短屏弹窗与动态视口/安全区规则；`src/app/layout.tsx` 启用 `viewport-fit=cover` 并不再限制页面缩放。
* **工作台与公共组件**：`ErpWorkspace.tsx` 调整手机顶栏、抽屉和安全区底部导航；`SuperAdminWorkspace.tsx` 让超管窄屏标签可横向滑动；`PaginationBar.tsx` 手机端突出当前页并提高翻页触控尺寸。
* **业务模块**：`SalesOrderEditor.tsx` 保留桌面明细表，手机使用商品卡片及易触达的数量、结算、删除、保存控件；销售单与采购、库存宽表在局部滚动容器内显示；`ProductsView.tsx`、`CustomersView.tsx` 与 `FinanceView.tsx` 新增移动卡片和窄屏工具栏布局，原业务/API与弹窗流程不变。新增 `tests/mobile-ui-layout.test.ts` 覆盖全局、工作台、销售开单、分页和超管布局契约。
* **验证**：`npm run test:unit` TypeScript **346/346**、Node.js **27/27**，合计 **373/373**；`npm run typecheck`、`npm run lint` 通过；`npm run build` 成功，生成 **55/55** 静态页面并准备 standalone。详细结果见 `测试报告-v2.1.12.md`。
* **部署与验收边界**：本轮无 schema、API、环境变量、Compose 或部署参数改动，`INSTALL.md` 部署步骤无需更新。未做真实手机浏览器/软键盘视觉验收，也未启动数据库或业务 HTTP 工作流。
* **发布交付**：测试报告 `JH-ERP-v2.1.10-next-work/测试报告-v2.1.12.md`；源码 ZIP `JH-ERP-v2.1.12.zip`；条目、版本、测试报告排除项、文件大小及 SHA-256 核验记录 `JH-ERP-v2.1.12-release-verification.txt`。

## v2.1.13 账套登录记住账号密码与超管关闭网页退出（2026-12-03）
* **基线与版本**：以当前正式交付 v2.1.12 源码工作树 `JH-ERP-v2.1.10-next-work` 为基线，未使用此前被拒绝的独立 v2.1.12 手机兼容包；服务端按 patch 正常递增到 v2.1.13，同步 `package.json`、`package-lock.json`、README 与本 handoff 标题。工作树没有 `.git` 元数据，无法生成仓库级 diff/status。
* **账套凭据记忆**：`src/app/login/page.tsx` 仅账套登录表单提供“记住主账号、员工账号和密码”选项；用户明确勾选、凭据验证成功（包括需要时完成 TOTP）后才写入该浏览器 `localStorage`，取消勾选立即删除保存项。`src/lib/login-credentials.ts` 负责白名单字段读取、写入和清除；密码是浏览器本地明文存储，界面提示公用设备不要勾选。超管表单不读取或提供此记忆选项，账套现有主账号记忆行为仍保留。
* **超管关闭网页退出**：`src/lib/auth.ts` 为 Cookie setter 增加 session-only 选项；平台超管密码登录和首次初始化自动登录均将 `erp_session`、`erp_elevated` 设置为不带 Max-Age/Expires 的浏览器会话 Cookie，账套原有 12 小时生命周期不变。`src/lib/use-session-guard.ts` 在超管工作台 pagehide 时用 keepalive POST `/api/auth/logout` 尽力撤销当前 `PlatformAdminSession`；BFCache 恢复直接重定向登录页，保留 `/api/auth/me` 复核、服务端 session 撤销/过期校验、no-store 和旧界面失效保护。浏览器关闭时的网络请求受浏览器/网络状态影响，服务端记录仍有 12 小时绝对到期上限；pagehide 撤销同一个会话也会使共享该会话的其他超管标签页失效。
* **回归与部署**：新增 `tests/v2.1.13-login-remember-and-session.test.ts`，覆盖本地凭据 round-trip/删除、仅账套显示且登录成功后保存、超管登录和初始化的 session-only Cookie、账套 12h Cookie 保持不变、超管 pagehide 撤销与 BFCache 旧界面阻断；更新 `tests/v2.0.10-auth-logout-security.test.ts` 接受超管专用守卫参数。定向回归 **17/17**；`npm run test:unit` TypeScript **350/350**、Node.js **27/27**，合计 **377/377**；`npm run typecheck`、`npm run lint`、`npm run build` 均通过，生产构建生成 **55/55** 静态页面并准备 standalone，日志无 warning。无 Prisma/schema、部署参数或账套业务 API 变化。测试报告 `测试报告-v2.1.13.md`。
* **验收边界**：本轮不连接生产数据库/远端环境，不运行 PostgreSQL 登录 API 集成或真实浏览器关闭页实测。pagehide 只能 best-effort；session-only Cookie 与既有服务端校验构成浏览器关闭后的主要保护，若浏览器启用了“恢复上次会话”，行为还取决于其对会话 Cookie 的恢复策略。
* **发布交付**：测试报告 `JH-ERP-v2.1.10-next-work/测试报告-v2.1.13.md`；源码 ZIP `JH-ERP-v2.1.13.zip`；条目、版本一致性、旧测试报告与本地数据排除规则、文件大小及 SHA-256 核验记录 `JH-ERP-v2.1.13-release-verification.txt`。

## v2.1.13 Capacitor 9 iOS/iPadOS 客户端 Build 1（2026-12-03）

* **基线与版本**：以正式服务端/电脑版 v2.1.13 为基线，服务器版本保持不变。根 `package.json` / `package-lock.json`、移动端 package/lockfile、Capacitor User-Agent、桥接 `APP_VERSION` 与 Xcode Debug/Release `MARKETING_VERSION` 均统一为 `2.1.13`；Xcode `CURRENT_PROJECT_VERSION` 默认值为 `1`。Bundle ID `com.jherp.mobile`，最低 iOS 16，无数据库 schema 变化。当前 iOS 发布标签为 `ios-v2.1.13-1`；以后 App marketing version 跟随服务端/电脑版，iOS build number 放在 `ios-v<版本>-<构建号>` 标签末尾（例如基础版本 v2.1.14 的首个 iOS build 为 `ios-v2.1.14-1`）。
* **App 架构与服务器设置**：`mobile/` 使用 Capacitor 9；设置页、错误页与原生桥接脚本内置，`mobile/scripts/build-mobile-ui.mjs` 从服务器页面生成独立 `/erp/` 静态 UI，只将 `/api/...` 请求代理到用户填写的服务器地址。首开可输入地址并测试 `/api/health`，可在 App 内随时切换服务器，外链交系统浏览器。静态导出仅在临时目录禁用 Next.js request CSP nonce；服务器动态 CSP nonce 与逐请求校验保持不变。
* **原生能力**：销售开单、进货、盘点、商品列表搜索、商品编辑条码格提供相机扫码按钮，识别 EAN-13、EAN-8、UPC、Code 128、Code 39 和 QR，并复用业务输入/选品流程；原生扫码 `hint: 17` 是插件 ALL 类型集合，具体码制仍需真机复验。PDF/图片交系统分享面板；服务器生成的矢量 PDF 交 iOS 打印面板（AirPrint），只有打印成功回调才标记为已打印；登录令牌存于 iOS Keychain。
* **移动认证与安全边界**：`src/lib/mobile-client.ts`、`src/proxy.ts` 与 App 桥接对固定 Capacitor Origin、`X-JH-Client`、UA、预检方法/请求头与 Bearer 会话令牌执行校验；iPad 同样按手机/平板类别统计并服从移动并发上限。Origin、UA、`X-JH-Client` 是跨域与类别识别信号，不是不可伪造的 App 安装/硬件证明；任意可自定义 HTTP 请求头的非浏览器客户端都能伪装类别，所有业务 API 仍要求有效账号会话令牌与服务端权限校验。当前移动会话有效期 12 小时且无 refresh 流程，过期后需重新登录；若未来要求抗伪造的设备身份，应另行设计设备密钥/App Attest 等机制，不能把现有标记当作证明。
* **macOS 工作流与首次编译修复**：`.github/workflows/ios.yml` 仅监听推送的 `ios-v*` 标签，无手动触发入口；要求 tag 形如 `ios-v<版本>-<正整数构建号>`，并校验根包、移动端包、Xcode marketing version 一致，标签后缀写入 `CURRENT_PROJECT_VERSION`，归档后再校验 Bundle ID、marketing version 与 build number。先前误推的 `v2.1.14` run `46997197286` 已结束失败且没有创建 Release；仅由本任务创建的本地/远端 `v2.1.14` 标签已删除。Xcode 首次编译发现 `CAPPluginCall.options` 是可选字典，已将 `JHNativePlugin.swift` 改为 `call.options ?? [:]`。正确标签 [`ios-v2.1.13-1`](https://github.com/FinalForever/ERP/releases/tag/ios-v2.1.13-1) 触发 Actions run [`46999153256`](https://github.com/FinalForever/ERP/actions/runs/46999153256)，macOS 版本校验、静态 UI、Capacitor sync、Xcode Archive、归档元数据校验、IPA 打包/zip 校验、Actions artifact 与 Release 发布全部成功。Release 资产 `JH-ERP-iOS-v2.1.13-1-unsigned.ipa`（1,111,790 bytes，SHA-256 `297c44237af848bec4033eed969acfda4ee05e540b42c2f481ac70205dd8eeaf`）；[直接下载](https://github.com/FinalForever/ERP/releases/download/ios-v2.1.13-1/JH-ERP-iOS-v2.1.13-1-unsigned.ipa)。未签名 IPA 不能直接安装或提交 TestFlight/App Store。
* **本地验证**：`npm run test:unit` 通过，TypeScript **358/358**、Node.js **27/27**，合计 **385/385**；`npm run typecheck`、`npm run lint`、`npm run build:mobile-ui` 通过，静态生成 `/`、`/login`；版本脚本在临时 Xcode 工程副本验证成功，可写入 App v2.1.13 / build 1。未生成或提交测试报告。
* **验收边界与交付排除**：GitHub macOS Archive/IPA 构建已成功；当前 Sandbox 为 Linux，不能运行 Xcode，也未做 iPhone/iPad 真机扫码、分享目标、Keychain 与 AirPrint 验收，后续仍需在签名测试设备上实测。提交时排除 `mobile/www/erp/`、`node_modules`、`.next`、测试报告/测试数据/实机证据、`.env` 与签名密钥；不把未签名或已签名 IPA、构建产物纳入源码提交。

## v2.1.13 Capacitor 9 iOS/iPadOS 客户端 Build 3 设置流程修复（2026-12-03）

* **基线与版本**：从仓库 `FinalForever/ERP` 最新 `main` 继续，基线提交 `c96fb3d4c7c42c7de87aa6d158b9d428dc541476`。服务器/电脑版与 iOS marketing version 保持 `2.1.13`；Xcode Debug/Release build number 更新为 `3`，目标 iOS 专用标签为 `ios-v2.1.13-3`。无业务 API 或数据库 schema 变化。
* **根因与修复**：`mobile/ios/App/App/JHNativePlugin.swift` 的 `requireLocalPage` 曾要求 WKWebView 当前路径必须为 `/`、空路径或 `/index.html`，没有使用原生设置流程状态；设置页仍可见但 WebView 保留登录页等本地路径时，`testServer`/保存预检会误拒绝。`mobile/ios/App/App/ServerStore.swift` 新增 `canConfigureServerAddress`，仅在尚未配置服务器或原生明确打开设置时授权；原生 guard 同时校验 Capacitor scheme、localhost 和该状态，不再按固定路径误判。其他敏感桥接页面的原有路径校验不变。
* **回归覆盖**：`mobile/tests/setup-flow.test.mjs` 覆盖首次输入、测试连接、保存并进入、以旧本地登录路径重新打开设置、切换服务器后再次测试/保存，以及授权拒绝/异常后的按钮恢复和重试。`node --test mobile/tests/*.test.mjs` **5/5 通过**。
* **构建与边界**：`npm run build:mobile-ui` 成功，生成静态 `/` 与 `/login`；`npx cap sync ios` 成功，Capacitor 插件同步完成；`git diff --check` 通过。任务环境没有 Xcode/macOS，本地未运行 Xcode Archive 或真机验收，不能将以上结果表述为 iOS 编译或真机通过；目标标签的 GitHub Actions 结果应单独核验。未生成或提交测试数据、测试报告、签名材料或 IPA；未签名 IPA 仅作为 iOS GitHub Release 资产。
* **文档与发布约束**：同步更新 `mobile/README-移动端.md` 的当前 build/标签说明并清除旧 Build 1 当前标签文案。只推送 `ios-v2.1.13-3` 触发 iOS 工作流，不创建或推送服务端发布标签。
* **CI/Release 最终核验**：专用标签 `ios-v2.1.13-3` 触发 [GitHub Actions run 47013316599](https://github.com/FinalForever/ERP/actions/runs/47013316599)，目标提交为 `8331759554bc7764a35044c0b007c94a966d62e3`，版本/标签校验、静态 UI、Capacitor sync、Xcode Archive、归档元信息校验、IPA 打包/校验、artifact 上传与 Release 发布全部成功。Release [`ios-v2.1.13-3`](https://github.com/FinalForever/ERP/releases/tag/ios-v2.1.13-3) 只含 `JH-ERP-iOS-v2.1.13-3-unsigned.ipa`（1,113,156 bytes，SHA-256 `a122a95299c96962e1376d6117328034aed1673af2e6de3478302c1b38bc2f18`）；[直接下载](https://github.com/FinalForever/ERP/releases/download/ios-v2.1.13-3/JH-ERP-iOS-v2.1.13-3-unsigned.ipa)。以上为云端 Xcode 构建验证，不代表已完成签名或 iPhone/iPad 真机验收。


## v2.1.13 iOS Build 4 首配启动与设置授权修复（2026-12-03）

* **基线与目标**：从仓库 `FinalForever/ERP` 最新 `main`（基线 SHA `f73fb2a71a1ef53604bcc524fe26a803bc90388b`）继续。服务端/电脑版版本保持 `2.1.13`；iOS marketing version 保持 `2.1.13`，Xcode Debug/Release build number 改为 `4`，目标标签仅为 `ios-v2.1.13-4`。
* **实际复现链路与根因**：用户确认路径为“首次配置页输入服务器 → 保存并进入 → 仍返回带当前服务器地址的配置页 → 再保存时显示连接失败授权文案”；首次保存后的正确落点是账套登录页。`ServerStore.save()` 确实保存服务器 origin、关闭设置态并触发 SwiftUI/Capacitor Bridge 重建。Build 3 将 `ServerStore.activeServerURL` 设为 `capacitor://localhost/erp/`；但锁定依赖中的 Capacitor iOS `Router.route(for:)` 对没有扩展名的路径统一返回 `basePath + "/index.html"`，所以启动 URL `/erp/` 实际命中 `mobile/www/index.html`（根设置页），而非 `mobile/www/erp/index.html`。根设置页随后显示已保存 origin 与“返回当前服务器”。此时 `canConfigureServerAddress` 已为 false；再次 `testServer` 在原生 `requireLocalPage` 被拒绝，尚未执行 `/api/health` 的 `URLSession` 请求；`setup.js` 又把拒绝结果包装成“连接失败”，误导为网络故障。
* **启动和静态路由修复**：`ServerStore.activeAppStartPath` 只在服务器已保存且不处于设置态时返回 `erp/index.html`。`JHBridgeViewController.instanceDescriptor()` 保留默认本地 `serverURL`（设为 `nil`），并将 `appStartPath` 设为该相对文件路径；Capacitor 的 `appStartFileURL`/`appStartServerURL` 因而分别指向内置 `www/erp/index.html` 和 `capacitor://localhost/erp/index.html`。另加入 `JHStaticExportRouter`：将 `/erp/`、`/erp/login/` 等无扩展名静态导出目录映射到各自的 `index.html`，不再回到根设置页。`MobileBootstrap` 对未登录响应的既有 401 重定向 `/erp/login/` 因此落到 `www/erp/login/index.html`，符合首次保存后进入账套登录页的预期。
* **设置页权限与错误呈现**：在原生 `instanceDescriptor()` 选择启动路由时捕获本次 Bridge 是否为设置页，并在 `capacitorDidLoad()` 将该权限传给当前插件实例。`requireLocalPage` 同时要求该实例确由设置路由创建且 `ServerStore` 仍允许配置，不再读取可能滞后的 `WKWebView.url` 作二次授权判断。拒绝时返回专用 `SERVER_SETTINGS_PAGE_REQUIRED` 错误码，设置页单独提示“设置页状态已失效”，不再附带网络检查建议。
* **上游依据**：工作区安装的 `@capacitor/ios` 源码中，`CAPBridgeViewController.loadView()` 先调用 `instanceDescriptor()`，再构造当前 Bridge 并调用 `capacitorDidLoad()`；`loadWebView()` 加载 `appStartServerURL`。同版本 `CapacitorRouter.route(for:)` 的无扩展名回退规则是上述根因的直接证据；`CapacitorBridge.registerPluginInstance(_:)` 将插件实例挂到当前 Bridge。这些具体源文件为 `mobile/node_modules/@capacitor/ios/Sources/Capacitor/CAPBridgeViewController.swift`、`Router.swift` 与 `CapacitorBridge.swift`。
* **回归和发布配置**：移动端回归 **6/6** 通过，覆盖首次保存启动路径、`/erp/login/` 文件路由、原生 Bridge 实例授权、错误码呈现与按钮恢复；`node --check` 和 `git diff --check` 通过。`.github/workflows/ios.yml` 移除重复的 Actions artifact 上传步骤，仅保留用户授权的未签名 IPA GitHub Release 附件；不改服务器包版本，也不创建服务端 release 标签。
* **验证边界**：本轮测试包含 JS bridge mock 与源码契约断言，不能替代 iOS 真机验收，也不宣称 mock 就是真实修复证明。Sandbox 为 Linux，缺少根目录 Next.js 依赖、`xcodebuild` 与 `swiftc`，因此本地无法生成完整静态 UI 或编译 Swift。推送专用标签后以 GitHub macOS Actions 的 Xcode Archive/Release 结果验证编译和 IPA 打包；首次安装后的真实 iPhone 页面路由仍须用户设备实测。未修改生产服务器，未生成/提交测试报告、测试数据、实机证据、IPA、签名材料或密钥。
* **交付约束**：源码提交仅含 iOS 源码、测试、README、handoff 与 iOS workflow/build 配置；只推送 `ios-v2.1.13-4`，不推送 `main`、`v2.1.13` 或任何服务端发布标签。

## v2.1.13 iOS Build 5：登录前 Load failed 及 App 内导航/导出修复（2026-12-03）

* **基线**：标签 `ios-v2.1.13-4` 所在提交 `7550138`（Build 4 未合入 main），本次一并合入 `main`。服务端/电脑版与 App marketing version 均保持 `2.1.13`，Xcode build number 改为 `5`，iOS 标签 `ios-v2.1.13-5`。
* **Load failed 根因一（App）**：`mobile/www/erp-mobile-bridge.js` 的 `routeApiUrl` 先以 `capacitor://localhost` 解析 `/api/...`，再给 `URL.protocol` 赋值 `https:`。URL 规范禁止非特殊协议（`capacitor:`）与特殊协议互转，WebKit 静默忽略该赋值，请求实际发往 `capacitor://<服务器域名>/api/auth/me`，`fetch` 抛 `TypeError: Load failed`。原生「测试连接」走 URLSession，所以显示成功。改为 `new URL(path + search, 服务器 origin)` 重建。
* **Load failed 根因二（服务端）**：`src/lib/mobile-client.ts` 仍是初版的 `2.1.14` 标识，App 发送 `JHERPMobile/2.1.13 (iOS)`，CORS 预检 403。改回 `2.1.13`，并新增测试校验服务端标识与 `mobile/package.json`、`capacitor.config.json`、桥接 `APP_VERSION` 一致。
* **登录/退出后落回设置页**：`navigateWithFullReload('/')`/`('/login')` 在 App 内跳到 `capacitor://localhost/` 或 `/login`，被 CapacitorRouter 回退到根设置页。`src/lib/full-page-navigation.ts` 在 `NEXT_PUBLIC_MOBILE_APP=1` 静态构建中改为 `/erp/`、`/erp/login/`（登录成功、退出、会话失效三处共用）。
* **App 内导出/下载**：Excel 导出（`window.location.href`）、对账/财务导出（`window.open`）、导入模板与导出记录链接（`<a href="/api/...">`）会把 WebView 整页导航到 `/api` 本地路径，落回设置页；全量备份与打印模板 JSON 的 `<a download>` 在 WKWebView 中无效。桥接新增 `downloadFile()`：带 Bearer 拉取附件、按 `Content-Disposition` 取文件名、交 `shareFile` 系统分享面板；并拦截 `/api` 链接点击、`window.open('/api/...')` 与 blob/data 下载链接。`SalesOrderListView` 改用 `openApiDownload()`；服务端 CORS `Access-Control-Expose-Headers` 增加 `Content-Disposition`。
* **UI**：`MobileServerSwitchButton` 传入自定义 className 时丢失 `inline-flex`，图标与文字分两行（连接失败页可见）；改为始终保留弹性布局。
* **验证**：`node --test mobile/tests/*.test.mjs` 12/12（新增 `app-navigation-download.test.mjs`，在 vm 中实际执行桥接脚本）；`tests/mobile-client-cors.test.ts` 4/4、`tests/full-page-navigation.test.ts` 2/2（Node strip-types 单独运行）。Sandbox 无根依赖/Xcode，完整 `npm run test:unit`、类型检查与 Archive 以 GitHub Actions 为准，仍需真机验收。
* **部署**：服务端须重新部署（`docker compose up -d --build`）后再安装 Build 5。

## v2.1.13 iOS 客户端登录后「Load failed」修复（2026-12-03）

* **现象**：App 设置页「测试连接」成功（原生 URLSession 请求 `/api/health`，不经 CORS），保存并进入系统后 `/erp/` 首页报「暂时无法连接服务器 · Load failed」。
* **根因**：`8776373` 把 App 版本统一回 `2.1.13` 时遗漏了服务端 `src/lib/mobile-client.ts`，其中 `MOBILE_IOS_CLIENT_ID` / `MOBILE_IOS_USER_AGENT_MARKER` 仍为 `2.1.14`。App 实际发送 `JHERPMobile/2.1.13 (iOS)` UA，`src/proxy.ts` 的 CORS 预检校验失败返回 403，WKWebView `fetch('/api/auth/me')` 抛出 `TypeError: Load failed`。
* **修复**：服务端常量改回 `jh-mobile-ios/2.1.13` 与 `JHERPMobile/2.1.13 (iOS)`；`tests/mobile-client-cors.test.ts` 新增一致性测试，校验服务端标识与 `mobile/package.json`、`mobile/capacitor.config.json`、`mobile/www/erp-mobile-bridge.js` 的版本一致，防止以后再漂移。
* **部署**：仅需重新构建/部署服务端（`docker compose up -d --build`），App 无需重新打包。以后升级 App 版本号时须同步修改 `src/lib/mobile-client.ts` 并部署服务端。

## v2.1.13 iOS Build 6：App 内置原生风格移动端界面（2026-12-03）

* **基线与分支**：从 `origin/main`（`ca052ad`，含 Build 5）新建 `feat/mobile-native-ui`，以草稿 PR 合入 main。服务端/电脑版与 App marketing version 保持 `2.1.13`，Xcode `CURRENT_PROJECT_VERSION` 改为 `6`，iOS 标签 `ios-v2.1.13-6`；不推 main、不建服务端发布标签。
* **架构**：新增 `mobile/app`（Vite 7 + React 19 + TypeScript，hash 路由 `#/sales` 等），构建产物输出 `mobile/www/erp/`，启动文件仍为 `erp/index.html`（`ServerStore.activeAppStartPath` 与 `JHStaticExportRouter` 不变，资源均为带扩展名的 `erp/assets/*`）。不再把电脑版 Next.js 做静态导出打进 App；`mobile/scripts/build-mobile-ui.mjs` 改为「tsc 类型检查 + vite build」，只依赖 `mobile/node_modules`（vite/react/html-to-image/typescript 为 mobile devDependencies，lockfile 含 darwin 平台的 rollup/esbuild 可选包），根 `build:mobile-ui` 去掉 `prisma generate`；删除不再使用的 `mobile/scripts/csp-nonce-static.tsx`。CI 工作流无需改动。
* **复用服务端仓库前端模块**：通过相对路径/别名复用 `src/lib/mobile-bridge.ts`（normalizeScanText、findExactBarcodeMatch、scanWithMobileCamera）、`src/components/print/PrintRenderer.tsx` + `src/lib/print-template.ts`（打印模板，`next/image` 映射到 `mobile/app/src/shims/next-image.tsx`）、`src/lib/export-html.ts`、`src/lib/csp-nonce.tsx`、`src/lib/image-variant-url.ts`。依赖 Prisma 生成枚举的 `order-units.ts` 未直接导入，单位/价格/合计规则在 `mobile/app/src/lib/order-lines.ts` 按原逻辑复刻（文件头注明对应来源，修改原规则时需同步）。
* **API 与原生桥**：界面只请求相对 `/api/...`（`lib/api.ts`，仅附 `Content-Type`，符合 CORS 预检白名单）；由既有 `erp-mobile-bridge.js` 改写到服务器地址并附 `Authorization: Bearer`、`X-JH-Client`，登录响应里的 `mobileToken` 仍由桥写入 Keychain。界面中除 `lib/bridge.ts` 外不直接调用 Capacitor，原生能力全部走 `window.erpMobile`，Android 壳可直接复用。401（非登录接口）视为会话失效/被踢下线，回到 `#/login`。
* **页面**：底部 首页/分析/我的；首页关键数据（今日/本月销售额、毛利、眼睛隐藏金额、更新于）、销售开单/商品查价大按钮、9 宫格、库存预警提示与最近单据；功能列表（销售/进货/库存/资金分组，仅列服务器支持的模块，无套餐、组装拆分）；销售单列表（销售/报价/退货、搜索+扫码、筛选抽屉：昨日/今日/上月/本月+日期区间、客户、业务员、制单人、收款状态、开票状态、隐藏作废）、开单/改单（类型切换、默认零售客户、业务员、选商品/扫码添加、多单位、多规格、行/整单折扣、运费、抹零、实收与结算账户、草稿、PUT 带 expectedUpdatedAt）、单据详情（打印/PDF/图片/开票标记/作废/编辑）；商品列表（类别/排序/低库存、扫码直达）、详情（规格、库存流水）、新增编辑（单规格完整字段，多规格仅基础资料）；客户/供应商列表、详情、编辑；进货单列表、详情（打印/作废）、新建；库存查询、盘点（扫码每次 +1、提交盘点单）、库存预警；收付款（列表、新建、按单核销自动分配）、日常收支、资金流水、账户、对账（客户/供应商、明细、导出 Excel）；商品查价（客户上次价/专属价/历史区间）；分析（经营利润=毛利+其他收入−其他支出、总收入、总支出、近 7/30 天 SVG 折线、进货统计、热销商品）；我的（店铺、员工、在线设备与踢下线、消息中心=库存预警/客户欠款提醒、设置、切换服务器、退出登录、App 版本）；登录（主账号/用户名/密码/TOTP，记住账号不存密码，切换服务器）。
* **打印/分享**：离屏渲染电脑版同一打印模板 → `serializeElementWithComputedStyles` → `/api/export/pdf` 服务器矢量 PDF → `erpMobile.printPdf`（AirPrint，成功后 PATCH printStatus）或 `sharePdf`；图片用 html-to-image 2x PNG → `shareImage`。桥会把 `/api/uploads` 图片换成 blob:，提交 PDF 前由 `restoreProtectedImageSources` 还原为 `/api/uploads/...`，服务器才能内联印章与商品图。
* **扫码**：桥 `hint: 17` 在 `@capacitor/barcode-scanner` 4.0.0 中映射到 OSBarcodeLib `unknown`，即识别全部码制（含 EAN-13/8、UPC-E、Code128/39、QR），无需修改原生配置。扫码与「8 位以上数字回车」统一走 `lib/scan.ts resolveBarcode`（销售=quick-price suggest+客户，进货=for=purchase，盘点=/api/products），额外兼容辅助单位条码与 UPC-A 前置 0。
* **手机/平板计数核查**：`isTrustedMobileRequest` 要求 Origin `capacitor://localhost` + `X-JH-Client: jh-mobile-ios/2.1.13` + UA 标记；`classifyDevice` 正则含 `mobile`，`JHERPMobile/...` 标记本身即命中，iPhone、iPad（移动或桌面内容模式）均计为 MOBILE；浏览器/PWA/Windows 不受影响。正则中遗留的 `jherpmobile\/2\.1\.14 \(ios\)` 分支冗余但无害，本次未改服务器。
* **服务器改动**：无（零服务端代码改动，无需重新部署 https://erp.example.com）。已知限制：`/api/auth/me` 不返回员工细粒度权限，App 对员工默认显示入口，由服务端 403「权限不足」提示；供应商无单条查询接口，编辑页按列表检索；销售趋势按天调用 `/api/sales` 汇总（并发 6，历史日缓存）。
* **验证**：`node --test mobile/tests/*.test.mjs` 30/30（新增 `mobile-app.test.mjs` 18 项：API 客户端、401/403/网络错误、文件名解析、路由与守卫、扫码匹配与查询接口、全码制配置、开单计算、核销分配、日期、vm 中执行原生桥验证请求头、UA 分类、PDF 图片还原、平台无关约束、构建配置）；`tests/mobile-business-integration.test.ts` 4/4（更新为新构建断言）；`mobile/app` tsc 严格模式通过并 Vite 构建成功。另用 Headless Chromium + 模拟 API 冒烟 17 个页面无运行时错误（Sandbox 无中文字体，截图未入库）。iOS 编译、真机扫码/分享/AirPrint 以 GitHub Actions 与真机验收为准。

## v2.1.13 iOS Build 7：商品编辑重做、分享预览、吸顶工具条、整单折扣率、店铺信息编辑（2026-12-03）

* **基线与分支**：继续 `feat/mobile-native-ui`（Build 6 提交 `89f8a7b`，草稿 PR #2）。服务端/电脑版与 App marketing version 保持 `2.1.13`，Xcode `CURRENT_PROJECT_VERSION` 改为 `7`，iOS 标签 `ios-v2.1.13-7`；不推 main、不建服务端发布标签。
* **新增/编辑商品**（`mobile/app/src/pages/ProductEditor.tsx`，纯逻辑 `lib/product-form.ts`）：顶栏 ✕ / 标题 / 保存（未保存离开先确认）；「扫码录入」与条形码行扫码按钮先按 `/api/products?q=` + `matchBarcode` 查重（主条码、规格条码、辅助单位条码、UPC-A 前置 0），已存在则提示并可打开该商品；分组白卡片：商品名称（必填）、编号/货号、商品分类（选择已有或输入新分类；服务器无分类接口，按 `sortBy=category` 取一页汇总）、图片（`<input type=file accept=image/*>` 拍照/相册 → 长边 ≤1600 转 JPEG → `POST /api/uploads` multipart，最多 5 张）、单位（常用单位 + 自定义）、条形码（自动生成 = 店铺 `barcodePrefix`（默认 690）+ 随机数 + EAN-13 校验位）、多规格开关置灰「请在电脑端设置」、规格；价格（¥）进货价（仅管理员）/零售价/批发价；库存：初始库存、初始成本（仅新增；初始成本仅管理员，留空按进货价）、库存预警（开关 + 数量）；备注 0/200；可折叠「更多信息」：供应商（供应商选择器）、品牌、重量、产地、税收分类编码。只提交 `createProductSchema` / PATCH 真实支持的字段（测试逐项对照服务器源码）。编辑多规格商品只提交基础资料，不覆盖规格条码与价格。未做 AI 批量录入。
* **分享预览**（`components/DocumentActions.tsx`、`ZoomViewer.tsx`、`lib/pdf-preview.ts`、`lib/order-summary.ts`）：销售单/报价/退货与进货单详情底部为「打印」（AirPrint，不变）+「分享」。分享面板：单据（文字版，`navigator.share`，不支持时复制到剪贴板）/ 图片 / PDF 页签；「当前模版：名称（宽×高mm）」+「更换模板」（`/api/print-templates?docType=` 列表）；图片页签预览即将分享的同一张 2x PNG；PDF 页签先由服务器 `/api/export/pdf` 生成 PDF，再用 `pdfjs-dist@4.10.38` legacy 构建在 App 内逐页渲染（按需动态加载；先导入 worker 模块使 pdf.js 走主线程 fake worker，避免 capacitor:// Worker 与 CSP 问题；`isEvalSupported:false`；最多预览 10 页并显示总页数）；pdf.js 渲染失败时仍可分享 PDF。点击预览全屏，双指捏合缩放（1–5 倍，焦点保持）、双击放大、按钮缩放。底部「分享」调用 `erpMobile.shareImage` / `sharePdf`（系统分享面板，可选微信）。导出前等待受保护图片由原生桥占位图换成 blob:（`lib/image-ready.ts`），避免 Logo/印章缺失。
* **吸顶工具条**：`Page` 用 ResizeObserver 把顶栏实际高度（含安全区）写入 `--page-header-h`；新 `StickyBar`（`position: sticky; top: var(--page-header-h)`，不透明背景，吸附后加阴影）用于开单/改单（销售、退货、报价）、进货开单与盘点的「选择商品 / 扫码添加」。
* **整单折扣率**：销售单详情总是显示「整单折扣率 x%（n 折）」，有折扣时显示「整单优惠」「折后金额」，存在抹零时显示「抹零」（= 折后金额 + 运费 − 应收）；字段均来自 `/api/sales/:id`（`goodsAmount/discountPercent/discountedAmount/freightAmount/receivableAmount`）。开单页标签改为「整单折扣率%」并显示整单优惠。进货单模型无整单折扣字段，不显示。
* **店铺信息**（`pages/ShopEdit.tsx`，路由 `#/settings/shop`）：设置页与「店铺管理」对 `role=ADMIN` 显示入口；编辑店铺名称、联系电话、店铺地址、Logo、印章（PNG 保留透明），只提交变化字段到电脑版同一接口 `PATCH /api/settings`（服务器 `requireAdmin`）；收到 403 显示「权限不足」并切换只读。保存后用响应刷新 App 内 settings（打印抬头即时生效）。主账号/邮箱、打印模板、业务参数仍在电脑版修改。
* **修复**：底部抽屉（`Sheet`，含选模板、确认框）和全屏预览改用 `createPortal` 挂到 body——此前从 `position: sticky; z-index` 的底部操作栏内打开的抽屉处于其层叠上下文中，会被顶栏（z-index 20）盖住（Build 6 单据详情「切换模板」即受影响）。
* **服务器改动**：无。
* **验证**：`node --test mobile/tests/*.test.mjs` **45/45**（新增 `build7-features.test.mjs` 15 项；更新 `mobile-app.test.mjs` 中商品编辑扫码与 Xcode build 号断言）；`mobile/app` tsc 严格模式与 Vite 构建通过（pdf.js 为独立按需 chunk）。Headless Chromium + 模拟 API 冒烟（`work/pwtest/smoke7.mjs`，不入库）：开单 4 行后滚动，工具条 top=61px 与顶栏底边重合；详情显示 整单折扣率 90%（9 折）/整单优惠 −¥13.20/抹零 ¥0.80；分享面板图片预览 1 张、真实 2 页 PDF 渲染为 2 张预览图、全屏放大至 150%；新增商品自动生成 EAN-13 并 POST 正确字段；店铺信息 PATCH 只含变化字段，403 显示权限不足；无运行时错误。根目录 `tests/mobile-client-cors.test.ts` 在 Sandbox 中因缺根依赖失败（基线同样失败，与本次无关）。真机扫码、相机/相册上传、系统分享到微信、pdf.js 在 iOS 16 WKWebView 的表现仍需签名设备实测。
* **已知限制**：多规格/多单位仍需电脑端设置；分类没有独立接口，只能从已加载商品汇总；`/api/auth/me` 不含细粒度权限，店铺信息入口按 ADMIN 角色显示；pdf.js legacy 构建官方面向较新 Safari，iOS 16 早期小版本若渲染失败会提示并仍可分享 PDF；文字分享在 WKWebView 不支持 `navigator.share` 时退化为复制。

## v2.1.14 打印动态分页、针式纸精确页高、模板编辑器参考线/独立缩放、iOS 设置（App v2.1.14 Build 1，2026-12-03）

* **版本**：服务端/电脑版与 App marketing version 由 2.1.13 递增到 `2.1.14`（根/移动端 `package.json` 与 lockfile、`src/lib/mobile-client.ts` 客户端标识 `jh-mobile-ios/2.1.14` 与 UA `JHERPMobile/2.1.14 (iOS)`、`mobile/capacitor.config.json`、`mobile/www/erp-mobile-bridge.js` `APP_VERSION`、Xcode `MARKETING_VERSION`）；Xcode `CURRENT_PROJECT_VERSION` 重置为 `1`，iOS 标签 `ios-v2.1.14-1`；Windows 客户端包按自身惯例 1.2.3 → `1.2.4`（`desktop/main.js` 打印 CSS 变化）。服务端版本标签 `v2.1.14` 仅作版本标记，仓库当前只有 `ios.yml`（`ios-v*` 触发），推送 `v2.1.14` 不触发任何工作流。`feat/mobile-native-ui`（含 Build 6/7）合并入 `main`。**App 2.1.14 只被 v2.1.14 服务器识别，必须重新部署服务器。**
* **打印动态分页（`src/lib/print-template.ts`、`src/components/print/PrintRenderer.tsx`）**：根因是不固定行数时 `rowsPerPage = floor((表格框高 − 表头/小计/合计行) / 行高)`，表格框按编辑器 2 行预览绘制（约 30mm）时每页只有 2 行。现在 `dynamicRowsCapacity()` 从表格顶部开始按「表格实际高度（`expectedPrintTableHeightMm`：表头 + n 行 + 本页小计 + 合计）+ 表格下方随动内容」逐行试排，直到碰到固定页脚（页码/页数元素、页脚分隔线以下元素）或纸张可打印底边；`splitDynamicRows()` 非末页排满、末页至少 1 行、不产生空白页；非末页的随动内容按 `repeatFooter` 决定（与原行为一致）。`computeDynamicFooterLayout()` 统一计算表格下方元素偏移：与表格设计框重叠的元素随表格底边平移，其余按自上而下顺序紧随上方内容，保持原间距但超过 `DYNAMIC_ATTACH_GAP_MM = 8` 的空白压缩为 8mm（备注/签收人不再「钉」在底部）。渲染器首帧用推算高度（`sheet.expectedTableHeightMm`），测量到 DOM 实际高度后以实测为准；固定行数模式完全不变。旧 `calculateDynamicPrintFooterOffsetMm/shouldMoveDynamicPrintFooterElement` 保留导出。编辑器选项改名「固定行数和行高」并附动态模式说明。
* **纸张精确尺寸**：`PAPER_PRESETS` 与内置模板改为 二等分 241×139.7（9.5×5.5in）、一等分 241×279.4、三等分 241×93.1（DB `Decimal(6,1)`，11/3in≈93.133）、A4 210×297。`exactPaperHeightMm/withExactPaperSize` 把旧模板 ±1mm 内的 140/280/93 校正为精确值（自定义与 A4 不变），在模板 GET 接口、PrintRenderer、编辑器、模板管理、PrintOrderModal、App `loadTemplates` 中应用。`src/lib/print-layout.ts` 新增 `cssMm/printSheetSizeCss/pdfPageCss`：服务器矢量 PDF（Chromium `--print-to-pdf`，CLI 默认采用 CSS `@page` 尺寸）写入 `@page { size: 241mm 139.7mm; margin: 0 }` 并以毫米强制每个 `.erp-print-sheet` 的宽高（快照中的计算像素值不再决定页高）；浏览器 iframe 打印与 Electron `print-html`/`export-pdf` 同样注入毫米页高（Electron 仍以微米 `pageSize` 与 `landscape:false` 出纸，浏览器打印仍不写 `@page size` 以免驱动自动旋转）。实测（headless Chromium 159 `--print-to-pdf`）：旧值 140mm → MediaBox 396.96pt（比 139.7mm 连续纸每页多 0.3mm）；139.7mm → 396pt；快照高 528.4px 且无毫米覆盖时 3 页单据输出 6 页（溢出产生空白页），加覆盖后 3 页。
* **模板编辑器（`src/components/print/PrintTemplateEditor.tsx`，纯函数 `src/lib/print-editor-geometry.ts`）**：智能参考线/吸附 `snapMove/snapResize/guidesFor`（其他元素左/中/右、上/中/下，纸张中心线，内容区=针式纸 14mm 孔边+页边距的边与中心线，标尺固定参考线；阈值约 6 屏幕像素，Alt 临时关闭；吸附优先于网格）；工具栏「参考线吸附」「标尺」开关与「清除参考线」；上/左毫米标尺拖出固定参考线，标尺上的小三角可拖动、双击或拖出纸张删除，存于 `layoutJson.guides {v,h}`（打印忽略；创建/导入接口 zod 已放行，PATCH 原样保存）；`resizeRect/handlesForType`：8 个控制点（n/s 只改高、e/w 只改宽、四角自由、Shift 保持比例；`line_h` 仅 w/e，`line_v` 仅 n/s）；右侧「位置与尺寸 (mm)」X/Y/宽/高输入（表格在「表格设置」页签也有）；排列 `alignRects/distributeRects/centerGroupOnPage`：单选相对内容区、多选相对外包框，≥3 个等距分布，页面水平/垂直居中（多选整体平移）。拖动后忽略浏览器补发的 click，选中与控制点不再丢失。文字对齐按钮加了 title 区分。
* **iOS App**：`ShopEdit.tsx` 与 `lib/shop-settings.ts` 移除印章（`SHOP_FIELDS` 不再含 `shopStampUrl`，DB 字段保留；电脑版设置本就无印章入口，模板编辑器中的「图片/印章/二维码」是普通图片元素，未改）；`lib/app-prefs.ts` 本机偏好 + 设置页「显示设置 → 商品详情显示库存流水」（默认关，关闭时 `ProductDetailPage` 不请求 `/api/inventory?tab=logs`）；`pages/AuditLogs.tsx` + `lib/audit-logs.ts`，路由 `#/settings/audit-logs`，入口仅 ADMIN；参数与服务器一致（`startDate/endDate/userId/category/q`，`pageSize=20`，服务器只接受 20/50/100），模块选项与电脑版 `AuditLogsView` 相同，动作名用 `src/lib/audit-action-labels.ts`，403 显示「权限不足」。
* **验证**：`node --test mobile/tests/*.test.mjs` **62/62**（新增 `v2.1.14-features.test.mjs` 17 项：6 行一页/40 行分页/固定行数不变/分页切分/纸张尺寸与校正/@page 与毫米页高/参考线吸附各方向与中心/独立缩放与 Shift/排列分布居中/编辑器接入/去印章/库存流水开关/操作日志）；根目录 TypeScript 测试 **362/362**、Node.js **27/27**（更新 `print-dynamic-footer.test.ts`、`mobile-client-security.test.ts`）；`npm run typecheck`、`eslint src`、`mobile/app` 严格 tsc 与 Vite 构建通过。Headless Chromium 渲染（`work/printdemo`、`work/pwtest/printshot.mjs`、`editorshot.mjs`，不入库）：复现模板修复前 6 行 3 页/20 行 10 页，修复后 6 行 1 页、20 行 3 页（7/7/6）；编辑器画布 910.86×528.00px = 241×139.7mm，拖动显示 x 中心/页面中心参考线并精确居中（中心 120.5mm），e/s 控制点只改宽/高，数值输入、页面水平/垂直居中、标尺拖出参考线均生效。未在 Sandbox 跑 `next build`。
* **已知限制**：针式打印机驱动里的自定义纸张也须设为 241×139.7mm；三等分受 DB 1 位小数限制为 93.1mm（每 3 页约 0.1mm 偏差）；纸宽保持 241mm（9.5in 实为 241.3mm，宽度不累计误差）；动态分页按「行高」推算，单元格内容不换行（原本就 nowrap），若字体导致行实际更高，渲染器以实测高度定位下方内容但分页行数仍按行高计算。

## v2.1.15 GeoLite2 登录地点、打印编辑器表格框/固定行数行高拆分、Android 客户端与全端统一版本（2026-12-03）

* **基线与分支**：`release/2.1.15` 自 `main` `89f2e38`（v2.1.14）切出，草稿 PR #3 合并回 `main`（merge commit）。发布标签 `v2.1.15`（版本标记，不触发工作流）、`ios-v2.1.15-1`、`android-v2.1.15-1`。
* **统一版本规则（v2.1.15 历史规则，已由后续版本废止）**：当时要求服务端、电脑版、Windows 客户端（`desktop/package.json`，原独立 1.2.x 线 1.2.4 → `2.1.15`）、iOS（`MARKETING_VERSION`）、Android（`versionName`）共用同一版本号。需要同步的位置：根/移动端 `package.json` 与 lockfile、`desktop/package.json`、`src/lib/mobile-client.ts` 的 `MOBILE_APP_VERSION`（派生 `jh-mobile-ios/…`、`jh-mobile-android/…` 与 UA 标记）、`mobile/capacitor.config.json`（iOS/Android `appendUserAgent`）、`mobile/www/erp-mobile-bridge.js` `APP_VERSION`、Xcode `MARKETING_VERSION`、`mobile/android/app/build.gradle` `versionName`。`android.yml` 会逐项校验，iOS 工作流校验根/移动端/Xcode。**该同步规则已废止；当前服务端与 App 版本独立，并以最低兼容版本控制 API 兼容性，参见 `src/lib/mobile-client.ts`。** iOS 构建号写入 `CURRENT_PROJECT_VERSION`（标签后缀）；Android `versionCode = 主×1000000 + 次×10000 + 修订×100 + 构建号`（构建号 1–99，由标签后缀经 `-PjhVersionCode` 传入）。
* **GeoLite2（`src/lib/ip-location.ts`，`mmdb-lib`）**：查找顺序 `GeoLite2-City.mmdb` → ip2region xdb；mmdb 路径默认 `<IP2REGION_DB_DIR>/GeoLite2-City.mmdb`（宿主机 `./geoip/GeoLite2-City.mmdb`，容器 `/app/geoip/`），可用可选环境变量 `GEOLITE2_CITY_DB` 覆盖（`docker-compose.yml`、`.env.example` 已加）。地名优先 `zh-CN`；无匹配、仅国家级（大陆 IP 常见）或读取异常（标记 broken）时回退 ip2region。部署：文件属主 UID/GID 1001、文件 `640`、目录 `750`，替换后 `docker compose restart app`。下载脚本 `scripts/download-geolite2.sh`。测试 `tests/ip-location.test.ts`。
* **打印（`src/lib/print-template.ts`、`PrintRenderer.tsx`、`PrintTemplateEditor.tsx`）**：旧「固定行数和行高」拆为 `固定行数` / `固定行高`（读取时迁移）；不固定行数时编辑器表格框收缩为实际渲染高度（1 行示例 + 1 行空白），下方元素随表格动态附着（编辑器即所打），动态分页按剩余高度精确计算行数；固定行高时每行严格用表格行高、内容不换行省略。测试 `mobile/tests/v2.1.15-print.test.mjs`。
* **Android（`mobile/android`，Capacitor 9 模板 AGP 9.4.1 / Gradle 9.8.2 / compileSdk 37 / minSdk 26 / JDK 21）**：`JHNativePlugin.java`（服务器地址、Keystore 令牌、分享、`PrintManager` 打印、外链）、`ServerStore.java`（公网禁止明文 http）、`TokenStore.java`（Keystore AES-256-GCM）、`MainActivity.java`（返回键）。服务端 CORS 接受 Origin `https://localhost` + `jh-mobile-android/<版本>`。CI `.github/workflows/android.yml`：`android-v*` 标签发布 Release，PR（`mobile/**`）与手动运行只上传 artifact。**不要使用 `android-actions/setup-android@v3`**：其默认安装已下架的 `tools` 包会直接失败；工作流改用 runner 预装 SDK 的 `sdkmanager` 安装 `platforms;android-37`。签名：Secrets `ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`；未配置时使用临时密钥（无法覆盖升级）。测试 `mobile/tests/android-client.test.mjs`。
* **部署**：无数据库 schema 变化；新增可选 `GEOLITE2_CITY_DB`；服务器必须从 v2.1.15 重新部署（`docker compose up -d --build`）。

## v2.1.16 打印表格分行高、合计数量列、编辑器去空白行、App 生物识别解锁、手机网页布局、App 最低兼容版本（2026-12-04）

* **基线与分支**：`release/2.1.16` 自 `main` `9e5307b`（v2.1.15）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.16`（版本标记）、`ios-v2.1.16-1`、`android-v2.1.16-1`。全端版本 2.1.16（根/移动端 package 与 lockfile、`desktop/package.json`、`MOBILE_APP_VERSION`、capacitor UA、`erp-mobile-bridge.js` `APP_VERSION`、Xcode `MARKETING_VERSION`=2.1.16 / `CURRENT_PROJECT_VERSION`=1、Android `versionName` 2.1.16 / 默认 `versionCode` 2011601）。
* **最低兼容版本（`src/lib/mobile-client.ts`，`src/proxy.ts`）**：新增 `MOBILE_APP_MIN_VERSION = '2.1.15'`、`parseAppVersion/compareAppVersions/isSupportedMobileAppVersion`、`declaredMobileClient`（Origin + `X-JH-Client` 前缀 + **同版本** UA 标记，x.y.z 格式）、`trustedMobileClient`（再要求 ≥ 最低版本）、`outdatedMobileClient`、`mobileAppUpgradeMessage`。预检只看平台 Origin + 同平台 UA 标记（任意版本），以便过旧 App 的实际请求能拿到 proxy 返回的 **426** `{ code: 'MOBILE_APP_TOO_OLD', minVersion }`（带 `Access-Control-Allow-Origin`）。`isMobileClientId` 也按最低版本判断。`MOBILE_APP_VERSION` 仍是本次 App 版本，`tests/unified-version.test.ts` 与 `android.yml` 仍要求各端版本一致；`android.yml` 另校验 `MOBILE_APP_MIN_VERSION` 存在且 ≤ App 版本。**规则：新增 API 必须对 ≥ 最低版本的旧 App 保持可选；只有 API 不兼容时才提高 `MOBILE_APP_MIN_VERSION`。**
* **打印四类行高（`src/lib/print-template.ts`）**：`PrintElement` 新增 `headerRowHeightMm / subtotalRowHeightMm / totalRowHeightMm`，`rowHeightMm` 语义改为明细行高。`tableRowHeightsMm(el)` 统一取值（下限 4.5mm；缺省 = min(明细行高, `LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM`=8)）；`normalizeTableElementFlags` 在原「固定行高」迁移之外补齐三项行高，`withExactPaperSize` 遇到缺字段的表格即迁移（已迁移的返回原对象）。`expectedPrintTableHeightMm = 表头 + 明细×n + 小计 + 合计`，`dynamicRowsCapacity/dynamicRowHeightsMm` 用明细行高；`splitDynamicRows*`、`syncDynamicTableLayout`、`expandTableForFixedRows` 通过 `expectedPrintTableHeightMm` 自动适配。内置模板显式写出四项（与原行高相同，外观不变）。`PrintRenderer` 表头/明细/小计/合计行分别用各自行高；编辑器「表格设置」四个输入框（小计/合计未启用时置灰）。
* **合计/小计数量列**：`summaryRowCells(visibleCols, showQty)` 返回单元格切分（label 合并到第一个数值列左侧；amount 在「金额」列，金额列隐藏时为最后一列；qty 在「数量」列；其余合并为 blank）；数量列隐藏 / 是第一列 / 与金额同列时 `qtyInLabel=true` 退回写入标签文字。渲染器与编辑器预览共用；`formatPrintQty` 去浮点尾差。
* **编辑器动态表格**：`EDITOR_DYNAMIC_PREVIEW_ROWS` 2 → **1**（只显示 1 行示例，去掉空白行），表格框高度 = 1 行单据的实际打印高度，下方元素按原贴附规则紧随。
* **生物识别解锁**：iOS `JHNativePlugin.swift`（LocalAuthentication；`biometricStatus/biometricAuthenticate/getBiometricLock/setBiometricLock`，验证用 `.deviceOwnerAuthentication` 允许回退设备密码；偏好 UserDefaults `jh.biometricLock.enabled/graceSeconds`；Info.plist `NSFaceIDUsageDescription`）。Android `JHNativePlugin.java`（androidx.biometric **1.1.0**，`variables.gradle` `androidxBiometricVersion`；`BIOMETRIC_WEAK`，设备有锁屏时 `| DEVICE_CREDENTIAL` 且不设取消按钮；偏好 SharedPreferences `jh_app_prefs`；Manifest `USE_BIOMETRIC`/`USE_FINGERPRINT`）。均经 `requireBundledPage` 只供内置 `/erp/` 页面调用。桥 `erp-mobile-bridge.js` 暴露 `biometricStatus/biometricAuthenticate/setBiometricLock`，并把 `@capacitor/app` 的 `appStateChange` 与 `visibilitychange` 统一派发为 `jh-mobile-app-state`。SPA：`mobile/app/src/lib/biometric-lock.ts`（纯逻辑 `BiometricLockController`：启动锁定、离开 ≥ 宽限时间锁定、验证中与结束后 1.5s 忽略前后台事件、`UNAVAILABLE` 时解锁防锁死）、`components/BiometricGate.tsx`（包裹 `<App/>`，全屏遮罩、页面保持挂载、拦截 Android 返回键）、设置页「安全」区（开/关都先验证；不可用时置灰并显示原因；宽限 立即/30s/1min/5min，默认 30s）。老服务器无需改动（纯本机功能）。
* **手机网页（≤767px）**：`PersistentTabPanes` 加 `erp-tab-panes/erp-tab-pane`，`globals.css` 新增 v2.1.16 媒体查询：工作区整体滚动，视图 `h-full` 根与 `flex-1 overflow-auto` 主区在手机上改为自然高度（工具栏、分页随内容滚动，分页位于列表末尾）；开单底部 `.erp-mobile-actionbar` 单行紧凑吸底（「连续开单 / 清空 / 挂单 / 存并打印 / 保存」，桌面文字不变）；`[data-mobile-tabs]` 横向不换行滑动（设置页子导航，修复文字重叠）；`[data-mobile-toolbar]` 按钮横向换行（客户、进货）；客户工具栏手机短文字；销售单详情标题与单据编号手机上下排列（`md:` 以上恢复右侧绝对定位）。
* **验证**：`node --test mobile/tests/*.test.mjs` 92/92（新增 `v2.1.16-features.test.mjs` 9 项）；根 TS 测试 84 个文件全部通过（分批运行，含新增最低版本、手机布局用例；`settings-audit-and-layout` 断言随设置页内边距更新）；根 Node 27/27；`typecheck`、`eslint src`、`build:mobile-ui` 通过。Headless Chromium（`work/printdemo` render216/editor216，`work/webdemo` ErpWorkspace 手机 390px 渲染壳，均不入库）：用户 PDF 场景（图片列、旧 20mm 行高、2 行）修复前每页 1 行共 2 页且表头/小计/合计均 20mm，修复后 1 页、表头/小计/合计 8mm、数量 7 落在数量列；手机网页前后对比截图见 `work/webdemo/shots/`。**未在真机验证生物识别**（Sandbox 无 Xcode/Android SDK，原生代码以 CI 编译为准）。
* **部署**：无 schema / 环境变量变化；服务器需 `docker compose up -d --build`。2.1.15 App 可继续使用；生物识别需 App 2.1.16。

## v2.1.17 编辑器数字输入草稿 + ✓、手机开单明细卡、App 开单样式、IP 归属地库网页管理（2026-12-04）

* **基线与分支**：`release/2.1.17` 自 `main` `0f0f9fa`（v2.1.16）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.17`、`ios-v2.1.17-1`、`android-v2.1.17-1`。全端版本 2.1.17（Android 默认 `versionCode` 2011701，Xcode `CURRENT_PROJECT_VERSION`=1）；`MOBILE_APP_MIN_VERSION` 仍为 2.1.15（本版无不兼容 API）。
* **编辑器数字输入**：纯逻辑 `src/lib/editor-number-input.ts`（`sanitizeNumberDraft/parseNumberDraft/formatEditorNumber/isNumberDraftDirty/describeNumberBounds/editorNumberKeyAction`），组件 `src/components/print/EditorNumberInput.tsx`（`type="text" inputMode="decimal"`，草稿 state；✓ / Enter 校验并夹取后 `onCommit`，夹取时显示「已调整为 x（范围 a–b）」；Esc 恢复；失焦未确认保留草稿 + `data-unconfirmed` 琥珀高亮 +「未确认 · 点 ✓ 应用」，无效时红字提示）。`PrintTemplateEditor.tsx` 中全部数字框改用该组件并带随选中对象变化的 `key`（切换元素/列时草稿清空），列设置列表列宽可编辑（↑↓ 仍为列顺序，加 title/aria）；编辑器根节点 `data-print-template-editor`，`globals.css` 隐藏其中原生数字箭头。
* **手机网页开单**：`SalesOrderEditor.tsx` 手机明细卡（`data-mobile-line-fields`）：规格输入 + 单位（多单位 `select`，换算逻辑同电脑表格 `getSalesUnitPrice` / 客户价 × 换算率）、数量 / 单价 / 金额（三列 `0.8fr/1fr/1.15fr`）、折扣%（`enableLineDiscount`）与备注（备注列可见时）、低于进货价提示。`PurchasesView.tsx` 把商品名称搜索框抽为 `renderPurchaseNameField`，新增手机明细卡（`data-mobile-purchase-lines`，多规格 select、进货单位、进货价、金额、备注；只显示已填行 + 1 个空行，「+ 添加一行商品」），电脑表格手机上隐藏。退货单（`PurchaseReturnManager`）为按来源单勾选的表格，未改。
* **App 开单界面样式**：`mobile/app/src/lib/app-prefs.ts` 新增 `OrderEntryStyle`（`classic` 默认 / `compact`），键 `jh.mobile.pref.orderEntryStyle`；`LineItems.tsx` `LineItemsEditor` 读取偏好，`compact` 渲染 `CompactLineCard`（`.cl-*` 样式：序号 + 名称 + 删除、规格/单位、数量/单价/金额、折扣%/备注、库存）并在列表末尾加「+ 添加一行商品」（打开原商品选择器）。设置页「显示设置 → 开单界面样式」两个选项。只用原有 API。
* **IP 归属地库**：`src/lib/ip-geo-store.ts`（存储目录 `GEOIP_UPLOAD_DIR` 或 `<UPLOAD_DIR>/.system/geoip`；固定文件名 `GeoCN.mmdb` / `GeoLite2-City.mmdb`；`saveIpDatabaseFromStream` 流式写临时文件、200MB 上限、`inspectMmdbBuffer` 校验 `databaseType`（`GeoCN` → geocn，含 `City` → geolite2-city）后 rename；`sources.json` 查询顺序 `{order, disabled}`；`bumpIpGeoGeneration` 全局代号用于热更新；「从网址下载」仅允许 GitHub https 域名）。`src/lib/cn-divisions.ts` 内置 3631 条行政区划代码（取自 GeoCN `data/full.txt`）。`ip-location.ts` 解析器按配置顺序查询 GeoCN → GeoLite2（网页上传优先，否则 `GEOLITE2_CITY_DB`/`./geoip`）→ ip2region，详细结果直接返回，只有国家（或 GeoCN 区划码 0）时作为粗略结果继续查；代号变化时丢弃已打开的库与缓存。GeoCN 记录字段：`division_code`（uint，GB/T 2260 六位码，0 = 仅知中国）、`isp`（电信/联通/移动/鹏博士/教育网/广电/空）、IPv6 另有 `type`（宽带/基站/专线/IDC/空，不显示），格式「中国 省 市 区 运营商」。API `src/app/api/settings/ip-databases/route.ts`（GET/POST 二进制或 `{url}`/PUT 顺序/DELETE `?kind=`；仅主账套 `public` 管理员；操作日志 `IP_DB_UPLOAD/IP_DB_DELETE/IP_DB_ORDER`）。`next.config.ts` `experimental.proxyClientMaxBodySize: '210mb'`（有 proxy 时默认 10MB 会截断）。UI `src/components/modules/IpDatabaseManager.tsx`，设置页子导航「IP 归属地库」。
* **验证**：见 PR 说明；截图 `work/webdemo/shots-2117/`（不入库）。
* **部署**：服务器 `docker compose up -d --build`；反向代理需放行大请求体（或用「从网址下载」）。

## v2.1.18 IP 归属地库改由平台超级管理员管理 + ip2region .xdb 替换 + App 开单样式修复（2026-12-04）

* **基线与分支**：`release/2.1.18` 自 `main` `92f79ae`（v2.1.17）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.18`、`ios-v2.1.18-1`、`android-v2.1.18-1`。全端版本 2.1.18（Android `versionCode` 2011801，Xcode `CURRENT_PROJECT_VERSION`=1）；`MOBILE_APP_MIN_VERSION` 仍为 2.1.15。
* **权限模型（记住）**：「超级管理员」= `PlatformAdmin` 表中的独立平台账号（登录页 `mode=superadmin`，`loginType: 'superadmin'`；会话 JWT `isSuperAdmin: true`，`SessionUser.roleLabel='平台超级管理员'`，`tenantSchema='public'`），界面为 `SuperAdminWorkspace.tsx`；守卫 `requireSuperAdmin()`；`src/proxy.ts` 只允许超管访问 `/api/superadmin/*`、`/api/tenants*`、`/api/auth/me|logout`。「账套管理员」= 各账套 schema 内 `User.role=ADMIN`（主账套在 `public`，`Tenant.isOwner`；其他账套 `jh_t_<slug>_<hex6>`）。v2.1.17 用「public 账套 ADMIN」判断，用户的实际账套（恒昌）不在 public → GET 403，页面因依赖接口返回的 presetUrls/order 而缺下载区与顺序，上传 403 错误显示与加载错误相同 → 看似无反应。
* **改动**：API 移到 `src/app/api/superadmin/ip-databases/route.ts`（`requireSuperAdmin`，旧 `/api/settings/ip-databases` 删除，404）；`SettingsView.tsx` 去掉「IP 归属地库」；`SuperAdminWorkspace.tsx` 新 tab `ipdb`（`data-superadmin-tab="ipdb"`）。`IpDatabaseManager.tsx` 自带默认（种类/显示名/预填地址/默认顺序），接口失败也完整渲染；XHR 上传进度（`<progress>`）、浮动提示（`data-ip-db-toast`）、`describeHttpError`（413/401/403/断开）。`ip-geo-store.ts`：`IpDbKind` 增 `ip2region-v4|ip2region-v6`（文件 `ip2region_v4.xdb` / `ip2region_v6.xdb`），`looksLikeMmdb`（末 128KB 找 `\xAB\xCD\xEFMaxMind.com`）否则 `inspectXdbFile`（`loadHeaderFromFile` + `versionFromHeader` + `newWithFileOnly` 试查询），`listIpDatabases`/`describeIpDbFile` 改为 async，legacy 回落 `IP2REGION_DB_DIR`。`ip-location.ts` ip2region 先用上传文件、否则 `./geoip`，searcher 按路径缓存、热更新时 close。
* **App 开单样式**：`app-prefs.ts` 新增内存副本 + 订阅（`subscribeOrderEntryStyle` / `useOrderEntryStyle`，`useSyncExternalStore`），`writeOrderEntryStyle` 返回是否持久化；`LineItemsEditor` 与设置页都用该 hook。`app-context.tsx` 导出 `AppContext`（测试注入）。
* **App 开单样式跟进（2026-12-05，已验证并合并）**：用户安装上一版后仍观察到经典样式；复查旧 IPA 确认 `2.1.18 / Build 1` 且已含紧凑组件与偏好回退代码。PR #8 将 Xcode Debug/Release 构建号升至 2，工作流读取并校验 `CURRENT_PROJECT_VERSION`；测试真实渲染 `SettingsPage` 并点击经典/紧凑选项，再验证销售新单、含商品的销售改单、进货单及 localStorage 静默拒写场景。首轮 CI 中，空白新单被错误断言必须出现商品卡（实际紧凑空单显示「+ 添加一行商品」），另有旧测试硬编码 Build 1；已修正为对空单检查紧凑添加行、对改单检查商品卡，并要求两个 Xcode 配置使用相同正整数构建号。最终 iOS CI [47465259373](https://github.com/FinalForever/ERP/actions/runs/47465259373) 与 Android CI [47465259304](https://github.com/FinalForever/ERP/actions/runs/47465259304) 均通过。未签名 IPA [JH-ERP-iOS-v2.1.18-2-unsigned.ipa](https://github.com/FinalForever/ERP/actions/runs/47465259373/artifacts/15908769687) 已核验 `CFBundleShortVersionString=2.1.18`、`CFBundleVersion=2`，内置 JS 含紧凑样式及偏好读写代码；PR #8 已合并至 `main`，merge commit `4d79dfd94c827e05bec38346f2b56aabbcaf9687`。
* **请求体**：Next 16.4.6 中 `experimental.proxyClientMaxBodySize` 是正确选项（`middlewareClientMaxBodySize` 已弃用）；Route Handler 本身不限制体积，`saveIpDatabaseFromStream(req.body)` 流式写盘。实测 `next build && next start`（standalone）下 9MB/11MB/36MB 上传完整（cmp 一致）。
* **验证**：PGlite（`@electric-sql/pglite-socket`，PG17 兼容）+ `prisma db push` + seed + 超管 setup + 新建非 public 账套「恒昌」，curl 实测 GET/POST 上传/URL 下载/PUT/DELETE、账套会话 403、登录 IP 归属地随顺序/删除热更新；Playwright 打开超管台验证页面各区与 UI 上传；App SPA 构建产物中切换样式后开单显示紧凑卡。

* **App 开单样式与 iOS 图标补充修复（2026-12-05）**：`app-prefs.ts` 检测 localStorage 写入后读回仍为旧值的静默失败，当前运行以进程内新选择为准，并由 storage 事件同步跨标签变化；测试同时覆盖新开单、改单、进货路由和静默 no-op 存储。用户提供图标顶部文字去除后按 1024×1024 写入 `mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png`。定向回归 8/8 通过；本机全量移动测试因 Sandbox 未安装 `mobile/node_modules` 中的 Capacitor 依赖而 90/92（两项 ENOENT），由 iOS PR CI 在分别执行根目录与移动端 `npm ci` 后运行全量移动测试、路由测试和 macOS Xcode Archive/unsigned IPA artifact；未提交测试数据、测试报告或构建产物。

## v2.1.19 针式打印清晰度修复 + 打印字体/加粗 + App 开单样式原生持久化与内置界面校验（2026-12-05）

* **基线与分支**：`release/2.1.19` 自 `main` `52a1be4`（含用户 PR #7/#8/#9：iOS IPA artifact、构建号校验、存储静默失败回退、图标）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.19`、`ios-v2.1.19-1`、`android-v2.1.19-1`（v2.1.18 未打标签，被本版取代）。全端 2.1.19（Android `versionCode` 2011901，Xcode `CURRENT_PROJECT_VERSION` 回到 1）；`MOBILE_APP_MIN_VERSION` 仍 2.1.15。
* **打印掉点根因**：打印快照含半透明绘制——`PrintRenderer` 表头 `backgroundColor: rgba(248,250,252,0.72)`、印章 `opacity: 0.85`、预览卡片 `shadow-sm`（半透明阴影，PDF 路由里快照样式排在 `PRINT_LAYOUT_CSS` 之后会覆盖 `box-shadow:none`）——且 iframe / Electron / PDF 文档都设 `print-color-adjust: exact`、Electron `printBackground: true`。Windows Chrome/Electron 对 GDI 针式驱动输出时 PDFium 无法表达透明度，把含透明度区域（表格几乎覆盖整页）拍平成灰阶位图，驱动半色调抖动 → 字形掉点、像高速草稿、驱动按图形模式快速出纸。线条/边框默认 `#111827` / `#111` 也是非纯黑。证据：Linux headless Chromium 用 v2.1.18 代码生成的打印 PDF 含 ExtGState `/ca .7216`，修复后无透明度；两版均 0 张图片、字体嵌入、pdftotext 可提取（文字本身是矢量，问题在透明度触发的光栅化）。
* **改动**：`src/lib/print-layout.ts` 新增 `PRINT_CRISP_CSS`（`#erp-print-area` 前缀覆盖快照逐元素 !important：纯黑文字/边框、opacity 1、无 filter/transform/阴影/背景、`print-color-adjust: economy`、`-webkit-font-smoothing: none`）、`PRINT_FONT_OPTIONS` / `resolvePrintFontFamily`（宋体 / 黑体 / 微软雅黑 / 模板）、`buildBrowserPrintDocument`。`PrintOrderModal` 用它生成 iframe 文档，底部「打印字体 / 字体加粗」（localStorage `jh-erp.print.font` / `jh-erp.print.bold`），通过 `PrintRenderer` 新 props `fontFamilyOverride` / `boldOverride` 渲染（测量行高同字体）。`PrintRenderer` 去掉 rgba 表头底色与印章透明度，默认线色 `#000`。`desktop/main.js` 内联同一 CSS 且 `printBackground: false`；`/api/export/pdf` 末尾追加 `PRINT_CRISP_CSS`；`globals.css` `@media print` 同步。测试 `tests/v2.1.19-print-crisp.test.ts`；`mobile/tests/v2.1.14-features.test.mjs` 断言改为 `buildBrowserPrintDocument`。
* **App 开单样式（真机无效）调查**：下载 PR CI 的 Android v2.1.18-1 APK 与 iOS v2.1.18-2 IPA，二者内置 `public/erp/assets/index-ByR8Vs5b.js` 相同，含 `orderEntryStyle` / `cl-card` / `data-line-style`；用该 APK 资源在 Chromium 手机触控模拟（390×844、hasTouch）走 首页「销售开单」→ 我的 → 设置 → 点「紧凑」→ 开单 → 选商品，紧凑卡正常显示。即 CI 产物与 JS 逻辑无误；无法在沙盒复现真机行为。剩余真机差异点与对策：① 本地 Xcode / Gradle 构建不跑 `build:mobile-ui` 和 `cap sync`，`ios/App/App/public`、`android/app/src/main/assets/public` 不入库，极易打包旧界面 → 新增构建标识 + Gradle 校验 + 设置页版本比对；② iOS WKWebView localStorage 异步落盘，切换后很快退出 App 可能丢失 → 偏好写入原生 UserDefaults / SharedPreferences（`JHNative.getUiPref/setUiPref`，白名单），启动 `hydrateOrderEntryStyleFromNative()` 以原生为准；③ 用户难以确认当前样式 → 开单页明细上方「明细样式 经典/紧凑」当场切换（`data-entry-style-switch`），设置页「当前生效：… · 保存位置」。
* **构建标识**：`mobile/app/vite.config.ts` 生成 `{version, commit(GITHUB_SHA 前 12 位或 git), builtAt, builtAtMs}`，写 `www/erp/build-info.json` 并 define `__JH_UI_BUILD__`（`mobile/app/src/lib/ui-build.ts`）；`build-mobile-ui.mjs` 校验版本；`mobile/android/app/build.gradle` `verifyBundledMobileUi`（`preBuild` 依赖，`-PjhSkipUiCheck=true` 可跳过）；`android.yml` / `ios.yml` 校验 APK / IPA 中 build-info 版本与提交、以及 `data-entry-style-switch` 标记。注意：沙盒里 `Date.prototype.toISOString` 被改写为本地格式，故 Gradle 用 `builtAtMs`。
* **已知**：开单页跳到设置再返回会重新挂载编辑器，未保存的新单明细丢失（既有行为，未改）。
* **验证**：根目录 tsx 测试 95 个文件 426/426 通过；`mobile/tests` 102/102；`npm run typecheck` 通过；改动文件 eslint 通过（全量 `npm run lint` 在沙盒 120s 内跑不完）；`build:mobile-ui` 通过；headless Chromium 生成 241×139.7mm 打印 PDF（修复前后对比见上）；APK/IPA 资源检查与手机触控模拟。真机打印与真机 App 需用户验收。


## v2.1.20 App「紧凑(网页同款)」整页复刻手机网页开单 + Windows 客户端打印模式（2026-12-05）

* **基线与分支**：`release/2.1.20` 自 `main` `77f9efa`（v2.1.19）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.20`、`ios-v2.1.20-1`、`android-v2.1.20-1`。全端 2.1.20（Android `versionCode` 2012001，Xcode `CURRENT_PROJECT_VERSION`=1）；`MOBILE_APP_MIN_VERSION` 仍 2.1.15。用户 PR #10（Build 3 另一种开单样式修复）已关闭（被 v2.1.19/2.1.20 取代），用户已合并/关闭 PR 的分支 `fix/2.1.18-order-style*`、`docs/2.1.18-build2-final-status` 已删除。
* **App 紧凑开单真机“仍是经典”的真正原因**：偏好本身生效（设置页显示「当前生效 紧凑 · 已保存到 App 本机存储」），但 2.1.17–2.1.19 的紧凑只替换了**已添加商品后的明细卡**；空单时整页（客户/日期/业务员列表、选择商品/扫码添加大按钮、结算列表、底栏）与经典完全相同，用户期望的是整页像手机网页开单。
* **改动**：新文件 `mobile/app/src/components/WebEntry.tsx`（`WebPartyCombo` / `WebHeadRow` / `WebLineRows` / `WebNumberInput`）；`SalesEditor.tsx` 与 `Purchases.tsx`（`PurchaseEditorPage`）在 `useOrderEntryStyle()==='compact'` 时整页渲染网页同款（类型按钮、查看历史单据 / 切换经典样式、客户 combobox + 累计欠款、业务员 select、单据日期、行卡、整单折扣/折后金额/运费/本单应收/本次实收+账户+填入全额/备注、底栏 连续开单/清空/挂单/存并打印/保存；进货 本单应付/本次实付/确认入库）。空行行为同网页：销售 `visibleRows` 起始 1，填满后空行消失；进货始终保留 `mobileBlankRows` 个空行。行内搜索用 `/api/products/quick-price`（销售 `mode=suggest&customerId`，进货 `for=purchase`），回车条码 `resolveBarcode`，选中后聚焦数量框；每行保留相机扫码图标（网页没有，App 需要）。「存并打印」→ `/sales/:id?print=1`，`DocumentActions` 新 prop `autoPrint`。样式 `styles.css` `.we-*`（字号 ≥15px，防 iOS 聚焦缩放）。经典分支代码未改。网页里有而 App 紧凑未做：客户「新建」、取挂单、配送信息、附件（App 无对应入口/接口封装）。
* **验证**：`tests/v2.1.18-mobile-order-entry-style.test.ts` 新增 v2.1.20 用例（空行、行内搜索 combobox、网页同款文案、进货、经典不变；`inspect` 的添加行识别 `.we-add`，空行不带 `data-line-style`）。截图对照（Playwright 390px，网页用 `webdemo` 假数据构建，App 用 `mobile/www` + 路由 mock，脚本 `pwtest/shots2120.mjs`、拼图 `pwtest/sbs.py`）：`work/e2e/shots-2120/sbs-sales-empty|search|filled.png`、`sbs-purchase-filled.png`、`app-sales-edit.png`、`app-sales-classic.png`。CI：`android.yml` / `ios.yml` 额外校验内置 JS 含 `data-entry-layout`。
* **Windows 客户端打印路径审计**：`PrintOrderModal` → `window.erpDesktop.printHtml`（计算样式快照 HTML+CSS）→ 主进程 `print-html`：隐藏 BrowserWindow 加载 data: URL（含 `PRINT_CRISP_CSS`）→ `webContents.print`（静默，指定 deviceName）。没有 capturePage / canvas 位图打印（`copy-image-png` / `save-image-png` 仅用于分享图片）。Chromium Windows 打印 = PDF → PDFium 转 EMF → GDI 驱动；GDI 文字打印功能已于 2021 移除，文字以矢量路径进入 EMF；默认「完整光栅化」，页面有透明度即整页位图（2.1.19 已去掉透明度）。`printing::features::kPrintWithReducedRasterization`（默认关闭，=策略 PrintRasterizationMode=Fast）只光栅化含透明度区域；`kUseXpsForPrinting(FromPdf)` 默认关闭。来源：chromium `printing/printing_features.cc`、`chrome/services/printing/pdf_to_emf_converter.cc`、策略 `PrintRasterizationMode.yaml`、提交「Remove expired gdi-text-printing flag」。
* **Windows 客户端改动**：新 `desktop/print-options.js`（`PRINT_CHROMIUM_SWITCHES` 启动前 `appendSwitch`：`enable-features=PrintWithReducedRasterization`、`disable-features=UseXpsForPrinting,UseXpsForPrintingFromPdf`；`buildWebContentsPrintOptions`：printBackground false、color 按设置（默认 false=黑白）、scaleFactor 100、margins none、pageSize 微米、可选 dpi 180/360）；`main.js` 新 IPC `get-print-options`（含 `app.getVersion()`）/ `save-print-options`（electron-store `printOptions`）；`preload.js` 暴露 `getPrintOptions` / `savePrintOptions`；`package.json` files 加 `print-options.js`。网页 `PaperPrinterSettings.tsx` 新「打印模式」区（`data-desktop-print-mode`：颜色模式 / 打印精度 / 当前客户端版本；旧客户端提示升级）。测试 `tests/v2.1.20-desktop-print-mode.test.mjs`；`print-dynamic-footer.test.ts`、`v2.1.19-print-crisp.test.ts`、`mobile/tests/v2.1.14-features.test.mjs` 改为读 `print-options.js`。
* **Windows 客户端更新方式（记住）**：没有自动更新、没有 CI/Release 资产；用户在 Windows 上运行 `desktop\打包Windows安装包.bat`（electron-builder，npmmirror）生成 `desktop\dist\嘉恒进销存-安装版-<版本>.exe` / 绿色免安装版。根目录 `启动嘉恒进销存-Windows客户端.bat` 只是用 Edge/Chrome `--app` 打开服务器（浏览器打印路径）。
* **验证**：根目录 tsx 测试 96 文件全部通过；`mobile/tests` 102/102；`npm run typecheck` 通过；改动文件 eslint 无新增错误；`build:mobile-ui` 通过。真机 App、真实针式打印机需用户验收（Electron 打印选项与 Chromium 开关在沙盒无 Windows 打印机，无法实测）。

## v2.1.21 打印内置清晰字体 + Windows 原生 GDI 打印、App 扫码 / 状态栏、列表操作列固定（2026-12-05）

* **基线与分支**：`release/2.1.21` 自 `main` `f5119d1`（v2.1.20）切出，PR #13 合并回 `main`（merge commit）。标签 `v2.1.21`、`ios-v2.1.21-1`、`android-v2.1.21-1`、`desktop-v2.1.21-1`。全端 2.1.21；`MOBILE_APP_MIN_VERSION` 仍 2.1.15。
* **针式缺点的根因（已确认，勿再按「驱动字体替换」思路排查）**：Chromium/Electron 在 Windows 打印时 PDFium 的 `CGdiPrinterDriver::DrawDeviceText` 恒返回 false，文字一律以填充的字形轮廓（GDI 路径，无 hinting）送给驱动；系统宋体横笔极细（8.5pt/180dpi ≈0.7 点），驱动在低 dpi 下填充无 hinting 轮廓时整段丢失；粗体 / 微软雅黑部分清晰。其它 Windows 软件用 GDI ExtTextOut 输出文字（驱动按打印机 dpi 带 hinting 光栅化），所以宋体清晰。驱动建议：信函质量 / LQ，不要草稿；可选 360 dpi。
* **浏览器 / Chromium / 服务器 PDF 路径**：内置字体「JHPrint Sans SC」（Noto Sans SC 500，OFL 1.1，GBK 全字符 woff2 3.1MB：`public/fonts/jh-print-sans.woff2`、`desktop/fonts/`，许可证 `OFL.txt`），打印字体默认「内置清晰字体（推荐针式）」（`src/lib/print-layout.ts`，localStorage 键 `jh-erp.print.font.v2121`），可选笔画补强（`-webkit-text-stroke`，默认关）。网页 iframe、客户端 Chromium（写临时 HTML + `loadFile`，`WAIT_FONTS_SCRIPT` 等字体）、服务器 PDF 都嵌入并等待字体；`pdffonts` 只显示 JHPrintSansSC。测试 `tests/v2.1.21-print-bundled-font.test.ts`。
* **Windows 原生（GDI）打印引擎**（客户端 设置 → 打印机 → 打印引擎，Windows 默认 `native`，可选 `chromium`；electron-store `printOptions.engine`，`desktop/print-options.js` `PRINT_ENGINES`）：
  * 共用排版：`src/lib/print-geometry.ts`（`computePrintPlacement` 页边距映射 / `scaledPrintFontPt` / `printCellText`，`PrintRenderer.tsx` 也改用它）；`src/lib/print-native-layout.ts` `buildNativePrintLayout(template, context, {mode:'hardware_print', printFont, bold})` 用 `paginatePrintTemplate`、`tableRowHeightsMm`、`summaryRowCells`、`computeDynamicFooterLayout` 生成纸面毫米坐标指令 `{version:1,widthMm,heightMm,pages:[{ops:[text|box|image]}]}`（不截图 HTML）。不固定行高时按宋体宽度（半角 0.5em / 全角 1em）估算折行行高。字体：内置/模板 → 模板元素的 Windows 字体，否则 SimSun；系统黑体 / 雅黑按选择。图片由网页 `src/lib/print-native-bridge.ts` 转成 data URL。
  * 客户端：`desktop/native-print.js`（`validateNativeLayout` 严格校验、`buildNativeJob`、`runNativePrint`：把 `native/JhGdiPrint.cs` + `native/jh-gdi-print.ps1` 从 asar 复制到 `%APPDATA%/<app>/native-print/gdi-<hash>/`，`powershell.exe -NoProfile -ExecutionPolicy Bypass -File …`，任务 / 结果 JSON 走文件，打印机名不进命令行，90s 超时）。`JhGdiPrint.cs`（C# 5，PowerShell 5.1 `Add-Type` 编译并缓存 DLL，无额外依赖，自带最小 JSON 解析）：`PrinterSettings.GetHdevmode` → `CreateDCW("WINSPOOL")` → `StartDocW`（可选 `lpszOutput`）→ 每页 `CreateFontW`（`NONANTIALIASED_QUALITY`、`OUT_DEFAULT_PRECIS`）+ `ExtTextOutW`（`ETO_CLIPPED`，纯黑，逐字符折行 / 省略号）、`FillRect` 画线；坐标 = mm/25.4×`LOGPIXELSX/Y` − `PHYSICALOFFSETX/Y`；驱动有同尺寸纸型（±1mm）用之，否则自定义纸张；dpi 按设置选 `PrinterResolution`；驱动不支持多份时循环整份。结果含实际 dpi / 偏移 / 纸型 / 字体（`GetTextFaceW`）。IPC `print-native`，preload `printNative`，`get-print-options` 返回 `nativeAvailable`。
  * 网页：`PrintOrderModal` 在客户端引擎为 native 时先原生打印，失败（含旧客户端无此 IPC 以外的任何错误）提示「Windows 原生打印失败（…），已改用浏览器（Chromium）打印」并走 `printHtml`；`PaperPrinterSettings` 新「打印引擎」下拉与「测试打印（原生）」（打印 `nativeTestPrintLayout()` 到针式 / A4 分配的打印机或默认打印机，显示 dpi 与字体）。
  * 验证：`tests/v2.1.21-native-print.test.ts`（12 项：示例版面与 `desktop/native/sample-layout.json` 一致、分页 / 页码 / 小计 / 合计、与 HTML 映射一致、行高与边框、不固定行高折行、字体映射、图片、校验、powershell 调用、C# 静态检查、设置 / IPC）。改排版后运行 `node node_modules/tsx/dist/cli.mjs scripts/native-print-sample.ts` 重新生成样例。CI `.github/workflows/desktop.yml` job「原生 GDI 打印测试」：windows-latest 用 `desktop/native/ci-print-test.ps1` 编译并把 2 页示例打印到 Microsoft Print to PDF（实测 600dpi，字体 SimSun→SimSun，第二次走 DLL 缓存约 1.5s），artifact `jh-native-print-sample`；本地 `pdffonts` 为 `CIDFont+F1  CID TrueType  emb yes uni yes`（Microsoft Print to PDF 会把字体改名），`pdftotext` 可提取全部中文 = 真实文字。注意 Microsoft Print to PDF 不支持自定义纸张，输出为 Letter；真实针式驱动支持自定义尺寸。尚未在用户真实针式打印机上验证。
  * `desktop-v*` 标签：同一 workflow 的「构建 Windows 安装包」job 用 electron-builder 打 NSIS + portable，Release 附件改为 ASCII 名 `JH-ERP-Windows-Setup-v<ver>.exe` / `JH-ERP-Windows-Portable-v<ver>.exe` + `SHA256SUMS.txt`（未签名）。
* **App**：紧凑开单去掉每行扫码图标，一个大「扫码添加商品」按钮（`WebEntry.tsx`；**v2.1.22 已撤销**，见下）；状态栏 `capacitor.config.json` `StatusBar.style` DARK→LIGHT（深色文字）+ `mobile/app/src/lib/status-bar.ts` 启动 / resume 重设。
* **列表**：共享 `.erp-list-table` / `.erp-op-actions`（`globals.css`）让「操作」列 sticky 在右侧；销售单 / 进货单行内去掉「打印」；按钮间距 6px。测试 `tests/v2.1.21-list-op-column.test.ts`。

## v2.1.22 App 紧凑开单每行扫码按钮改回并加大（2026-12-05）

* **基线与分支**：`release/2.1.22` 自 `main` `8b1711e`（v2.1.21）切出，PR 合并回 `main`（merge commit）。标签 `v2.1.22`、`ios-v2.1.22-1`、`android-v2.1.22-1`、`desktop-v2.1.22-1`。全端 2.1.22（Android 默认 `versionCode` 2012201，Xcode `CURRENT_PROJECT_VERSION`=1）；`MOBILE_APP_MIN_VERSION` 仍 2.1.15。
* **用户纠正（记住）**：用户要的是**每行商品搜索框里右侧的扫码按钮，只是更大**，能看清扫的是哪一行；**不要**顶部一个大「扫码添加商品」按钮（v2.1.21 的做法是错的），也**不要**显示「第 N 行扫码」文字（v2.1.20 中 `ScanButton` 在非 `icon-btn` 类名时渲染 label `<span>`，在窄行内竖排溢出压住「单位」）。
* **改动**：`mobile/app/src/components/ui.tsx` `ScanButton` 新增 `iconOnly`（不渲染文字，label 作 `aria-label` + `title`）与 `iconSize`；`WebEntry.tsx` `nameField` 在搜索 input 后恢复 `<ScanButton className="we-scan" iconOnly iconSize={26} label="第 N 行扫码" onScan={(code) => byBarcode(key, code)} />`，删除顶部 `.we-scan-main`。`styles.css` `.we-scan`：46×44（min-width 44）、`flex:none`、左分隔线、主题色 `#00a3b5`、svg 26px、`span{display:none}` 兜底；input `flex:1; min-width:0`，按钮在 flex 中占位，占位文字由浏览器省略号截断，不会压到按钮。行为与 v2.1.20 相同（`place()`：空行 → `addOrMergeLine`；已有商品行 → 替换商品，保留 qty / remark）。
* **验证**：`tests/v2.1.18-mobile-order-entry-style.test.ts` 新增 2 项（销售 + 进货紧凑页：每个 `data-we-name` 输入都有 `.we-scan` 且位于 `.we-name-box` 内、aria-label/title「第 N 行扫码」、svg ≥26、无可见「第 N 行扫码」与「扫码添加商品」、点第 1 行扫码后本行填入商品；CSS 尺寸断言）。Playwright（`work/pwtest/shots2122.mjs`，`mobile/www` + 路由 mock）375 / 390px：按钮 46×44、图标 26×26、全部在搜索框内、不与删除图标 / 「单位」标签相交、`documentElement` 无横向溢出、占位文字不溢出；扫最后一行 → 填入；第 1 行改数量 3 后再扫 → 仍 1 行、数量保持 3。截图 `work/e2e/shots-2122/{375,390}-{sales,purchase}-{empty,filled}.png`。根测试分批全部通过（React test-renderer 的 `act is not a function` 偶发于并发 fan-out，单独重跑通过），`mobile` npm test 102/102，typecheck / typecheck:ui / eslint（改动文件）/ build:mobile-ui 通过。真机未测。

## v2.1.23 客户「更多」菜单与停用、打印内容垂直对齐、共享认证限流、依赖安全（2026-12-06）

* **基线与分支**：`release/2.1.23` 从 `main` `9bf82a9`（v2.1.22）切出，PR 用 merge commit 合并回 `main`。标签 `v2.1.23`、`ios-v2.1.23-1`、`android-v2.1.23-1`、`desktop-v2.1.23-1`。全端 2.1.23（Android `versionCode` 2012301）；`MOBILE_APP_MIN_VERSION` 仍是 2.1.15。
* **A1 依赖**：根 `overrides`：`cross-spawn` 7.1.2，以及 `eslint` / `@eslint/config-array` / `@typescript-eslint/typescript-estree` 下的 `minimatch` 11.0.10；`mobile` `overrides.tar` 8.1.3。`npm audit`：根 12（5 high / 6 moderate / 1 low）→ 6 moderate；mobile 1 high → 0。**遗留**：6 个 moderate 全部来自 `exceljs` → `archiver` / `archiver-utils` / `zip-stream` / `glob` / `rimraf`，修复需 glob 大版本，ExcelJS 无兼容版本，不要用 `npm audit fix --force`。
* **A2 共享限流**：`src/lib/rate-limit.ts`：`rate_limits` 表（Prisma `RateLimit`）原子 `INSERT … ON CONFLICT DO UPDATE … RETURNING` 固定窗口，使用数据库时钟，不能改回先 SELECT 再 UPDATE。`enforceAuthRateLimit()` 在 `/api/auth/login`、`/api/tenants/register`、`/api/superadmin/setup` 路由里调用（20 次/分钟/IP）；数据库出错时放行并告警（进程内限流仍生效）。`src/lib/rate-limit-memory.ts` 是进程内限流器，`proxy.ts` 用它快速拒绝认证请求，并对普通 API 做 600 次/分钟限流（**仍按进程计数**，多 worker 时放大，已知、文档已注明）。
* **A3 登录锁定**：`src/lib/auth.ts` / `login-attempts.ts`：固定 15 分钟计数窗口（`login_attempts.window_start`）；账号 5 次、IP 20 次触发锁定，锁 15 分钟；登录成功只清除账号计数，不清 IP 计数。
* **B 客户列表**：`CustomersView.tsx` 操作列 `w-[168px]` sticky：查看 / 收款 / 对账 / `RowMoreMenu`（修改 / 删除 / 停用|启用；`isDefaultWalkIn` / `isDefaultWholesale` 的删除和停用禁用）。`customers.is_enabled`；列表默认 `includeDisabled=1`，勾选「隐藏停用客户」后不带该参数；`已停用` 标签；`/api/sales` 新单拒绝停用客户。
  * **`RowMoreMenu` 坑（已修复，记住）**：`CspStyled` 的 `cssStyle` 只接受 `src/lib/csp-style-sheet.ts` 白名单里的属性，遇到不认识的属性（例如 `visibility`）会**抛错并让整个 React 树崩溃**（页面空白，`[data-row-more-menu]` 找不到）。定位前改用 `opacity` + `pointer-events` 隐藏。另一个坑：菜单第一次挂载时 CSP 样式规则可能还没生效，`div` 会撑满 body，测出的宽度不可信，菜单被夹到视口左边或溢出右边。因此加了 Tailwind `fixed w-max min-w-24`，并且 `width = max(实测, 96)`（实测 > 240 时用 96）。测试 `tests/v2.1.23-customer-ops-and-disable.test.ts` 会检查 cssStyle 键都在白名单内。
* **C 打印垂直对齐**：`print-template.ts` 增加 `vAlign`（文字 / 图片；缺省：文字 top、图片 middle）以及表格的 `headerVAlign` / `bodyVAlign` / `subtotalVAlign` / `totalVAlign`（缺省 middle）。改动涉及 `PrintTemplateEditor`（工具栏 `data-content-valign` 上 / 中 / 下 + 表格设置四类行）、`PrintRenderer`、`print-native-layout.ts`（导出 `valign`）、`desktop/native-print.js`（校验）、`JhGdiPrint.cs`（GDI 垂直定位）。**旧客户端**：v2.1.21/22 的 native-print 不认识 `valign`，校验失败后回退 Chromium 打印。
* **验证**：typecheck、typecheck:ui、eslint（改动文件）通过；根 TS 测试分 4 批（95 个文件）全部通过，.mjs 30/30，mobile 102/102，build:mobile-ui 通过。Playwright 脚本 `work/pwtest/cust2123.mjs`（webdemo harness，需先 `. work/pwtest/env.sh`）测了 1280 / 1024 / 390：菜单在 body portal 中、position fixed、在视口内且没被遮挡，Esc 和点击外部都能关闭，最后一行的菜单不被裁切，默认客户的删除 / 停用置灰，停用客户显示「启用」，勾选隐藏后请求不带 includeDisabled，页面没有横向溢出。编辑器脚本 `work/pwtest/ed2123.mjs` 测了垂直对齐：居中上下间距各 23px，下对齐底部间距 0，工具栏 aria-pressed 正确。截图在 `work/e2e/shots-2123/`。真机、真打印机都未测。

## v2.1.24 PDF HTML5 白名单净化与安全评估修复（2026-12-06）

* **基线与状态**：基于 v2.1.23 commit `2cf040e`，工作分支 `release/2.1.24`；本轮未提交、未发布。根目录、桌面端、移动端版本统一为 `2.1.24`；Android 默认 `versionCode=2012401`，iOS `CURRENT_PROJECT_VERSION=1`。
* **已证实并修复**：PDF 导出旧的单遍正则净化可被畸形嵌套标签绕过，重新拼出指向 `file://` 的活动 meta refresh；在隔离 ARM 实例用合成 canary 文件复现 Chromium PDF 包含 canary 内容。现改为 `parse5`（`7.3.0`）解析 HTML5 树后按标签/属性白名单重新构造文档，危险子树整体丢弃；图片来源、CSS 与 PDF CSP 分别受限。新增回归覆盖畸形嵌套标签、危险标签/属性与正常打印内容。
* **已修复的其他代码问题**：客户 PATCH `isActive:false` 曾绕过默认零售/批发客户保护，现与 `isEnabled:false` 一样拒绝停用；生产 `JWT_SECRET` 现在拒绝短于 32 字符及已知占位/弱值；可信代理模式忽略 `X-Real-IP`，只从 `X-Forwarded-For` 最右侧地址取来源。报告中 X-Real-IP 项为代码审阅结论，本轮以单元测试验证解析逻辑，未完成真实反代链路测试。
* **报告定性与遗留**：报告另称该 PDF 路径可跨租户读取上传附件、枚举备份目录；本轮只用容器内合成 canary 证实 LFI，未读取真实租户附件/备份，尚未单独确认这两项影响范围。报告所称读取 `/proc/self/environ`、取得密钥后解密全部租户备份是推断，未证实；本轮未读取密钥、系统敏感文件或真实业务数据。缺少代理共享密钥时反代客户端可能共用来源 IP 限流桶，仍需检查实际生产代理配置。首次超管初始化在尚无超管且服务公开时存在抢占风险，须在公网开放前完成初始化。测试数据库角色为超级用户和运行时代码目录可写属于纵深防御待办；报告未证明可利用写入原语或 SQL 注入，本轮未更改这些部署策略。当前没有依据将上述未确认项直接判为误报。
* **自动化回归**：根 TS 测试 456 项（454 通过、2 项因未配置真实数据库跳过、0 失败）；Node 测试 30/30；移动端测试 102/102。`typecheck`、`lint`、生产构建和 `build:mobile-ui` 均通过。`npm audit`：根仍有 6 项 moderate、0 high/critical，均在 ExcelJS → archiver/glob 传递依赖链；移动端 0 项。
* **ARM 合成真实流程**：以随机测试密钥和合成账号在 ARM 测试环境 隔离 Compose 部署，健康检查 HTTP 200；应用只绑定 `127.0.0.1:3124`，数据库无宿主机发布端口，挂载仅在临时目录。真实 API 流程覆盖超管首次初始化、平台登录、创建租户、租户登录、读取客户、零售/批发默认客户 PATCH 停用拒绝（`isActive` 与 `isEnabled` 均 HTTP 400）、普通客户 PATCH/DELETE 软删除及状态回读、合法 PNG 上传、PDF 导出。PDF 文本提取确认正常打印文字保留，`pdfimages` 确认上传图片仍内嵌；畸形 canary 导出 PDF 的文本与原始字节均未包含 canary 字符串。
* **环境覆盖与清理**：ARM 临时 Compose 容器、网络、本地构建镜像及临时部署目录已按项目名定点移除，未运行全局 Docker 清理；SSH 测试密钥保留，未更改/重启 EasyTier。x86 `ARM测试机私网地址（已省略）:22` 多次连接超时，未能完成该机验收。未覆盖真实反向代理、Windows GDI/实物打印机或真实 iOS 设备；这些不能由本轮 API/沙盒测试代替。


### v2.1.24 遗留安全主张隔离复核（2026-12-06）

* **边界**：仅在 ARM 测试环境 的临时 Compose 项目 `jhv2124review20261206` 使用合成账号、合成租户与 canary；未触碰生产数据/服务，未提交、推送或发布。全程未输出密钥或真实业务内容。已删除本轮临时容器、网络、镜像及远端测试目录；保留 ARM SSH 测试密钥，未更改 EasyTier。沙盒到 x86 `ARM测试机私网地址（已省略）:22` 不可达，未能在 x86 覆盖。
* **确认并修复的应用缺陷：同租户未关联附件可经 PDF 内联**。修复前已复现：销售员不能 GET 同租户未关联图片（404），但把该 URL 放进销售单 PDF 可令 12×12 图片被内嵌。`src/app/api/export/pdf/route.ts` 现于内联每个本地上传文件前调用 `canReadUploadedFile(user, tenantSchema, filename)`；无对象级读取权限时不读文件。补丁已在隔离 ARM 镜像重建。修复后真实 API 流程保存并回读合成销售单：授权商品图片 GET 200；未关联图片 GET 404；销售 PDF 200。PDF 检查仅见授权 12×12 商品图及 14×16 浏览器缺图占位图，未关联原图不再内嵌。CSS `file://` 探针被拒绝（400）；危险 HTML 的 PDF 请求成功返回，但攻击内容未进入 PDF。
* **跨租户附件读取：未复现**。账套 B 对账套 A 文件 GET 404；账套 B 的对照 PDF 只出现 14×16 缺图占位图，无账套 A 文件内容。修复后同样流程重测仍为 404。
* **备份目录枚举：直接浏览器正控可读，但经产品 PDF 路由未复现**。以真实运行 UID 1001 生成的 Chromium 正控 PDF 能提取合成备份文件 canary 和目录文件名，证明这些测试路径若被不受控 HTML 访问可读；通过应用 `/api/export/pdf` 的攻击 PDF 未含文件 canary 或目录名。此结果支持 PDF 净化边界有效，不代表所有应用接口或容器内目录权限都已审计。
* **`/proc/self/environ` 与备份解密链：未证实**。Node UID 1001 进程可从自己的 `/proc/self/environ` 读到合成环境 canary；但同 UID Chromium 对 `file:///proc/self/environ`、`/proc/1/environ` 和 `/proc/version` 的直读正控均未渲染出 canary/版本文本，应用攻击 PDF 也未含环境 canary。由于 Chromium 直读正控本身未成功，不能据此断言所有 `/proc` 访问均不可能；本轮没有读取真实密钥或解密备份。生产 Compose 静态配置显示 `BACKUP_ENCRYPTION_KEY` 仅注入 `backup` 容器，不注入 app；因此从 app 的 PDF 路径推导出备份加密密钥并解密正式备份的链条没有证据支持。
* **缺少代理共享密钥：默认配置安全，旧兼容开关存在可复现风险**。隔离默认服务未启用旧转发头信任兼容模式、无共享密钥时，两组不同合成 XFF 地址共用真实来源限流桶：第一组 20 次 403 后第 21 次 429，第二组一开始即 429，说明默认不信任客户端伪造 XFF。显式启用旧转发头信任兼容模式且无共享密钥时，两组 RFC 5737 合成 XFF 各自均可获得 20 次额度后才 429，说明旧模式可被伪造头拆分按 IP 限流。生产安装文档要求公网 HTTPS 配置代理共享密钥；这是代理部署配置风险而非默认应用缺陷，现应在超管运行设置中管理密钥，并要求边缘代理剥除客户端伪造的转发头。本轮未检查生产代理配置。
* **首次超管初始化暴露：一次性引导窗口确实公开，初始化后无绕过**。空测试库上匿名 GET 可查询未初始化状态，匿名 POST 可创建首位合成超管；隔离库最终只有 1 位超管，路由使用 PostgreSQL advisory lock 防止并发重复创建。初始化后匿名 GET 为 `initialized=true` 且不再返回 TOTP setup；匿名重复 POST 为 403。属于首次部署时的抢占窗口，而非初始化后的越权；当前引导流程是产品设计，建议在创建首位超管前仅通过可信内网/隧道访问、完成初始化后再开放公网。未擅自改变初始化契约；若要彻底消除此窗口，需要另行设计并测试带外 bootstrap token/本机初始化方案。
* **数据库超级用户、运行时代码目录可写：已确认的部署加固项，未发现相应应用利用链**。隔离 PostgreSQL 返回 `current_user=erp_user, rolsuper=true`；容器 UID 1001 对 `/app/.next` 与 `/app/node_modules` 写入/删除探针均成功。两者扩大数据库或容器被攻陷后的影响面，但本轮未发现 SQL 注入或代码目录写入原语；应另行评估最小权限数据库角色与只读根文件系统/挂载策略，未在本轮改 Compose/生产部署。
* **回归注意**：首轮修复后真实销售回归通过；重复复跑时，旧合成 `sales01` 设备会话达到其登录上限并返回 409，之后使用新的合成租户/销售员完成独立 PDF 攻击探针，没有把测试账号会话上限误判为业务缺陷。PDF 探针扫描仅输出 canary 布尔值与图片尺寸/计数。


### v2.1.24 安全遗留项最终 ARM 复测（2026-12-06）

* **源码修复**：保留并验证先前的代理头修复——即使旧转发头信任兼容模式开启，未通过共享密钥认证的客户端 XFF 也不参与来源识别；超管初始化默认 `PlatformSetting` upsert 已移动到 PostgreSQL advisory-lock 事务内、管理员计数之后，事务使用 `ReadCommitted`，竞争失败方在锁后返回 403；Dockerfile 使 UID 1001 无法写 `/app/.next` 与 `/app/node_modules`，但保留缓存和业务写目录。`.env.example`、`INSTALL.md` 补充了代理与首次引导部署注意事项。
* **构建与自动检查**：ARM 镜像构建成功（Next.js 16.4.6，TypeScript 编译通过、55/55 静态页）；专用测试镜像 `npm run test:unit`：TypeScript 455 通过、0 失败、2 跳过，Node 30/30 通过；typecheck、lint 均退出 0。隔离 app `/api/health` 返回 200。
* **真实限流 API 回归**：向登录 API 连续发送 21 个无效合成请求，XFF 从 `198.51.100.10` 到 `.30` 每次变化；前 20 个返回 400，第 21 个返回 429。合成 PostgreSQL 只有一个实际来源桶 `auth:172.24.0.1`、计数 20，没有按伪造 XFF 分桶。
* **真实首次初始化并发回归**：清空合成管理员、默认设置和当前限流桶后，GET `/api/superadmin/setup` 返回 `initialized=false`。两份不同合成账号同时 POST：一份 201，另一份明确 403（不再出现首轮的 P2002/500）。库内恰有 1 位管理员、1 条默认平台设置（`allow_public_registration=false`）、该管理员 1 个会话及 1 条关联 `SUPERADMIN_INIT` 审计。审计表当时另有一条关联早前合成尝试的历史记录，不属于本次并发败方；全库是测试库，之后随本轮目录一并清除。应用日志未见 P2002/P2034 并发错误。
* **容器目录权限真实探针**：以 UID 1001 写入探针验证 `/app/.next`、`/app/node_modules` 均不可写，`/app/.next/cache`、`/app/uploads`、`/app/tenant-backups` 可写。
* **仍属部署加固而非本轮源码修复**：合成库确认应用 DB 角色 `erp_user` 仍为 PostgreSQL superuser；本轮未改角色权限或生产 Compose，建议另行迁移到最小权限角色。首位超管仍是匿名的一次性 bootstrap 产品流程，锁只解决并发原子性、不能消除首次上线的抢占窗口；部署前后应确保初始化只经可信内网/隧道访问，若需关闭窗口应另行设计带外 bootstrap 机制。
* **边界与清理**：只用合成数据和 ARM 隔离 Compose 项目；未触碰生产、未提交/推送/发布。已移除该项目容器、网络、三张专用构建镜像、远端测试目录及本轮临时 API/日志文件；ARM SSH 测试密钥保留，EasyTier 未改。x86 `ARM测试机私网地址（已省略）:22` 探测超时，未能在 x86 复测。
* **仓库与资源最终检查**：`git diff --check` 无输出、通过；保留原有未提交工作树，不含报告或本轮测试临时文件。检查时 `工作区` 可用空间 181,297,152 字节，inode 可用 137,589（总 inode 1,868,096）；空间仍接近满载，未在本机重试安装依赖。
* **最新资源余量（2026-12-06 22:29:42）**：`工作区` 可用 181,276,672 字节，inode 可用 137,590；上一条是稍早一次读取。

## v2.1.26 PDF 公平调度与取消（2026-12-07）

* **基线与范围**：GitHub main `7227004e98fcfcadf93c1d93b27dd15a9fb2000a`（v2.1.25）；服务端、电脑版递增至 2.1.26；移动 App 保持 2.1.25，本轮不构建或发布 App。当前工作树尚未提交、推送或发布。
* **调度**：`src/lib/pdf-render-limiter.ts` 保留可替换调度接口，当前仅单 Node 进程内有效；按租户再按用户轮转，键为签名会话中的租户 ID / 用户 ID（平台主账套回退为 `public`），每人最多 1 跑 1 排；默认并发 2、队列 8、队列等待 20 秒，超限/等待超时返回 429 与 `Retry-After`。未来多实例应改成 PostgreSQL 租约及心跳回收，不能直接把内存调度当成跨实例共享锁，不引入 Redis；暂不做重任务权重。
* **最终 ARM 镜像复验**：干净源码构建（包含租户 ID 队列键）成功；隔离 Compose 使用该镜像。将 `PDF_RENDER_TIMEOUT_MS` 留空后以源码默认 40 秒渲染合成 1000 行、5 张商品图片的负载三次，耗时 11.596 / 11.199 / 11.396 秒，均为 46 页、5 个图像对象、约 3.14MB；健康检查 200，完成后 Chromium 进程和 PDF 临时文件均为 0。最终镜像并发复测中两份大单约 12.604 / 13.078 秒完成，同用户第三个请求 0.062 秒返回 429、`Retry-After: 9`，其他同账套和跨租户合成请求完成；断开运行请求后 0.327 秒内文件清零，断开排队请求后后续导出成功。另将队列上限设为 500ms，等待超时约 0.53 秒返回 429、`Retry-After: 1`，后续请求 200。以上负载由真实业务数据、模板和 `PrintRenderer` 生成，并非浏览器最终序列化 payload。
* **超时与清理**：渲染默认 40 秒（可配置 1–120 秒），HTML 净化默认 5 秒；超时状态码 504。请求信号和 deadline 贯穿队列、净化、文件及独立 Chromium 进程组；finally 释放租约并删除临时文件。前端依 HTTP 状态码识别 504，不依赖代理可能替换的正文；429 遵循 `Retry-After` 自动重试一次，导出期间禁用重复点击。
* **容器修复**：运行镜像显式 `chmod 644 ./package.json`，避免源码文件为 0600 时非 root 的 Next.js 无法启动。ARM 真机发现 Chromium 后代退出后会被 PID 1 的 Node 留为僵尸，因此 Compose 的 app 启用 `init: true`，纯 `docker run` 须使用 `--init`，无需新增应用依赖。隔离实例启用 init 后，超时与断开测试均未观察到 Chromium 或临时文件残留。
* **ARM 接口与组件实测**：通过业务 API 创建合成租户、用户和 1000 行销售挂单，使用实际 A4 模板、实际 `PrintRenderer` 和 5 张合成商品图片在 ARM 生成打印负载（非浏览器最终序列化结果）。隔离 OpenResty → Next standalone 的三次单任务请求耗时 11.450 / 11.128 / 11.169 秒，均返回 200，PDF 46 页、5 个图片对象；并发两大单分别约 12.828 / 13.011 秒。以最慢约 13 秒的三倍向上取整为默认 40 秒，仍需最终浏览器真实负载复核。多用户/双租户实测同用户第三次请求 0.056 秒返回 429，附 `Retry-After: 9`；其他合成用户任务完成，健康检查 200。代理断开运行中请求后约 0.067 秒内临时文件清零，后续小单正常；排队请求断开后新请求可进入、完成。将隔离时限设为 2 秒时，合成大单 2.148 秒返回 504，Chromium 与临时文件均清零，后续小单和健康检查正常。
* **ARM 浏览器验收与范围内修复（2026-12-07）**：仅在独立 Compose 和合成账套操作。三行销售挂单从浏览器真实点击导出，等待时按钮显示「生成矢量 PDF 中...」并禁用；服务端返回 200，浏览器普通 HTTP 路径显示成功并恢复按钮。代理保存的实际浏览器请求 PDF 可提取单号、客户和 3 行明细。发现首次 429 等待时缺提示，已在共享请求函数和销售、财务、对账界面补充提示；保持原函数调用兼容，并加入首次回调、仅重试一次、二次 429 与中止测试。修复后使用真实 ARM 合成渲染负载，浏览器首次 429 的等待期间实际观察到「稍后重试」和禁用按钮；代理记录 `Retry-After: 1`，响应后约 1.688 秒发起唯一一次重试，第二次仍 429 后显示繁忙提示并恢复按钮。修复后无拥塞再导出为 200、页面显示成功并恢复按钮。
* **检查与未完成项**：ARM 镜像构建成功，`node --import tsx --test tests/v2.1.25-pdf-dos.test.ts` 19/19，`npm run typecheck`、`npm run lint`、`git diff --check` 通过。浏览器下载目录留有可解析的 `.crdownload` 临时文件，无法确认浏览器最终完成保存；不可把页面成功提示或代理副本等同最终保存。小单 PDF 两页，第二页未提取出文字，但预览显示一页；版式问题不属本轮并发范围，未修改。此前打开 1000 行大单分享弹窗时浏览器环境关闭，故未完成大单浏览器导出、图片嵌入及默认时限的最终浏览器验证；真实 429 后重试成功的浏览器路径未验证（该路径有单元测试）。财务、对账和移动打印路径未做浏览器或真机验收。
* **下载证据与清理**：检查时浏览器下载目录的 `Unconfirmed 662451.crdownload` 为 198,339 字节，可解析为 PDF 1.4、2 页，能提取小单单号和 3 条明细；它仍是未确认临时文件，未证明最终保存完成。该文件与本轮代理副本随后按测试清理删除。专用 Compose 容器、网络、两张带本轮标签的镜像、ARM 临时目录及代理、浏览器测试标签、回环隧道、本轮本机临时文件均已移除；复用 SSH 密钥保留。未触碰生产，未提交、推送或发布；`mobile/` 无改动。sandbox `工作区` 可用空间约 108 MB，仍接近满载，不清理其他任务文件或共享缓存。

* **浏览器下载补证（2026-12-07 14:51，修正上文证据不完整处）**：只读检查浏览器下载历史发现，14:45:23 的小单 blob 下载 GUID 为 `7bcc51fd-fbf1-49d6-ab6e-ad97e0e99161`，`state=1`（Chromium `COMPLETE`）、`interrupt_reason=0`、接收与总大小均为 198,339 字节；记录的当前和目标路径相同，为 `/tmp/manus-browser-artifacts-d8k005/7bcc51fd-fbf1-49d6-ab6e-ad97e0e99161`。该浏览器自动化目标文件仍存在，SHA-256 `88e5446792cf856ab3fdfc86907d329b364e0eb0f188ce3e3050d7a4d9c9907a`，`pdfinfo` 与 `pdftotext` 可正常读取，显示合成销售单 `XSD202612070001`、3 条商品明细与 ¥33.00；文件 2 页、第二页未提取到文字。由此可确认浏览器自动化下载已完成并落盘，不是单凭页面成功提示或代理副本；但目标由浏览器自动化重定向到临时目录，并非普通用户下载目录中的具名 `.pdf`，因此普通浏览器默认目录/文件名最终保存仍未验证，也不能证明先前已删除的 `.crdownload` 最终完成。该合成 PDF 暂留作约 194 KiB 的验收证据。
* **本次续验边界**：沙盒 `工作区` 仍仅约 108 MB 可用，上一轮隔离 ARM 测试容器和隧道已销毁，无现成服务可复用；为避免磁盘耗尽，未重建、未新启远端资源或触及生产。1000 行浏览器导出、429 后重试成功、财务/对账与移动端浏览器或真机仍未验证；现有分支未提交、推送或发布，SSH 测试密钥保留，移动端无改动。

### v2.1.26 ARM 反代及浏览器续验（2026-12-07）

* **测试范围**：仅使用独立 ARM Compose、合成租户和数据，OpenResty 配置 `proxy_ignore_client_abort off` 并关闭请求、响应缓冲；测试并发 1、排队上限 2、等待上限 20 秒、渲染上限 90 秒，不代表所有反代或生产部署的行为。ARM 专用测试镜像的完整 `npm run test:unit`、`npm run typecheck`、`npm run lint` 均通过，生产运行镜像构建通过。
* **真实代理断连与浏览器重试**：冻结一个运行中的 Chromium 并占满两个排队槽；第四个请求返回 429、`Retry-After: 1`。通过 OpenResty 取消排队请求后，同一用户的替代请求可入队；取消另一排队请求及运行请求后，替代请求返回 200，健康检查 200。代理记录取消请求 499，说明该测试配置下断连可传到应用并释放容量，不推断此前不同代理配置或所有部署均如此。另一次在相同方式构造的真实浏览器拥塞中，浏览器第一次请求返回 429 和 `Retry-After: 1`，测试占槽请求取消后唯一一次重试返回 200；按钮从禁用恢复并显示导出成功。
* **下载与未完成项**：上述单行订单的浏览器下载记录显示完成、接收字节等于总字节，具名 PDF 在浏览器下载目录存在，文件有完整 EOF 标记，`pdfinfo`/`pdftotext` 可读出单号、客户与商品。PDF 有两页，第二页未提取到文字；小 A4 单据空白页是独立版式问题，不在本轮并发范围，未修改。千行订单曾从浏览器发起请求，OpenResty 返回 200、约 6.814 秒，但当时浏览器操作状态不确定、测试标签被自动关闭，未找到完成的千行 PDF；重新打开千行分享界面时浏览器操作再次超时并自动关闭标签。不能把服务端 200 当成浏览器下载完成，也未验证浏览器真实负载在默认 40 秒时限内完整下载；因此本轮未满足发布条件，未提交、推送或发布。
* **真实代理超时及清理**：保持前述 20 秒队列、90 秒渲染测试配置及代理 180 秒读取时限，冻结运行中的 Chromium，并以不同合成账号通过代理排队；排队请求按期返回 429，运行请求到期返回 504。超时后未见 Chromium 进程或匹配的 PDF 临时目录，健康检查 200。该结果属于上述隔离配置，不能替代默认配置下浏览器千行完整下载验证。
* **资源收尾**：已移除本轮专用 Compose 容器和网络、两张本轮构建镜像、ARM 测试目录及合成数据库、本轮沙盒合成数据和脚本、测试 PDF 和专用 SSH 隧道；保留项目工作树及复用的 ARM SSH 测试密钥，未触碰其他项目或生产服务。移动端文件无改动。

### v2.1.26 千行分享及分页续验（2026-12-07）

* **修复**：分享时先加载当前单据的默认模板，避免先渲染上次选择的模板；复用可见分享渲染，去重 CSP 样式；动态表格测量等待样式和字体就绪并响应图片、尺寸变化，打印、PDF 和图片输出等待测量稳定及图片完成。PDF HTML 白名单仅保留 `div` 的精确 `erp-print-area` ID，其他 ID 仍移除：此前根 ID 被剥离，使 `#erp-print-area` 内的打印 `display`/`gap` 清零规则失效，预览页间间距逐页累积，内容及页码下移。没有改动不相关的小单 A4 空白页版式。
* **新验收覆盖上文“千行下载未证实”的旧状态**：在仅回环绑定的独立 ARM Compose 合成账套，对 1000 行、5 种合成商品图片的销售单分别先订阅浏览器下载事件、单次点击导出，等待浏览器报告下载完成；PDF 结构及 EOF 正常，`pdfinfo`/`pdftotext` 可读。服务端 PDF 渲染相关环境变量为空，采用源码默认值（渲染上限 40 秒），不能以此推断其他部署或负载也适用。
* **A4 带图**：旧样本物理 127 页而模板总页数为 125，页码错位；修复后物理 77 页、模板页码 1–77 正确且无尾部空白页，1000 行和 1000 条完整备注按序各一次，PDF 为 3,895,869 字节、5 个图片对象和 1000 次图片放置；抽检第 1、5、6、7、38、39、76、77 页，图像可见，表格及页脚未见重叠。SHA-256 `2eed56583281e67c90d3a165d2bb9e03b063e3b8faa9110c3557b1b0635d8c15`。
* **二等分**：旧样本 173 个物理页、172 页有内容，模板页码总数 167，多个页码落到纸张下缘；修复后 167 物理页、模板页码 1–167，无尾部空白页，1000 行按序各一次，PDF 为 4,900,534 字节；抽检第 1、3、4、5、37、38、39、72、73、140、141、166、167 页，页码在纸张内。该模板固定行高并按原设置省略较长备注，不代表备注完整展开。SHA-256 `d04d5c86bb87ff46e869ba3caaae86f5455f76c4cea6b79e2ec9759c55af5e86`。
* **分享预览**：上次选择二等分、默认设为带图 A4 后再次打开时，先显示默认模板加载态，随后显示 A4，而非先显示旧二等分；另一次有界 ARM 隔离环境测量，从点击分享至观察到分页测量就绪为 5.986 秒，随后检查为 77 页、1000 张图片加载成功。仅为一次合成测试，未在用户设备上对比测量，也不代表大单渲染时始终无卡顿。用户随后反馈 NAS 局域网真机查看及导出千行单据约 1–2 秒，整体内容下压问题已消失，速度完全可接受；这是用户提供的实测结果，不是自动计时。浏览器自动化最终 PDF 位于临时目录而非用户普通 Downloads，文件路径可能随自动化会话清理。
* **最终代码检查**：`npm run test:unit` TypeScript 495 通过、2 跳过、0 失败，Node 39/39；跳过项为未提供可选 GeoLite2 数据库、未提供 `JH_TEST_DATABASE_URL` 的 PostgreSQL 双池并发测试。此前打印/PDF 安全、分页及性能专项 20 项通过；最新 `npm run typecheck`、完整 `npm run lint` 和 `git diff --check` 通过。字体测试中旧断言要求字体等待与快照紧邻，现改为明确要求先等字体、再等渲染就绪、最后快照，不减弱检查。新增的两个 `v2.1.27-*` 测试文件名为本轮内部回归名称，不代表已发布 2.1.27。
* **边界与资源**：财务、对账、Windows/Electron、移动 App 与实际打印机未做本次真实设备验收；原有小 A4 独立空白页问题按要求未处理。该次记录中的“NAS `db-roles` 问题”是旧服务/脚本流程下的验收事项，已由 v2.1.28 数据库入口与 metadata 版本机制替代；此处不代表已在真实 NAS 上验收新流程。已删除本轮专属 ARM Compose 容器、网络、测试镜像、目录及合成数据，关闭测试浏览器标签及 SSH 隧道，保留工作区代码及复用 SSH 密钥，未触碰生产环境。移动 App 版本保持 2.1.25，不升级或发布新 App；后续 PR CI 构建仅用于验证，不把 Actions artifact 当作 App 发布。

* **GitHub PR 后续状态（2026-12-07）**：上述验收代码提交 `885e39d679a54b7e55acd4a0ba5f88089dabd607`，已推送 `feat/pdf-export-fair-scheduler` 并创建 PR #17，尚未合入 main、打标签或发布。Windows GDI 打印检查成功，PR 场景的 Windows 安装包构建被跳过。iOS PR 工作流因为根 `package.json` 改动而自动触发，实际日志显示根版本 2.1.26、移动和 Xcode 版本 2.1.25 被现有“必须一致”规则拒绝，失败于编译和 IPA 打包之前；不能声称 GitHub 全部检查通过。Android 工作流亦要求根、桌面和移动端版本一致，移动 UI 构建标识仍以根版本生成。后续应先设计并验证独立移动版本的 CI / 构建标识策略，不要为了对齐版本而直接升级或重发移动 App，也不要绕过失败检查合并；本次没有改移动端或移动工作流。该条是 PR 创建后新发现，尚留在本地未提交的交接文档中。

* **移动端 CI 独立版本策略（2026-12-07，提交前本地验证）**：iOS / Android workflow 分别以 `mobile/package.json`、原生工程版本、服务端移动 App 标识和平台 UA 核对 App `2.1.25`；最低兼容版本不得高于 App。服务器/电脑版 `2.1.26` 是内嵌 UI `version`，UI 另写目标 `appVersion=2.1.25`；CI 和 Android Gradle 分别核对两个值、提交和源码构建时间。移动端「界面构建」提示改为比较目标 App 版本，合法的 UI 2.1.26 不会因 App 2.1.25 而误报旧产物。新增 `unified-version.test.ts`、移动端 UI 版本测试覆盖独立版本、兼容下限、标签、versionCode 和双版本元数据。两份 workflow YAML、版本步骤 `bash -n`、模拟 PR 版本检查通过；`npm run test:unit` TypeScript 495 通过、2 跳过、0 失败，Node 39/39；移动端测试 102/102，`npm run build:mobile-ui` 实际产物校验 UI 2.1.26 / App 2.1.25；根 `npm run typecheck`、`npm run lint`、`git diff --check` 通过。工作树改动尚未提交/推送，GitHub Actions 尚未重跑；合并与发布仍须等 PR 全部检查成功，不发布移动 App。


## PR #17 最终状态（2026-12-07）

> 本节覆盖本文件前文中“待推送、CI 待重跑、尚未合并”等进度快照；它们描述的是当时状态，后续完成情况以本节为准。

* PR [#17](https://github.com/FinalForever/ERP/pull/17) 已通过普通合并进入 `main`，未绕过分支保护。功能提交 `c1f587f75d095c51599b0c4bf828ca971dcd2195`，合并提交 `c522af0c39708c21b9f7f98671aeb2048a770869`；GitHub 记录合并时间为 2026-12-07 13:37:32 UTC，`main` 已指向该合并提交。
* Android APK、iOS 未签名 IPA、Windows Desktop 三项 Actions 全部成功：[Android #47832310991](https://github.com/FinalForever/ERP/actions/runs/47832310991)、[iOS #47832310794](https://github.com/FinalForever/ERP/actions/runs/47832310794)、[Windows #47832310732](https://github.com/FinalForever/ERP/actions/runs/47832310732)。这些移动端工作流结果仅用于 CI 验证，不是移动 App 发布。
* `main` 上 `package.json` 为 2.1.26、`mobile/package.json` 为 2.1.25；移动 UI 构建元数据分别写入服务器/UI `version=2.1.26` 与 App `appVersion=2.1.25`。未升级或发布移动 App。
* 按用户最新指示，本轮仅合并 PR；没有创建 `v2.1.26`、`desktop-v2.1.26-1` 标签或正式 GitHub Release，也没有额外部署服务器或发布电脑版安装包。旧 `db-roles` 路径后续被 v2.1.28 数据库入口实现取代；真实 NAS 上的新版流程仍需部署环境验收。
* 此最终状态记录是本机工作区中的交接补记，没有另行提交或推送，以遵守“只合并 PR”的范围。


### v2.1.27 同轮开发与本机验收（2026-12-07）

* **功能范围**：根项目、服务端移动版本标识、移动 App、iOS marketing version、Android versionName 均为 2.1.27；iOS build 为 1，Android versionCode 为 2012701。新增移动端显示服务端版本、个人密码/TOTP 管理及账套员工账号安全；Windows 桌面端可配置闲置锁并以 PIN、账套密码或 Windows Hello 解锁；保留既有 PDF 分享预览/分页修复，不更改无关 A4 空白页格式。
* **移动生物识别直登**：仅由用户在设置中主动启用，凭据与所选服务器绑定，切换服务器即清除；iOS 使用 Keychain 当前生物识别集保护与设备本机不可迁移属性，Android 使用 Keystore AES-GCM 并要求强生物识别 CryptoObject 授权。服务端仅验证当前登录账套身份的密码/TOTP，不签发会话并共享认证 IP 限流；不保存 TOTP 动态码。启用 TOTP 时直登后仍需完成 TOTP 登录。
* **测试结果**：`npm run test:unit` 的 TypeScript 单测 502 通过、2 跳过、0 失败；Node 单测 44/44 通过。移动端 Node 回归 107/107 通过，其中直登专项 5/5。跳过项为可选 GeoLite 数据和未配置 `JH_TEST_DATABASE_URL` 的 PostgreSQL 双池并发测试；未连接真实数据库或账套。
* **检查与静态构建**：根 `npm run typecheck`、`npm run lint`、移动 UI 类型检查、`git diff --check` 均通过；ESLint 0 错误、2 条 `SettingsView.tsx` 的 `window.location.assign()` 警告。`npm run build:mobile-ui` 成功，产物位于 Git 忽略的 `mobile/www/erp`（约 2.3 MB），不包含测试数据。版本配置与构建元数据核对一致。
* **验收限制**：本机没有 Xcode/Swift、Android Gradle/SDK/adb，因此未生成本机 IPA/APK；无隔离 PostgreSQL、合成账套账号或 iOS/Android/Windows 实机，真实数据库流程、系统生物识别硬件和 Windows Hello 设备验收未完成。单测/静态测试不等同于真实账套或设备端到端验收。下一步通过不发布的草稿 PR 触发 GitHub iOS/Android Actions，仅下载 CI 产物；不合并、不打标签、不创建 Release。
* **发布边界**：测试报告存放于 `测试报告-JH-ERP-v2.1.27.md`，不纳入源码包和 Git。用户授权将本轮源码推送到 `feat/v2.1.27-server-version-display` 并创建指向 `main` 的草稿 PR 仅用于构建；不合并或正式发布。

## v2.1.28 数据库角色授权设计（当前）

* 删除 initdb.d 角色脚本，不再用 `db-roles` 命令或容器。授权由数据库入口在官方 PostgreSQL TCP ready 后按版本核验并必要时事务重做；metadata 版本 3 是权威状态，marker 不是权威版本源。
* `ERP_ROLE_SCHEMA_VERSION` 与 `src/lib/role-schema-version.json` 必须一致（当前均为 3）。DB healthcheck 和 app 的启动/health API 均验证版本；不要通过手改 marker 或跳过 healthcheck 处理错配。DB 后续 unhealthy 不会自动停止既有 app。
* 全量恢复默认重授权；`PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh` 是授权修复入口，不读备份也不运行 restore。恢复容器需挂载 `./database:/jh-erp-db:ro` 并传角色及版本环境变量。
* 升级时遵循 INSTALL.md 当前流程：备份、维护窗口暂停 app、检查旧 owner 与 `LEGACY_DATABASE_USER`，再 `docker compose up -d --build`；纯 Docker 用数据库 entrypoint，不运行旧角色脚本。
* 设置导航将“员工与角色权限”放入“账号与安全”；账号安全组共用一次重认证门禁，组内切到员工权限不再次提示。客户详情移除专属商品价格区块，客户/供应商设置新增默认关闭的 `showUnpaidSalesOrders`；详情 API 在开关关闭时不查询/返回未结单，收款弹窗通过既有 `finance.collect` 未结订单 API 获取核销选单，底层客户价记录逻辑保留。
* Web/PWA、Android、Windows 图标资源来自当前 iOS AppIcon 源；版本按根/Windows 服务端与移动 App 分轨同步。v2.1.28 功能变更更新移动 App 标识与原生版本，iOS build suffix 按现有 build 1 约定。
* 打印模板为每种 `PrintDocType` 补齐一份非默认 `THIRD` 模板；连续纸宽 241mm、高 93.1mm（11 英寸全幅 279.4mm 的三等分后按数据库一位小数记录）。API 为旧账套按 `(docType, paperType)` 补缺，不覆盖已有模板；手动 seed 在空白账套播种。实际打印 CSS / PDF / Windows 微米参数都需保持 241×93.1mm。
* 编辑商品移除图片：必须先成功提交数据库更新，再在单个事务中扫描所有可见业务表；对 runtime 可写表按稳定顺序加 `SHARE` 锁，最终核对引用并在锁内删除。只读角色 metadata 表仍参与扫描但不加锁（仅 SELECT 的 runtime 角色无权持锁，且该表不存上传 URL）；runtime 不可写入的其他表也会扫描，正常应用请求无法并发新增引用。`public` 账套根目录上传会扫描所有租户 schema。商品主图/规格、独立订单附件、店铺 logo/印章和打印模板资产等真实引用会保护原图。销售/订单只从商品记录派生展示的图片不是独立引用。只有原文件确为本地上传孤儿时才删原文件及其变体缓存；可写表锁定失败、数据库查询失败或 URL/路径不能严格归入本地上传文件时均不删除。全表扫描在大规模生产数据下的锁等待/耗时尚未测量。

### v2.1.28 最终验收与发布（2026-12-08）

* `npm run test:unit`（最终复核）：TypeScript 517 项中 515 通过、2 跳过、0 失败；跳过项是需要 `GEOLITE2_TEST_DB` 的可选 GeoLite2 数据测试，以及 `tests/v2.1.23-shared-rate-limit.test.ts` 中因未配置 `JH_TEST_DATABASE_URL` 而跳过的双连接池 PostgreSQL 并发测试。Node.js 单测 45/45；移动端回归 107/107；核心专项测试 18/18；根项目 TypeScript 检查通过。
* 额外使用临时、合成数据 PostgreSQL 18.7 容器运行真实集成验收：fresh install 创建 v3 metadata 与 managed roles；runtime 角色的表 DML 权限可用，但不能创建 schema/database 或改 metadata；非 owner 且不属于 migrator 的 runtime 可锁定 DML 表，但无法锁定仅 SELECT 的 metadata；调用真实图片清理函数验证 public 本地引用与跨租户引用均保护源文件/变体缓存，引用移除后只删除确认的源文件及缓存，租户 schema 同样通过；Compose 等效 DB healthcheck 在 v3 匹配时健康、版本错配时失败关闭；只重启 DB 时 marker 与 metadata 匹配走快速路径；metadata 过期时重启会事务修复到 v3 且保留业务探针数据；`RESTORE_GRANTS_ONLY=1` 只为非默认 `PGDATABASE` 应用授权、不读备份也不覆盖数据。临时容器、网络、测试文件与数据已清理。此为隔离容器验收，不代替真实 NAS/生产环境升级或恢复演练。
* `npm run build` 生产构建通过，独立服务器产物 `.next/standalone` 约 72 MB；移动 UI 构建通过，`mobile/www/erp` 约 2.3 MB（Vite 对非 module 的 `/erp-mobile-bridge.js` 给出一条非致命提示）。两者均为忽略目录，不纳入 Git。Docker Compose 配置验证通过：DB 镜像为 `postgres:18.7-alpine3.24`、无宿主机端口映射，并按 metadata 比对版本健康检查。`npm run lint` 通过，0 错误、2 条 `SettingsView.tsx` 内部页面 `window.location.assign()` 警告；相关 shell `bash -n` 和 `git diff --check` 通过。
* 本机为 Linux，无 Xcode/Swift 与 Android SDK/Gradle，故未在本机生成原生 IPA/APK；桌面/移动可分发包应由 GitHub Actions 对应平台标签构建。未连接或部署真实 NAS/生产服务器；真实设备、生物识别硬件与 Windows Hello 尚未验收。
* 验收报告置于仓库外 `测试报告-JH-ERP-v2.1.28.md`；源码包独立交付且不含测试数据或报告。PR、合并、三平台 Release 与 Actions 的最终链接见本文末尾“GitHub 最终状态”。


## v2.1.28 GitHub 最终状态（2026-12-08）

* PR [#19](https://github.com/FinalForever/ERP/pull/19) 已按普通 merge-commit 流程合并至 `main`。代码提交 `f9de124098e1ccbc2304cd13cfc4f6ef8b9a72e6`，合并提交 `52ac70761cfb59c24c9ef72698ddc38993d561ae`；未绕过保护检查。
* PR 构建检查全部成功： [Windows #47961830325](https://github.com/FinalForever/ERP/actions/runs/47961830325)、[iOS #47961830364](https://github.com/FinalForever/ERP/actions/runs/47961830364)、[Android #47961830447](https://github.com/FinalForever/ERP/actions/runs/47961830447)。
* 三个平台发布标签均指向合并提交，标签 Actions 全部成功：[Android #47962994323](https://github.com/FinalForever/ERP/actions/runs/47962994323)、[iOS #47962994510](https://github.com/FinalForever/ERP/actions/runs/47962994510)、[Windows #47962995452](https://github.com/FinalForever/ERP/actions/runs/47962995452)。
* GitHub Releases：[Android v2.1.28-1](https://github.com/FinalForever/ERP/releases/tag/android-v2.1.28-1)（签名 Release APK）、[iOS v2.1.28-1](https://github.com/FinalForever/ERP/releases/tag/ios-v2.1.28-1)（未签名 IPA）、[Windows Desktop v2.1.28-1](https://github.com/FinalForever/ERP/releases/tag/desktop-v2.1.28-1)（安装版与绿色免安装版）。
* 源码包和验收报告均独立于 Git；报告不得放入源码包。源码包基于合并提交 `52ac70761cfb59c24c9ef72698ddc38993d561ae`，不含 `.git`、生成的测试数据或报告。未触碰生产/NAS。


## v2.1.30 内部变更记录（历史；后续修复与验收后以 v2.1.33 为当前基线）

* **当前部署形态（以此为准）**：Compose 服务为 `db`、`provisioner`、`app`、`backup`。启动顺序 db healthy → provisioner（同 app 镜像，`ERP_SERVICE_MODE=provisioner`）完成 public 与全部租户 `db push` 后 healthy → app 启动。provisioner 不映射端口、仅在 `erp_internal` 可达，唯一持有 `ERP_MIGRATOR_*`；app 只有 `ERP_RUNTIME_*` 与 `ERP_SCHEMA_PROVISIONER_URL`。上文 v2.1.28 及更早的部署描述仅为历史。
* **provisioner 安全模型**：内部令牌由 `JWT_SECRET` 派生，app 也能算出，因此**按“app 被攻陷 = 攻击者可调用全部接口”设计**。接口只有：新建（每小时限速 `PROVISIONER_MAX_CREATES_PER_HOUR`，默认 20）、回滚（只删除本进程 30 分钟内创建、未登记、且在 `jh_erp_prov.provisioned_schemas` 记账、没有任何数据库对象的空 schema，否则 409）、归档（只接受 `public.tenants` 已登记的非主账套；改名 `jh_d_<原名>_<epoch>`、收回 runtime 权限、把租户行快照写入 `jh_erp_prov.archived_schemas`）。**没有归档永久删除 API**；HTTP 回滚只能物理删除本进程刚创建、未登记且空无对象的 schema。唯一后台任务把本服务创建、超过 1 小时仍未登记的 schema 归档（不删除）。客户端/代理超时不证明建账已经回滚，可能存在已建且由 `provisioned_schemas` 记账、但尚未写入 `public.tenants` 的 schema；应先检查租户登记、provisioner 台账和容器日志后再决定是否重试。非空 schema 不物理删除，超时遗留超过一小时仍未登记时由后台 sweep 归档并保留数据。
* **abandoned sweep 阈值安全**：生产维持默认 1 小时等待值；若设置 `PROVISIONER_ABANDONED_AFTER_MS`，必须大于最长合法账套建账耗时，否则慢建账可能在登记前被归档。
* **物理删除/恢复**：只能由维护人员在 provisioner 容器终端执行 `node scripts/archive-maint.mjs list | restore <归档名> | purge <归档名> --confirm <归档名>`；只处理 `archived_schemas` 登记过的对象。
* **角色权限版本沿革**：v2.1.30 为版本 4、v2.1.33 为 5、v2.1.35 为 6、v2.1.55 为 7；v2.1.56/2.1.57 起为版本 8，当前 v2.1.59 为版本 8（未变），租户 LOGIN 角色名称与派生口令均限定到当前数据库。历史版本先对 public/jh_t_/jh_d_ 的 schema、表、序列收敛 runtime 与 PUBLIC 权限，并收回 migrator 默认权限；当前版本继续对租户 schema 使用独立 LOGIN 身份，同时保留既有 `jh_erp_prov` 隔离与归档维护机制。
* **其他**：枚举查询参数白名单（`src/lib/query-enum.ts`，非法值 400）；移动 App 保持 2.1.28，`MOBILE_APP_MIN_VERSION = '2.1.28'`。
* **残余风险**：runtime 仍可逐行增删改业务数据（业务需要），app 被攻陷时只能靠加密备份与异地备份兜底；runtime 可写 `public.tenants`，插入指向不存在 schema 的登记行会让下次角色迁移拒绝执行（可用性问题，不丢数据）；backup 容器仍持有 bootstrap 超级用户口令（不对外）；npm audit 报 exceljs 间接依赖 unzipper/glob，项目只用内存 `xlsx.load`，不可触发。

## v2.1.32 修复与 ARM64 验收记录

* **注册错误映射**：已占用主账号、邮箱和明确识别的 Tenant 唯一键冲突返回 HTTP 409；用户输入校验返回 400；未知初始化/数据库异常保持通用 500。未知 `P2002` 原样保留并映射为 500，不误报为输入错误；失败回滚不物理删除非空 schema。
* **纯 Docker 部署说明**：db 与 backup 命令显式传入 `ERP_ROLE_SCHEMA_VERSION=5`；`.env.example` 的 `BACKUP_CRON` 以 shell 引号包围，可由 `source .env` 安全加载；新建 PostgreSQL 18 空数据目录先设属主 `70:70`、权限 `700`，既有数据库目录不重复递归改权。
* **回归检查**：`tests/v2.1.32-registration-conflict.test.ts` 9/9，包含未知 `P2002` 标准化后仍映射 500 的断言；完整 TypeScript 单测 527 项中 525 通过、2 项可选跳过，Node 测试 65/65，严格类型检查通过。本机 standalone 产物复制因工作区 inode 耗尽中断；目标 ARM64 Docker 完整生产构建通过。
* **ARM64 镜像构建**：源码包在 ARM64 测试机原生 `aarch64` 上完整构建为 Linux/ARM64；Prisma 生成、Next.js 优化生产构建及 standalone 封装全部通过。镜像 `jh-erp-v2.1.32-accept-app:review`，ID `sha256:18e0f9da7a40cebe44bab0e5fb5c20de53eb777debca2869014b7b6b795fe6ed`。
* **ARM64 合成数据注册复核**：未重跑首次超管初始化；在既有隔离网络、PostgreSQL 18.7/schema 版本 5 与 provisioner 上临时启动新镜像容器 `jh-erp-v2132-accept-app-recheck`（只绑定 `127.0.0.1:32333`，复用 3 个合成验收挂载）。新 app 健康 HTTP 200，环境不含 migrator 凭据；真实超管登录 200、新邀请码创建 201、租户注册 201；重复主账号/邮箱分别 409，非法短账号 400；邀请码使用次数最终为 1（只计成功注册）。原 app 与数据库保留未动。
* **备份验收与边界**：backup 容器显式使用角色版本 5、未映射宿主机端口；手动备份成功生成数据库与附件两份加密文件及各自 HMAC `.mac`，文件权限为 600。`RCLONE_REMOTE` 留空，因此本次只验证本地加密备份，未验证远端同步。全程仅使用合成数据，不连接生产账套或生产备份。
* **客户端版本**：服务端与 Windows 客户端目标版本为 2.1.32；没有移动端功能变化，移动 App 与最低兼容版本继续保持 2.1.28。

## v2.1.31 发布记录（历史）

* **app/provisioner 凭据隔离**：Compose 与纯 Docker 部署均把 migrator 凭据限定于 provisioner/db/backup；app 缺 provisioner 默认拒绝启动，旧单容器模式需 `ERP_ALLOW_LEGACY_SINGLE_CONTAINER=1` 显式 opt-in。
* **恢复 owner 白名单**：导入由 bootstrap `PGUSER` 持有时可被授权脚本识别并转交 migrator；`LEGACY_DATABASE_USER` 可为另一角色，未知对象 owner 仍 fail-closed。
* **PUBLIC 默认 ACL**：角色 schema 版本 5 撤销 migrator 与 bootstrap 的全局及目标 schema PUBLIC 默认表、序列、函数、类型权限；runtime 的后续表/序列/类型仅授最小权限。归档租户时也撤销该归档 schema 未来对象的 PUBLIC/runtime 默认权限。
* **租户生命周期**：登记、回滚、归档使用相同 advisory transaction lock；登记核验 schema 存在；归档使用一次性写锁避免并发事务的 SHARE 锁升级死锁，schema 改名、归档快照、登记流水清理及删除正式租户行同事务提交。归档恢复将 runtime ACL 规范化；不承诺保留手工逐对象 ACL。
* **数据库授权恢复**：恢复后的应用对象仅接受 `LEGACY_DATABASE_USER`、migrator 或本次 bootstrap `PGUSER` owner；其他 owner 拒绝。源码 patch 与 ZIP 均由固定基线重新生成并逐文件验证。
* 移动 App 保持 2.1.28，最低兼容版本 2.1.28；本版没有移动端功能变化。


## v2.1.33 修复与 ARM64 全新安装验收记录（2026-12-08）

* **注册冲突识别**：兼容 Prisma 7 PostgreSQL adapter 的 `P2002` 元数据 `driverAdapterError.cause.constraint.index/fields`，并保留旧 `meta.target`。只把已识别的租户主账号、邮箱及 schema 唯一冲突映射为 409；超管 `/api/tenants` 不再将冲突硬编码为 400，未知异常仍为通用 500。
* **provisioner 就绪错误**：内部调用出现网络失败或暂时未就绪时，注册端返回可重试 503 并带 `Retry-After: 5`。`/healthz` 执行真实 `SELECT 1`，已识别的暂时数据库故障为 503，其他错误保持 500。
* **回滚安全边界**：失败 schema 非空时继续拒绝物理删除；本轮 ARM64 实测的失败 schema 均未登记、各含 37 个 PostgreSQL 对象，并逐一记录 `schema is not empty; refusing physical deletion`。
* **自动化检查**：TypeScript 单测 529 项中 527 通过、2 项可选跳过；Node 测试 66/66；provisioner 临时数据库错误专项 1/1；严格 typecheck 通过；lint 为 0 错误、2 条既有 `SettingsView.tsx` 警告；Python AST、Node 语法与 `git diff --check` 通过。
* **ARM64 真机型隔离验收**：以空白 bind-mounted PostgreSQL 18.7 数据目录和合成账号全新启动，原生 app 镜像为 Linux/ARM64（`sha256:b2e84145c1eb3d7d2bb963cf40f2ec10f03bc7ba582faaace5c92ed6a42d4ddf`），HTTP 仅绑定 `127.0.0.1:32334`。首次超管创建/登录为 201/200；provisioner 未就绪时注册返回 503、`Retry-After: 5`，就绪后重试 201；数据库未就绪时 provisioner `/healthz` 与创建接口均为 503，恢复后健康为 200；UID 1001 可读取 runner 中的错误分类 helper。
* **真实并发与数据核验**：超管并发注册状态 `[201,409,409,409]`，公开注册为 `[201,409,409]`。两组并发共 7 个新 schema，其中 2 个成功登记、每个成功账号只有一条登记行；5 个失败 schema 均非空且未登记，各有 37 个对象。验收器首次读取 Docker 日志时只收集 stdout；回滚拒绝信息由 `console.error` 写入 stderr。改为合并采集 stdout/stderr 后，逐 schema 后验核实 5/5 拒绝日志均存在；这是测试工具日志通道问题，不是应用失败。
* **客户端与覆盖边界**：服务端与 Windows 目标版本为 2.1.33；本轮无移动功能改动，移动 App 与最低兼容版本保持 2.1.28。移动端依赖安装因工作区 inode 耗尽失败，未完成移动端回归；按用户范围没有进行旧数据升级测试，也未连接生产数据。此次未单独测量真实网络 `AbortSignal` 超时边界。


### v2.1.33 PR #21 平台 CI 后续状态（2026-12-08）

PR [#21](https://github.com/FinalForever/ERP/pull/21) 的 Windows、Android 与 iOS 工作流均成功：[Windows #48076064285](https://github.com/FinalForever/ERP/actions/runs/48076064285)、[Android #48076064325](https://github.com/FinalForever/ERP/actions/runs/48076064325)、[iOS #48076064572](https://github.com/FinalForever/ERP/actions/runs/48076064572)。Android CI 通过移动回归测试（含 Android 桥接路径）；iOS CI 通过服务器地址设置与切换回归，并上传未签名 IPA；各平台产物仅作为 PR Actions artifact。PR 工作流的“发布到 GitHub Releases”步骤均跳过，没有发布移动 App。故前节所述工作区 inode 耗尽仅阻止了本机移动依赖安装；移动端回归已由 CI 补齐，App 与最低兼容版本仍为 2.1.28。


## v2.1.34 本地修复与源码包交付状态（2026-12-09）

* **员工与角色入口**：管理员的员工与角色权限管理位于「账号与安全」页面内部，不再作为设置页下方的独立入口。
* **网页账号与安全提权**：网页管理员进入该区域需通过密码及已启用的 TOTP 验证；60 秒无有效活动后提权失效，页面内活动可续期，离开区域时立即撤销。移动端原有 15 分钟提权行为未改。
* **SMTP 配置**：测试发送使用当前表单草稿而不自动落库；保存接口返回保存后的配置；空白密码保留已有凭据，显式清除才删除；465 使用隐式 TLS，非隐式 TLS 连接强制 STARTTLS；错误响应不泄露服务器原始文本或凭据。
* **自动化检查**：TypeScript 单测 536 项（534 通过、2 跳过），Node 测试 66/66，严格类型检查通过，lint 0 错误、2 条告警，`git diff --check` 通过。
* **版本与交付边界**：服务端与 Windows 版本为 2.1.34；移动 App 与最低兼容版本保持 2.1.28。依用户 2026-12-09 指示，本轮不在 ARM 测试环境 上部署或实测，SMTP 465/587 的隔离 sink 与真实端到端邮件也未验证；不创建 PR、不合并、不发布 GitHub Release。源码包供用户自行测试，测试数据和验收报告均独立于源码包与仓库。


## v2.1.35 邮件通知可用性与通知中心排版（2026-12-09）

* **现场故障**：用户以 smtp.qq.com、端口 587、勾选隐式 SSL/TLS 测试，前端只显示「测试操作失败」。实测 nodemailer 10 在 587 上走隐式 TLS 报 `ESOCKET ... wrong version number`，旧分类器落到通用文案；测试接口返回 502，经反向代理后前端拿不到 JSON 正文。改为 465 后发送成功。
* **端口与加密方式**：`smtpTlsModeMismatch()`（`src/lib/notification-mail.ts`）规定 465 必须隐式 TLS，587/25 必须 STARTTLS，其他端口按用户选择；保存、测试和实际发送前都会校验，错配不建立连接。
* **发件人**：`resolveSmtpSender()` 返回发件人；留空时回退到邮箱格式的 SMTP 用户名，From 显示名固定为「嘉恒进销存」。数据库字段不变，旧数据兼容。
* **错误分类**：`classifySmtpFailure()` 新增 TLS 模式错配（wrong version number / closed unexpectedly）、授权码提示、MAIL FROM 与 RCPT TO 被拒、ESOCKET 等分类；只用服务器文本做匹配，不回显原文。测试接口通道失败返回 422，异常返回 500，都不再使用 502。
* **界面**：新增共享组件 `src/components/notifications/NotificationCenterPanel.tsx`，按渠道分标签页，邮件表单内置常用邮箱预设并联动端口与加密方式，发件人折叠在「高级」中；`NotificationCenter.tsx` 与 `PlatformNotificationCenter.tsx` 只保留 API 路径与事件清单。组件不使用内联 style，符合 CSP `style-src-attr 'none'`。
* **测试**：新增 `tests/v2.1.35-smtp-usability.test.ts`，并相应更新 `tests/v2.1.10-email-notifications.test.ts`。
* **版本**：服务端与 Windows 版本为 2.1.35；移动 App 与最低兼容版本保持 2.1.28。


## v2.1.36 注册配额响应与纯 Docker 首启就绪（2026-12-09）

* **配额错误状态**：provisioner 返回 HTTP 429 时，app 端现在映射为专用 `TenantProvisionerQuotaExceededError`，注册接口向用户返回 HTTP 429 与「一小时内新建账套过多，请稍后再试」，不再误报为 400 或 500。
* **纯 Docker 首启**：INSTALL 第 3 步在启动 provisioner 前轮询 `jh_erp_meta.role_schema_metadata`，确认角色/schema 版本等于 `ERP_ROLE_SCHEMA_VERSION=6`；最长等待 5 分钟，超时会停止并输出数据库日志，避免角色授权仍在执行时启动 provisioner。
* **自动化检查**：定向注册回归 11/11；TypeScript 单测 548 通过、2 跳过；Node 测试 70/70；移动端回归 107/107；严格 typecheck 通过；lint 0 错误、2 条既有警告；移动 UI 构建通过（保留一条既有的非致命脚本标签提示）；脚本语法与模拟重试通过。
* **版本与验收边界**：服务端与 Windows 为 2.1.36；移动 App 与最低兼容版本继续保持 2.1.28，角色 schema 仍为 6，业务表无迁移。本轮未在 ARM64 测试机、真实 NAS 或生产环境实测；未触碰生产数据。


## v2.1.37 Windows PDF 图片、单据明细行与分享分页修复（2026-12-09）

* **Windows PDF 图片**：`src/lib/export-html-images.ts` 在登录态页面中通过同源授权读取 `/api/uploads/` 图片并内嵌到 Electron PDF HTML；仅允许受限图片类型，单张上限 10 MiB、合计上限 16 MiB，HTTP 重定向、无权限或加载错误均停止导出并显示原因。`desktop/main.js` 的受控 HTML 输入上限为 32 MiB。服务端 PDF 路径不变。
* **销售/进货明细行**：`src/lib/line-editor-rows.ts` 为两类编辑器提供共用行辅助函数；销售/进货编辑在需要时补充当前行下方空行，避免重复空行；「增加一行」插入焦点行之后。销售保持至少 8 行，进货保持至少 6 行。
* **分享图片分页**：`PrintRenderer` 仅在图片分享模式为白纸增加浅灰背景和页间距；打印/PDF 的透明根背景、零间距与精确页面尺寸保持不变。
* **版本与边界**：服务端与 Windows 版本为 2.1.37；移动 App 与最低兼容版本保持 2.1.28。角色 schema 仍为 6；无业务表迁移。服务端标签为 `v2.1.37`，Windows 客户端标签为 `desktop-v2.1.37-1`。

## v2.1.38 图片分页、单据补行与管理员设备恢复（2026-12-09）
* **图片分享**：预览白底、页间无空隙；PNG 导出/复制在克隆画布插入细分隔线，不触碰 PDF/打印布局。
* **销售/进货明细**：自动补行只在最后一行首次变为非空时触发；插入的中间行与其他中间行不自动补行，后续项目不移动。
* **设备上限恢复**：登录密码及必要 TOTP 通过后，管理员可获得 5 分钟专用 capability；服务端重新检查活动账套、管理员、会话版本与设备类型，仅列同账套同类型的在线会话。确认后以事务锁定配额/挑战，原子撤销指定会话并消费挑战，写审计记录；不能靠恢复令牌登录或跨账套枚举设备。
* **移动端与兼容**：移动恢复 UI 有功能变化，移动 App v2.1.38 Build 1；最低兼容版本提高至 2.1.38，旧 App 无该流程，正式部署须先升级 App。iOS/Android 标识、桥接版号与原生包元数据同步；服务端/Windows v2.1.38。预期标签：`v2.1.38`、`desktop-v2.1.38-1`、`ios-v2.1.38-1`、`android-v2.1.38-1`。
* **自动化验收**：TypeScript 单测 566 通过、2 跳过；Node 测试 70/70；移动端回归 107/107；严格 typecheck 通过；lint 0 错误、2 条既有警告；移动 UI 构建通过。
* **发布边界**：角色 schema 6、无数据库迁移。GitHub 标签触发的 iOS 产物为未签名 IPA；本轮未在 ARM64 测试机、真实手机、PostgreSQL 并发或生产环境实测，标签发布不代表生产部署。

## v2.1.39 多页 PNG 分享导出修复（2026-12-09）

* **问题与修复**：`src/lib/share-image.ts` 不再把 html-to-image 捕获的克隆根节点移到 `left: -100000px`；只将捕获容器移出屏幕，克隆根节点保持正常布局，防止 SVG 截图范围错位而导出空白图。导出克隆清除页面间距，仅插入浅灰细虚线分隔。
* **预览与移动分享**：`PrintRenderer` 图片预览使用浅灰底和约 6px 页间距。移动端 `renderDocumentImage` 保留预览间距；分享动作调用独立的 `renderDocumentExportImage` 重新生成无间距、带浅虚线的 PNG。PDF 和打印布局保持原样。
* **版本与兼容**：服务端/Windows 2.1.39；因移动分享流程改变，iOS/Android App 升至 2.1.39 Build 1（Android 默认 versionCode 2013901）；`MOBILE_APP_MIN_VERSION` 保持 2.1.38。角色 schema 6，无数据库迁移。
* **自动化验收**：根 TypeScript 单测 566 通过、2 跳过；Node 单测 70/70；移动回归 107/107；严格类型检查、移动 UI 构建及 Next.js 根构建通过；lint 0 错误、2 条既有警告。构建有经典 `<script>` 未打包提示，不影响成功。
* **验收边界**：未做浏览器像素级 PNG 实测、iOS/Xcode 或 Android 原生包/真机验证；未部署生产。详见本版本验收报告。


## v2.1.50 1000 行清单 PNG 清晰度与长单资源修复（2026-12-09）

* **根因**：`html-to-image` 1.11.13 的 `checkCanvasDimensions()` 对宽/高超过 16384 px 的 Canvas 按比例缩小；单张长图超过该值后，最终像素密度下降。保留 v2.1.39 克隆节点捕获与导出专用页间浅灰虚线，并继续隔离 PDF/打印布局。
* **渲染路径**：`src/lib/share-image.ts` 按每段最多 6 页逐页克隆与捕获，Canvas 完成一页读行后释放；`src/lib/png-stream.ts` 分批读取约 1 MiB scanline 并流式压缩 PNG。超过 6 页使用页码分段 PNG ZIP；短单仍为单张 PNG。移动预览仅捕获前 6 页。ZIP 体积在逐段处理前预估并在达到 48 MiB 安全上限时提前停止，避免额外读取后续段；将最终 ZIP 交给 Blob 前不再复制整份压缩结果。
* **平台桥接**：Windows 新增 PNG/ZIP 二进制 IPC，签名与 48 MiB 上限校验；移动端沿系统文件分享面板发送 ZIP，原生层文件上限 50 MiB。移动端当前经 Base64 桥接，接近上限时仍会增加字符串内存占用；未完成真机峰值内存剖析。
* **1000 行浏览器专项**：仅用合成记录构造 40 页/1000 行，在 Headless Chromium 中完成 PNG ZIP 导出；7 个 PNG 段依次覆盖 1–6、7–12、13–18、19–24、25–30、31–36、37–40 页，ZIP 4,634,794 字节。全单张 2× 画布预期高度 89,918 px，分段高度为 13,486 px（末段 8,990 px），均低于旧 16,384 px 限制；页眉 40/40、行标记 1000/1000 顺序及颜色检查通过，检测到 1756 个页间灰色虚线像素，所有 PNG 可解码且尺寸正确，Chromium 上传 ZIP 字节数与 Blob 一致。完整 JSON 证据在仓库外验收目录。
* **版本轨道**：服务端/Windows 2.1.50；因移动分享行为变化，iOS/Android App 2.1.50 Build 1；最低兼容版本 2.1.38，Android 默认 versionCode 2015001；无数据库迁移，角色 schema 仍为 6。移动、Xcode、Android 原生构建由 GitHub Actions 验证，本机无对应原生 SDK。
* **本地最终验收**：根 TypeScript 单测 575 通过、2 跳过，Node 单测 70/70，移动回归 107/107；根严格类型检查、Next.js 构建、移动 UI 类型检查与构建、Electron/Chromium 脚本语法、`git diff --check` 均通过。lint 0 错误、2 条既有 `SettingsView.tsx` 警告。完整日志与 Chromium ZIP/JSON 证据保存在仓库外证据目录。
* **GitHub 发布**：PR [#27](https://github.com/FinalForever/ERP/pull/27) 已合并到 `main`，合并提交为 `bf5b5e3629cd36c9fad403c1564eefd818155e84`；`v2.1.50`、`desktop-v2.1.50-1`、`ios-v2.1.50-1`、`android-v2.1.50-1` 均指向该提交。服务端 [Release](https://github.com/FinalForever/ERP/releases/tag/v2.1.50) 已附源码 ZIP；[Android](https://github.com/FinalForever/ERP/releases/tag/android-v2.1.50-1)、[iOS](https://github.com/FinalForever/ERP/releases/tag/ios-v2.1.50-1) 与 [Windows](https://github.com/FinalForever/ERP/releases/tag/desktop-v2.1.50-1) 客户端 Releases 均已附相应构建资产。
* **Actions 结果**：PR #27 的 Android、Windows 原生打印与 iOS 构建检查均成功；Android 手动 tag run `48289592419` 与 Windows 手动 tag run `48289616865` 成功并生成发布包。iOS IPA 来自成功的 PR run `48287332053`；其 Git tree `c642676773b82f4198350017fe0bb25101e0b0c7` 与 iOS 标签源码树完全一致。后续仅为添加手动触发入口创建的 PR #28，其检查在 macOS runner 分配前取消；该 PR 已关闭，不影响发布。
* **发布与验收边界**：仅发布到 GitHub，未部署生产环境。详细 Markdown 报告、合成数据、Chromium 导出 ZIP 与原始用户图片均保存在仓库外，不提交 GitHub 或纳入源码 ZIP。移动端 Base64 桥接接近上限时的真机峰值内存剖析仍未覆盖。

## v2.1.51 多页销售单 PNG ZIP 传输上限提升（2026-12-09）

* **问题与修复**：部分多页销售单生成约 48.8–50.4 MB 的 ZIP 后超过旧 48 MiB 限制。网页 PNG/ZIP 生成与 Windows Electron、iOS、Android 的二进制单文件传输上限统一为 64 MiB；旧版 Electron DataURL 兼容回退仍保留 24 MiB 限制，不影响当前 byte IPC 的 ZIP 路径。保留 2× PNG、每段最多 6 页及原分页/清晰度，不降采样；超限文案动态读取当前上限。
* **版本轨道**：服务端/Windows 与 iOS/Android App 均为 2.1.51；iOS Build 1，Android 默认 versionCode 2015101；最低兼容 App 保持 2.1.38。角色 schema 6，无数据库迁移。
* **自动化验收**：TypeScript 单测 578 项（576 通过、2 项可选跳过），Node 单测 70/70，移动端回归 107/107；严格类型检查、移动 UI 类型检查与构建、Next.js 生产构建、`node --check desktop/main.js`、`git diff --check` 均通过。新增约 51 MiB ZIP 合成回归成功；超过 64 MiB 的预估提前拒绝。lint 0 错误、2 条既有 `SettingsView.tsx` 警告。
* **未验证边界**：本地沙盒没有 Xcode/Android SDK；原生构建与 Windows GDI 检查已由 GitHub Actions 通过。未在真实设备测量 Base64 整包传输峰值内存，较大 ZIP 会增加移动端瞬时内存占用。iOS IPA 未签名；Windows 程序未做代码签名。无生产部署、数据库迁移或生产数据访问。

## v2.1.51 GitHub 发布结果（2026-12-09）

* **PR 与合并提交**：修复 PR [#30](https://github.com/FinalForever/ERP/pull/30) 已合并至 `main`，合并提交 `6b07a1e2e38c74af56d2bb212cd3a63915127d96`。标签 `v2.1.51`、`desktop-v2.1.51-1`、`ios-v2.1.51-1`、`android-v2.1.51-1` 均指向该提交。
* **Actions 结果**：PR 的 [Android](https://github.com/FinalForever/ERP/actions/runs/48303297536)、[iOS](https://github.com/FinalForever/ERP/actions/runs/48303297505)、[Windows GDI 打印检查](https://github.com/FinalForever/ERP/actions/runs/48303297472) 均通过；标签构建的 [Android APK](https://github.com/FinalForever/ERP/actions/runs/48305289576)、[iOS IPA](https://github.com/FinalForever/ERP/actions/runs/48305559126)、[Windows 安装包与 GDI 打印](https://github.com/FinalForever/ERP/actions/runs/48305555510) 均通过。
* **统一 Release**：[JH-ERP v2.1.51](https://github.com/FinalForever/ERP/releases/tag/v2.1.51) 集中提供 Android APK、iOS 未签名 IPA、Windows Setup/Portable、源码 ZIP、Markdown 验收报告和 [SHA256SUMS](https://github.com/FinalForever/ERP/releases/download/v2.1.51/SHA256SUMS.txt)。各平台独立 Release 页面已删除，版本标签保留。

## v2.1.52 多页销售单 PNG ZIP 分块传输与重复页修复（2026-12-09）

* **ZIP 大小与清晰度**：移除多页 ZIP 的 64 MiB 整包限制，继续使用 `pixelRatio: 2`，每个 PNG 条目最多 6 页。Electron 桌面端经 `desktop/zip-transfer.js` 顺序传输 4 MiB IPC 块；iOS/Android 经原生临时会话传输 1 MiB Base64 块；原生临时会话总量上限为 1 GiB。分块写入/完成失败会 abort/cancel 清理；旧移动桥仍兼容不超过 64 MiB 的整包，更大 ZIP 会提示升级。
* **重复页与虚线根因**：打印样式 `.erp-print-sheet { display: block !important }` 覆盖普通内联 `display: none`，使导出捕获非目标页仍显示。改用 `display: none !important` 隔离非目标页，捕获后恢复原始内联状态；分页虚线只添加到导出克隆，不影响打印/PDF。
* **页序与 2× 图像验收**：14 页 Chromium `PrintRenderer` 合成销售单含 84 条唯一行号，ZIP 段页码为 `01–06 / 07–12 / 13–14`，行号 `1–36 / 37–72 / 73–84`，无重无漏。图片为 `1822×6346 / 1822×6346 / 1822×2114`；分页虚线簇数为 `5 / 5 / 1`。
* **大 ZIP 分块回环边界**：另将 69.492 MiB、72,867,596 字节的高熵合成 PNG ZIP 交给生产 `desktop/zip-transfer.js` 助手，经过进程内 mock 原生会话 18 块传输（单块不超过 4 MiB），重组字节及 SHA-256 与源一致；解压后条目顺序、两段全部像素 SHA-256 和 12 个页码标记均通过。这个 mock 不是 Electron 原生运行时或用户生产销售单据实测；14 页 Chromium 夹具和大 ZIP 是两项独立合成验收。证据 JSON：`JH-ERP-v2.1.52-evidence/large-zip-transfer-check-v2.1.52.json`。
* **自动化验收**：TypeScript 580 项（578 通过、2 项可选跳过）；Node.js 74/74；移动端 107/107；根及移动 UI 类型检查、移动 UI 构建、Next.js/Prisma 构建、JavaScript 语法与 `git diff --check` 均通过；lint 0 错误、2 条既有警告。
* **PR、标签与平台构建**：PR [#32](https://github.com/FinalForever/ERP/pull/32) 已合并至 `main`，合并提交 `13040f6c546ab3e63b4f388726b0170ff74deaf2`。`v2.1.52`、`desktop-v2.1.52-1`、`ios-v2.1.52-1`、`android-v2.1.52-1` 均指向该提交。Android [标签构建](https://github.com/FinalForever/ERP/actions/runs/48325966139)、iOS [标签构建](https://github.com/FinalForever/ERP/actions/runs/48325959017)、Windows [标签构建](https://github.com/FinalForever/ERP/actions/runs/48325953639) 均成功；用户要求的 iOS PR 第三次重跑 [48316824354](https://github.com/FinalForever/ERP/actions/runs/48316824354) 也成功。
* **统一 Release 与部署边界**：[JH-ERP v2.1.52 Release](https://github.com/FinalForever/ERP/releases/tag/v2.1.52) 集中提供 Android APK、iOS 未签名 IPA、Windows Setup/Portable、源码 ZIP、Markdown 验收报告及 `SHA256SUMS.txt`；平台独立 Release 页面已删除，标签保留。无数据库迁移，未访问生产数据，未部署生产环境。Windows 程序未代码签名。
## v2.1.53 长单图片导出性能优化（2026-12-10）

* **实现**：`src/lib/share-image.ts` 导出时浅克隆根节点，每次只挂载一个页面克隆和必要的分页虚线；测量及捕获尺寸在同一离屏布局核对，完成后清理克隆 DOM 与 Canvas。继续使用 2× PNG、每个 ZIP 段最多 6 页，PDF/打印布局不变。
* **真实导出函数的 Chromium 合成 A/B**：1000 项、125 页，ZIP 为 21 个连续分段、所有行标记严格按序且各出现一次，无重复或遗漏；104 处分段内虚线与预期页界一致。基线 55,784 ms，优化版 24,331 ms（节省 56.38%，约 2.29 倍）；两份 ZIP 均为 4,217,596 字节。2× 输出段尺寸为完整六页 1588×13486、末尾五页 1588×11238。
* **版本轨道**：服务端与 Windows 为 2.1.53；iOS / Android App 也升为 2.1.53 Build 1，因为移动单据分享直接调用同一共享导出函数。Android 默认 versionCode 2015301；最低兼容 App 仍为 2.1.38；role schema 6，无数据库迁移。
* **自动化验收**：根 TypeScript 单测 578 通过、2 项可选跳过；Node 单测 74/74；移动端回归 107/107；PNG 专项 9/9；根类型检查、移动 UI 类型检查与生产构建通过。Next.js 生产打包通过，lint 0 错误、2 条既有 `SettingsView.tsx` 警告。设备恢复令牌测试的签名篡改样本改为确定修改有效签名字节，生产逻辑未变。
* **边界**：浏览器验收使用合成数据；移动真机峰值内存、原生 iOS/Android 包与 Windows GDI 实测需以 GitHub Actions/真实设备结果为准。未访问生产数据、未做数据库迁移、未部署生产。

## v2.1.54 安全修复（2026-12-10；bcrypt 72 字节、二次验证锁定、上传/导入资源上限、备份容器降权）

- **密码 72 字节**：bcrypt 只校验前 72 个 UTF-8 字节。新密码在 8–64 个字符之外再限制不超过 72 字节（英文/数字 1 字节，常见中文 3 字节）；全部哈希/校验改走 `src/lib/password-hash.ts`，超过 72 字节的输入一律校验失败（同等耗时）。旧哈希无法判断原密码长度，不做登录时自动重哈希；若有账号曾设过超过 72 字节的密码，需由管理员重置。
- **敏感操作二次验证锁定**：`/api/auth/reauth`、系统初始化门禁、改密、开关 2FA、生物识别直登校验、超管安全设置共用 `src/lib/sensitive-credential-guard.ts`。按「账套 + 用户 ID」15 分钟内失败 5 次锁 15 分钟（与登录计数分开，偷到会话的人猜不中只会锁住敏感操作），按可信 IP 与登录共用 20 次阈值；密码和动态口令错误都计入，计数存数据库、多实例共享。
- **请求体上限前置**：Next.js 会先把请求体（最多 210MB，因 IP 库上传）缓冲进内存再交给路由。`src/proxy.ts` 现按路径在缓冲前拒绝：普通接口 8MB、附件上传 51MB、Excel 导入 21MB、整账套备份导入 101MB、IP 库 201MB、PDF 导出沿用 `PDF_EXPORT_MAX_BODY_BYTES`；有正文却不带 `Content-Length`（分块传输）返回 411。路由内再用 `readFormDataWithLimit` 流式兜底，备份导入不再依赖可选的 Content-Length。
- **Excel 导入**：解析前只读 ZIP 中央目录，拒绝 ZIP64/加密/异常压缩方式，条目 ≤ 2000；用 Node zlib 流式解压并按实际字节累计，总量 ≤ 200MB；工作表扫描行号 ≤ 100000、列 ≤ 256、单个合并区域 ≤ 10 万格、合并区域 ≤ 1 万个；ExcelJS 加载后再查一次行列数。
- **依赖**：`fflate` 0.8.2 → 0.8.4（GHSA-px8p-9vwx-vf98）。
- **端口绑定**：新增 `APP_BIND_ADDR`（默认 `0.0.0.0`，局域网照常直连）；只经本机反代 / frpc 访问时设为 `127.0.0.1`。
- **备份容器**：改为 supercronic 定时、启动时以 root 修正 `backups/`、`restore-uploads/` 归属后立即降权为 UID 1001 运行；`docker exec` 执行 `backup.sh` / `restore.sh` 也会自动降权；Compose 只保留 CHOWN/FOWNER/DAC_READ_SEARCH/SETUID/SETGID 能力。`backup/rclone.conf` 启动时复制给运行用户，**修改后需重启 backup 容器**。备份仍使用 bootstrap 数据库账号（恢复需要），独立只读备份角色留待后续。
- **其他**：进程内限流 Map 设硬上限（满时淘汰最旧桶）；审计日志中的邀请码只记掩码和记录 ID；PDF 渲染在无法启用 Chromium 沙箱（Docker 默认 seccomp 限制）时额外禁用 JavaScript、拒绝一切域名解析、关闭扩展与后台联网。
- **上线边界**：首位超级管理员初始化接口仍为一次性匿名引导，必须在可信内网完成初始化后再开放公网。
- 当时版本：服务端/Windows 2.1.54；移动 App 保持 2.1.53（本次无 App 功能变化，不发 App）；最低兼容 App 仍为 2.1.38。Role schema 当时为 6、无数据库迁移；不是当前角色 schema 版本。
- 新增文件：`src/lib/password-hash.ts`、`src/lib/sensitive-credential-guard.ts`、`src/lib/xlsx-guard.ts`、`backup/entrypoint.sh`、`tests/v2.1.54-security-fixes.test.ts`。
- 红线：不要在路由里直接 `bcrypt.compare/hash`、直接 `req.formData()`，或在 ExcelJS 加载前跳过 `assertSafeXlsxArchive`。

## v2.1.55 数据库层账套隔离与安全复测修复（2026-12-10；历史状态，role schema 7）

- **A 超管 2FA**：`/api/superadmin/security` 的 `enable` / `disable` 必须同时提交 `currentPassword` 与动态口令；密码或口令错误计入 `sensitive-credential-guard`（与 v2.1.54 二次验证锁定共用），成功清零并写 `SUPERADMIN_UPDATE_2FA` 审计。前端 `SuperAdminWorkspace.tsx` 增加密码输入框。
- **B XLSX**：`src/lib/xlsx-guard.ts` 属性解析支持单/双引号与 `=` 两侧空白，坐标/区域无法解析即拒绝（fail-closed）；按 ExcelJS 的识别方式（未锚定的路径正则，`xl/worksheets/sheet*.xml` 之外的路径也可能被当作工作表）扫描所有可能被加载为工作表的条目；受控加载忽略 dataValidations 等节点并设 maxRows/maxCols。
- **C 数据库层账套隔离（角色 Schema 7）**：每个 `jh_t_<x>` 对应 NOLOGIN 角色 `jh_tr_<x>`（注释 `JH-ERP managed tenant role`），只持本 schema DML；`erp_runtime` 对 `jh_t_*` 无任何直接权限，是各账套角色的 SET-only 成员（INHERIT FALSE、无 ADMIN）。账套连接池以 `-c search_path="<schema>" -c role=jh_tr_<x>` 握手（`buildTenantSessionOptions`），`RESET ROLE` 只会回到这个启动值。角色只经 `jh_erp_meta.ensure_tenant_role()`（SECURITY DEFINER、bootstrap 所有、仅 migrator 可执行、只处理 migrator 所有且已登记/在建账台账中的 schema）创建与收敛；provisioner 建账、legacy 迁移器、`sync-tenant-columns.mjs`（provisioner 每次启动）、`archive-maint.mjs` 恢复、db 入口 SQL 都走它。归档时收回账套角色对 `jh_d_*` 的权限，角色本身保留（NOLOGIN、无权限）。app 启动自检（`scripts/check-role-schema.mjs`）发现运行账号直接拥有账套权限或不能切换角色即拒绝启动。账套备份/恢复改经 `getPrismaForSchema(schema)` 的连接池。
  - 角色是 PostgreSQL 全集群共享对象：`application-roles.sql` 顶部「撤销专用账号成员关系」的语句**不得**整体撤销 runtime→`jh_tr_*` 的 SET-only 成员关系，否则恢复到同集群第二个库会切断在线库所有账套（ARM 实测 R2/R9：恢复两次后在线库成员关系逐字相同，备份后新建的账套仍可用）。
  - 边界：挡应用层错路由/越权；挡不住能以 runtime 执行任意 SQL 的攻击者（可 `SET ROLE` 到任一账套角色）。owner 主账套仍在 `public`，runtime 直接访问。
- **D**：`tests/` 新增 Node 层请求体守卫动态测试（无头 POST=空正文、413 提前关闭、411、CL+TE 拒绝、peer stamp）。
- **E Chromium 沙箱**：Compose 默认（seccomp 默认、no-new-privileges、UID 1001）下命名空间沙箱被 seccomp 拦截；Alpine 的 setuid `chrome-sandbox` 在 no-new-privileges 下无效；保留 `--no-sandbox` + v2.1.54 补偿参数。不要为沙箱给 app 加 SYS_ADMIN / seccomp=unconfined。
- **F 桌面构建锁定**：desktop 依赖精确版本 + package-lock（sha512），CI/构建批处理 `npm ci`，Electron 校验和强制，Actions 固定 SHA。`winCodeSign` 等 electron-builder 运行时下载的工具仍无独立校验（残留）。
- **G（复测中新增）非法账套名 fail-closed**：`requireValidTenantSchema()`；`enterTenantSchema` / `getPrismaForSchema` / `buildTenantSessionOptions` / `buildTenantDatabaseUrl` 遇非法名直接抛错，不再回退 `public`；会话令牌携带格式非法的 `tenantSchema` 视为未登录（未携带的旧令牌仍按主账套）。
- **H（复测中新增）**：`/api/auth/login` 对空正文/非 JSON 返回 400（原先 `req.json()` 抛 SyntaxError 落入 500；经 nginx 转发的无 Content-Length POST 可触发）。其余 31 个已认证接口的 `await req.json()` 仍会对畸形 JSON 返回 500（需登录，低风险，留待统一处理）。
- 当时版本：服务端/Windows 2.1.55；移动 App 保持 2.1.53，最低兼容 2.1.38。下述 role schema 7 与升级步骤是 v2.1.55 发布时的历史状态，不是当前部署值。
- 当时升级步骤：Compose（含绿联图形界面）无需手动步骤——db 入口按版本 7 重授权并为已有账套建角色，provisioner 启动再收敛，app 自检。纯 Docker 当时须以 `ERP_ROLE_SCHEMA_VERSION=7` 重建 db 与 backup 容器；不要照此操作当前 v2.1.59，当前角色 schema 版本为 8。
- 红线：不要给 runtime 直接授予任何 `jh_t_*` 权限；不要在角色 SQL 里整体 `REVOKE` runtime 的成员关系；不要让任何代码路径把非法 schema 名回退到 `public`；新增账套生命周期代码必须调用 `ensure_tenant_role()`。
- 测试脚本经验：`DATABASE_URL` 由 `docker-entrypoint.sh` 在容器内拼出，`docker exec` 环境里没有；账套表里客户名等字段是 `enc:v1:` 密文，校验数据要走 API；secprobe 的暴力破解项会把测试 IP 锁 15 分钟，须放在需要登录的专项之后。
- **ARM64 复测（2026-12-10，合成数据，测试机 jh-erp-t2155* 资源，测后已清理）**：TS 单测 619 项 617 通过、2 项可选跳过；Node 84/84；移动 107/107；lint 0 错误 2 条既有警告；typecheck 通过；`npm audit`（含/不含 dev）0。new55 47/47（数据库层隔离 15 类、超管 2FA 8 项、XLSX 9 项、Chromium 沙箱 1 项）；proxy55（真实 nginx 反代）10/10；restore55（同集群恢复、在线库成员关系）10/10；new54 30/30；功能冒烟 114 项 112 通过（2 项为旧脚本未适配二次验证设计）；secprobe 18/18；sec2 9/10（回收区一项的「数据仍在」用明文匹配了加密字段，脚本问题；归档、原名消失、运行账号被拒均通过）；sec3 9/10（限速项因测试把上限调到 60，脚本问题）；Compose 2.1.54→2.1.55 升级无手动步骤、数据快照 96 表逐表一致、自动建 2 个账套角色；纯 Docker 按 INSTALL 部署通过，db 以版本 6 重建时 app 拒绝启动、以 7 重建后恢复；PostgreSQL 18.7 角色集成测试通过。

## v2.1.57 发布记录（2026-12-11；历史，当前见 v2.1.59）

- **服务端与角色版本**：服务端/Windows 为 `2.1.57`；`src/lib/role-schema-version.json` 的期望角色 schema 版本为 `8`。Compose 固定值和纯 Docker 部署设置应与该版本一致；不要沿用 v2.1.55 的 schema 7 指引。
- **租户数据库身份**：每个非 `public` 租户使用按数据库名与 schema 区分的 PostgreSQL `LOGIN` 角色；该角色仅有对应 schema 的 USAGE、表 DML 与序列 USAGE/SELECT 权限，不可创建 schema。共享 runtime 身份既不是租户角色成员，也没有租户 schema 的直接 ACL。`ERP_TENANT_LOGIN_SECRET` 用于派生租户角色口令；这一设计收紧数据库身份与错误路由边界，但不能防御应用进程被完全攻陷（应用进程本身需要派生密钥）。
- **运行时路由 fail-closed**：`src/lib/prisma.ts` 以 `AsyncLocalStorage` 传递 `tenantSchema`；缺少上下文或 schema 格式非法都会抛错，不会回退 `public`。租户 Prisma 池直接以对应 LOGIN 身份认证；`public` 是显式平台/主账套上下文，使用 `publicPrisma` 或先绑定 `public`。
- **超管审计上下文**：`src/app/api/auth/login/route.ts` 的超管分支先执行 `enterTenantSchema('public')`，再读取平台数据并校验凭据；密码错误与成功路径调用 `writeAuditLog()`，写入 `public`。
- **移动 App 版本独立**：Android/iOS 的 App 版本仍为 `2.1.53`，最低兼容版本 `2.1.38`；v2.1.57 Release 构建号为 Android `versionCode=2015302`、iOS `CFBundleVersion=2`。仓库默认构建号仍是 Android `2015301` / iOS `1`。移动原生功能代码没有变化；iOS IPA 未签名，不能直接安装，也不是 TestFlight/App Store 发布。
- **既有 Release**：仓库 `FinalForever/ERP` 的唯一 `v2.1.57` Release/tag 指向 `1e42cb13286c5bd262cdced97f7ca303cec1b4f8`。先前同步源码时只替换了源码 ZIP 和 `SHA256SUMS-v2.1.57.txt`；本次文档校正不重发 Release、不移动 tag，也不改动发行附件。完整附件与说明见 [GitHub Release v2.1.57](https://github.com/FinalForever/ERP/releases/tag/v2.1.57)。
- **已记录验收**：TypeScript 单测 626 项通过、2 项条件跳过，Node 单测 86/86，类型检查与 Next.js 生产构建通过，lint 0 错误及 2 条既有警告；隔离环境验收为租户隔离 smoke 18/18、负向令牌 HTTP 8/8、超管及备份恢复 E2E 64/64。Windows、Android、iOS 发布 workflow 均成功；Android 为固定签名侧载包，iOS 为未签名 IPA。

## v2.1.58 修复记录（2026-12-11；历史版本，当前见 v2.1.59；role schema 8 未变）

修复 v2.1.57 测试报告的 8 个问题，另修本轮测试新发现的 1 个问题；Compose/.env 按用户附件格式改写；INSTALL.md 按全新安装重写（历史移入 CHANGELOG.md）。

- **(1) 运行镜像脚本完整性（P0）**：Dockerfile 复制 `scripts/backfill-login-attempt-window-start.mjs`、`scripts/migrate-print-templates.mjs` 及其相对 import（`src/lib/print-template-layout.mjs`），并纳入 `chmod 644`。`tests/v2.1.58-runtime-image-files.test.mjs` 解析 `docker-entrypoint.sh` 执行的每个脚本及其相对 import，断言 Dockerfile 都已复制。红线：entrypoint 新引用脚本时必须同步 Dockerfile。
- **(2) 文档**：INSTALL.md 只写 v2.1.58 全新安装（NAS Compose 图形界面优先、全部密钥一览与生成/更换后果、纯 Docker 第七节）；升级要点写明需新增 `ERP_TENANT_LOGIN_SECRET`。历代 INSTALL 原文在 CHANGELOG.md。
- **(3) 旧格式打印模板**：provisioner 启动执行 `scripts/migrate-print-templates.mjs`，对所有账套（含 public）一次性补齐表格行高/固定行高/近似页高（布局推导在 `src/lib/print-template-layout.mjs`，与 `print-template.ts` 共用），`updated_at` 不变、幂等；无法转换的原样保留并记日志。列表接口跳过无效模板并返回 `invalidCount`，单条读取 422；写入路径仍只接受当前结构（旧格式 400）。
- **(4) 版本号**：服务端/Windows 2.1.58；mobile 还原为 2.1.53 / versionCode 2015301 / iOS MARKETING_VERSION 2.1.53；最低兼容 App 2.1.38。
- **(5) JSON 请求体**：所有 API 用 `readJsonBody()`（解析失败、null、非对象 → 400；仅原本允许空正文的接口允许空正文）。ESLint `no-restricted-syntax` 与单测禁止裸 `req.json()`。
- **(6) 登录失败计数事务**：`login-attempts.ts` 设 `maxWait` 10s / `timeout` 15s，对 P2028/P2034/序列化失败/死锁有限重试，仍忙返回 503 + Retry-After，所有调用点不再 500。
- **(7) 归档 schema ACL**：角色 SQL 对 `pg_proc`/`pg_type` 也收回账套角色在非本账套 schema 上的残留授权。表/视图的**行类型**故意不处理：PostgreSQL 不把默认权限用于行类型（`typacl` 恒为 NULL = PUBLIC USAGE），且行类型 USAGE 读不到数据（读表仍需表权限，归档 schema 对 PUBLIC/runtime/账套角色无 USAGE）。用户自带 `tests/postgres18-roles.integration.sh` 已相应修正（另修 `acldefault((CASE…)::"char", …)` 的 PG18 语法），PG 18.7 实测通过。
- **(8) 孤儿账套角色**：`jh_erp_meta.disable_orphan_tenant_roles()` 只看 `pg_database`，把所属数据库已不存在的 v8 账套角色设为 NOLOGIN + PASSWORD NULL，不碰任何现存库的角色；在角色 SQL、每次 provisioner 启动（`sync-tenant-columns.mjs`）及 `archive-maint.mjs orphan-roles` 执行。彻底 DROP 见 INSTALL 第六节。
- **(9，本轮新发现)** `/api/internal/backup-alert`：空/缺 Content-Length → 400，>4KB → 413，均先于配置检查；仅 `BACKUP_ALERT_SECRET` 未配置/占位时 503（原先都是 503）。
- **Compose / .env**：按用户附件的分组与注释改写，变量与示例值和附件一致；Compose 在附件基础上为 20 处非密钥变量引用加默认值（留空会导致启动失败的项），并把 `POSTGRES_PASSWORD`（db、backup）与 `BACKUP_ENCRYPTION_KEY` 改为 `:?` 必填。
- **占位值拒绝**：db 入口与 `apply-application-roles.sh` 遇到 `CHANGE_ME`/`REPLACE_WITH` 的数据库口令立即退出（rc=2，不初始化库）；`backup.sh` 拒绝用占位 `BACKUP_ENCRYPTION_KEY` 备份（恢复不受限）；占位或 <32 字符的 `BACKUP_ALERT_SECRET` 视为未配置。均不输出变量值。
- **升级要求（未实测，审查结论）**：旧 `.env` 需新增 `ERP_TENANT_LOGIN_SECRET`（64 位 hex）；`POSTGRES_PASSWORD`、`BACKUP_ENCRYPTION_KEY` 现为必填且不能是占位值；已初始化的库改 `POSTGRES_PASSWORD` 须先 `ALTER ROLE` 再改 `.env`。
- **测试经验**：provisioner 每次启动对所有账套执行 `ensure_tenant_role`，口令不变但 SCRAM 盐会变，比较角色快照时不要比 `rolpassword`；口令验证必须经 Docker 网络（容器内 127.0.0.1 为 trust）；`proxy.ts` 有进程内按 IP 的认证限流，清数据库计数表不会重置它；restore.sh 要求 `restore-uploads` 为空目录。
- **验证（2026-12-11，ARM64，合成数据，jh-erp-t2158* 资源，测后已清理）**：TS 单测 643 项 641 通过、2 可选跳过；Node 108/108；移动 107/107；lint 0 错误 2 既有警告；typecheck 通过；audit 0/0；PG18 角色集成测试退出码 0；全新 Compose 一次 `up -d --build` 成功（provisioner 重启 0）；fix58（8 项修复专项）25/25；new54 30/30；new57 回归 64/64；proxy55 10/10；secprobe 18/18；sec3 10/10；sec2 9/10 与 func 112/114（均为已知脚本问题）；畸形 JSON 79 接口 × 6 类 474 请求 5xx=0；备份降权与定时备份通过；restore58（同集群恢复 + 孤儿角色）18/18；rotate58（密钥轮换 + 整库恢复）6/6；纯 Docker 部署与隔离/版本拒绝通过。升级测试按用户要求未做。


## v2.1.59 超管运行设置与交接要点（2026-12-12）

- 「平台运行与备份设置」迁入备份保留天数、低磁盘阈值、Cron、远端目标、HTTP CIDR、PDF 限制、孤儿上传清理参数及代理共享密钥；保存写入 `PlatformSetting`，服务动态读取并记录超管审计。
- 新装默认：HTTP CIDR `192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8`；备份保留 30 天、低盘阈值 85%、Cron `0 3 * * *`、远端留空；PDF 请求体 5 MiB、并发 2、排队 8、等待 20000ms、渲染 40000ms、净化 5000ms；孤儿上传清理开启、最短年龄 72 小时、回收站 30 天、检查间隔 6 小时。
- 代理共享密钥从超管页面输入新值即可设置或轮换；勾选清除后保存即可移除。数据库只保存 SHA-256 摘要；针对代理密钥字段，GET/PATCH 仅返回是否已设置，不回显明文或摘要。代理必须发送正确的 `X-JH-Proxy-Secret`，否则其 `X-Forwarded-For` 不可信。清除密钥后代理请求按未认证 HTTP 处理，公网来源通常被拒绝。
- v2.1.59 已移除 `TRUST_PROXY_HEADERS`；旧 `.env` 若保留该变量应删除。`PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` 仍是 `.env` 参数，不迁入超管设置；远端账号凭据仍只配置在 `backup/rclone.conf`。
- 首次部署顺序：Compose 启动 db → 内部 provisioner 同步结构并健康 → app；从可信内网完成首位超管一次性初始化后，才开放公网 HTTPS 反向代理。此次 ARM 验收范围为指定隔离栈的全新安装与合成数据，不迁移旧版本数据库。

## v2.1.59 最终验收记录（2026-12-12）

- **基线与文档**：从最新 v2.1.58 主线 `69bbcd80f86ffaa05791afc29621c8359740e6be` 整合功能提交 `1131fdc54ef2cb11c30997ffcb4f4ea388e6140d`，验收代码合并提交为 `c33f3046e3648ce6e1339003feed60921ec0479e`。README、INSTALL、CHANGELOG 与 `.env.example` 对齐：备份、CIDR、PDF 和孤儿上传清理设置由超管页面管理；新装模板用内置默认值；旧 `.env` 同名项只在数据库尚无对应值时作兼容回退，超管保存后数据库优先。`PROVISIONER_MAX_CREATES_PER_HOUR` 与 `TENANT_BACKUP_CHECK_INTERVAL_MS` 仍留在 `.env`；当前配置已移除 `TRUST_PROXY_HEADERS`，历史 CHANGELOG 原文保留。
- **本地验证**：TypeScript 测试 658 通过、2 跳过、0 失败；Node 测试 110/110；typecheck 通过；lint 0 错误、2 条既有 warning；生产构建生成 60 个静态页；`npm audit --omit=dev` 0 漏洞；最终文档差异的 `git diff --check` 通过。验证日志：`/tmp/jherp-v2159-postmerge-validation.log`。
- **ARM64 全新安装**：在 aarch64 主机的独立 Compose 栈和合成数据库中完成初始化与登录；未做旧数据库升级。API 核对 HTTP CIDR、备份保留 30 天/低盘阈值 85%/Cron `0 3 * * *`/远端留空、PDF 与清理默认值。代理共享密钥设置、轮换均通过；数据库只存与输入匹配的 SHA-256 摘要，API 不回显明文/摘要；错误和旧密钥返回 403，当前密钥通过；清除后数据库摘要为空、代理请求被拒绝。
- **代理来源边界**：隔离栈故意设置旧环境变量 `TRUST_PROXY_HEADERS=true`。无有效共享密钥时，伪造 `X-Forwarded-For` 仍按 TCP peer `10.250.60.1` 检查并返回 403；密钥清除后同样拒绝。设置变化后的访问策略缓存 TTL 为 1 秒，测试等待 1.5 秒后核验新策略。
- **环境恢复**：测试子目录、临时容器和端口 31260 均已清理；原栈容器保持健康，原端口 31259 健康检查返回 200，原 `.env` 校验值未变。没有改动原数据、备份或 UID/GID 文件。全程未触碰协作者工作区 `JH-ERP-v2.1.59-work`。


## v2.1.62 备份容器 UID/GID 与远端补跑

- backup 默认以数字 UID/GID `1011:1011` 运行；`.env` 的 `BACKUP_UID` / `BACKUP_GID` 可改为宿主机已有用户与组的数字 ID。该配置只注入 backup 服务，app 仍以 UID/GID 1001 写上传目录；NAS 不需要创建名为 `backup` 的用户。
- 入口以 root 做最小初始化：校验 UID/GID 为正整数且不超过 2147483647，UID 不与镜像账号冲突；GID 小于 100 的保留系统组号拒绝，与镜像内普通组共用 GID≥100 则按宿主机数字身份允许。更新容器 passwd/group 记录；修正 `/backups`、`/restore-uploads` 和 `/home/backup` 权限，复制只读 rclone 配置到 backup 用户 HOME 并设为 0600，然后经 `su-exec` 降权。Compose 不设置 `user:`，否则上述初始化会被绕过。
- NAS 禁止 `chown` 时，必须通过 NAS 权限/ACL 给所选数字 UID/GID 对 `backups`、`restore-uploads` 写权限并可读取 `uploads`；入口会检查恢复/备份目录可写以及配置远端时 rclone 文件可读。应用附件私有授权 sidecar `.upload-auth/` 仍由 app 持有，不计入附件文件数，也不会打包进附件备份。
- 计划周期首次发布本地备份后会登记其完整数据库/附件文件集；远端失败后的漏备补跑复用该集合，只重试远端同步。复用前要求同一到期周期的清单、各预期文件及其 HMAC 均有效；缺失或校验失败时不将残缺集合标记为成功。


## v2.1.67 本轮验收记录（2026-12-13）

* **本地质量门**：针对性单测 36/36、完整单测 135/135；`npm run typecheck`、`npx prisma validate`、`npm run build` 均通过。生产构建使用 Next.js 16.5.1，静态页面 60/60，standalone 资源准备完成。`npm run lint` 退出码为 0，0 错误、2 条 `SettingsView.tsx` 的 `window.location.assign()` 规则警告。
* **ARM64 实测边界**：通过既有测试 SSH key 对 ARM 测试环境 发起只读连接；TCP 已连接，但远端在 SSH 协议 banner 前关闭连接，未登录、未运行远端命令、未上传文件或改动远端状态。因此本版 ARM64 合成数据真实流程未执行，不能宣称 ARM 实测通过。详细结果见独立验收报告 `测试报告-v2.1.67.md`。
* **交付**：本轮仅生成本地源码 ZIP 与验收报告；未推送代码、创建 Release 或发布部署。
**v2.2.06**：6 项全仓审查清单（0 高危 + 3 中危 + 3 低危）收口——`SalesOrderListView` 的 `toggleInvoice` 入口先挡「无 `sales.invoice` 权限 / 已作废 / 报价单」，行内开票单元格只在`canInvoiceSales && !isVoided && o.orderType !== 'QUOTE'` 时渲染可点按钮（报价单显示静态「—」，无权限或已作废显示静态文本且不再`stopPropagation`；旧写法整格无条件拦冒泡，点这一格既改不了状态也进不去详情）；`PurchasesView` 列表底部「商品明细」抽屉的单价与金额改按 `canSeePurchasePrice && it.unitPrice != null` 输出，否则 `***`；`PurchasesView.loadEditorSuppliers` 增加 `editorSupplierAbortRef`（发起新请求前 `abort()` 上一路、fetch 接 `signal`、`AbortError` 静默退出、`finally` 只清自己那一路的句柄），`invalidateOrderDetail`（返回列表 / 切子标签 / 卸载）与 `loadEditorBaseData` 递增`editorSupplierSeq.current` 并中止在途搜索（旧写法只有序号，离开编辑页后迟到的响应仍会写回下拉框、还可能弹一个无关的失败提示）；`registration-invite.ts` 的 `inviteLockKey` 对 `''` / `unknown` / `untrusted-peer` 返回 `null`，`checkInviteLockout` 与`recordInviteFailure` 遇 `null` 跳过持久化锁定（这些占位值让全部访客共用 `invite-ip:unknown` 一行计数，任何人在公网连错 10 次就能锁住所有注册访客 15 分钟；与 v1.36 登录侧 `lockoutKeys` 同一取舍，`enforceAuthRateLimit` 的分钟级限流保留）；移动端 `SalesEditor` 三个拉取 effect 开头统一校验 `canAccessEditor = editId ? can('sales.edit') && can('sales.view') : allowedTypes.length > 0`（`GET /api/sales/[id]` 要 `sales.view`、`PUT` 要 `sales.edit`），拉默认零售客户前再判 `customers.view`，页面「权限不足」判定同口径（旧写法缺 `sales.view` 时会先发 403 请求再永远停在加载中）；移动端 `WebEntry` 补卸载 cleanup（清 `timer.current`、递增 `seq.current`、清 `pendingPick`），`search()` 在 220ms 防抖之前同步`setSuggestions([])` 并 `setSearching(true)`，回车时分三种情况——空输入直接返回（旧写法焦点一进搜索框、候选刷出来，回车就把目录里第一件商品开进单据）、仍在防抖 / 搜索中则记下 `pendingPick` 并立即 `flushSearch()`（结果回来后在 `runSearch` 里落到第一项，多规格仍先展开规格）、搜索完成才 `pickFirst()`（抽出 `pickFirst` 统一 v2.1.93 的「规格全停用」拦截）。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、235 个 TS 测试文件逐个单进程跑通（累计 1377 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 228 项全通过、mobile `tsc` 0 错误，反向破坏验证 6/6 处转红、恢复即全绿；新增 `tests/v2.2.06-audit-fixes.test.ts`（8 项）与 `mobile/tests/v2.2.06-mobile-native.test.mjs`（7 项），并按新行为收紧`mobile/tests/v2.1.93-medium-batch2-mobile-native.test.mjs` 里「回车直选多规格」那条旧断言。移动端 2 项修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。
**v2.2.07**：15 项全仓审查清单（0 高危 + 8 中危 + 7 低危）收口——**超级管理员越界（3 处）**：`GET/PATCH /api/settings`、`GET /api/print-templates`、`GET /api/print-templates/[id]`、`GET /api/users` 在 `auth.error` 之后、`enterTenantSchema` 之前显式拒绝 `auth.user.isSuperAdmin`（403 + `no-store`）。根因：平台超级管理员的会话 schema 是 `public`，而这几条读接口没有权限键兜底（`hasPermission` 对超管恒 false，只挡住了写操作）——`GET /api/settings` 还会 `prisma.systemSetting.upsert`，等于拿 `public` 去建/写账套设置表；`PATCH /api/settings` 里`isAdmin: auth.user.role === UserRole.ADMIN` 又把超管当成「老板」，主账号身份类字段对他放开，一并改成 `&& !auth.user.isSuperAdmin`。**Web 前端**：`ErpWorkspace` 的销售单 `onSaved` 改走 `forceCloseTab`（编辑页、详情页各一处），不再弹「有未保存的单据内容，关闭后将丢失」——保存成功后子组件仍然报着 dirty，旧写法连弹两次确认框；`SalesOrderListView` 与 `PurchasesView` 的列表落地改成先取 `nextItems` 再`setSelectedOrder(prev => prev ? nextItems.find(x => x.id === prev.id) ?? null : null)`（抽屉里的数量、明细、开票/付款状态不再停在旧快照，「打印此单」印的也不是旧内容），行内开票切换同时更新 `selectedOrder.invoiceStatus`。**移动端 Web**：`WebEntry.closeSearch` 在 `activeKey === key || pendingPick.current?.key === key` 时清定时器、递增 `seq`、清 `pendingPick`、`setSearching(false)`（旧写法 220ms 后那次请求照样回来写候选、已关闭的行一直挂着「搜索中」）；`search()` 入口统一 `const keyword = text.trim()`，防抖延迟、请求参数与回车时 `pendingPick.text` 的比对用同一个值（输入末尾带空格时回车不再落空），回调开头显式 `timer.current = null`（旧写法留着已触发的 id，回车分支误判「防抖还没发」而走 `flushSearch` 再发一遍）；`AuditLogs` 的 `SearchBar` 改 `onSubmit={setQ}`。**原生打印（Android/iOS 各 3 项）**：两端新增 `pendingPrintHtmlCall`——连续两次 `printHtml` 时，被覆盖那次按现有取消格式（Android `resolveError(orphaned, "cancelled")`、iOS `superseded.resolve(["ok": false, "error": "cancelled"])`）先结算调用再换 WebView（旧写法把上一张直接 destroy / `stopLoading`，它的 `onPageFinished` / 导航 settle 永远不来，Web 层 await 一直挂着）；Android 在 `onPageFinished` 调 `startPrint` 前清零、iOS 在 `onSettled` 与失败回调里清理（失败回调只结算仍属于自己的那次）；iOS 的 `installOfflineContentRules` 改成内联 `then` 闭包并 `guard self?.printWebView === webView`，被顶掉的页面不再 `loadHTMLString`（旧写法白加载一整张废弃页面，加载完还会再弹一个打印面板）；`startPrint` 的「Activity 不可用」与 `presentPrint` 的`isPrintingAvailable` 两条早退路径补按实例回收；Android `handleOnDestroy` 在主线程直接同步 `releaseAnyPrintWebView()`（否则才 `main.post`）并 `io.shutdown()`（旧写法线程池随插件实例泄漏）。**缓存头**：`invalidEnumQuery` 的 400 在 `export/excel` 改 `withNoStore(badEnum)`，并推广到同模式的 `sales` / `finance` / `print-templates`。验证（本机实跑）：类型检查 0 错误、lint 0 错误（2 条既有警告）、236 个 TS 测试文件逐个单进程跑通（累计 1386 项用例通过、0 失败）、Node `.mjs` 179 项 = 178 通过 + 1 跳过、mobile 238 项全通过、mobile `tsc` 0 错误，反向破坏验证 15/15 处转红、恢复即全绿；新增 `tests/v2.2.07-audit-fixes.test.ts`（9 项）与 `mobile/tests/v2.2.07-mobile-native.test.mjs`（10 项），并按新行为收紧5 处旧断言（`mobile/tests/v2.1.94-b2`、`v2.2.04`、`v2.2.05`×2、`v2.2.06` 与 `tests/sales-list-filters.test.ts` 的成功路径窗口、`tests/v2.1.30-hardening.test.mjs` 的 `badEnum` 断言）。移动端与原生修复要等下一次打 App 包才生效；真库集成、E2E 与生产构建仍未在本机执行（`RLIMIT_DATA` 2GB OOM）。
**v2.2.08（上一版）**：16 项全仓审查清单（1 高危 + 11 中危 + 4 低危）收口——**高危**：`SalesOrderEditor` / `PurchasesView` / `FinanceOrderManager` 根容器挂 `containerRef`，全局 `Alt+S`/`Alt+D` 的 `keydown` 回调入口检查 `containerRef.current.closest('[hidden]')`，PersistentTabPanes 后台隐藏标签页不再并发提交；**原生**：Android 新增 `runIo(call, task)`（`io.isShutdown()` 与捕获 `RejectedExecutionException` 时 `resolveError("当前界面不可用，请重试")`）替换 8 处 `io.execute`，`onPageFinished` 加 `printWebView != view` 拦截；iOS `stopLoading()` 前置空旧 `printNavigationGuard?.onSettled` 与 `printWebView?.navigationDelegate`，`onSettled` guard 补 `self.printWebView === webView`，`presentPrint` 接收 `present` 返回值，`false` 时按实例清理 `printWebView` / `printNavigationGuard` / `pendingPrintHtmlCall` 并立即回报「无法打开系统打印面板」；**移动端**：`WebEntry` 用 `activeKeyRef` 同步当前聚焦行 + `blurTimer` 托管 `onBlur`（卸载清理），`closeSearch` 只在 `activeKeyRef.current === key` 时取消搜索与折叠 `variantOf`、只在 `pendingPick.current?.key === key` 时清 `pendingPick`；`scan.ts` 新增 `no-active-variant` 分支（`matchBarcode` 与 `matchUnitBarcode` 遇到多规格无启用子规格时返回），`LineItems` / `pickers` / `WebEntry` 提示「该多规格商品暂无可用规格」并阻止落行；盘点页弹窗 `onPick` 传 `unit` 与 `Boolean(code)` 按换算率折算；`QuickPrice` 新请求前与 `.catch` 时清空 `items` 与 `highlight`；**Web 与服务端**：`PrintOrderModal` 切单 effect 开头重置 `tip` 与 `copies`，`SalesOrderEditor` 改为 `{printOrder && <PrintOrderModal key={printOrder.id} ... />}`；`SalesOrderListView` 按 `fixedOrderType` 计算 `canCreateCurrentType` 门控「新增」；`requireAdmin()` 在角色判断前拒绝 `isSuperAdmin`（403 + `noStoreJson`）；`order-search-cache.ts` 定期全量校正触发逻辑移到 `dirty.ack(dirty)` 之后；`auth.ts` / `request-json.ts` 与 `users`、`notifications/tenant/test`、`superadmin/notifications/test`、`superadmin/runtime-settings`、`tenants/register` 五个路由剩余 `NextResponse.json` 全部改 `noStoreJson`；`PurchasesView` 按 `canViewSuppliers` 门控供应商子标签与「管理供应商」按钮并在 `switchSubTab` 拦截；`SalesOrderEditor` 载入挂单前把首屏外客户补录进 `customers`。验证（本机实跑）：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `window.location.assign` 警告）；237 个 TS 测试文件逐个单进程跑通（累计 1425 项 = 1395 通过 + 30 跳过、0 失败）；Node `.mjs` 179 项 = 178 通过 + 1 跳过；mobile 单测 248 项全通过、mobile `tsc` 0 错误；反向破坏验证 16/16 处改回旧写法后对应用例逐一转红、恢复即全绿。新增 `tests/v2.2.08-audit-fixes.test.ts`（9 项）与 `mobile/tests/v2.2.08-mobile-native.test.mjs`（10 项）。
**v2.2.09（本版）**：9 项全仓审查清单（0 高危 + 5 中危 + 4 低危）收口——`PurchasesView` 的 `containerRef` 从视图 C（列表，原 L2236）移到视图 B（新增/修改进货单）根 `<div>`，编辑态 `Alt+S` 才不会被 `closest('[hidden]')` 判成不可见；`PrintTemplateEditor` 根 `<div data-print-template-editor>` 挂 `containerRef`，`onKeyDown` 开头 `if (!containerRef.current || containerRef.current.closest('[hidden]')) return;`；`DashboardView` 的「快捷开单 (销售单)」改为只认 `sales.create`，`SalesOrderEditor` 新增 `canCreateAny` 并把 `allowedOrderTypes` 过滤改成 `canCreateAny && hasUserPermission(user, createPermissionByType[t])`（与 `POST /api/sales` 先 `sales.create` 再叠 RETURN/QUOTE 细分权限同口径）；`order-search-cache.ts` 的 `markInvalidated()` 增加 `this.stateGeneration += 1`，`scheduleBackgroundReload()` 提交回调增加 `|| this.invalidatedFlag` 退出条件并在 `put` 之前按 `entries` 统计行数/明细数、超 `ORDER_INDEX_MAX_ORDERS` / `ORDER_INDEX_MAX_ITEMS` 时 `release()` + `unavailableReason = 'size-limit'`；iOS `presentShareFile` 在取到 presenter 后、构造分享面板前加 `guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else { ... }`，失败即删临时目录并 `resolve(["ok": false, "error": "当前页面正忙，请稍后重试"])`；`SalesOrderEditor` 两处占位客户（挂单取单、打开单据时客户不在首屏列表）不再写 `debtBalance: 0` / `creditLimit: 0`，改为显式 `undefined` 并由新增的 `backfillCustomerDetail()` 按 `/api/customers/[id]` 的 `{ customer }` 回填（`customerDetailSeq` 序号 + `customerDetailMounted` 卸载标记防竞态，无 `customers.view` 不发请求）；`WebEntry.tsx` 的 `search()` / `flushSearch()` 开头与 `byBarcode()` 入口统一 `clearBlurTimer()`，`WebPartyCombo` 新增 `blurTimer` ref 与 `clearBlurTimer()`（`onFocus` / `onChange` / 选中项 / 重新 `onBlur` / 卸载都先取消，定时器 id 存进 ref）；`proxy.ts` 超管越权 403 补 `headers: { 'Cache-Control': 'no-store' }`，`permissions.ts` 的 `requirePermission` / `requireAnyPermission` 与 `superadmin-reauth.ts` 的 5 个返回分支全部改走 `noStoreJson(...)`。验证（本机实跑）：`npm run typecheck` 0 错误；`npm run lint` 0 错误（2 条既有 `window.location.assign` 警告）；238 个 TS 测试文件逐个单进程跑通（累计 1435 项 = 1405 通过 + 30 跳过、0 失败）；Node `.mjs` 179 项 = 178 通过 + 1 跳过；mobile 单测 251 项全通过、mobile `tsc` 0 错误、`npm run build:mobile-ui` 成功；反向破坏验证 12/12 处改回旧写法后对应用例逐一转红、恢复即全绿。新增 `tests/v2.2.09-audit-fixes.test.ts`（10 项）与 `mobile/tests/v2.2.09-mobile-native.test.mjs`（3 项）。iOS 改动只有源码级审查（本机无 Xcode，未编译、未上真机）；移动端修复要等下一次打 App 包才生效。
