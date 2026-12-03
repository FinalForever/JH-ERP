# 嘉恒进销存 iOS / iPadOS 客户端（App v2.1.13，Build 5；服务端 v2.1.13）

本客户端采用 **Capacitor 9 + WKWebView**。业务界面与静态资源构建后随 App 一起安装；自建服务器只提供登录、业务数据和文件等 API，不负责下发 App 页面。这样 Android 后续也可以复用同一套 UI。

- Bundle ID：`com.jherp.mobile`；显示名称：嘉恒进销存。
- 首次打开填写服务器地址，可测试连接并随时切换；服务器须部署在根路径，不支持反向代理子路径。
- 当前交付目标为 iOS / iPadOS；仓库暂未加入 Android 原生工程。
- iOS App marketing version 跟随服务端/电脑版版本；本次为 v2.1.13、Build 5，后续通过 iOS 专用标签末尾的数字递增（如 `ios-v2.1.14-1`）。修改内置 UI、原生桥、权限或 Capacitor 插件后，需要重新构建 App。

## App 能力

| 能力 | 行为 |
| --- | --- |
| 服务器设置 | App 内置设置页校验 `http://` / `https://` 地址，连接 `<服务器>/api/health` 测试后保存；页面可随时切换服务器。 |
| 界面与 API | `/erp/` 下的静态 UI 已打入 App；只有 `/api/...` 请求转发到用户保存的服务器。其他网站链接由系统浏览器打开。 |
| 登录与安全 | App 请求带 `X-JH-Client: jh-mobile-ios/2.1.13` 和 `JHERPMobile/2.1.13 (iOS)` UA。登录及短期敏感操作令牌存放在 iOS Keychain，仅内置 `/erp/` 页面可通过原生桥读写；普通浏览器、PWA 和 Windows 客户端行为不变。 |
| 在线设备 | iPhone 和 iPad App 登录都按「手机/平板」设备计数，服从账套的移动端并发上限和管理员强制退出策略。 |
| 摄像头扫码 | 销售开单、进货、盘点、商品列表搜索和商品编辑条码格显示 App 专用扫码按钮；识别结果走对应输入框/扫码枪相同的业务查询或选品路径。格式包括 EAN-13、EAN-8、UPC、Code 128、Code 39 和 QR。 |
| 分享与导出 | App 内 PDF、图片、Excel 导出、导入模板、全量备份与打印模板 JSON 均调用 iOS 系统分享面板（Build 5 起 /api 附件和 `<a download>` 也走分享面板），可按 iOS 提供的目标存到文件/照片或分享到其他 App。 |
| AirPrint | 单据由服务器生成矢量 PDF，再交给 iOS 打印面板。只有用户确认打印成功后单据才标记为已打印；取消不会误标。 |

扫码摄像头识别在设备本机完成，不会上传或保存相机画面。可用的系统分享目标取决于 iOS 版本和设备中安装的 App。

**客户端识别边界：** `Origin`、`X-JH-Client` 与 User-Agent 标记用于跨域接入和客户端类别识别，不是不可伪造的硬件/安装证明；能自定义 HTTP 请求头的非浏览器客户端可以伪装这些值。所有业务请求仍须通过账号凭据、签名会话令牌和服务端权限校验；手机/电脑配额按客户端类别计数，不等同于唯一设备身份认证。

## 服务器与网络要求

1. 公网连接使用有效 HTTPS 证书。局域网可按 iOS ATS 配置使用私网 HTTP；服务器的 `HTTP_ALLOWED_CIDRS` 仍须包含手机所在网段。`/api/health` 测试成功不代表其他 API 一定通过来源守卫。
2. 服务器须位于站点根路径，例如 `https://erp.example.com/`；暂不支持 `/erp` 等反代子路径作为服务器根路径。
3. 首次访问局域网主机时允许 iOS 的「本地网络」权限。自签名 HTTPS 证书须先在设备安装并完全信任，否则连接会失败。
4. 登录后 App 通过跨域 API 请求与服务器通信。服务器需使用本版本的可信移动客户端校验、CORS 预检和 Bearer 认证逻辑；较旧服务器可能无法接受 App 登录/API 请求。
5. 服务端 `src/lib/mobile-client.ts` 中的 `jh-mobile-ios/<版本>` 与 `JHERPMobile/<版本> (iOS)` 必须与 App 版本一致，否则登录前的 CORS 预检会被拒绝、App 显示「Load failed」；升级 App 版本时要同时部署服务端。

## 使用 GitHub Actions 构建未签名 IPA

`.github/workflows/ios.yml` 在 GitHub macOS runner 上构建，无需本地 Mac：安装 Node.js 24 及依赖 → 运行 `npm run build:mobile-ui` 生成内置静态 UI → `npx cap sync ios` → 用 Xcode 构建 iOS App → 打包未签名 IPA。

- 只有推送 `ios-v<版本>-<构建号>` 标签才会触发工作流；标签中的版本必须与根 `package.json`、`mobile/package.json` 和 Xcode `MARKETING_VERSION` 一致，末尾数字写入 Xcode `CURRENT_PROJECT_VERSION`。本次标签为 `ios-v2.1.13-5`，生成 App v2.1.13、Build 5 的 IPA 并作为 GitHub Release 附件发布；工作流不再重复上传 Actions artifact。服务端/电脑版版本与 App marketing version 使用相同的 `2.1.13` 基础版本。
- 未签名 IPA **不能直接安装到 iPhone/iPad，也不能提交 TestFlight 或 App Store**；它用于核验编译和供后续使用有效 Apple 开发者证书签名。签名或上架不属于当前工作流。
- Capacitor 9 构建要求使用受支持的 Node.js、Xcode 与 iOS SDK。当前任务环境没有 macOS/Xcode，因此不能在本地完成 iOS 编译、真机扫码、分享或 AirPrint 验收；最终以 GitHub Actions 构建结果及后续真机测试为准。

有 Mac 时可在项目根目录和 `mobile/` 分别执行 `npm ci`，先运行根目录 `npm run build:mobile-ui`，再进入 `mobile/` 执行 `npx cap sync ios`，之后用 Xcode 打开 `mobile/ios/App/App.xcodeproj`。

## 项目目录

```text
mobile/
├─ capacitor.config.json       Capacitor、App ID 与 UA 配置
├─ www/                         设置页、错误页、API 桥接脚本
├─ scripts/build-mobile-ui.mjs  生成打包进 App 的静态 ERP UI
└─ ios/App/App/                 Swift 原生壳、Keychain、分享与 AirPrint 插件
```
