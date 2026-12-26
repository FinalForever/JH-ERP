'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Printer, RefreshCw, Save } from 'lucide-react';
import {
  PAPER_PRINTER_CATEGORIES,
  PAPER_PRINTER_CATEGORY_LABELS,
  PaperPrinterCategory,
  PaperPrinterMappings,
} from '@/lib/printer-routing';
import { type NativePrintBridge, nativeTestPrintLayout } from '@/lib/print-native-bridge';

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
  /** v2.1.20 Windows 客户端打印模式（旧版客户端没有这两个方法） */
  getPrintOptions?: () => Promise<{ ok: boolean; appVersion?: string; printOptions?: DesktopPrintOptions; nativeAvailable?: boolean }>;
  savePrintOptions?: (options: DesktopPrintOptions) => Promise<{ ok: boolean; printOptions?: DesktopPrintOptions; error?: string }>;
  /** v2.1.21 Windows 原生（GDI）打印（旧版客户端没有） */
  printNative?: NativePrintBridge['printNative'];
  /** v2.2.66 一键向 Windows 打印服务器注册常用针打纸型 */
  registerPaperForms?: (payload?: { deviceName?: string }) => Promise<{ ok: boolean; added?: number; existed?: number; needsAdmin?: boolean; error?: string }>;
}

export interface DesktopPrintOptions {
  colorMode: 'mono' | 'color';
  dpi: 0 | 180 | 360;
  /** v2.1.21：打印引擎（旧客户端没有此字段 = 浏览器） */
  engine?: 'native' | 'chromium';
}

export const DESKTOP_PRINT_ENGINE_OPTIONS: ReadonlyArray<{ value: NonNullable<DesktopPrintOptions['engine']>; label: string }> = [
  { value: 'native', label: 'Windows 原生（GDI，推荐针式）' },
  { value: 'chromium', label: '浏览器（Chromium）' },
];

export const DESKTOP_PRINT_COLOR_OPTIONS: ReadonlyArray<{ value: DesktopPrintOptions['colorMode']; label: string }> = [
  { value: 'mono', label: '黑白（推荐，针式打印机）' },
  { value: 'color', label: '彩色（v2.1.19 及之前的方式）' },
];
export const DESKTOP_PRINT_DPI_OPTIONS: ReadonlyArray<{ value: DesktopPrintOptions['dpi']; label: string }> = [
  { value: 0, label: '驱动默认' },
  { value: 360, label: '360 dpi（高质量 / 信函质量）' },
  { value: 180, label: '180 dpi' },
];

const EMPTY_MAPPINGS: Record<PaperPrinterCategory, string> = {
  A4: '',
  NEEDLE: '',
  RECEIPT: '',
  LABEL: '',
};

/** 比较 x.y.z 版本：a < b 返回 true */
export function desktopClientBefore(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0); }
  return false;
}

