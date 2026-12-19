'use client';

import { useEffect } from 'react';

/** 防止数字框沿用旧值拼接，以及滚轮误改库存、金额和价格。 */
export function NumericInputSafety() {
  useEffect(() => {
    const originalInputModes = new WeakMap<HTMLInputElement, string | null>();
    const originalValues = new WeakMap<HTMLInputElement, string>();
    const lastTypedRaw = new WeakMap<HTMLInputElement, string>();
    const lastSelection = new WeakMap<HTMLInputElement, [number, number]>();
    const sawInvalidInput = new WeakSet<HTMLInputElement>();
    const skipTextSwitchTargets = new WeakSet<HTMLInputElement>();
    const NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    let activeTarget: HTMLInputElement | null = null;
    const typeObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          const target = activeTarget;
          if (!target || document.activeElement !== target || !originalInputModes.has(target)) return;
          // v2.2.50：受控 <input type="number"> 每次 onChange 重渲染时 React 会把 DOM type 同步回 number，
          // 导致浏览器立即清空非数字草稿（如 'a' 或 '12..'）并让后续失焦还原分支失效；聚焦期间立即维持 text 与草稿值。
          if (target.type !== 'text') {
            target.type = 'text';
            target.inputMode = 'decimal';
            const savedRaw = lastTypedRaw.get(target);
            if (savedRaw !== undefined && target.value !== savedRaw) {
              target.value = savedRaw;
            }
            const sel = lastSelection.get(target);
            if (sel) {
              try {
                target.setSelectionRange(sel[0], sel[1]);
              } catch {
                // ignore selection errors on unsupported environments
              }
            } else if (!lastTypedRaw.has(target)) {
              target.select();
            }
          }
        })
      : null;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== 'number' || target.disabled || target.readOnly) return;
      // v2.2.39：点击右侧 ▲▼ 步进按钮热区（右侧 28px）时不切换为 text，防止聚焦瞬间销毁 ▲▼ 导致难按/失效
      const rect = target.getBoundingClientRect();
      if (rect.width > 36 && event.clientX >= rect.right - 28) {
        skipTextSwitchTargets.add(target);
      } else {
        skipTextSwitchTargets.delete(target);
      }
    };
    const onWheel = (event: WheelEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement && target.type === 'number' && document.activeElement === target) {
        event.preventDefault();
      }
    };
    const onInput = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !originalInputModes.has(target)) return;
      const val = target.value;
      lastTypedRaw.set(target, val);
      if (target.selectionStart !== null && target.selectionEnd !== null) {
        lastSelection.set(target, [target.selectionStart, target.selectionEnd]);
      }
      const trimmed = val.trim();
      if (trimmed !== '' && !NUMERIC_PATTERN.test(trimmed)) {
        sawInvalidInput.add(target);
      } else {
        sawInvalidInput.delete(target);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== 'number' || target.disabled || target.readOnly) return;
      if (skipTextSwitchTargets.has(target)) {
        skipTextSwitchTargets.delete(target);
        return;
      }
      // Chromium 的 number input.select() 无效（selectionStart 为 null）；临时转为 text 才能真正全选。
      originalInputModes.set(target, target.getAttribute('inputmode'));
      originalValues.set(target, target.value);
      lastTypedRaw.delete(target);
      lastSelection.delete(target);
      sawInvalidInput.delete(target);
      target.type = 'text';
      target.inputMode = 'decimal';
      target.select();
      // v2.2.51：记录聚焦全选后的选区，防止 onFocus 触发 React 重渲染（如单价框价格提示）覆盖 type 后丢掉全选状态
      if (target.selectionStart !== null && target.selectionEnd !== null) {
        lastSelection.set(target, [target.selectionStart, target.selectionEnd]);
      }
      activeTarget = target;
      typeObserver?.disconnect();
      typeObserver?.observe(target, { attributes: true, attributeFilter: ['type'] });
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !originalInputModes.has(target)) return;
      if (activeTarget === target) {
        activeTarget = null;
        typeObserver?.disconnect();
      }
      // v2.2.50：临时文本框期间用户可能输入非法值（字母、多个小数点等）；结合 lastTypedRaw 兜底防止 React 重渲染
      // 把 type 同步回 number 后瞬间清空 DOM value。失焦时发现非法数字就用原生 value setter 恢复聚焦前的值并通知 React。
      const raw = target.value.trim() || (sawInvalidInput.has(target) ? (lastTypedRaw.get(target)?.trim() ?? '') : '');
      const originalInputMode = originalInputModes.get(target);
      const restored = originalValues.get(target) ?? '';
      originalInputModes.delete(target);
      originalValues.delete(target);
      lastTypedRaw.delete(target);
      lastSelection.delete(target);
      sawInvalidInput.delete(target);
      target.type = 'number';
      if (originalInputMode === null || originalInputMode === undefined) target.removeAttribute('inputmode');
      else target.setAttribute('inputmode', originalInputMode);
      if (raw !== '' && !NUMERIC_PATTERN.test(raw)) {
        if (nativeValueSetter) nativeValueSetter.call(target, restored);
        else target.value = restored;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('wheel', onWheel, { capture: true, passive: false });
    document.addEventListener('input', onInput, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    return () => {
      activeTarget = null;
      typeObserver?.disconnect();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('wheel', onWheel, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
    };
  }, []);
  return null;
}
