'use client';

import { useCallback, useEffect, useState } from 'react';
import { Printer, RefreshCw, Save } from 'lucide-react';
import {
  PAPER_PRINTER_CATEGORIES,
  PAPER_PRINTER_CATEGORY_LABELS,
  PaperPrinterCategory,
  PaperPrinterMappings,
} from '@/lib/printer-routing';

interface DesktopPrinter {
  name: string;
  displayName: string;
  isDefault: boolean;
}

interface DesktopPrinterBridge {
  isDesktop?: boolean;
  getPrinters?: () => Promise<{
    printers: DesktopPrinter[];
    lastPrinter: string;
    printerMappings?: PaperPrinterMappings;
  }>;
  savePrinterMappings?: (mappings: Record<PaperPrinterCategory, string>) => Promise<{
    ok: boolean;
    printerMappings?: PaperPrinterMappings;
    error?: string;
  }>;
}

const EMPTY_MAPPINGS: Record<PaperPrinterCategory, string> = {
  A4: '',
  NEEDLE: '',
  RECEIPT: '',
  LABEL: '',
};

export function PaperPrinterSettings() {
  const [ready, setReady] = useState(false);
  const [supported, setSupported] = useState(false);
  const [bridge, setBridge] = useState<DesktopPrinterBridge | null>(null);
  const [printers, setPrinters] = useState<DesktopPrinter[]>([]);
  const [mappings, setMappings] = useState<Record<PaperPrinterCategory, string>>(EMPTY_MAPPINGS);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async (activeBridge: DesktopPrinterBridge) => {
    if (!activeBridge.getPrinters) return;
    setLoading(true);
    setError('');
    try {
      const result = await activeBridge.getPrinters();
      setPrinters(Array.isArray(result.printers) ? result.printers : []);
      setMappings({ ...EMPTY_MAPPINGS, ...(result.printerMappings || {}) });
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取本机打印机失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const candidate = (window as unknown as { erpDesktop?: DesktopPrinterBridge }).erpDesktop || null;
    const isSupported = Boolean(candidate?.isDesktop && candidate.getPrinters && candidate.savePrinterMappings);
    setBridge(candidate);
    setSupported(isSupported);
    setReady(true);
    if (isSupported && candidate) void refresh(candidate);
  }, [refresh]);

  function updateMapping(category: PaperPrinterCategory, printerName: string) {
    setMappings((current) => ({ ...current, [category]: printerName }));
    setMessage('');
  }

  async function save() {
    if (!bridge?.savePrinterMappings) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const result = await bridge.savePrinterMappings(mappings);
      if (!result.ok) throw new Error(result.error || '保存打印机分配失败');
      setMappings({ ...EMPTY_MAPPINGS, ...(result.printerMappings || mappings) });
      setMessage('打印机分配已保存在本机。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存打印机分配失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border border-slate-200 rounded-sm bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5">
            <Printer className="w-4 h-4 text-brand-500" /> 按纸张类型分配打印机
          </h3>
          <p className="text-[11px] text-slate-500 mt-1">
            为不同纸型指定本机打印机；打开单据打印时会按所选模板自动匹配，也可在打印窗口临时改选。设置只保存在当前 Windows 客户端。
          </p>
        </div>
        {supported && (
          <button
            type="button"
            disabled={loading || saving}
            onClick={() => bridge && void refresh(bridge)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-300 rounded-sm text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新列表
          </button>
        )}
      </div>

      {!ready ? (
        <div className="text-xs text-slate-400">正在检查本机打印机功能...</div>
      ) : !supported ? (
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-sm text-xs text-slate-600">
          当前不是 Windows 客户端，无法读取本机打印机列表。浏览器打印仍可在系统打印对话框中选择打印机。
        </div>
      ) : (
        <>
          {printers.length === 0 ? (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-sm text-xs text-amber-800">
              尚未检测到本机打印机。请先在 Windows 安装打印机或驱动，然后刷新列表。
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 max-w-4xl">
              {PAPER_PRINTER_CATEGORIES.map((category) => {
                const selected = mappings[category];
                const selectedStillAvailable = !selected || printers.some((printer) => printer.name === selected);
                return (
                  <label key={category} className="grid grid-cols-1 sm:grid-cols-[210px_minmax(0,1fr)] items-center gap-2 text-xs">
                    <span className="text-slate-700 font-medium">{PAPER_PRINTER_CATEGORY_LABELS[category]}</span>
                    <select
                      value={selected}
                      disabled={loading || saving}
                      onChange={(event) => updateMapping(category, event.target.value)}
                      className="h-8 w-full min-w-0 px-2 border border-slate-300 rounded-sm bg-white disabled:bg-slate-50"
                    >
                      <option value="">不指定（使用默认/打印时选择）</option>
                      {!selectedStillAvailable && <option value={selected}>不可用：{selected}（请重新选择）</option>}
                      {printers.map((printer) => (
                        <option key={printer.name} value={printer.name}>
                          {printer.displayName}{printer.isDefault ? '（默认）' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void save()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm text-xs font-medium disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" /> {saving ? '保存中...' : '保存打印机分配'}
            </button>
            {message && <span role="status" className="text-xs text-emerald-700">{message}</span>}
            {error && <span role="alert" className="text-xs text-red-600">{error}</span>}
          </div>
        </>
      )}
    </section>
  );
}