export function PaperPrinterSettings() {
  const [ready, setReady] = useState(false);
  const [supported, setSupported] = useState(false);
  const [bridge, setBridge] = useState<DesktopPrinterBridge | null>(null);
  const [printers, setPrinters] = useState<DesktopPrinter[]>([]);
  const [mappings, setMappings] = useState<Record<PaperPrinterCategory, string>>(EMPTY_MAPPINGS);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  /**
   * v2.2.04：`loaded` 只在 `refresh()` **成功取回打印机列表与分配**后才置 true。
   * 旧代码读取失败时 `mappings` 还是 `EMPTY_MAPPINGS`（四项全空）且保存按钮可用：
   * 保存一次就把本机已有的纸型分配全部洗成「不指定」，打印时会静默落到 Windows 默认打印机。
   */
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [printOptions, setPrintOptions] = useState<DesktopPrintOptions | null>(null);
  const [appVersion, setAppVersion] = useState('');
  const [optionMessage, setOptionMessage] = useState('');
  const [optionError, setOptionError] = useState('');
  const [nativeAvailable, setNativeAvailable] = useState(false);
  const [testingNative, setTestingNative] = useState(false);
  const [nativeTestMessage, setNativeTestMessage] = useState('');
  const [nativeTestError, setNativeTestError] = useState('');
  const [registeringForms, setRegisteringForms] = useState(false);
  const [formMessage, setFormMessage] = useState('');
  const [formError, setFormError] = useState('');
  /** v2.1.99：同步闩。`saving` / `testingNative` 是异步 state，同一 tick 内双击（或回车连发）能进去两次：
   *  打印机分配会写两遍、原生测试页会打两张。 */
  const saveBusyRef = useRef(false);
  const nativeTestBusyRef = useRef(false);
  const registerFormsBusyRef = useRef(false);
  /** v2.1.99：打印模式保存是连点选项就会发的写操作，序号丢弃过期响应：慢的旧保存先回会把
   *  后来选好的选项盖回去，失败提示也会盖在新状态上。 */
  const printOptionsSeqRef = useRef(0);

  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async (activeBridge: DesktopPrinterBridge) => {
    if (!activeBridge.getPrinters) return;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const result = await activeBridge.getPrinters();
      if (seq !== refreshSeqRef.current) return;
      setPrinters(Array.isArray(result.printers) ? result.printers : []);
      setMappings({ ...EMPTY_MAPPINGS, ...(result.printerMappings || {}) });
      setLoaded(true);
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      setError(err instanceof Error ? err.message : '读取本机打印机失败');
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const candidate = (window as unknown as { erpDesktop?: DesktopPrinterBridge }).erpDesktop || null;
    const isSupported = Boolean(candidate?.isDesktop && candidate.getPrinters && candidate.savePrinterMappings);
    setBridge(candidate);
    setSupported(isSupported);
    setReady(true);
    if (isSupported && candidate) void refresh(candidate);
    if (candidate?.isDesktop && candidate.getPrintOptions) {
      void candidate.getPrintOptions().then((result) => {
        if (cancelled || printOptionsSeqRef.current !== 0) return;
        if (result?.printOptions) setPrintOptions(result.printOptions);
        setAppVersion(result?.appVersion || '');
        setNativeAvailable(Boolean(result?.nativeAvailable && candidate.printNative));
      }).catch(() => undefined);
    }
    return () => {
      cancelled = true;
      refreshSeqRef.current += 1;
      printOptionsSeqRef.current += 1;
    };
  }, [refresh]);

  async function savePrintOptions(next: DesktopPrintOptions) {
    if (!bridge?.savePrintOptions) return;
    // v2.1.99：先占序号、记住保存前的选项；失败且仍是最新序号时回滚
    const seq = ++printOptionsSeqRef.current;
    const previous = printOptions;
    setPrintOptions(next);
    setOptionMessage('');
    setOptionError('');
    try {
      const result = await bridge.savePrintOptions(next);
      if (seq !== printOptionsSeqRef.current) return;
      if (!result.ok) throw new Error(result.error || '保存打印模式失败');
      if (result.printOptions) setPrintOptions(result.printOptions);
      setOptionMessage('打印模式已保存在本机，下次打印生效。');
    } catch (err) {
      if (seq !== printOptionsSeqRef.current) return;
      setPrintOptions(previous);
      setOptionError(err instanceof Error ? err.message : '保存打印模式失败');
    }
  }

  /** 「测试打印（原生）」：内置二等分销售单示例，发到针式纸型分配的打印机（未分配则 Windows 默认打印机） */
  async function testNativePrint() {
    if (!bridge?.printNative) return;
    if (nativeTestBusyRef.current) return;
    nativeTestBusyRef.current = true;
    setTestingNative(true);
    setNativeTestMessage('');
    setNativeTestError('');
    const deviceName = mappings.NEEDLE || mappings.A4 || '';
    try {
      const result = await bridge.printNative({ layout: nativeTestPrintLayout(), deviceName, copies: 1, docName: '嘉恒进销存 原生打印测试页' });
      if (!result.ok) throw new Error(result.error || '原生打印失败');
      const faces = result.faces ? Object.entries(result.faces).map(([want, got]) => (want === got ? got : `${want}→${got}`)).join('、') : '';
      setNativeTestMessage(`已用 Windows 原生（GDI）打印测试页到「${result.printer || deviceName || '默认打印机'}」：${result.dpiX || '?'}×${result.dpiY || '?'} dpi${faces ? `，字体 ${faces}` : ''}。`);
    } catch (err) {
      setNativeTestError(`原生测试打印失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      nativeTestBusyRef.current = false;
      setTestingNative(false);
    }
  }

  function updateMapping(category: PaperPrinterCategory, printerName: string) {
    setMappings((current) => ({ ...current, [category]: printerName }));
    setMessage('');
  }

  async function save() {
    if (!bridge?.savePrinterMappings) return;
    // v2.2.04：没成功读到本机分配前不能保存（否则把已有分配洗成空表）
    if (!loaded) {
      setMessage('');
      setError('尚未成功读取本机打印机分配，请先「刷新列表」再保存。');
      return;
    }
    if (saveBusyRef.current) return;
    saveBusyRef.current = true;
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
      saveBusyRef.current = false;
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
              disabled={saving || loading || !loaded}
              onClick={() => void save()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm text-xs font-medium disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" /> {saving ? '保存中...' : '保存打印机分配'}
            </button>
            {message && <span role="status" className="text-xs text-emerald-700">{message}</span>}
            {error && <span role="alert" className="text-xs text-red-600">{error}</span>}
          </div>
          <div className="pt-3 mt-1 border-t border-slate-100 space-y-2" data-desktop-print-mode>
            <div className="text-xs font-semibold text-slate-700">打印模式（针式打印清晰度）</div>
            {printOptions ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 max-w-4xl text-xs">
                {nativeAvailable && (
                  <>
                    <label className="grid grid-cols-1 sm:grid-cols-[120px_minmax(0,1fr)] items-center gap-2" data-desktop-print-engine>
                      <span className="text-slate-600">打印引擎</span>
                      <select value={printOptions.engine || 'native'} onChange={(e) => void savePrintOptions({ ...printOptions, engine: e.target.value as DesktopPrintOptions['engine'] })}
                        className="h-8 w-full min-w-0 px-2 border border-slate-300 rounded-sm bg-white">
                        {DESKTOP_PRINT_ENGINE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" disabled={testingNative} onClick={() => void testNativePrint()}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-300 rounded-sm text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50" data-native-test-print>
                        <Printer className="w-3.5 h-3.5" /> {testingNative ? '正在打印…' : '测试打印（原生）'}
                      </button>
                      {bridge?.registerPaperForms && (
                        <button type="button" disabled={registeringForms} onClick={async () => {
                          if (!bridge?.registerPaperForms || registerFormsBusyRef.current) return;
                          registerFormsBusyRef.current = true;
                          setRegisteringForms(true);
                          setFormMessage('');
                          setFormError('');
                          try {
                            const res = await bridge.registerPaperForms({ deviceName: mappings.NEEDLE || '' });
                            if (res?.ok) {
                              const hasCounts = typeof res.added === 'number' || typeof res.existed === 'number';
                              setFormMessage(
                                hasCounts
                                  ? `已完成：新增 ${res.added || 0} 个、已存在 ${res.existed || 0} 个常用针打纸型（241×139.7 / 93.1 / 279.4mm）`
                                  : '已完成常用针打纸型注册（241×139.7 / 93.1 / 279.4mm）',
                              );
                            } else {
                              setFormError(res?.error || '注册系统纸型失败');
                            }
                          } catch (err) {
                            setFormError(err instanceof Error ? err.message : '注册系统纸型失败');
                          } finally {
                            setRegisteringForms(false);
                            registerFormsBusyRef.current = false;
                          }
                        }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-300 rounded-sm text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50" data-register-paper-forms>
                          {registeringForms ? '正在注册…' : '一键注册常用针打纸型'}
                        </button>
                      )}
                      {nativeTestMessage && <span role="status" className="text-[11px] text-emerald-700">{nativeTestMessage}</span>}
                      {nativeTestError && <span role="alert" className="text-[11px] text-red-600">{nativeTestError}</span>}
                      {formMessage && <span role="status" className="text-[11px] text-emerald-700">{formMessage}</span>}
                      {formError && <span role="alert" className="text-[11px] text-red-600">{formError}</span>}
                    </div>
                    <p className="md:col-span-2 text-[11px] text-slate-500">
                      Windows 原生：像其它 Windows 软件一样用 GDI 把文字（默认宋体）直接交给打印驱动，由驱动按打印机精度带 hinting 光栅化，宋体细横笔不再缺点；表格、行高、分页、本页小计 / 合计、页码与网页打印同一套排版。原生打印失败时自动改用浏览器（Chromium）打印并提示。
                    </p>
                  </>
                )}
                <label className="grid grid-cols-1 sm:grid-cols-[120px_minmax(0,1fr)] items-center gap-2">
                  <span className="text-slate-600">颜色模式</span>
                  <select value={printOptions.colorMode} onChange={(e) => void savePrintOptions({ ...printOptions, colorMode: e.target.value as DesktopPrintOptions['colorMode'] })}
                    className="h-8 w-full min-w-0 px-2 border border-slate-300 rounded-sm bg-white">
                    {DESKTOP_PRINT_COLOR_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
                <label className="grid grid-cols-1 sm:grid-cols-[120px_minmax(0,1fr)] items-center gap-2">
                  <span className="text-slate-600">打印精度</span>
                  <select value={printOptions.dpi} onChange={(e) => void savePrintOptions({ ...printOptions, dpi: Number(e.target.value) as DesktopPrintOptions['dpi'] })}
                    className="h-8 w-full min-w-0 px-2 border border-slate-300 rounded-sm bg-white">
                    {DESKTOP_PRINT_DPI_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
                <p className="md:col-span-2 text-[11px] text-slate-500">
                  客户端始终以矢量文字直发驱动（不打印背景、缩放 100%、页边距 0），只有含透明度的区域才会转成图片。若仍掉点：先试「打印精度 360 dpi」，并在 Windows 打印机首选项中把打印质量设为「高质量 / 信函质量（LQ）」而不是「草稿」。
                  {appVersion ? ` 当前 Windows 客户端版本：${appVersion}。` : ''}
                </p>
                {appVersion && desktopClientBefore(appVersion, '2.1.21') && (
                  <p className="md:col-span-2 p-2 bg-amber-50 border border-amber-200 rounded-sm text-[11px] text-amber-800" data-desktop-font-upgrade>
                    v2.1.21 起 Windows 客户端随安装包内置「JHPrint Sans SC」清晰打印字体（针式打印默认使用）。当前客户端 {appVersion} 没有内置字体，会回退到系统微软雅黑；请下载 / 重新打包 v2.1.21 客户端。
                  </p>
                )}
                {optionMessage && <span role="status" className="text-xs text-emerald-700">{optionMessage}</span>}
                {optionError && <span role="alert" className="text-xs text-red-600">{optionError}</span>}
              </div>
            ) : (
              <div className="p-2 bg-amber-50 border border-amber-200 rounded-sm text-[11px] text-amber-800">
                当前 Windows 客户端版本较旧，没有打印模式设置。请安装 v2.1.20 或更新的 Windows 客户端（重新运行 desktop\打包Windows安装包.bat 生成安装包）。
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
