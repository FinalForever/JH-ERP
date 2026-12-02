'use client';

import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ComponentPropsWithRef, type CSSProperties, type ElementType, type ReactNode } from 'react';
import { CspStyleSheetBuilder } from '@/lib/csp-style-sheet';

/**
 * Static Capacitor UI runs from bundled capacitor://localhost assets and has no
 * server response CSP header. This module is copied over csp-nonce.tsx only in
 * the temporary mobile export workspace; the server's request-scoped nonce path
 * remains unchanged and mandatory.
 */
class CspStyleRegistry {
  private readonly builder = new CspStyleSheetBuilder();
  private cssText = '';
  private readonly listeners = new Set<() => void>();
  private notificationPending = false;

  register(style: CSSProperties | null | undefined): string {
    const className = this.builder.className(style);
    this.cssText = this.builder.toCss();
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
      for (const listener of this.listeners) listener();
    });
  }
}

type CspStyleContextValue = { registry: CspStyleRegistry };
const CspStyleContext = createContext<CspStyleContextValue | null>(null);

export function CspNonceProvider(props: { nonce?: string; children: ReactNode }) {
  const [registry] = useState(() => new CspStyleRegistry());
  return <CspStyleContext.Provider value={{ registry }}>{props.children}<CspNonceStyleSheet /></CspStyleContext.Provider>;
}

export function useCspStyleClass(style: CSSProperties | null | undefined): string {
  const context = useContext(CspStyleContext);
  if (!context) throw new Error('CSP style context is missing for a generated style.');
  const className = context.registry.register(style);
  useEffect(() => {
    context.registry.notify();
  }, [context.registry, className]);
  return className;
}

export function CspNonceStyleSheet() {
  const context = useContext(CspStyleContext);
  if (!context) throw new Error('CSP style context is missing for the generated stylesheet.');
  const cssText = useSyncExternalStore(context.registry.subscribe, context.registry.getSnapshot, context.registry.getSnapshot);
  if (!cssText) return null;
  return <style data-jh-csp-styles>{cssText}</style>;
}

export type CspStyledProps<T extends ElementType> = {
  as?: T;
  cssStyle?: CSSProperties;
  className?: string;
} & Omit<ComponentPropsWithRef<T>, 'style' | 'className'>;

export function CspStyled<T extends ElementType = 'div'>(props: CspStyledProps<T>) {
  const { as, cssStyle, className, ...elementProps } = props;
  const generatedClass = useCspStyleClass(cssStyle);
  const combinedClass = [className, generatedClass].filter(Boolean).join(' ') || undefined;
  return createElement((as || 'div') as ElementType, { ...elementProps, className: combinedClass } as Record<string, unknown>);
}
