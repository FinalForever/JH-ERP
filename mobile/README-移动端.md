# 嘉恒进销存 iOS / iPadOS 与 Android 客户端（App v2.2.62；iOS Build 1 / Android Build 1；服务端 v2.2.62，最低兼容 App 2.1.38）

本客户端采用 **Capacitor 9 + WKWebView**。自 Build 6 起，App 内置一套独立的**原生风格移动端界面**（`mobile/app`，Vite + React + TypeScript，hash 路由），不再打包电脑版 Next.js 静态导出；自建服务器只提供登录、业务数据和文件等 `/api` 接口，不负责下发 App 页面。界面只通过 `window.erpMobile` 调用原生能力；v2.1.15 起 Android 壳（`mobile/android`）实现了同名桥（`JHNative` 插件），与 iOS 共用同一套界面。

- Bundle ID / Android 包名：`com.jherp.mobile`；显示名称：嘉恒进销存。
- 首次打开填写服务器地址，可测试连接并随时切换；服务器须部署在根路径，不支持反向代理子路径。
- 交付目标：iOS / iPadOS（未签名 IPA）与 Android 8.0 及以上（签名 APK，侧载安装）。
- **版本轨道**：服务端与电脑版/Windows 使用服务端版本；iOS 与 Android App 仅在移动端功能有变化时升级。v2.1.53 优化多页图片导出：按页克隆并捕获，保持 2 倍 PNG 清晰度与页间虚线；在 Chromium 合成的 125 页/1000 项基准中，耗时由 55.8 秒降至 24.3 秒。移动端分享直接调用同一导出函数；同一 App 版本重建时递增末尾构建号。当前目标标签为 `ios-v2.2.62-1`、`android-v2.2.62-1`，Android 默认 versionCode 为 `2026201`。移动端 ZIP 通过 1 MiB Base64 分块传输；大文件的真机峰值内存仍未测量。服务器按 `MOBILE_APP_MIN_VERSION` 判定兼容；最低版本仍为 `2.1.38`。纯服务端后续修复不要求随之升级 App。修改内置 UI、原生桥、权限或 Capacitor 插件后，需要重新构建 App。
- **当前移动端版本**：v2.2.62 收口移动端库存/经营分析定点累加、`WebEntry` 聚焦定时器卸载清理与首页看板请求序号守卫（承接 v2.2.62 的 iOS `ServerStore.swift`/`Info.plist` 明文 HTTP 文案对齐）；iOS Build 1、Android Build 1（默认 versionCode `2026201`，标签 `ios-v2.2.62-1` / `android-v2.2.62-1`）。服务端 v2.2.62 最低兼容 App 仍为 `2.1.38`。

## App 能力

