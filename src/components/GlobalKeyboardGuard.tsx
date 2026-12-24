'use client';

import { useEffect } from 'react';
import { shouldPreventGlobalSelectAll } from '@/lib/select-all-guard';

/**
 * 防止在非输入框区域按下 Ctrl+A / Cmd+A 时全选整个软件界面的文字；
 * 在文本输入框、多行文本框、可编辑区域内仍保留正常全选。
 */
export function GlobalKeyboardGuard() {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldPreventGlobalSelectAll(event, document.activeElement)) {
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, []);

  return null;
}
