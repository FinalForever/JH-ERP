/**
 * v2.2.62 移动端体验：左侧边缘右滑返回手势（iOS / Android 通用）。
 * - 仅从屏幕左侧边缘（clientX <= 28px）起手、向右水平滑动足够距离且明显大于垂直位移时触发；
 * - 仅非一级 Tab 页（非 /、/analytics、/mine、/login）生效；
 * - 有 Sheet / ZoomViewer 等弹层打开、正在输入、或触摸点位于横向滚动容器内时不触发；
 * - 判定函数为纯函数，可在 Node 单测中直接覆盖。
 */
import { useEffect, useRef, useState } from 'react';
import { isTabRoute, parseHash } from './router.ts';
import { hasOpenOverlay, closeTopOverlay } from './back-button.ts';

export const SWIPE_BACK_EDGE_PX = 28;
export const SWIPE_BACK_TRIGGER_PX = 72;
export const SWIPE_BACK_VERTICAL_SLACK_PX = 56;
export const SWIPE_BACK_DIRECTION_RATIO = 1.8;
export const SWIPE_BACK_MAX_DURATION_MS = 1200;

export interface SwipePoint {
  clientX: number;
  clientY: number;
  /** 可选时间戳（毫秒），用于判断长按后拖动不算返回手势 */
  at?: number;
}

export type SwipeDecision = 'ignore' | 'pending' | 'trigger' | 'cancel';

/** 只有非一级 Tab / 非登录页允许边缘右滑返回。 */
export function isSwipeBackAllowedPath(path: string): boolean {
  const normalized = parseHash(path).path;
  if (normalized === '/login') return false;
  return !isTabRoute(normalized);
}

export interface EditableLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

/** 正在输入（输入框 / 文本域 / 下拉框 / contentEditable）或触摸点位于弹层遮罩内时跳过。 */
export function isEditableTarget(target: unknown): boolean {
  const el = target as EditableLike | null;
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

export function isOverlayTarget(target: unknown): boolean {
  const el = target as EditableLike | null;
  if (!el || typeof el.closest !== 'function') return false;
  try {
    return Boolean(el.closest('.sheet-mask, .zoom-viewer, .biometric-lock, [role="dialog"]'));
  } catch {
    return false;
  }
}

export interface ScrollableLike {
  scrollWidth?: number;
  clientWidth?: number;
  overflowX?: string;
  style?: { overflowX?: string };
  parentElement?: ScrollableLike | null;
}

/**
 * 触摸点是否在横向滚动容器（表格、chips 滚动条等）内，避免与横向滚动冲突。
 * 优先读取真实 DOM 的 getComputedStyle（由调用方传入 getOverflowX），也兼容测试传入的 overflowX 字段。
 */
export function isHorizontalScrollableTarget(
  target: unknown,
  maxDepth = 6,
  getOverflowX?: (el: unknown) => string | undefined,
): boolean {
  let node = target as ScrollableLike | null;
  for (let depth = 0; node && depth < maxDepth; depth += 1) {
    const sw = Number(node.scrollWidth || 0);
    const cw = Number(node.clientWidth || 0);
    const computed = getOverflowX ? getOverflowX(node) : undefined;
    const ox = String(node.overflowX ?? node.style?.overflowX ?? computed ?? '').toLowerCase();
    if (sw > cw + 4 && (ox === 'auto' || ox === 'scroll')) return true;
    node = node.parentElement ?? null;
  }
  return false;
}

function computedOverflowX(el: unknown): string | undefined {
  try {
    return typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(el as Element).overflowX
      : undefined;
  } catch {
    return undefined;
  }
}

/** 纯手势判定：忽略（非左边缘）/ 取消（反向或纵向滑动）/ 待定 / 触发返回。 */
export function decideEdgeSwipe(start: SwipePoint, current: SwipePoint): SwipeDecision {
  if (!Number.isFinite(start.clientX) || start.clientX < 0 || start.clientX > SWIPE_BACK_EDGE_PX) return 'ignore';
  if (!Number.isFinite(current.clientX) || !Number.isFinite(current.clientY)) return 'ignore';
  const dx = current.clientX - start.clientX;
  const dy = Math.abs(current.clientY - start.clientY);
  if (dx === 0) return 'pending';
  if (dx < 0) return 'cancel';
  if (dy > SWIPE_BACK_VERTICAL_SLACK_PX && dy >= dx) return 'cancel';
  if (start.at !== undefined && current.at !== undefined && current.at - start.at > SWIPE_BACK_MAX_DURATION_MS) return 'cancel';
  if (dx >= SWIPE_BACK_TRIGGER_PX && dx >= dy * SWIPE_BACK_DIRECTION_RATIO) return 'trigger';
  return 'pending';
}

/** 拖动进度 0–1，用于轻量边缘指示器跟随。 */
export function swipeProgress(start: SwipePoint, current: SwipePoint): number {
  const dx = Math.max(0, current.clientX - start.clientX);
  return Math.min(1, dx / SWIPE_BACK_TRIGGER_PX);
}

interface GestureState {
  id: number;
  startX: number;
  startY: number;
  startAt: number;
  triggered: boolean;
}

function findTouch(list: TouchList | undefined, id: number): Touch | null {
  if (!list) return null;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].identifier === id) return list[i];
  }
  return null;
}