| 能力 | 行为 |
| --- | --- |
| 服务器设置 | App 内置设置页校验 `http://` / `https://` 地址，连接 `<服务器>/api/health` 测试后保存；页面可随时切换服务器。 |
| 界面与 API | 内置界面入口 `www/erp/index.html`（由 `mobile/app` 构建），页面切换使用 `#/sales` 等 hash 路由；只有 `/api/...` 请求经原生桥转发到用户保存的服务器。其他网站链接由系统浏览器打开。 |
| 页面 | 底部「首页 / 分析 / 我的」。首页：关键数据（今日/本月销售额、毛利、隐藏金额、更新时间）、销售开单、商品查价、常用功能宫格与功能列表；销售单列表（销售/报价/退货、筛选、按日分组）、开单/改单（类型切换、默认零售客户、扫码加商品、多单位、行折扣、收款与结算账户、存草稿）、单据详情（整单折扣率/整单优惠/抹零、打印、分享、开票标记、作废）；开单/改单/进货/盘点的「选择商品 / 扫码添加」工具条滚动后吸附在顶栏下方；商品列表/详情/新增编辑（扫码录入并查重、分类、图片拍照/相册上传、单位、条码自动生成、价格、初始库存/成本、库存预警、备注 0/200、更多信息：供应商/品牌/重量/产地/税收分类编码；多规格请在电脑端设置）；客户、供应商；进货单；库存查询、盘点、库存预警；收付款（按单核销）、日常收支、对账单（导出 Excel）、资金流水、账户；经营分析（利润、近 7/30 天销售趋势、进货统计、商品热销）；我的（店铺、员工、在线设备、消息中心、设置〔管理员可编辑店铺信息：名称、电话、地址、Logo（不含印章，与电脑版一致）；显示设置「商品详情显示库存流水」（本机，默认关闭）；操作日志（管理员）〕、切换服务器、退出登录）。 |
| 登录与安全 | iOS 请求带 `X-JH-Client: jh-mobile-ios/2.2.62` 和 `JHERPMobile/2.2.62 (iOS)` UA，Android 带 `jh-mobile-android/2.2.62` 和 `JHERPMobile/2.2.62 (Android)`（Origin `https://localhost`）；服务器按最低兼容版本验证客户端。登录及短期敏感操作令牌存放在 iOS Keychain / Android Keystore 加密存储，仅内置 `/erp/` 页面可通过原生桥读写；普通浏览器、PWA 和 Windows 客户端行为不变。 |
| 在线设备 | iPhone 和 iPad App 登录都按「手机/平板」设备计数，服从账套的移动端并发上限和管理员强制退出策略。 |
| 摄像头扫码 | 开单、进货、盘点、商品列表/查价/选商品搜索框和商品条码输入框都有扫码按钮（原生桥 `scanBarcode`，hint=17 全码制：EAN-13、EAN-8、UPC、Code 128、Code 39、QR 等）。识别结果经 `normalizeScanText` 后走与扫码枪回车相同的精确匹配（规格条码优先、停用规格不匹配、多规格父条码要求选规格、未找到不建档），另兼容辅助单位条码和 UPC-A 被识别为前置 0 的 EAN-13。 |
| 分享预览 | 单据详情「分享」打开文字/图片/PDF 页签；图片预览最多捕获前 6 页，超过 6 页的实际分享生成 ZIP，内含按页码命名且每段最多 6 页的 2 倍 PNG。短单据仍为单张 PNG；导出克隆画布页间保留浅灰细虚线，不改 PDF/打印布局。PDF 页签使用服务器生成的同一份 PDF；底部「分享」调用系统分享面板。 |
| 分享与导出 | App 内 PDF、图片、Excel 导出、导入模板、全量备份与打印模板 JSON 均调用 iOS 系统分享面板（Build 5 起 /api 附件和 `<a download>` 也走分享面板），可按 iOS 提供的目标存到文件/照片或分享到其他 App。 |
| 操作日志 | v2.1.14 起「设置 → 操作日志」（管理员入口）调用服务器 `GET /api/audit-logs`：日期范围（今日/近7天/本月/上月/自定义）、操作人、操作模块、关键词筛选，滚动到底自动加载；无权限时显示「权限不足」。 |
| 库存流水开关 | 「设置 → 显示设置 → 商品详情显示库存流水」默认关闭，仅存本机（localStorage）；关闭时商品详情不请求也不显示流水。 |
| 打印分页 | 与电脑版共用打印渲染器：v2.1.14 修复不固定行数模板每页只放 2 行的问题，二等分按 241×139.7mm 精确页高渲染与导出 PDF；v2.1.15 起「固定行数」「固定行高」为两个独立模板选项，不固定行数时按纸张剩余高度精确分页。 |
| 生物识别解锁 | v2.1.16 起「设置 → 安全」：iOS 面容 ID / 触控 ID（LocalAuthentication，`deviceOwnerAuthentication` 失败可输入设备密码，Info.plist `NSFaceIDUsageDescription`）；Android 指纹 / 人脸（androidx.biometric 1.1.0 `BiometricPrompt`，`BIOMETRIC_WEAK`，设备已设锁屏时可回退 PIN/图案/密码，权限 `USE_BIOMETRIC`）。开启/关闭都需先验证；开启后 App 启动、从后台返回且离开 ≥ 宽限时间（默认 30 秒，可选立即 / 30 秒 / 1 分钟 / 5 分钟）时用遮罩锁住界面（页面保持挂载，未保存内容不丢失）。开关与宽限时间存在本机（iOS UserDefaults / Android SharedPreferences），不写服务器。设备未录入生物识别时开关置灰并显示原因；已开启后若设备删除了全部生物识别且无锁屏密码，则不再上锁以免锁死。原生桥：`biometricStatus` / `biometricAuthenticate` / `setBiometricLock`，前后台事件 `jh-mobile-app-state`。 |
| AirPrint | 单据由服务器生成矢量 PDF，再交给 iOS 打印面板。只有用户确认打印成功后单据才标记为已打印；取消不会误标。 |

