/**
 * 离屏打印 / 导出 PDF 窗口的沙箱规则 —— v2.1.91
 *
 * `print-html` 与 `export-pdf` 会把网页传来的一段 HTML 写进系统临时文件，再用隐藏的 BrowserWindow
 * 以 `file://` 打开。这段 HTML 来自渲染进程，一旦其中有外链、跳转或指向本地文件的资源，
 * 就会以桌面端的身份去访问内网地址、读取任意本地文件（打印预览成了 SSRF / 本地文件读取入口）。
 *
 * 这里把三层防护需要的东西集中定义，便于单测直接钉住：
 *   1. `hardenPrintHtml`：标签/协议白名单（`<link>`、`<meta http-equiv>`、`<svg>`、`<template>` … 一律拒收）；
 *   2. `PRINT_SANDBOX_CSP`：注入到打印文档 `<head>` 的严格 CSP（图片只允许 data:、样式只允许内联、
 *      字体只允许 file:/data:，其余 `default-src 'none'`）；
 *   3. `isAllowedPrintSandboxRequest`：独立 partition 的 `webRequest.onBeforeRequest` 只放行
 *      「本次写入临时目录的 jh-erp-print-<uuid>.html」这一个文件，其余请求（含 file:///etc/passwd、
 *      http(s) 外联、data: 之外的一切）一律取消。
 */
const path = require('path');
const os = require('os');
const { fileURLToPath } = require('node:url');

const PRINT_SANDBOX_PARTITION = 'jh-print-sandbox';
const PRINT_SANDBOX_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src file: data:";
const PRINT_SANDBOX_TMP_PATTERN = /^jh-erp-print-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.html$/i;
const MAX_PRINT_HTML_CHARS = 32 * 1024 * 1024;
// 除了原本的 script/style/iframe/object/embed/base/form/on*/inline style/javascript:，
// 再拒掉能「带外」的标签与协议：<link>（远端样式表）、<meta>（http-equiv=refresh 跳转）、
// <svg>/<math>（内含 script、foreignObject 与外链）、<template>/<noscript>（惰性内容）、
// <frame>/<frameset>/<applet>/<portal>（老式嵌套文档）与 data:text/html 伪文档。
// v2.1.93：style 属性按属性边界匹配（行首、空白、引号或 `/`）——旧写法 `\sstyle\s*=` 可被 `<div/style=...>` 或 `<div"style=...>` 这种无空白分隔绕过。
const UNSAFE_HTML_PATTERN = /<\s*(script|style|iframe|object|embed|base|form|link|meta|svg|math|template|noscript|frame|frameset|applet|portal)\b|\bon[a-z]+\s*=|(?:^|[\s"'/])style\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

/** 打印 / 导出窗口的 HTML 闸门：不合法直接抛错，调用方原样把错误回给网页 */
function hardenPrintHtml(html) {
  if (typeof html !== 'string' || html.length > MAX_PRINT_HTML_CHARS) throw new Error('HTML 内容无效或过大');
  if (UNSAFE_HTML_PATTERN.test(html)) throw new Error('拒绝包含可执行内容或 inline styles 的打印数据');
  return html;
}

/** 本次允许的临时打印文件路径（用于判断 webRequest 是否放行） */
function printSandboxTempDir(platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  return pathApi.resolve(os.tmpdir());
}

/** 只放行系统临时目录下的 jh-erp-print-<uuid>.html；其他一切（含任意本地文件、外联）都拒绝 */
function isAllowedPrintSandboxRequest(rawUrl, platform = process.platform) {
  let target;
  try { target = new URL(String(rawUrl || '')); } catch { return false; }
  if (target.protocol !== 'file:') return false;
  const pathApi = platform === 'win32' ? path.win32 : path;
  let filePath;
  try {
    filePath = pathApi.resolve(fileURLToPath(
      target,
      platform === 'win32' ? { windows: true } : undefined,
    ));
  } catch { return false; }
  const dir = pathApi.dirname(filePath);
  const tempDir = printSandboxTempDir(platform);
  const sameDir = platform === 'win32'
    ? dir.toLowerCase() === tempDir.toLowerCase()
    : dir === tempDir;
  if (!sameDir) return false;
  return PRINT_SANDBOX_TMP_PATTERN.test(pathApi.basename(filePath));
}

module.exports = {
  PRINT_SANDBOX_PARTITION,
  PRINT_SANDBOX_CSP,
  PRINT_SANDBOX_TMP_PATTERN,
  hardenPrintHtml,
  isAllowedPrintSandboxRequest,
  printSandboxTempDir,
};
