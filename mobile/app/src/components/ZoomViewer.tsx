import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';
import { useBackClose } from '../lib/back-button.ts';

/**
 * 全屏预览：双指捏合缩放（1–5 倍，以手指中心为焦点），放大后单指拖动（原生滚动），双击在 1 倍与 2.5 倍间切换。
 * App 视口禁用了系统缩放（user-scalable=no），这里用容器宽度缩放 + 原生滚动实现，不依赖页面缩放。
 */
export function ZoomViewer({ images, title, onClose }: { images: string[]; title?: string; onClose: () => void }) {
  useBackClose(onClose);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);
  const pinch = useRef<{ distance: number; scale: number; focusX: number; focusY: number; contentX: number; contentY: number } | null>(null);
  const lastTap = useRef(0);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);

  function applyScale(next: number, focusX: number, focusY: number) {
    const box = scrollRef.current;
    const clamped = Math.min(5, Math.max(1, next));
    if (!box) return;
    const prev = scaleRef.current;
    // 保持焦点下的内容位置不变
    const contentX = (box.scrollLeft + focusX) / prev;
    const contentY = (box.scrollTop + focusY) / prev;
    scaleRef.current = clamped;
    setScale(clamped);
    requestAnimationFrame(() => {
      box.scrollLeft = contentX * clamped - focusX;
      box.scrollTop = contentY * clamped - focusY;
    });
  }

  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return undefined;
    const distance = (touches: TouchList) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    const onStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        const rect = box.getBoundingClientRect();
        const focusX = (event.touches[0].clientX + event.touches[1].clientX) / 2 - rect.left;
        const focusY = (event.touches[0].clientY + event.touches[1].clientY) / 2 - rect.top;
        pinch.current = {
          distance: distance(event.touches), scale: scaleRef.current, focusX, focusY,
          contentX: (box.scrollLeft + focusX) / scaleRef.current, contentY: (box.scrollTop + focusY) / scaleRef.current,
        };
        event.preventDefault();
      } else if (event.touches.length === 1) {
        const now = Date.now();
        if (now - lastTap.current < 300) {
          const rect = box.getBoundingClientRect();
          applyScale(scaleRef.current > 1.05 ? 1 : 2.5, event.touches[0].clientX - rect.left, event.touches[0].clientY - rect.top);
          lastTap.current = 0;
          event.preventDefault();
        } else {
          lastTap.current = now;
        }
      }
    };
    const onMove = (event: TouchEvent) => {
      const state = pinch.current;
      if (!state || event.touches.length < 2) return;
      event.preventDefault();
      if (!(state.distance > 0)) return;
      const next = Math.min(5, Math.max(1, state.scale * (distance(event.touches) / state.distance)));
      scaleRef.current = next;
      setScale(next);
      box.scrollLeft = state.contentX * next - state.focusX;
      box.scrollTop = state.contentY * next - state.focusY;
    };
    const onEnd = (event: TouchEvent) => { if (event.touches.length < 2) pinch.current = null; };
    box.addEventListener('touchstart', onStart, { passive: false });
    box.addEventListener('touchmove', onMove, { passive: false });
    box.addEventListener('touchend', onEnd);
    box.addEventListener('touchcancel', onEnd);
    return () => {
      box.removeEventListener('touchstart', onStart);
      box.removeEventListener('touchmove', onMove);
      box.removeEventListener('touchend', onEnd);
      box.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  return createPortal(
    <div className="zoom-viewer" role="dialog" aria-modal="true" aria-label={title || '预览'}>
      <div className="zoom-head">
        <button type="button" className="icon-btn" aria-label="关闭预览" onClick={onClose}><Icon name="close" /></button>
        <span className="grow center">{title || '预览'}</span>
        <span className="zoom-level">{Math.round(scale * 100)}%</span>
      </div>
      <div ref={scrollRef} className="zoom-scroll">
        <div className="zoom-content" style={{ width: `${scale * 100}%` }}>
          {images.map((src, index) => <img key={index} src={src} alt={`第 ${index + 1} 页`} draggable={false} />)}
        </div>
      </div>
      <div className="zoom-foot">
        <button type="button" className="chip" onClick={() => applyScale(scaleRef.current - 0.5, (scrollRef.current?.clientWidth || 0) / 2, (scrollRef.current?.clientHeight || 0) / 2)}>缩小</button>
        <span className="sub" style={{ color: 'rgba(255,255,255,.75)' }}>双指捏合缩放 · 双击放大</span>
        <button type="button" className="chip" onClick={() => applyScale(scaleRef.current + 0.5, (scrollRef.current?.clientWidth || 0) / 2, (scrollRef.current?.clientHeight || 0) / 2)}>放大</button>
      </div>
    </div>,
    document.body,
  );
}