扫码摄像头识别在设备本机完成，不会上传或保存相机画面。可用的系统分享目标取决于 iOS 版本和设备中安装的 App。

**客户端识别边界：** `Origin`、`X-JH-Client` 与 User-Agent 标记用于跨域接入和客户端类别识别，不是不可伪造的硬件/安装证明；能自定义 HTTP 请求头的非浏览器客户端可以伪装这些值。所有业务请求仍须通过账号凭据、签名会话令牌和服务端权限校验；手机/电脑配额按客户端类别计数，不等同于唯一设备身份认证。

## 服务器与网络要求

1. 公网连接使用有效 HTTPS 证书。局域网可按 iOS ATS 配置使用私网 HTTP；服务器超管「平台运行与备份设置」中的 HTTP 来源白名单（`HTTP_ALLOWED_CIDRS`）仍须包含手机所在网段。`/api/health` 测试成功不代表其他 API 一定通过来源守卫。
2. 服务器须位于站点根路径，例如 `https://erp.example.com/`；暂不支持 `/erp` 等反代子路径作为服务器根路径。
3. 首次访问局域网主机时允许 iOS 的「本地网络」权限。自签名 HTTPS 证书须先在设备安装并完全信任，否则连接会失败。
4. 登录后 App 通过跨域 API 请求与服务器通信。服务器需使用本版本的可信移动客户端校验、CORS 预检和 Bearer 认证逻辑；较旧服务器可能无法接受 App 登录/API 请求。
5. 服务端 `src/lib/mobile-client.ts` 接受 `jh-mobile-ios/<版本>`、`jh-mobile-android/<版本>` 与同版本 `JHERPMobile/<版本> (iOS/Android)`，版本须 ≥ `MOBILE_APP_MIN_VERSION`（最低兼容版本为 2.1.38；当前 App 为 2.2.62）；更旧的 App 会收到 HTTP 426「App 版本过旧，请升级」。v2.1.15 及更早的服务器仍要求版本完全一致（不一致时 App 显示「Load failed」）。

## 使用 GitHub Actions 构建未签名 IPA

`.github/workflows/ios.yml` 在 GitHub macOS runner 上构建，无需本地 Mac：安装 Node.js 24 及依赖 → 运行 `npm run build:mobile-ui`（类型检查 + Vite 打包 `mobile/app` → `mobile/www/erp`，只依赖 `mobile/node_modules`） → `npx cap sync ios` → 用 Xcode 构建 iOS App → 打包未签名 IPA。

