import type ExcelJS from 'exceljs';
/** v1.51：Excel 导入公共校验工具 */

/** v1.51：日期只接受明确的年月日（2026-11-01、2026/11/1、2026.11.1、2026年11月1日、Excel 日期），其余报错，不再静默改成今天 */
export function normalizeImportDate(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d{5}(\.\d+)?$/.test(text)) {
    const serial = Math.floor(Number(text));
    const ms = Date.UTC(1899, 11, 30) + serial * 86400000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  const m = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T].*)?$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** v1.51：按商品档案解析单位换算率；空单位 = 主单位；档案里没有的单位返回 null（拒绝导入，避免按 1 换算扣错库存） */
export function resolveImportUnit(units: Record<string, number>, primaryUnit: string, unit: string): { unit: string; rate: number } | null {
  const name = unit.trim() || primaryUnit;
  const rate = units[name];
  return rate && rate > 0 ? { unit: name, rate } : null;
}



/** 按区域添加数据验证（ExcelJS 运行时支持，类型声明缺失）；不会像逐格设置那样预先生成空行 */
export function addRangeValidation(ws: ExcelJS.Worksheet, range: string, rule: ExcelJS.DataValidation) {
  (ws as unknown as { dataValidations: { add(address: string, validation: ExcelJS.DataValidation): void } }).dataValidations.add(range, rule);
}
