'use client';

import { AlertTriangle, RefreshCw, RotateCcw, ShieldAlert, X } from 'lucide-react';

export function formatConflictTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19).replace('T', ' ');
  // v2.1.93：冲突时间统一按 Asia/Shanghai 展示（旧代码用浏览器本地时区）
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}:${pick('second')}`;
}

interface ConflictResolutionModalProps {
  open: boolean;
  latestUpdatedAt: string;
  message: string;
  saving?: boolean;
  onLoadLatest: () => void;
  onForceOverwrite: () => void;
  onCancel: () => void;
}

export function ConflictResolutionModal({
  open,
  latestUpdatedAt,
  message,
  saving,
  onLoadLatest,
  onForceOverwrite,
  onCancel,
}: ConflictResolutionModalProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden text-xs">
        <div className="px-4 py-3 bg-amber-600 text-white flex items-center justify-between">
          <span className="font-semibold text-sm flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" /> 单据并发修改冲突
          </span>
          <button type="button" disabled={saving} onClick={onCancel}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 leading-5">
            <div className="font-semibold mb-1">{message}</div>
            <div className="text-[11px] text-amber-800">
              对方最新保存时间：<span className="font-mono font-semibold">{formatConflictTime(latestUpdatedAt)}</span>
            </div>
          </div>

          <p className="text-slate-600 leading-5">
            系统已自动暂存你刚才修改的全部内容。你可以先<strong>加载对方最新单据核对</strong>；如果发现对方改错了，随时可以一键<strong>回退到你刚才的修改并强制覆盖保存</strong>。
          </p>

          <div className="space-y-2 pt-1">
            <button
              type="button"
              disabled={saving}
              onClick={onLoadLatest}
              className="w-full py-2.5 px-4 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className="w-4 h-4" /> 加载最新单据查看（可随时回退我的修改）
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={onForceOverwrite}
              className="w-full py-2 px-4 border border-red-300 text-red-600 hover:bg-red-50 rounded-sm font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <ShieldAlert className="w-4 h-4" /> {saving ? '正在强制覆盖...' : '不看对方版本，直接用我的修改强制覆盖'}
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={onCancel}
              className="w-full py-2 px-4 border border-slate-200 text-slate-600 hover:bg-slate-50 rounded-sm"
            >
              暂不保存，留在当前编辑
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface ConflictCompareBannerProps {
  phase: 'viewing_latest' | 'restored_mine' | null;
  latestUpdatedAt: string;
  saving?: boolean;
  onRestoreMine: () => void;
  onViewLatestAgain: () => void;
  onForceOverwrite: () => void;
  onDismiss: () => void;
}

export function ConflictCompareBanner({
  phase,
  latestUpdatedAt,
  saving,
  onRestoreMine,
  onViewLatestAgain,
  onForceOverwrite,
  onDismiss,
}: ConflictCompareBannerProps) {
  if (!phase) return null;

  return (
    <div
      className={`px-4 py-2.5 border-b text-xs flex flex-wrap items-center justify-between gap-2 ${
        phase === 'viewing_latest'
          ? 'bg-amber-50 border-amber-200 text-amber-900'
          : 'bg-red-50 border-red-200 text-red-900'
      }`}
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        {phase === 'viewing_latest' ? (
          <span>
            当前正在查看其他设备保存的最新单据（更新于{' '}
            <strong className="font-mono">{formatConflictTime(latestUpdatedAt)}</strong>
            ）。如发现对方修改有误，可一键回退到你刚才的修改。
          </span>
        ) : (
          <span>
            已回退到你刚才的修改内容。如需用当前内容覆盖对方版本，请点击右侧「强制覆盖保存」。
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {phase === 'viewing_latest' ? (
          <button
            type="button"
            disabled={saving}
            onClick={onRestoreMine}
            className="px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-sm font-medium flex items-center gap-1 disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" /> 回退到我刚才的修改
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={saving}
              onClick={onViewLatestAgain}
              className="px-2.5 py-1 border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 rounded-sm flex items-center gap-1"
            >
              <RefreshCw className="w-3 h-3" /> 再看对方最新版本
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={onForceOverwrite}
              className="px-3 py-1 bg-red-600 hover:bg-red-700 text-white rounded-sm font-medium flex items-center gap-1 disabled:opacity-50"
            >
              <ShieldAlert className="w-3.5 h-3.5" /> {saving ? '覆盖中...' : '强制覆盖保存'}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={onDismiss}
          title="关闭提示条"
          className="p-1 text-slate-400 hover:text-slate-600"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