- 推送 `ios-v<版本>-<构建号>` 标签会触发工作流并创建对应标签的 GitHub Release；标签中的版本必须与 `mobile/package.json`、服务端移动 App 标识和 Xcode `MARKETING_VERSION` 一致，末尾数字写入 Xcode `CURRENT_PROJECT_VERSION`。当前目标标签为 `ios-v2.2.62-1`，生成 App v2.2.62、Build 1 的 IPA；Android 对应标签 `android-v2.2.62-1`。此外，涉及移动端文件的 `pull_request` 会触发只做编译检查的构建（不创建 Release），手动触发 `workflow_dispatch` 会按输入构建号打包并创建 `build-<run_number>` GitHub Release。
- 未签名 IPA **不能直接安装到 iPhone/iPad，也不能提交 TestFlight 或 App Store**；它用于核验编译和供后续使用有效 Apple 开发者证书签名。签名或上架不属于当前工作流。
- Capacitor 9 构建要求使用受支持的 Node.js、Xcode 与 iOS SDK。当前任务环境没有 macOS/Xcode，因此不能在本地完成 iOS 编译、真机扫码、分享或 AirPrint 验收；最终以 GitHub Actions 构建结果及后续真机测试为准。

本地开发界面：在 `mobile/` 执行 `npm ci` 后运行 `npm run dev:ui`（浏览器预览，无原生能力）、`npm run typecheck:ui`、`npm test`。有 Mac 时先运行根目录 `npm run build:mobile-ui`，再进入 `mobile/` 执行 `npx cap sync ios`，之后用 Xcode 打开 `mobile/ios/App/App.xcodeproj`。

## 项目目录

```text
mobile/
├─ capacitor.config.json       Capacitor、App ID 与 UA 配置
├─ app/                         App 内置移动端界面源码（Vite + React + TS，产物 → www/erp）
├─ www/                         设置页、错误页、API 桥接脚本（erp/ 为构建产物，不入库）
├─ scripts/build-mobile-ui.mjs  类型检查并打包内置界面
├─ tests/                       node --test 回归（API 客户端、扫码、路由、开单计算、原生桥）
├─ ios/App/App/                 Swift 原生壳、Keychain、分享与 AirPrint 插件
└─ android/app/src/main/java/com/jherp/mobile/  Java 原生壳（JHNative 插件、Keystore 令牌、服务器地址、分享与系统打印）
```

## Android 客户端（v2.1.15 起）

- 工程位于 `mobile/android`（Capacitor 9 模板：AGP 9.4.1、Gradle 9.8.2、compileSdk/targetSdk 37、minSdk 26、JDK 21）。界面与 iOS 相同，原生能力由 `JHNativePlugin.java` 实现：服务器地址设置/测试/切换、令牌存储（Android Keystore AES-256-GCM）、摄像头扫码、系统分享（`FileProvider`）、Android 系统打印（`PrintManager`，单据矢量 PDF）、系统返回键在 App 内后退。
- 网络：公网服务器须有效 HTTPS；局域网私网地址可用 `http://`（App 原生层与 WebView 请求层都拒绝公网明文 http，与 iOS ATS 对齐）。**v2.1.93 起**公网 HTTPS 只信任系统 CA（不再无条件信任用户安装的 CA）；`localhost` / `127.0.0.1` / `*.local` 仍可用装到「用户凭据」的自签证书；私有 IP 直连 + 自签名 HTTPS 由 App 按主机名放行（WebView 主框架与「测试连接」），若该组合下接口整片失败，请改用 `http`、`.local` 主机名，或把该 CA 装成系统 CA（`res/xml/network_security_config.xml` 里有同样说明）。
- 备份：`android:allowBackup="false"`，服务器地址、登录令牌、生物识别登录凭据与 WebView 缓存不进云备份、也不随换机迁移（`res/xml/data_extraction_rules.xml`、`res/xml/backup_rules.xml`），换机后需重新填写服务器地址并登录。
- **安装（侧载）**：从 GitHub Releases 下载 `JH-ERP-Android-v<版本>-<构建号>.apk`，在手机上允许浏览器/文件管理器「安装未知来源应用」后安装。不经过应用商店。
- **构建**：`.github/workflows/android.yml` 在 Ubuntu runner 上由推送 `android-v<版本>-<构建号>` 标签触发（另支持手动运行与 PR 检查，只上传 Actions artifact）：校验 mobile 包、Android `versionName`、服务端移动标识与 UA 一致，并单独输出服务端版本（服务端版本轨道可独立递增）→ `npm run build:mobile-ui` → `npx cap sync android` → `assembleRelease` → `apksigner` 与包名/版本/应用名校验 → 发布 Release。`versionCode = 主×1000000 + 次×10000 + 修订×100 + 构建号`（当前 v2.2.62 Build 1 默认 `2026201`），构建号 1–99。
- **签名**：仓库 Actions Secrets 配置 `ANDROID_KEYSTORE_BASE64`（PKCS12 keystore 的 base64）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、可选 `ANDROID_KEY_PASSWORD` 后，所有构建使用同一密钥，新 APK 可直接覆盖安装升级。未配置时工作流临时生成密钥（Release 说明会注明），不同构建签名不同，升级前须先卸载旧版（App 内保存的服务器地址与登录状态会被清除，服务器数据不受影响）。签名密钥不得提交到仓库。
- 本地构建：根目录 `npm run build:mobile-ui` → `cd mobile && npx cap sync android` → `cd android && ./gradlew assembleDebug`（需 JDK 21 与 Android SDK 37），或用 Android Studio 打开 `mobile/android`。

