'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, HelpCircle, Info, X } from 'lucide-react';
import { AppDialogRequest, registerAppDialogHost } from '@/lib/app-dialog';

/** v1.51：应用内弹窗渲染器。多个弹窗按先后顺序排队，一次显示一个。 */
export function AppDialogHost() {
  const [queue, setQueue] = useState<AppDialogRequest[]>([]);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const settledRef = useRef<WeakSet<object>>(new WeakSet());
  const current = queue[0];

  useEffect(() => {
    registerAppDialogHost((request) => setQueue((prev) => [...prev, request]));
    return () => registerAppDialogHost(null);
  }, []);

  useEffect(() => {
    if (!current) return;
    setInput(current.defaultValue ?? '');
    const timer = window.setTimeout(() => {
      if (current.kind === 'prompt') {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        okRef.current?.focus();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [current]);

  if (!current) return null;

  const finish = (value: boolean | string | null) => {
    if (settledRef.current.has(current)) return;
    settledRef.current.add(current);
    current.resolve(value);
    setQueue((prev) => prev.filter((item) => item !== current));
  };
  const cancel = () => finish(current.kind === 'confirm' ? false : current.kind === 'prompt' ? null : true);
  const ok = () => finish(current.kind === 'prompt' ? input : true);

  const isError = current.kind === 'alert' && /失败|错误|异常|不能|不足|无法|请先|请输入|请选择|不存在|已被|重复|超过|拒绝/.test(current.message);
  const isSuccess = current.kind === 'alert' && !isError && /成功|已保存|已完成|完成！|已复制|已发送|已生成/.test(current.message);
  const title = current.title || (current.kind === 'confirm' ? '请确认' : current.kind === 'prompt' ? '请输入' : isError ? '提示' : '提示');
  const Icon = current.kind === 'confirm' ? (current.danger ? AlertTriangle : HelpCircle) : current.kind === 'prompt' ? Info : isError ? AlertTriangle : isSuccess ? CheckCircle2 : Info;
  const iconColor = current.danger || isError ? 'text-red-500' : isSuccess ? 'text-emerald-500' : 'text-brand-500';

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget && current.kind !== 'alert') cancel(); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); cancel(); return; }
        // v2.2.15：焦点在「取消」或右上角关闭按钮上按回车时，交由按钮自身 click 处理，避免误触发确认操作
        if (event.key === 'Enter' && current.kind !== 'prompt' && !event.shiftKey && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); ok(); }
      }}
    >
      <div role={current.kind === 'alert' ? 'alertdialog' : 'dialog'} aria-modal="true" aria-labelledby="app-dialog-title" className="w-full max-w-md rounded-lg bg-white shadow-2xl text-sm overflow-hidden">
        <div className="flex items-center justify-between px-5 pt-4">
          <div className="flex items-center gap-2">
            <Icon className={`w-5 h-5 ${iconColor}`} aria-hidden="true" />
            <h2 id="app-dialog-title" className="font-semibold text-slate-800">{title}</h2>
          </div>
          <button type="button" onClick={cancel} aria-label="关闭" className="text-slate-400 hover:text-slate-700">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 pt-3 pb-4 max-h-[60vh] overflow-y-auto">
          <p className="whitespace-pre-wrap break-words leading-6 text-slate-700">{current.message}</p>
          {current.kind === 'prompt' && (
            <input
              ref={inputRef}
              type={current.inputType || 'text'}
              value={input}
              placeholder={current.placeholder}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); ok(); } }}
              aria-label={current.message}
              className="mt-3 w-full h-9 px-3 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
            />
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 bg-slate-50 border-t border-slate-100">
          {current.kind !== 'alert' && (
            <button type="button" onClick={cancel} className="px-4 py-1.5 rounded-sm border border-slate-300 text-slate-600 bg-white hover:bg-slate-50">
              {current.cancelText || '取消'}
            </button>
          )}
          <button
            ref={okRef}
            type="button"
            onClick={ok}
            className={`px-5 py-1.5 rounded-sm text-white font-medium ${current.danger ? 'bg-red-500 hover:bg-red-600' : 'bg-brand-500 hover:bg-brand-600'}`}
          >
            {current.okText || (current.kind === 'alert' ? '知道了' : '确定')}
          </button>
        </div>
      </div>
    </div>
  );
}
