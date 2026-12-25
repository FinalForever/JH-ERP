'use client';

import { createContext, createElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ComponentPropsWithRef, type CSSProperties, type ElementType, type ReactNode } from 'react';
import { CspStyleSheetBuilder } from '@/lib/csp-style-sheet';

const MAX_CSP_STYLE_RULES = 20_000;

class CspStyleRegistry {
  private readonly builder = new CspStyleSheetBuilder();
  private readonly registeredClasses = new Set<string>();
  private readonly activeRefs = new Map<string, number>();
  private readonly pendingCommit = new Set<string>();
  private pruneBlockedAtSize = 0;
  private cssText = '';
  private readonly listeners = new Set<() => void>();
  private notificationPending = false;

  acquire(className: string) {
    if (!className) return;
    this.activeRefs.set(className, (this.activeRefs.get(className) ?? 0) + 1);
  }

  release(className: string) {
    if (!className) return;
    const next = (this.activeRefs.get(className) ?? 0) - 1;
    if (next <= 0) {
      this.activeRefs.delete(className);
      this.pruneBlockedAtSize = 0;
    } else {
      this.activeRefs.set(className, next);
    }
  }

  register(style: CSSProperties | null | undefined): string {
    const className = this.builder.className(style);
    if (className) this.pendingCommit.add(className);
    // 大单有数万次重复样式注册；只有出现新规则时才重建样式表，超上限时仅裁剪已卸载（无活跃引用且非本轮待提交）的最旧规则。
    if (className && !this.registeredClasses.has(className)) {
      this.registeredClasses.add(className);
      if (this.registeredClasses.size > MAX_CSP_STYLE_RULES && this.registeredClasses.size > this.pruneBlockedAtSize) {
        const removed = this.builder.pruneOldest(
          MAX_CSP_STYLE_RULES,
          (key) => key === className || this.pendingCommit.has(key) || (this.activeRefs.get(key) ?? 0) > 0,
        );
        if (removed.length === 0) {
          this.pruneBlockedAtSize = this.registeredClasses.size + 256;
        } else {
          this.pruneBlockedAtSize = 0;
          for (const key of removed) {
            this.registeredClasses.delete(key);
          }
        }
      }
      this.cssText = this.builder.toCss();
    }
    return className;
  }

  getSnapshot = () => this.cssText;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  notify() {
    if (this.notificationPending) return;
    this.notificationPending = true;
    queueMicrotask(() => {
      this.notificationPending = false;
      this.pendingCommit.clear();
      for (const listener of this.listeners) listener();
    });
  }
}

type CspNonceContextValue = { nonce: string; registry: CspStyleRegistry };
const CspNonceContext = createContext<CspNonceContextValue | null>(null);

export function CspNonceProvider({ nonce, children }: { nonce: string; children: ReactNode }) {
  if (!/^[A-Za-z0-9+/]{16,128}={0,2}$/.test(nonce)) {
    throw new Error('A valid CSP nonce is required to render the application.');
  }
  const [registry] = useState(() => new CspStyleRegistry());
  const value = useMemo(() => ({ nonce, registry }), [nonce, registry]);
  return (
    <CspNonceContext.Provider value={value}>
      {children}
      <CspNonceStyleSheet />
    </CspNonceContext.Provider>
  );
}

export function useCspStyleClass(style: CSSProperties | null | undefined): string {
  const context = useContext(CspNonceContext);
  if (!context) throw new Error('CSP nonce context is missing for a generated style.');
  const className = context.registry.register(style);
  useEffect(() => {
    context.registry.acquire(className);
    context.registry.notify();
    return () => {
      context.registry.release(className);
    };
  }, [context.registry, className]);
  return className;
}

export function CspNonceStyleSheet() {
  const context = useContext(CspNonceContext);
  if (!context) throw new Error('CSP nonce context is missing for the generated stylesheet.');
  const cssText = useSyncExternalStore(context.registry.subscribe, context.registry.getSnapshot, context.registry.getSnapshot);
  if (!cssText) return null;
  return <style nonce={context.nonce} data-jh-csp-styles>{cssText}</style>;
}

export type CspStyledProps<T extends ElementType> = {
  as?: T;
  cssStyle?: CSSProperties;
  className?: string;
} & Omit<ComponentPropsWithRef<T>, 'style' | 'className'>;

/** Replaces a native inline style attribute with a request-scoped, allowlisted CSS class. */
export function CspStyled<T extends ElementType = 'div'>(props: CspStyledProps<T>) {
  const { as, cssStyle, className, ...elementProps } = props;
  const generatedClass = useCspStyleClass(cssStyle);
  const combinedClass = [className, generatedClass].filter(Boolean).join(' ') || undefined;
  return createElement((as || 'div') as ElementType, { ...elementProps, className: combinedClass } as Record<string, unknown>);
}
