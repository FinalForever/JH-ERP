'use client';

import React, { useState } from 'react';
import {
  describeNumberBounds,
  editorNumberKeyAction,
  formatEditorNumber,
  isNumberDraftDirty,
  parseNumberDraft,
  sanitizeNumberDraft,
  type EditorNumberBounds,
} from '@/lib/editor-number-input';

/**
 * v2.1.17 打印模板编辑器通用数字输入框：输入只是草稿，点 ✓ / 按 Enter 才校验、夹取并应用；Esc 恢复当前值；
 * 失焦未确认时保留草稿并以琥珀色「未确认」高亮（不静默应用、不静默丢弃）。
 * 使用 type="text" + inputMode="decimal"，没有原生上下箭头。
 * 调用方应给组件一个随选中对象变化的 key，切换对象时草稿自动清空。
 */
export function EditorNumberInput({
  value,
  onCommit,
  min,
  max,
  integer,
  decimals,
  disabled,
  ariaLabel,
  suffix,
  inputClassName = 'w-14',
  className = '',
}: EditorNumberBounds & {
  value: number;
  onCommit: (value: number) => void;
  disabled?: boolean;
  ariaLabel: string;
  /** 输入框后的单位文字，如 mm */
  suffix?: string;
  inputClassName?: string;
  className?: string;
}) {
  const bounds: EditorNumberBounds = { min, max, integer, decimals };
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const dirty = isNumberDraftDirty(draft, value, bounds);
  const unconfirmed = dirty && !focused;
  const shown = draft ?? formatEditorNumber(value, bounds);
  const range = describeNumberBounds(bounds);

  function commit() {
    if (draft === null) return;
    const parsed = parseNumberDraft(draft, bounds);
    if (!parsed.ok) {
      setHint(range ? `${parsed.error}（${range}）` : parsed.error);
      return;
    }
    setDraft(null);
    setHint(parsed.clamped ? `已调整为 ${formatEditorNumber(parsed.value, bounds)}${range ? `（范围 ${range}）` : ''}` : null);
    if (parsed.value !== value) onCommit(parsed.value);
  }

  function revert() {
    setDraft(null);
    setHint(null);
  }

  const stateClass = disabled
    ? 'border-slate-200 bg-slate-50'
    : unconfirmed
      ? 'border-amber-500 bg-amber-50 ring-1 ring-amber-300'
      : dirty
        ? 'border-brand-500 bg-white'
        : 'border-slate-300 bg-white';

  return (
    <span className={`inline-flex flex-col min-w-0 ${className}`} data-editor-number data-unconfirmed={unconfirmed ? '' : undefined}>
      <span className="inline-flex items-center gap-1 min-w-0">
        <input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          aria-label={ariaLabel}
          aria-invalid={hint && draft !== null ? true : undefined}
          title={unconfirmed ? '未确认：点 ✓ 或按 Enter 应用，Esc 恢复' : range ? `范围 ${range}，点 ✓ 或按 Enter 应用` : '点 ✓ 或按 Enter 应用'}
          disabled={disabled}
          value={shown}
          onFocus={(e) => { setFocused(true); e.currentTarget.select(); }}
          onBlur={() => {
            setFocused(false);
            // 未修改：直接回到显示当前值；已修改：保留草稿并标记未确认
            if (draft !== null && !isNumberDraftDirty(draft, value, bounds)) setDraft(null);
            else if (draft !== null) {
              const parsed = parseNumberDraft(draft, bounds);
              if (!parsed.ok) setHint(range ? `${parsed.error}（${range}）` : parsed.error);
            }
          }}
          onChange={(e) => { setDraft(sanitizeNumberDraft(e.target.value)); setHint(null); }}
          onKeyDown={(e) => {
            const action = editorNumberKeyAction(e.key);
            if (!action) return;
            e.preventDefault();
            e.stopPropagation();
            if (action === 'commit') commit();
            else revert();
          }}
          className={`${inputClassName} min-w-0 h-7 px-1.5 border rounded-sm text-center font-mono select-text focus:outline-hidden focus:border-brand-500 disabled:opacity-40 ${stateClass}`}
        />
        {suffix ? <span className="text-[10px] text-slate-400 shrink-0">{suffix}</span> : null}
        <button
          type="button"
          disabled={disabled || !dirty}
          aria-label={`确认${ariaLabel}`}
          title={dirty ? '确认应用 (Enter)' : '未修改'}
          onPointerDown={(e) => e.preventDefault()}
          onClick={commit}
          className={`shrink-0 w-6 h-7 inline-flex items-center justify-center rounded-sm border text-xs font-bold transition ${
            disabled || !dirty
              ? 'border-slate-200 text-slate-300 bg-white'
              : unconfirmed
                ? 'border-amber-500 bg-amber-500 text-white'
                : 'border-brand-500 bg-brand-500 text-white hover:bg-brand-600'
          }`}
        >
          ✓
        </button>
      </span>
      {unconfirmed && !hint ? <span className="text-[10px] leading-4 text-amber-700 whitespace-nowrap">未确认 · 点 ✓ 应用</span> : null}
      {hint ? <span className={`text-[10px] leading-4 whitespace-nowrap ${draft !== null ? 'text-red-600' : 'text-slate-500'}`} role="status">{hint}</span> : null}
    </span>
  );
}
