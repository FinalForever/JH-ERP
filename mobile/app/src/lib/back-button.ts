/**
 * Android 硬件返回键：erp-mobile-bridge.js 在返回键按下时派发可取消的 `jh-mobile-back` 事件。
 * 打开的弹层（抽屉、全屏预览）通过 useBackClose 注册；只有最上层的弹层响应并 preventDefault，
 * 桥就不再执行页面后退 / 退出 App。iOS 没有返回键，不会派发该事件。
 */
import { useEffect, useRef } from 'react';

const stack: Array<{ close: () => void }> = [];
let installed = false;

function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('jh-mobile-back', (event) => {
    // v2.2.10：桥/锁屏先处理过（或已被更上层拦截）时不再往下关弹层——
    // 锁屏遮罩拦截时应调用 stopImmediatePropagation，本处理器根本不会跑到；
    // 这里再认一次 defaultPrevented，避免将来别的监听器先拦下来后仍被关掉一个弹层。
    if (event.defaultPrevented) return;
    const top = stack[stack.length - 1];
    if (!top) return;
    event.preventDefault();
    top.close();
  });
}

/** 返回键时关闭最上层弹层；返回 true 表示已处理（供测试）。 */
export function dispatchBackForTest(): boolean {
  const event = new CustomEvent('jh-mobile-back', { cancelable: true });
  return !window.dispatchEvent(event);
}

/** v2.2.62：当前是否有通过 useBackClose 注册的弹层（Sheet / ZoomViewer 等）打开。 */
export function hasOpenOverlay(): boolean {
  return stack.length > 0;
}

/** v2.2.62：关闭最上层弹层；返回 true 表示确实有关闭了一个弹层。 */
export function closeTopOverlay(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  top.close();
  return true;
}

export function useBackClose(onClose: () => void, active = true): void {
  const ref = useRef(onClose);
  useEffect(() => { ref.current = onClose; }, [onClose]);
  useEffect(() => {
    if (!active) return undefined;
    install();
    const entry = { close: () => ref.current() };
    stack.push(entry);
    return () => {
      const index = stack.lastIndexOf(entry);
      if (index >= 0) stack.splice(index, 1);
    };
  }, [active]);
}
