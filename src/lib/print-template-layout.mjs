// v2.1.58：打印模板布局校验与旧格式一次性迁移（纯 JS，无依赖）。
// - 网页 API（经 print-template.ts 再导出）与 provisioner 启动时的迁移脚本共用同一份校验逻辑；
// - 读取/打印路径不再隐式修补旧格式，旧模板只在 provisioner 启动时迁移一次并写回数据库。

import { isValidImageUploadReference } from './upload-reference.mjs';

/** 行高下限（mm），与 print-template.ts 的 MIN_TABLE_ROW_HEIGHT_MM 一致 */
export const LAYOUT_MIN_TABLE_ROW_HEIGHT_MM = 4.5;
/** v2.1.15 及更早模板缺少明细行高时的默认值（mm），与旧版读取时迁移一致 */
export const LEGACY_DEFAULT_BODY_ROW_HEIGHT_MM = 6.5;
/** v2.1.16 旧模板迁移：表头/本页小计/合计行高缺省时取 min(明细行高, 8mm) */
export const LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM = 8;
/** 针式连续纸精确页高；旧模板曾以 280/140/93 等近似值保存 */
export const LEGACY_EXACT_PIN_FEED_HEIGHTS_MM = Object.freeze({ FULL: 279.4, HALF: 139.7, THIRD: 93.1 });

const ELEMENT_TYPES = new Set(['text', 'image', 'rect', 'line_h', 'line_v', 'table']);
const ROW_HEIGHT_FIELDS = [
  ['headerRowHeightMm', 'headerRowHeightMm'],
  ['rowHeightMm', 'rowHeightMm'],
  ['subtotalRowHeightMm', 'subtotalRowHeightMm'],
  ['totalRowHeightMm', 'totalRowHeightMm'],
];

function isRecord(item) {
  return Boolean(item && typeof item === 'object' && !Array.isArray(item));
}

/** 与 print-template.ts 的 clampRowHeight 相同：有效正数按 0.01mm 取整并不低于下限，否则 null */
export function layoutClampRowHeight(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.max(LAYOUT_MIN_TABLE_ROW_HEIGHT_MM, Math.round(n * 100) / 100) : null;
}

/** 当前模板结构校验：合法返回 null，否则返回中文错误说明。API 持久化边界与迁移脚本共用。 */
export function currentPrintTemplateLayoutError(value) {
  if (!isRecord(value) || !Array.isArray(value.elements)) return '打印模板布局格式错误：elements 必须是数组。';
  if (value.elements.length > 200) return '打印模板元素最多 200 个。';
  if (value.guides !== undefined) {
    if (!isRecord(value.guides)) return '打印模板参考线格式错误。';
    for (const axis of ['v', 'h']) {
      const guides = value.guides[axis];
      if (guides !== undefined && (!Array.isArray(guides) || guides.length > 50 || guides.some((n) => typeof n !== 'number' || !Number.isFinite(n)))) {
        return '打印模板参考线格式错误。';
      }
    }
  }

  for (let index = 0; index < value.elements.length; index += 1) {
    const element = value.elements[index];
    if (!isRecord(element) || typeof element.id !== 'string' || !element.id.trim() || !ELEMENT_TYPES.has(element.type)) {
      return `第 ${index + 1} 个打印元素格式错误。`;
    }
    for (const field of ['x', 'y', 'w', 'h']) {
      if (typeof element[field] !== 'number' || !Number.isFinite(element[field])) return `第 ${index + 1} 个打印元素缺少有效的 ${field} 坐标或尺寸。`;
    }
    if (element.type === 'image' && element.imageUrl !== undefined && element.imageUrl !== '') {
      if (element.imageUrl !== '{{shop_logo}}' && element.imageUrl !== '{{shop_stamp}}' && !isValidImageUploadReference(element.imageUrl)) {
        return `第 ${index + 1} 个图片元素必须使用本站上传的 JPG、PNG 或 WebP 图片。`;
      }
    }
    if (element.type !== 'table') continue;

    for (const [field, label] of ROW_HEIGHT_FIELDS) {
      if (layoutClampRowHeight(element[field]) === null) return `打印模板缺少有效的 ${label} 行高。`;
    }
    // columns 可省略或为空：渲染层沿用默认列；显式配置的非空列保持原样，不补入历史新增列。
    if (element.columns !== undefined) {
      if (!Array.isArray(element.columns)) return `第 ${index + 1} 个表格的列配置格式错误。`;
      for (const column of element.columns) {
        if (!isRecord(column)
          || typeof column.key !== 'string'
          || typeof column.label !== 'string'
          || typeof column.widthMm !== 'number'
          || !Number.isFinite(column.widthMm)
          || column.widthMm <= 0
          || typeof column.visible !== 'boolean'
          || !['left', 'center', 'right'].includes(String(column.align))) {
          return `第 ${index + 1} 个表格的列配置格式错误。`;
        }
      }
    }
  }
  return null;
}

