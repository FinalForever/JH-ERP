import type { CSSProperties } from 'react';

const ALLOWED_CSS_PROPERTIES = new Set([
  'align-content', 'align-items', 'align-self', 'background-color', 'background-image', 'background-position',
  'background-repeat', 'background-size', 'border', 'border-bottom', 'border-bottom-color', 'border-bottom-left-radius',
  'border-bottom-right-radius', 'border-bottom-style', 'border-bottom-width', 'border-collapse', 'border-color',
  'border-left', 'border-left-color', 'border-left-style', 'border-left-width', 'border-radius', 'border-right',
  'border-right-color', 'border-right-style', 'border-right-width', 'border-style', 'border-top', 'border-top-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-top-style', 'border-top-width', 'border-width',
  'box-shadow', 'box-sizing', 'bottom', 'color', 'cursor', 'display', 'flex', 'flex-basis', 'flex-direction',
  'flex-grow', 'flex-shrink', 'flex-wrap', 'font-family', 'font-size', 'font-style', 'font-variant', 'font-weight',
  'gap', 'height', 'justify-content', 'left', 'letter-spacing', 'line-height', 'margin', 'margin-bottom',
  'margin-left', 'margin-right', 'margin-top', 'max-height', 'max-width', 'min-height', 'min-width', 'object-fit',
  'object-position', 'opacity', 'overflow', 'overflow-wrap', 'overflow-x', 'overflow-y', 'padding', 'padding-bottom',
  'padding-left', 'padding-right', 'padding-top', 'pointer-events', 'position', 'right', 'row-gap', 'table-layout',
  'text-align', 'text-decoration', 'text-decoration-line', 'text-overflow', 'text-transform', 'top', 'transform',
  'transform-origin', 'vertical-align', 'white-space', 'width', 'word-break', 'z-index',
]);

export const SAFE_CSP_CSS_PROPERTIES = Array.from(ALLOWED_CSS_PROPERTIES);

const UNITLESS_PROPERTIES = new Set([
  'align-content', 'align-items', 'align-self', 'border-image-outset', 'border-image-slice', 'border-image-width',
  'box-flex', 'box-ordinal-group', 'column-count', 'columns', 'flex', 'flex-grow', 'flex-shrink', 'font-weight',
  'grid-area', 'grid-column', 'grid-column-end', 'grid-column-span', 'grid-column-start', 'grid-row', 'grid-row-end',
  'grid-row-span', 'grid-row-start', 'line-clamp', 'line-height', 'opacity', 'order', 'orphans', 'tab-size', 'widows',
  'z-index', 'zoom',
]);

