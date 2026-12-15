/**
 * 打印文档里拼接的文本转义 —— v2.1.90
 *
 * 打印走的是 `iframe.contentDocument.write('<title>' + 文本 + '</title>…')`。
 * 往来方名称、单号都是用户可编辑的文本，含 `<`、`&` 或 `</title>` 时会破坏文档结构，
 * 严重的还能借机插入标签（例如不带引号的属性或脚本）。`innerHTML` 部分本来就是 DOM 序列化产物，
 * 只有我们自己拼进 `<title>` 的文本需要转义。
 */

/** HTML 文本转义：& < > " ' */
export function escapeHtmlText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
