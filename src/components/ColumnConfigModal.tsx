'use client';

import React from 'react';
import { ArrowDown, ArrowUp, RotateCcw, X } from 'lucide-react';

export interface TableColumnPref {
  key: string;
  label: string;
  visible: boolean;
  widthPx: number;
  minWidthPx?: number;
  align?: 'left' | 'right' | 'center';
  locked?: boolean;
}

export function loadTableColumns(
  storageKey: string,
  defaults: TableColumnPref[]
): TableColumnPref[] {
  if (typeof window === 'undefined') return defaults.map((c) => ({ ...c }));
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return defaults.map((c) => ({ ...c }));
    const saved = JSON.parse(raw) as Array<Partial<TableColumnPref>>;
    if (!Array.isArray(saved)) return defaults.map((c) => ({ ...c }));

    const defaultMap = new Map<string, TableColumnPref>();
    for (const d of defaults) defaultMap.set(d.key, d);

    const seen = new Set<string>();
    const merged: TableColumnPref[] = [];
    for (const item of saved) {
      if (!item || typeof item.key !== 'string') continue;
      const base = defaultMap.get(item.key);
      if (!base || seen.has(item.key)) continue;
      seen.add(item.key);
      const minW = base.minWidthPx ?? 60;
      const w =
        typeof item.widthPx === 'number' && Number.isFinite(item.widthPx)
          ? Math.max(minW, Math.round(item.widthPx))
          : base.widthPx;
      merged.push({
        ...base,
        visible: base.locked ? true : typeof item.visible === 'boolean' ? item.visible : base.visible,
        widthPx: w,
      });
    }
    for (const d of defaults) {
      if (!seen.has(d.key)) {
        merged.push({ ...d });
      }
    }
    if (merged.length > 0 && !merged.some((c) => c.locked || c.visible)) {
      merged[0] = { ...merged[0], visible: true };
    }
    return merged;
  } catch {
    return defaults.map((c) => ({ ...c }));
  }
}

export function saveTableColumns(storageKey: string, cols: TableColumnPref[]): void {
  if (typeof window === 'undefined') return;
  try {
    const payload = cols.map((c) => ({
      key: c.key,
      visible: c.locked ? true : c.visible,
      widthPx: c.widthPx,
    }));
    window.localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // 忽略浏览器隐私模式或配额限制
  }
}

/**
 * 相邻两列互补拖拽调宽（拖拽左右分隔线时，仅改变当前列与右侧相邻列宽度，其余列保持不动）
 */
export function startAdjacentColumnResize(
  e: React.MouseEvent,
  colKey: string,
  nextColKey: string | undefined,
  columns: TableColumnPref[],
  onUpdate: (nextCols: TableColumnPref[], commit: boolean) => void
): () => void {
  e.preventDefault();
  e.stopPropagation();

  const th = (e.currentTarget as HTMLElement).closest('th');
  const tr = th?.parentElement;
  if (!th || !tr) return () => {};

  const actualWidths = new Map<string, number>();
  tr.querySelectorAll<HTMLElement>('th[data-col-key]').forEach((el) => {
    const k = el.getAttribute('data-col-key');
    if (k) actualWidths.set(k, Math.round(el.getBoundingClientRect().width));
  });

  const colMap = new Map<string, TableColumnPref>();
  columns.forEach((c) => colMap.set(c.key, c));

  const startX = e.clientX;
  const startLeftW = actualWidths.get(colKey) ?? colMap.get(colKey)?.widthPx ?? 120;
  const leftMin = colMap.get(colKey)?.minWidthPx ?? 60;
  const startRightW = nextColKey
    ? (actualWidths.get(nextColKey) ?? colMap.get(nextColKey)?.widthPx ?? 100)
    : 0;
  const rightMin = nextColKey ? (colMap.get(nextColKey)?.minWidthPx ?? 60) : 60;

  // 先将当前可见列宽度快照下来，避免 table 首次拖拽时发生整体跳动
  const baseCols = columns.map((c) => {
    const measured = actualWidths.get(c.key);
    return measured ? { ...c, widthPx: measured } : { ...c };
  });

  let latestCols = baseCols;

  const computeNext = (clientX: number): TableColumnPref[] => {
    let dx = clientX - startX;
    if (nextColKey) {
      const maxExpand = startRightW - rightMin;
      const maxShrink = startLeftW - leftMin;
      dx = Math.max(-maxShrink, Math.min(maxExpand, dx));
      const newLeft = Math.round(startLeftW + dx);
      const newRight = Math.round(startRightW - dx);
      return baseCols.map((c) => {
        if (c.key === colKey) return { ...c, widthPx: newLeft };
        if (c.key === nextColKey) return { ...c, widthPx: newRight };
        return c;
      });
    } else {
      const newLeft = Math.max(leftMin, Math.round(startLeftW + dx));
      return baseCols.map((c) => (c.key === colKey ? { ...c, widthPx: newLeft } : c));
    }
  };

  const onMove = (ev: MouseEvent) => {
    latestCols = computeNext(ev.clientX);
    onUpdate(latestCols, false);
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('blur', onUp);
    document.body.classList.remove('jh-column-resize-cursor');
  };

  const onUp = () => {
    if (cleaned) return;
    cleanup();
    onUpdate(latestCols, true);
  };

  document.body.classList.add('jh-column-resize-cursor');
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('blur', onUp);
  return cleanup;
}