## v2.1.25：服务端安全/部署修复与全端版本同步

- App v2.1.25（iOS Build 1 / Android Build 1；标签 `ios-v2.1.25-1`、`android-v2.1.25-1`；Android 默认 `versionCode` 2012501），服务端 v2.1.25，最低兼容 App 仍为 2.1.15。
- 本版移动端业务界面和原生桥没有功能改动，仅同步版本与构建标识；PDF 导出防 DoS、客户软删除权限、JWT 启动校验、数据库初始化与恢复授权等修复均在服务端，需部署服务端 v2.1.25。本版未在真机/模拟器上重新构建或运行 App，只跑了移动端单测并核对了版本号。

## v2.1.24：安全修复与全端版本同步

- App v2.1.24（iOS Build 1 / Android Build 1；标签 `ios-v2.1.24-1`、`android-v2.1.24-1`；Android 默认 `versionCode` 2012401），服务端 v2.1.24，最低兼容 App 仍为 2.1.15。
- 本版移动端业务界面和原生桥没有功能改动，仅同步版本与构建标识；PDF HTML 净化、默认客户保护、JWT 密钥校验及可信代理来源修复均在服务端，需部署服务端 v2.1.24。
- Android `versionCode` 按版本递增；同一版本重新构建时，iOS/Android 标签末尾构建号应递增，并同步更新对应平台构建号。

## v2.1.23：版本统一、构建依赖安全更新

- App 版本 2.1.23（iOS Build 1 / Android Build 1，标签 `ios-v2.1.23-1`、`android-v2.1.23-1`，Android `versionCode` 2012301），服务端 2.1.23，最低兼容 App 仍为 2.1.15。
- App 内置移动端界面与服务端共用的客户列表改动（「查看 / 收款 / 对账 / 更多」、客户停用 / 「已停用」标签）、打印模板内容垂直对齐随本版一起打包；需服务器 2.1.23 才有客户停用字段（旧服务器上客户一律视为启用）。
- `mobile/package.json` 增加 `overrides.tar = 8.1.3`（修复 `npm audit` 的 tar high 漏洞；只影响构建工具链，不进入 App 包）。
- 真机未测。

## v2.1.22：每行扫码按钮（加大）

