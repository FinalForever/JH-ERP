'use client';

import { useEffect } from 'react';

/** 防止数字框沿用旧值拼接，以及滚轮误改库存、金额和价格。 */
export function NumericInputSafety() {
  useEffect(() => {
    const originalInputModes = new WeakMap<HTMLInputElement, string | null>();
    const originalValues = new WeakMap<HTMLInputElement, string>();
    const NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== 'number' || target.disabled || target.readOnly) return;
      // Chromium 的 number input.select() 无效（selectionStart 为 null）；临时转为 text 才能真正全选。
      originalInputModes.set(target, target.getAttribute('inputmode'));
      originalValues.set(target, target.value);
      target.type = 'text';
      target.inputMode = 'decimal';
      target.select();
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !originalInputModes.has(target)) return;
      // v2.2.38：临时文本框期间用户可能输入非法值（字母、多个小数点等），原样转回 number 会被浏览器清空、
      // 随后被表单当成 0 静默提交。失焦时发现不是合法数字就恢复聚焦前的值，并通知 React 同步状态。
      const raw = target.value.trim();
      if (raw !== '' && !NUMERIC_PATTERN.test(raw)) {
        target.value = originalValues.get(target) ?? '';
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const originalInputMode = originalInputModes.get(target);
      target.type = 'number';
      if (originalInputMode === null || originalInputMode === undefined) target.removeAttribute('inputmode');
      else target.setAttribute('inputmode', originalInputMode);
      originalInputModes.delete(target);
      originalValues.delete(target);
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
