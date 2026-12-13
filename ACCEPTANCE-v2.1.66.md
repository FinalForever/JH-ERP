# JH-ERP v2.1.66 补丁验收报告

## 结论

原审查报告的两项功能/逻辑问题属实，客户 Excel 的两列表头问题也属实。报告建议把 `sensitive.customerDebt` 从导出审计权限中改为条件记录，这一点不成立：客户欠款表接口在查询前强制要求该权限，成功生成的客户导出必然具备该权限；继续将它写入敏感导出审计元数据是正确的，本版保留此行为。

## 核实与修复

1. **桌面闲置锁屏密码解锁被 CSRF 拒绝：属实，已修复。** Electron 主进程原请求携带 `erp_session` Cookie 但没有 `Origin`，CSRF 规则会拒绝带会话 Cookie 的无来源写请求。`desktop/main.js` 现在在确认服务器地址仍与可信来源一致后，发送 `Origin: server.origin`。回归测试验证该来源可通过 CSRF 校验，缺失或不匹配的来源仍被拒绝。

2. **已登录 API 共用 IP 限流桶：属实，已修复。** 会话 JWT 签发 `userId` 与 `tenantSchema`，没有设置 `sub`；原代码因此回退为按 IP 限流。现在在 JWT 验签成功后使用 `tenantSchema` 和 `userId` 构造桶键；身份字段缺失时仍退回可信客户端 IP。认证与普通 API 的限流 Map 仍相互隔离，Cookie 内容本身不会用作桶键。

3. **客户 Excel 导出留下空表头：属实，已修复。** “联系人”列现在跟随 `sensitive.customerPhone`， “备注”列跟随 `sensitive.customerAddress`，与对应数据行的权限判断一致。无权限时表头和数据列均不输出。

4. **客户欠款审计记录：报告建议不正确，已保留。** 该导出先强制要求 `sensitive.customerDebt`，无权限请求返回 403，不会进入成功导出流程。因此将此权限记录在成功导出的敏感权限审计列表中是准确的。

本版服务端和 Windows 版本为 **2.1.66**；Android/iOS 仍为 **2.1.53**。没有数据库 schema 或环境变量要求变更。

## 验证结果

- 完整单元测试：TypeScript **685 通过、2 跳过、0 失败**；Node.js **135 通过、0 失败**。
- 针对性回归：CSRF/Origin、限流桶、客户 Excel 导出 TypeScript 测试 **9/9 通过**；Windows 闲置锁屏 Node 测试 **6/6 通过**。
- `npm run typecheck`：通过，退出码 0。
- `npm run lint`：0 错误；有 2 条 `SettingsView.tsx` 内既有的 `window.location.assign()` 导航警告（第 451、484 行）。
- `node --check desktop/main.js` 与桌面锁屏 Node 测试文件：通过。
- `npm ci`：成功；npm 报告 0 项漏洞。

本轮验证覆盖源码单元测试、类型检查、lint 与 JavaScript 语法检查；未在真实 Windows 设备或部署数据库上运行现场 E2E。