- App 版本 2.1.22（iOS Build 1 / Android Build 1，标签 `ios-v2.1.22-1`、`android-v2.1.22-1`），服务端 2.1.22，最低兼容 App 仍为 2.1.15。
- 紧凑(网页同款)开单（`app/src/components/WebEntry.tsx` 的 `WebLineRows`，销售 / 改单 / 退货 / 报价 / 进货共用）：撤销 2.1.21 的顶部「扫码添加商品」大按钮，每行商品搜索框（`.we-name-box`）右侧恢复扫码按钮 `.we-scan`，加大为 46×44px 点击区、26px 图标、主题色 `#00a3b5`，左侧细分隔线。`ScanButton` 新增 `iconOnly` / `iconSize`：「第 N 行扫码」只作 `aria-label` / `title`，不显示文字（2.1.20 的可见文字会竖排溢出压住「单位」）。
- 行为同 2.1.20：点第 N 行扫码 → `byBarcode(该行)` → 填入该行；该行已有商品则替换为扫到的商品并保留数量 / 备注；空行扫码等同在空行输入条码回车（按设置合并同商品）。
- 已用 Playwright 在 375 / 390px 宽度检查：按钮在搜索框内、不与删除图标 / 「单位」重叠、页面无横向溢出、无可见「第 N 行扫码」文字。真机未测。

## v2.1.21：扫码按钮、状态栏

- App 版本 2.1.21（iOS Build 1 / Android Build 1，标签 `ios-v2.1.21-1`、`android-v2.1.21-1`），服务端 2.1.21，最低兼容 App 仍为 2.1.15。
- 紧凑(网页同款)开单：去掉每个商品行的扫码图标，商品区上方一个大「扫码添加商品」按钮（扫到的商品加到空行 / 新行）。**v2.1.22 已撤销**（用户要的是每行加大的扫码按钮）。
- 状态栏：所有页面顶栏是浅色，2.1.20 及以前 `capacitor.config.json` 的 `StatusBar.style` 为 `DARK`（浅色文字）导致时间 / 电量看不清；改为 `LIGHT`（深色文字），并由 `app/src/lib/status-bar.ts` 在启动与回到前台（`resume` / `visibilitychange`）时重新设置。
- 打印仍由服务器生成 PDF（内置清晰字体 JHPrint Sans SC）后交给 AirPrint / Android 打印。

## v2.1.20：「紧凑(网页同款)」= 整页手机网页开单

- App 版本 2.1.20（iOS Build 1 / Android Build 1，`versionCode` 2012001，标签 `ios-v2.1.20-1`、`android-v2.1.20-1`），服务端 2.1.20，最低兼容 App 仍为 2.1.15。
- 选「紧凑」后 `SalesEditorPage`（新单 / 改单，销售单 / 退货单 / 报价单）与 `PurchaseEditorPage` 整页改为 `components/WebEntry.tsx` 的网页同款布局（对照 `src/components/modules/SalesOrderEditor.tsx` 与 `PurchasesView.tsx` 的 ≤767px 部分）：单据类型按钮、`WebPartyCombo`（客户 / 供应商输入即搜索）、业务员 / 单据日期行、`WebLineRows`（空行就绪；名称框行内搜索 `/api/products/quick-price`，回车条码走 `resolveBarcode`，多规格行内「选择型号 ›」；规格 / 单位 / 数量 / 单价 / 金额 / 折扣% / 备注；销售填满后空行消失、进货始终保留一个空行，同网页）、网页同款结算区与底栏（连续开单 / 清空 / 挂单 / 存并打印 / 保存；「存并打印」保存后进入详情 `?print=1` 自动打印一次）。保存逻辑、接口与经典完全相同。经典默认不变。
- 根级 DOM 标记 `data-entry-layout="web"`；`android.yml` / `ios.yml` 校验 APK / IPA 内置 JS 含该标记。对照截图：工作区 `e2e/shots-2120/sbs-*.png`。

## v2.1.19：开单样式当场切换 + 原生持久化 + 内置界面构建校验

