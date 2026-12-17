/**
 * 表格文本公式注入防护 —— v2.1.91
 *
 * 用户可控文本（客户名、备注、地址、单号等）若以 `=` `+` `-` `@` 制表符或回车开头，
 * 被 Excel / WPS / LibreOffice 打开（或另存为 CSV 后再打开）时可能被当作公式执行
 * （如 `=HYPERLINK(...)`、`+2+2`、DDE 载荷）。统一给这类文本加单引号前缀使其按纯文本显示，
 * 与销售单 CSV 导出原有的口径一致；正常文本与数值列不受影响（数值保持原类型写入，不走这里）。
 */
export function sanitizeSpreadsheetText(value: unknown): string {
  const text = String(value ?? '');
  return /^[-=+@\t\r\n]/.test(text) ? `'${text}` : text;
}

/**
 * 对一行导出数据里的字符串单元格统一做公式注入转义，数值/日期等非字符串原样保留。
 * 供 ExcelJS `addRow({...})` 的入口处使用，避免逐列遗漏用户可控文本列。
 */
export function sanitizeSpreadsheetRow<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === 'string' ? sanitizeSpreadsheetText(value) : value;
  }
  return out as T;
}
