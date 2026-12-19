'use client';

import { useEffect, useRef, useState } from 'react';
import { ScanBarcode } from 'lucide-react';
import { appAlert } from '@/lib/app-dialog';
import { getMobileBridge, scanWithMobileCamera } from '@/lib/mobile-bridge';

/**
 * v2.1.11：移动客户端摄像头「扫码」按钮。
 * 只在注入了 window.erpMobile 的 iOS / Android App 中显示；普通浏览器、PWA、Windows 客户端不渲染，
 * 不影响原有扫码枪（键盘输入 + 回车）流程。扫到的文本交给 onScan，由调用方按与扫码枪回车相同的流程处理。
 */
export function MobileScanButton({
  onScan,
  label = '扫码',
  prompt,
  className,
  disabled,
  compact,
}: {
  onScan: (code: string) => void | Promise<void>;
  label?: string;
  prompt?: string;
  className?: string;
  disabled?: boolean;
  /** 只显示图标（表格单元格内使用），label 仍作为无障碍名称 */
  compact?: boolean;
}) {
  // 首屏与服务端渲染保持一致（都不显示），挂载后再检测原生桥，避免 hydration 不一致。
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  useEffect(() => {
    mountedRef.current = true;
    setAvailable(getMobileBridge() !== null);
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!available) return null;

  async function handleClick() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const outcome = await scanWithMobileCamera(getMobileBridge(), prompt);
      if (!mountedRef.current) return;
      if (outcome.status === 'ok') {
        await onScanRef.current(outcome.text);
      } else if (outcome.status === 'error') {
        await appAlert(`扫码失败：${outcome.message}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        await appAlert(err instanceof Error && err.message ? `扫码处理失败：${err.message}` : '扫码处理失败');
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled || busy}
      aria-label={label}
      title="用摄像头扫描条码 / 二维码"
      data-mobile-scan-button="true"
      className={className || 'inline-flex items-center justify-center gap-1 h-8 px-2.5 shrink-0 rounded-sm border border-brand-500 text-brand-600 bg-white text-xs font-medium disabled:opacity-50'}
    >
      <ScanBarcode className="w-4 h-4" />
      {compact ? null : <span>{busy ? '扫码中…' : label}</span>}
    </button>
  );
}