- App 版本 2.1.19（iOS Build 1 / Android Build 1，`versionCode` 2011901，标签 `ios-v2.1.19-1`、`android-v2.1.19-1`），服务端 2.1.19，最低兼容 App 仍为 2.1.15。
- 开单 / 改单 / 进货页明细上方新增「明细样式 经典 / 紧凑」切换（与设置里是同一个偏好），当前生效样式一目了然；「设置 → 开单界面样式」下显示「当前生效：… · 保存位置」。
- 偏好同时写入原生本机存储（iOS UserDefaults / Android SharedPreferences，`JHNative.getUiPref / setUiPref`，仅白名单键 `jh.mobile.pref.orderEntryStyle` = classic / compact），App 启动时以原生值为准并回写 localStorage；老版本只存在 localStorage 的值会自动迁移。原因：iOS WKWebView 的 localStorage 由 WebKit 异步落盘，切换后很快划掉 App 可能丢失。
- 内置界面构建标识：Vite 构建写入 `www/erp/build-info.json`（服务器/UI 代码版本、目标移动 App 版本、提交、构建时间）并注入 JS；「设置」底部显示「界面构建」，仅当目标 App 版本与原生 App 不一致时红字提示，服务器 UI 版本可独立高于 App 版本。Android `verifyBundledMobileUi`（`preBuild` 依赖）分别校验 build-info 的 `version` = 根 `package.json`、`appVersion` = Android `versionName`，且构建时间晚于 `mobile/app/src` 所有文件（紧急可 `-PjhSkipUiCheck=true`）。`android.yml` / `ios.yml` 在 APK / IPA 中校验 UI 版本、App 版本、提交（`GITHUB_SHA` 前 12 位）及开单样式切换标记。
- **本地构建顺序（必须）**：根目录 `npm run build:mobile-ui` → `cd mobile && npx cap sync ios|android` → Xcode / Gradle。`mobile/www/erp`、`ios/App/App/public`、`android/app/src/main/assets/public` 均不入库，跳过前两步会把上次同步的旧界面打进 App。

## v2.1.18：开单界面样式切换修复

- App 版本 2.1.18（iOS Build 1 / Android Build 1，标签 `ios-v2.1.18-1`、`android-v2.1.18-1`），服务端 2.1.18，最低兼容 App 仍为 2.1.15。
- 2.1.17 的明细编辑器只在页面打开时读一次本机设置，且写入失败被静默忽略（读回默认「经典」）。2.1.18 改为共享的偏好订阅（`useOrderEntryStyle`）：在设置里切换后开单 / 改单 / 进货立即更新，已打开的页面也会刷新；重启后保持；本机存储不可用时设置页提示「仅本次运行有效」。
- 测试 `tests/v2.1.18-mobile-order-entry-style.test.ts` 直接渲染 App 的 `/sales/new`、`/sales/:id/edit`、`/purchases/new` 页面，分别断言经典 / 紧凑卡片。
- Android APK 使用仓库固定签名密钥，可直接覆盖安装 2.1.17；iOS IPA 未签名。

## v2.1.17：开单界面样式（经典 / 紧凑）

- App 版本 2.1.17（iOS Build 1 / Android Build 1，标签 `ios-v2.1.17-1`、`android-v2.1.17-1`），服务端 2.1.17，最低兼容 App 仍为 2.1.15。
- 「我的 → 设置 → 显示设置 → 开单界面样式」：**经典**（默认，与 2.1.16 相同：缩略图 + 数量步进器 + 单位 + 单价）/ **紧凑(网页同款)**（与服务器手机网页开单同款：商品名称、规格、单位（多单位可选）、数量、单价、金额、启用行折扣时的折扣%、行备注，末尾「+ 添加一行商品」）。只保存在本机 localStorage（`jh.mobile.pref.orderEntryStyle`），影响开单、改单、进货的明细显示；不需要新的服务器接口，连接 2.1.15/2.1.16 服务器同样可用。
- Android APK 使用仓库固定签名密钥，可直接覆盖安装 2.1.16；iOS IPA 未签名。
