'use client';

import { useEffect } from 'react';

/** 防止数字框沿用旧值拼接，以及滚轮误改库存、金额和价格。 */
export function NumericInputSafety() {
  useEffect(() => {
    const originalInputModes = new WeakMap<HTMLInputElement, string | null>();
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== 'number' || target.disabled || target.readOnly) return;
      // Chromium 的 number input.select() 无效（selectionStart 为 null）；临时转为 text 才能真正全选。
      originalInputModes.set(target, target.getAttribute('inputmode'));
      target.type = 'text';
      target.inputMode = 'decimal';
      target.select();
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !originalInputModes.has(target)) return;
      const originalInputMode = originalInputModes.get(target);
      target.type = 'number';
      if (originalInputMode === null || originalInputMode === undefined) target.removeAttribute('inputmode');
      else target.setAttribute('inputmode', originalInputMode);
      originalInputModes.delete(target);
    };
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
    };
  }, []);
  return null;
}