const SAFE_CSS_VALUE = /^[\p{L}\p{N}\s"'#(),.%/+_-]+$/u;
const FORBIDDEN_CSS_FUNCTION = /\b(?:url|expression|javascript|var|env)\s*\(/i;
// v2.1.25（N8）：能引用外部 / 本地资源的图像函数一律拒绝（image-set、-webkit-image-set、cross-fade、
// -webkit-cross-fade、element、-moz-element、image、paint、src、attr 等）。值白名单不含冒号，data: 也无法写入，
// 因此背景图实际只剩渐变；不再依赖 PDF 文档 CSP 作为唯一屏障。
const FORBIDDEN_IMAGE_FUNCTION = /(?:^|[^a-z0-9_-])(?:-webkit-|-moz-|-o-|-ms-)?(?:image-set|cross-fade|element|image|paint|src|attr|canvas)\s*\(/i;
// 背景图 / 光标里不允许出现引号字符串（字符串形式的图片引用只可能指向资源）
const QUOTE_FORBIDDEN_PROPERTIES = new Set(['background-image', 'cursor']);

type StyleValue = string | number | undefined | null;

function cssPropertyName(property: string): string {
  return property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/^ms-/, '-ms-');
}

export function sanitizeCspCssValue(property: string, value: string): string | null {
  const normalizedProperty = property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/^ms-/, '-ms-').toLowerCase();
  const normalizedValue = value.trim();
  if (!ALLOWED_CSS_PROPERTIES.has(normalizedProperty) || normalizedValue.length === 0 || normalizedValue.length > 512) {
    return null;
  }
  if (!SAFE_CSS_VALUE.test(normalizedValue) || FORBIDDEN_CSS_FUNCTION.test(normalizedValue)) return null;
  if (FORBIDDEN_IMAGE_FUNCTION.test(normalizedValue)) return null;
  if (QUOTE_FORBIDDEN_PROPERTIES.has(normalizedProperty) && /["']/.test(normalizedValue)) return null;
  return normalizedValue;
}

function normalizeStyleEntries(style: CSSProperties): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [property, rawValue] of Object.entries(style) as Array<[string, StyleValue]>) {
    if (rawValue === undefined || rawValue === null || typeof rawValue === 'boolean') continue;
    const cssProperty = cssPropertyName(property);
    const stringValue = typeof rawValue === 'number'
      ? (!Number.isFinite(rawValue)
        ? ''
        : rawValue === 0 || UNITLESS_PROPERTIES.has(cssProperty)
          ? String(rawValue)
          : `${rawValue}px`)
      : rawValue;
    const safeValue = sanitizeCspCssValue(cssProperty, stringValue);
    if (safeValue === null) {
      throw new Error(`Unsafe or unsupported CSP CSS declaration: ${cssProperty}`);
    }
    entries.push([cssProperty, safeValue]);
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

function hashCss(text: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

export class CspStyleSheetBuilder {
  private readonly rules = new Map<string, string>();

  className(style: CSSProperties | null | undefined): string {
    if (!style) return '';
    const entries = normalizeStyleEntries(style);
    if (entries.length === 0) return '';
    const canonical = entries.map(([property, value]) => `${property}:${value}`).join(';');
    const className = `jh-csp-${hashCss(canonical)}`;
    const existing = this.rules.get(className);
    if (existing && existing !== canonical) throw new Error('CSP CSS class hash collision');
    if (existing !== undefined) {
      // 命中时刷新 Map 插入顺序，实现真实 LRU 而非 FIFO
      this.rules.delete(className);
    }
    this.rules.set(className, canonical);
    return className;
  }

  pruneOldest(maxSize: number, isProtected?: (className: string) => boolean): string[] {
    if (this.rules.size <= maxSize) return [];
    const removed: string[] = [];
    const target = Math.max(1, Math.floor(maxSize * 0.8));
    for (const key of this.rules.keys()) {
      if (this.rules.size <= target) break;
      if (isProtected?.(key)) continue;
      this.rules.delete(key);
      removed.push(key);
    }
    return removed;
  }

  toCss(): string {
    return Array.from(this.rules.entries())
      .map(([className, declarations]) => `.${className}{${declarations.split(';').map((declaration) => `${declaration}!important`).join(';')}}`)
      .join('\n');
  }
}

/**
 * Revalidates generated rules before an authenticated export pipeline re-nonces them.
 * Only hashed application classes and allowlisted, non-network CSS values are accepted.
 */
export function sanitizeCspStyleSheet(cssText: string): string {
  if (cssText.length > 1_000_000) return '';
  const rulePattern = /\.jh-csp-([0-9a-f]{16})\s*\{([^{}]*)\}/gi;
  const safeRules = new Map<string, string>();
  let match: RegExpExecArray | null;
  let offset = 0;
  while ((match = rulePattern.exec(cssText)) !== null) {
    if (cssText.slice(offset, match.index).trim() !== '') return '';
    offset = rulePattern.lastIndex;
    const classHash = match[1].toLowerCase();
    const declarations: Array<[string, string]> = [];
    let valid = true;
    for (const source of match[2].split(';')) {
      if (!source.trim()) continue;
      const separator = source.indexOf(':');
      if (separator < 1) {
        valid = false;
        break;
      }
      const property = source.slice(0, separator).trim().toLowerCase();
      const raw = source.slice(separator + 1).trim();
      if (!raw.endsWith('!important')) {
        valid = false;
        break;
      }
      const value = sanitizeCspCssValue(property, raw.slice(0, -10));
      if (value === null) {
        valid = false;
        break;
      }
      declarations.push([property, value]);
    }
    if (!valid || declarations.length === 0) continue;
    declarations.sort(([a], [b]) => a.localeCompare(b));
    const canonical = declarations.map(([property, value]) => `${property}:${value}`).join(';');
    if (hashCss(canonical) !== classHash) continue;
    const css = declarations.map(([property, value]) => `${property}:${value}!important`).join(';');
    safeRules.set(`jh-csp-${classHash}`, `.${`jh-csp-${classHash}`}{${css}}`);
  }
  if (cssText.slice(offset).trim() !== '') return '';
  return Array.from(safeRules.values()).join('\n');
}
