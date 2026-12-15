/**
 * 移动端模块级缓存 / 筛选状态的会话重置 —— v2.1.91
 *
 * 移动端为了「返回上一页保留筛选」把一些状态放在模块作用域（`Products` 的搜索词与分类、
 * `SalesList` 的筛选、`Analytics` 的按日缓存、桥接层的图片 blob 缓存）。这些状态跨组件卸载存活，
 * 于是**退出登录或换账号后仍然带着上一个账号的搜索词、分类与金额缓存**：同一台手机上换个账号，
 * 列表一进来就套着前一个账号的筛选，分析页还直接复用前一个账号的每日销售额。
 *
 * 这里提供一个极小的注册表：需要按会话清理的模块在模块加载时注册自己的清理函数，
 * `AppProvider` 在 `logout()` 与 401 失效重登时统一调用 `resetSessionCaches()`。
 */
const resetters = new Set<() => void>();

export function registerSessionCacheReset(reset: () => void): void {
  resetters.add(reset);
}

/** 清空所有已注册的模块级缓存（登出、会话失效、切换账号/服务器时调用） */
export function resetSessionCaches(): void {
  for (const reset of [...resetters]) {
    try { reset(); } catch { /* 单个模块清理失败不能影响登出 */ }
  }
}