/** 表格元素是否是 v2.1.16 之前的旧格式（只看迁移会补的字段） */
function tableElementNeedsMigration(el) {
  if (!isRecord(el) || el.type !== 'table') return false;
  if (typeof el.fixedRowHeight !== 'boolean') return true;
  return ROW_HEIGHT_FIELDS.some(([field]) => el[field] == null);
}

/**
 * 旧格式表格元素迁移（与 v2.1.55 读取时迁移 normalizeTableElementFlags 的结果一致）：
 * - v2.1.14 合并选项「固定行数和行高」拆为「固定行数」+「固定行高」：fixedRowHeight 缺省时取 fixedRowsEnabled；
 * - v2.1.16 全局「表格行高」→ 明细行高（缺省 6.5mm）；表头/本页小计/合计缺省为 min(明细行高, 8mm)。
 * 只补缺失字段，已有值（即使无效）不改，交给校验判定为无法转换。
 */
function migrateTableElement(el) {
  if (!tableElementNeedsMigration(el)) return el;
  const next = { ...el };
  if (typeof next.fixedRowHeight !== 'boolean') next.fixedRowHeight = Boolean(next.fixedRowsEnabled);
  if (next.rowHeightMm == null) next.rowHeightMm = LEGACY_DEFAULT_BODY_ROW_HEIGHT_MM;
  const body = layoutClampRowHeight(next.rowHeightMm);
  if (body !== null) {
    const fallback = Math.min(body, LEGACY_SUMMARY_ROW_HEIGHT_CAP_MM);
    for (const field of ['headerRowHeightMm', 'subtotalRowHeightMm', 'totalRowHeightMm']) {
      if (next[field] == null) next[field] = fallback;
    }
  }
  return next;
}

/** 旧模板曾以近似值保存针式纸页高：|差值| ≤ 1mm 时校正为精确页高；自定义尺寸不变 */
export function exactLegacyPaperHeightMm(paperType, heightMm) {
  const exact = LEGACY_EXACT_PIN_FEED_HEIGHTS_MM[paperType];
  const h = Number(heightMm);
  if (exact && Number.isFinite(h) && h !== exact && Math.abs(h - exact) <= 1.0001) return exact;
  return null;
}

/**
 * 迁移一条已保存模板。
 * 返回 { status: 'current' | 'migrated' | 'invalid', layoutJson, heightMm, error }：
 * - current：已是当前格式，无需写回（heightMm 校正也可能让 status 为 migrated）；
 * - migrated：已转换为当前格式，调用方写回 layoutJson / heightMm（heightMm 为 null 表示不改）；
 * - invalid：无法自动转换，调用方跳过并记录日志，原数据保持不动。
 */
export function migrateStoredPrintTemplate({ layoutJson, paperType, heightMm }) {
  let layout = layoutJson;
  if (typeof layout === 'string') {
    try { layout = JSON.parse(layout); } catch { return { status: 'invalid', layoutJson, heightMm: null, error: '打印模板布局不是有效 JSON。' }; }
  }
  let changed = false;
  if (isRecord(layout) && Array.isArray(layout.elements) && layout.elements.some(tableElementNeedsMigration)) {
    layout = { ...layout, elements: layout.elements.map(migrateTableElement) };
    changed = true;
  }
  const error = currentPrintTemplateLayoutError(layout);
  if (error) return { status: 'invalid', layoutJson, heightMm: null, error };
  const exactHeight = exactLegacyPaperHeightMm(paperType, heightMm);
  if (exactHeight !== null) changed = true;
  return { status: changed ? 'migrated' : 'current', layoutJson: layout, heightMm: exactHeight, error: null };
}
