'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * v2.1.23：列表行「更多」下拉菜单。
 *
 * 菜单通过 portal 渲染到 document.body，用 position: fixed 按「更多」按钮的屏幕坐标定位，
 * 因此不会被 sticky 操作列、表格容器的 overflow 裁切；下方空间不够时向上展开，右边缘与按钮对齐并限制在视口内。
 * 点击菜单外、按 Escape 关闭；滚动 / 窗口尺寸变化时跟随按钮重新定位，按钮滚出视口时关闭。
 */
export interface RowMoreMenuItem {
  key: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** 禁用时的说明（title） */
  disabledReason?: string;
  danger?: boolean;
}

export const ROW_MORE_MENU_WIDTH_PX = 96;
const ITEM_HEIGHT_PX = 32;
const VIEWPORT_GAP_PX = 6;

/** 计算菜单位置（纯函数，便于测试）：优先在按钮下方、右对齐；放不下时翻到上方；始终留在视口内 */
export function computeRowMenuPosition(
  anchor: { top: number; bottom: number; left: number; right: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number; placement: 'bottom' | 'top' } {
  const below = viewport.height - anchor.bottom - VIEWPORT_GAP_PX;
  const placement: 'bottom' | 'top' = below >= menu.height || anchor.top - VIEWPORT_GAP_PX < menu.height ? 'bottom' : 'top';
  let top = placement === 'bottom' ? anchor.bottom + 2 : anchor.top - menu.height - 2;
  top = Math.max(VIEWPORT_GAP_PX, Math.min(top, viewport.height - menu.height - VIEWPORT_GAP_PX));
  let left = anchor.right - menu.width;
  left = Math.max(VIEWPORT_GAP_PX, Math.min(left, viewport.width - menu.width - VIEWPORT_GAP_PX));
  return { top: Math.round(top), left: Math.round(left), placement };
}

export function RowMoreMenu({
  label = '更多',
  items,
  ariaLabel,
  buttonClassName = 'text-brand-600 hover:underline',
}: {
  label?: ReactNode;
  items: RowMoreMenuItem[];
  ariaLabel?: string;
  buttonClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const place = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const height = menuRef.current?.offsetHeight || items.length * ITEM_HEIGHT_PX + 8;
    // 菜单首次挂载时 CSP 样式表（含 min-width）可能尚未生效：宽度按 max(实测, 最小宽度) 计算，异常（撑满 body）时退回最小宽度，避免右侧溢出视口或被夹到左边
    const measured = menuRef.current?.offsetWidth || 0;
    const width = measured > 0 && measured <= 240 ? Math.max(measured, ROW_MORE_MENU_WIDTH_PX) : ROW_MORE_MENU_WIDTH_PX;
    const next = computeRowMenuPosition(rect, { width, height }, { width: window.innerWidth, height: window.innerHeight });
    setPos({ top: next.top, left: next.left });
  }, [items.length]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    // 滚动 / 窗口变化：菜单跟随按钮重新定位；按钮已滚出视口时关闭
    const follow = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect || rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        setOpen(false);
        return;
      }
      place();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', follow);
    window.addEventListener('scroll', follow, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', follow);
      window.removeEventListener('scroll', follow, true);
    };
  }, [open, place]);

  const positioned = pos !== null;
  useEffect(() => {
    if (open && positioned) menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
  }, [open, positioned]);
  useEffect(() => {
    if (!open) setPos(null);
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        data-row-more
        onClick={() => setOpen((v) => !v)}
        className={buttonClassName}
      >
        {label}
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <CspStyled
              as="div"
              ref={menuRef}
              role="menu"
              data-row-more-menu
              cssStyle={{
                position: 'fixed',
                top: `${pos?.top ?? -9999}px`,
                left: `${pos?.left ?? -9999}px`,
                minWidth: `${ROW_MORE_MENU_WIDTH_PX}px`,
                zIndex: 1000,
                // 注意：CspStyled 只允许白名单 CSS 属性（visibility 不在其中，用了会抛错导致整页崩溃），定位前用 opacity/pointer-events 隐藏
                opacity: pos ? 1 : 0,
                pointerEvents: pos ? 'auto' : 'none',
              }}
              className="fixed w-max min-w-24 py-1 bg-white rounded-md border border-slate-200 shadow-lg text-xs"
            >
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  data-menu-key={item.key}
                  disabled={item.disabled}
                  title={item.disabled ? item.disabledReason : undefined}
                  onClick={() => {
                    if (item.disabled) return;
                    setOpen(false);
                    item.onSelect();
                  }}
                  className={`block w-full h-8 px-4 text-left whitespace-nowrap focus:outline-hidden focus:bg-slate-100 ${
                    item.disabled
                      ? 'text-slate-300 cursor-not-allowed'
                      : item.danger
                        ? 'text-red-600 hover:bg-red-50'
                        : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </CspStyled>,
            document.body,
          )
        : null}
    </>
  );
}