/**
 * 在 App 根组件挂载左边缘右滑返回手势。返回指示器状态（active / progress）。
 */
export function useSwipeBack(enabled: boolean, onBack: () => void): { active: boolean; progress: number } {
  const [active, setActive] = useState(false);
  const [progress, setProgress] = useState(0);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    if (!enabled) {
      setActive(false);
      setProgress(0);
      return undefined;
    }
    const triggerBack = () => {
      // 有弹层打开（Sheet / ZoomViewer）时优先关闭顶层；页面自带的 onBack 会先走未保存确认等保护
      if (hasOpenOverlay()) {
        closeTopOverlay();
        return;
      }
      onBackRef.current();
    };
    let gesture: GestureState | null = null;
    const reset = () => {
      gesture = null;
      setActive(false);
      setProgress(0);
    };

    const onTouchStart = (event: TouchEvent) => {
      reset();
      if (event.touches.length !== 1) return;
      const target = event.target;
      if (isOverlayTarget(target) || isEditableTarget(target) || isHorizontalScrollableTarget(target, 6, computedOverflowX)) return;
      const touch = event.touches[0];
      if (!(touch.clientX >= 0 && touch.clientX <= SWIPE_BACK_EDGE_PX)) return;
      gesture = { id: touch.identifier, startX: touch.clientX, startY: touch.clientY, startAt: Date.now(), triggered: false };
      setActive(true);
      setProgress(0);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = findTouch(event.touches, gesture.id);
      if (!touch) return;
      const start: SwipePoint = { clientX: gesture.startX, clientY: gesture.startY, at: gesture.startAt };
      const current: SwipePoint = { clientX: touch.clientX, clientY: touch.clientY, at: Date.now() };
      const decision = decideEdgeSwipe(start, current);
      if (decision === 'cancel' || decision === 'ignore') {
        reset();
        return;
      }
      if (decision === 'pending') {
        const dx = current.clientX - start.clientX;
        const dy = Math.abs(current.clientY - start.clientY);
        setProgress(swipeProgress(start, current));
        // 只有明确横向右滑时才阻止页面默认行为，避免挡住正常纵向滚动
        if (event.cancelable && dx > 10 && dx > dy * 1.2) event.preventDefault();
        return;
      }
      if (event.cancelable) event.preventDefault();
      gesture.triggered = true;
      reset();
      triggerBack();
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = findTouch(event.changedTouches, gesture.id) || findTouch(event.touches, gesture.id);
      if (touch && !gesture.triggered) {
        const start: SwipePoint = { clientX: gesture.startX, clientY: gesture.startY, at: gesture.startAt };
        const current: SwipePoint = { clientX: touch.clientX, clientY: touch.clientY, at: Date.now() };
        if (decideEdgeSwipe(start, current) === 'trigger') {
          reset();
          triggerBack();
          return;
        }
      }
      reset();
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [enabled]);

  return { active, progress };
}
