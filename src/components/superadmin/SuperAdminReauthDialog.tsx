'use client';

import { useRef, useState, type ReactNode } from 'react';
import { ShieldAlert, X } from 'lucide-react';

/**
 * v1.52：超级管理员危险操作的二次验证弹窗（删除账套、恢复/删除账套备份）。
 * onSubmit 返回错误文案时留在弹窗内显示；返回 null 表示成功并关闭。
 */
export function SuperAdminReauthDialog({
  title,
  description,
  totpEnabled,
  confirmLabel,
  danger = true,
  canSubmit = true,
  children,
  onSubmit,
  onClose,
}: {
  title: string;
  description: ReactNode;
  totpEnabled: boolean;
  confirmLabel: string;
  danger?: boolean;
  canSubmit?: boolean;
  children?: ReactNode;
  onSubmit: (password: string, totpCode: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // v2.1.96：`busy` 是 state，setState 要等下一次渲染才生效——回车连发或双击「确认」能在同一 tick 里进两次，
  // 同一组密码会向服务端发两遍，重设密码/删账套这类操作就重了。入口先判同步 ref。
  const busyRef = useRef(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busyRef.current) return;
    if (!canSubmit) return;
    if (!password) {
      setError('请输入超级管理员登录密码');
      return;
    }
    if (totpEnabled && !/^\d{6}$/.test(totpCode.trim())) {
      setError('请输入 6 位 2FA 动态口令');
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const err = await onSubmit(password, totpCode.trim());
      if (err) {
        setError(err);
        setTotpCode('');
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '验证失败，请检查服务器连接');
      setTotpCode('');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-md bg-white rounded-xl shadow-xl border border-slate-200 text-xs">
        <div className="px-5 py-3 border-b flex items-center justify-between">
          <div className={`font-bold text-sm flex items-center gap-1.5 ${danger ? 'text-red-600' : 'text-slate-800'}`}>
            <ShieldAlert className="w-4 h-4" /> {title}
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600" aria-label="关闭">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 space-y-3">
          <div className="text-slate-600 leading-relaxed whitespace-pre-line">{description}</div>
          {children}
          <label className="block space-y-1">
            <span className="text-slate-600">超级管理员登录密码</span>
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
              autoFocus
            />
          </label>
          {totpEnabled && (
            <label className="block space-y-1">
              <span className="text-slate-600">2FA 动态口令（6 位）</span>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm font-mono tracking-widest"
              />
            </label>
          )}
          {error && <div className="p-2 rounded-sm bg-red-50 border border-red-200 text-red-600">{error}</div>}
        </div>
        <div className="px-5 py-3 border-t flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-1.5 border border-slate-300 rounded-sm text-slate-600 hover:bg-slate-50">
            取消
          </button>
          <button
            type="submit"
            disabled={busy || !canSubmit}
            className={`px-4 py-1.5 rounded-sm text-white font-medium disabled:opacity-50 ${danger ? 'bg-red-600 hover:bg-red-700' : 'bg-brand-500 hover:bg-brand-600'}`}
          >
            {busy ? '处理中...' : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
