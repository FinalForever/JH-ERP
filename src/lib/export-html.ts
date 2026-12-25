import { SAFE_CSP_CSS_PROPERTIES, sanitizeCspCssValue } from '@/lib/csp-style-sheet';

export interface SerializedStyledHtml {
  html: string;
  styleCss: string;
}

/**
 * Creates an inert export snapshot: every rendered element receives a generated class,
 * while only allowlisted computed CSS declarations are placed in a separate stylesheet.
 * No inline `style` attributes or source `<style>` elements are copied.
 */
export function serializeElementWithComputedStyles(element: HTMLElement): SerializedStyledHtml {
  const clone = element.cloneNode(true) as HTMLElement;
  const sourceNodes = [element, ...Array.from(element.querySelectorAll<HTMLElement>('*'))];
  const clonedNodes = [clone, ...Array.from(clone.querySelectorAll<HTMLElement>('*'))];
  const classByDeclarations = new Map<string, string>();
  const rules = new Map<string, string>();

  for (let index = 0; index < sourceNodes.length; index += 1) {
    const source = sourceNodes[index];
    const target = clonedNodes[index];
    if (!target) continue;
    const computed = window.getComputedStyle(source);
    const declarations: Array<[string, string]> = [];
    for (const property of SAFE_CSP_CSS_PROPERTIES) {
      const value = computed.getPropertyValue(property).trim();
      if (!value) continue;
      const safeValue = sanitizeCspCssValue(property, value);
      if (safeValue !== null) declarations.push([property, safeValue]);
    }
    if (declarations.length === 0) continue;
    declarations.sort(([a], [b]) => a.localeCompare(b));
    const canonical = declarations.map(([property, value]) => `${property}:${value}`).join(';');
    let className = classByDeclarations.get(canonical);
    if (!className) {
      className = `jh-pdf-${classByDeclarations.size}`;
      classByDeclarations.set(canonical, className);
      rules.set(className, `.${className}{${declarations.map(([property, value]) => `${property}:${value}!important`).join(';')}}`);
    }
    target.classList.add(className);
    target.removeAttribute('style');
  }

  for (const node of [clone, ...Array.from(clone.querySelectorAll<HTMLElement>('*'))]) {
    node.removeAttribute('style');
    if (node.tagName === 'IMG') {
      const mobileSource = node.getAttribute('data-jh-mobile-image-source');
      if (mobileSource) {
        try {
          const parsed = new URL(mobileSource, window.location.href);
          const restored = `${parsed.pathname}${parsed.search}`;
          if (restored.startsWith('/api/uploads/')) {
            node.setAttribute('src', restored);
          }
        } catch {
          // 忽略非法 URL
        }
      }
    }
  }

  return { html: clone.outerHTML, styleCss: Array.from(rules.values()).join('\n') };
}