interface ColumnConfigModalProps {
  open: boolean;
  title: string;
  hint?: string;
  columns: TableColumnPref[];
  onChange: (next: TableColumnPref[]) => void;
  onReset: () => void;
  onClose: () => void;
}

export function ColumnConfigModal({
  open,
  title,
  hint = '勾选要显示的列，点击右侧上下箭头可调整列的先后顺序（自动保存在本机，立即生效）。',
  columns,
  onChange,
  onReset,
  onClose,
}: ColumnConfigModalProps) {
  if (!open) return null;

  const moveColumn = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    onChange(next);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
        <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
          <span className="font-semibold text-sm">{title}</span>
          <button type="button" onClick={onClose} className="hover:text-slate-300">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <p className="text-[11px] text-slate-500 leading-relaxed">{hint}</p>

          <div className="max-h-80 overflow-auto divide-y divide-slate-100 border border-slate-200 rounded-sm">
            {(() => {
              const visibleCount = columns.filter((c) => c.locked || c.visible).length;
              return columns.map((col, idx) => {
                const isLastVisible = !col.locked && col.visible && visibleCount <= 1;
                return (
              <div
                key={col.key}
                className="px-3 py-2 flex items-center justify-between hover:bg-slate-50"
              >
                <label
                  className={`flex items-center gap-2 select-none flex-1 ${col.locked || isLastVisible ? 'cursor-not-allowed' : 'cursor-pointer'}`}
                  title={isLastVisible ? '至少保留一列显示' : undefined}
                >
                  <input
                    type="checkbox"
                    disabled={Boolean(col.locked) || isLastVisible}
                    checked={col.locked ? true : col.visible}
                    onChange={(e) => {
                      if (!e.target.checked && isLastVisible) return;
                      const next = columns.map((c) =>
                        c.key === col.key ? { ...c, visible: e.target.checked } : c
                      );
                      onChange(next);
                    }}
                    className="accent-brand-500"
                  />
                  <span className={col.locked ? 'font-semibold text-slate-800' : 'text-slate-700'}>
                    {col.label}
                    {col.locked && (
                      <span className="ml-1 text-[10px] text-slate-400">(必显)</span>
                    )}
                  </span>
                </label>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveColumn(idx, -1)}
                    className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                    title="上移（靠前显示）"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === columns.length - 1}
                    onClick={() => moveColumn(idx, 1)}
                    className="p-1 rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-30"
                    title="下移（靠后显示）"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
                );
              });
            })()}
          </div>

          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={onReset}
              className="text-slate-500 hover:text-brand-600 flex items-center gap-1"
            >
              <RotateCcw className="w-3.5 h-3.5" /> 恢复默认顺序
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium hover:bg-brand-600"
            >
              完 成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
