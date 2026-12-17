/**
 * v2.1.17：打印模板编辑器数字输入的「草稿 → 确认」纯逻辑（无 React 依赖，可在 node 测试中直接引用）。
 *
 * 规则：
 * - 输入过程中只是草稿：不夹取范围、不实时应用（避免输入「12」时先输入「1」被立刻夹成最小值 4.5）。
 * - 点 ✓ 或按 Enter 才校验并应用；超出范围时夹取到 [min, max] 并显示夹取后的值。
 * - Esc 放弃草稿，恢复为当前值。
 * - 失焦但未确认：保留草稿并标记「未确认」，既不静默应用也不静默丢弃。
 */

export interface EditorNumberBounds {
  min?: number;
  max?: number;
  /** 只允许整数（如每页行数） */
  integer?: boolean;
  /** 保留小数位，默认 2 */
  decimals?: number;
}

export type EditorNumberParseResult =
  | { ok: true; value: number; clamped: boolean }
  | { ok: false; error: string };

/** 只保留数字、小数点与负号（兼容全角数字与中文句号），不做任何范围处理。 */
export function sanitizeNumberDraft(raw: string): string {
  return String(raw ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[。．]/g, '.')
    .replace(/[－—]/g, '-')
    .replace(/[^\d.-]/g, '');
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const f = 10 ** decimals;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * f * (1 + Number.EPSILON))) / f || 0;
}

/** 当前值显示文本：去掉浮点尾差，不补零（4.5 → "4.5"，24 → "24"）。 */
export function formatEditorNumber(value: number, bounds: EditorNumberBounds = {}): string {
  if (!Number.isFinite(value)) return '';
  const decimals = bounds.integer ? 0 : (bounds.decimals ?? 2);
  return String(roundTo(value, decimals));
}

/** 校验草稿：空或非数字返回错误；否则按整数/小数位取整并夹取到范围内。 */
export function parseNumberDraft(draft: string, bounds: EditorNumberBounds = {}): EditorNumberParseResult {
  const text = sanitizeNumberDraft(draft).trim();
  if (text === '' || text === '-' || text === '.' || text === '-.') return { ok: false, error: '请输入数字' };
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(text)) return { ok: false, error: '不是有效数字' };
  const raw = Number(text);
  if (!Number.isFinite(raw)) return { ok: false, error: '不是有效数字' };
  const decimals = bounds.integer ? 0 : (bounds.decimals ?? 2);
  let value = roundTo(raw, decimals);
  let clamped = value !== raw;
  if (typeof bounds.min === 'number' && value < bounds.min) { value = bounds.min; clamped = true; }
  if (typeof bounds.max === 'number' && value > bounds.max) { value = bounds.max; clamped = true; }
  return { ok: true, value, clamped };
}

/** 草稿与当前值显示文本不同即视为「有未确认的修改」。 */
export function isNumberDraftDirty(draft: string | null, value: number, bounds: EditorNumberBounds = {}): boolean {
  if (draft === null) return false;
  return draft.trim() !== formatEditorNumber(value, bounds);
}

/** 范围提示文字，如「4.5–60」「≥ 0」。 */
export function describeNumberBounds(bounds: EditorNumberBounds = {}): string {
  const { min, max } = bounds;
  if (typeof min === 'number' && typeof max === 'number') return `${formatEditorNumber(min, bounds)}–${formatEditorNumber(max, bounds)}`;
  if (typeof min === 'number') return `≥ ${formatEditorNumber(min, bounds)}`;
  if (typeof max === 'number') return `≤ ${formatEditorNumber(max, bounds)}`;
  return '';
}

export type EditorNumberKeyAction = 'commit' | 'revert' | null;

/** 键盘：Enter = ✓ 确认；Esc = 恢复当前值。 */
export function editorNumberKeyAction(key: string): EditorNumberKeyAction {
  if (key === 'Enter') return 'commit';
  if (key === 'Escape' || key === 'Esc') return 'revert';
  return null;
}
