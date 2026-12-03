/**
 * v2.0.7：登录/退出必须整页跳转，不能用 Next 客户端路由。
 *
 * 严格 CSP 的 style nonce 按“文档请求”签发：页面首次加载时响应头里的 nonce 才是浏览器认可的值。
 * 若用 router.replace 从 /login 软跳转到 /（或反向），根布局会在新的 RSC 请求里拿到另一个 nonce，
 * 之后客户端新建的 <style nonce> 与文档 CSP 不一致而被浏览器拒绝，导致打印预览、PDF 导出、
 * 图片缩略图等运行时样式全部失效，直到用户手动刷新页面。
 *
 * iOS App 内置静态 UI 部署在 `/erp/` 下（Next basePath + trailingSlash），window.location 不会自动补 basePath；
 * 直接跳 `/` 或 `/login` 会落到 App 根目录的服务器设置页，所以移动静态构建必须换成 `/erp/`、`/erp/login/`。
 */
const MOBILE_APP_BASE_PATH = process.env.NEXT_PUBLIC_MOBILE_APP === '1' ? '/erp' : '';

export function resolveFullReloadPath(path: '/' | '/login', basePath: string = MOBILE_APP_BASE_PATH): string {
  if (!basePath) return path;
  return path === '/' ? `${basePath}/` : `${basePath}${path}/`;
}

export function navigateWithFullReload(path: '/' | '/login'): void {
  window.location.replace(resolveFullReloadPath(path));
}
