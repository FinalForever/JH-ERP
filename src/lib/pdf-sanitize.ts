import { sanitizeCspCssValue } from '@/lib/csp-style-sheet';

/**
 * Untrusted markup is reduced to inert document content. Export styles are supplied
 * separately and revalidated by sanitizePdfStyleSheet before receiving a nonce.
 */
export function sanitizePdfHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?(<\/script\s*>|$)/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?(<\/style\s*>|$)/gi, '')
    .replace(/<\/?(iframe|frame|frameset|object|embed|applet|link|meta|base|form|portal)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|xlink:href|action|formaction|data)\s*=\s*("|')?\s*(javascript|file|vbscript):/gi, '$1=$2about:blank#');
}

/** Accept only generated `.jh-pdf-N` rules with CSS properties/values from the shared allowlist. */
export function sanitizePdfStyleSheet(cssText: string): string {
  if (cssText.length > 1_000_000) throw new Error('PDF CSS stylesheet is too large');
  const pattern = /\.jh-pdf-(\d{1,6})\s*\{([^{}]*)\}/gi;
  const rules = new Map<string, string>();
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cssText)) !== null) {
    if (cssText.slice(offset, match.index).trim() !== '') throw new Error('PDF CSS contains an unsupported selector');
    offset = pattern.lastIndex;
    const className = `jh-pdf-${Number(match[1])}`;
    const declarations = new Map<string, string>();
    for (const source of match[2].split(';')) {
      if (!source.trim()) continue;
      const separator = source.indexOf(':');
      if (separator < 1) throw new Error('PDF CSS declaration is malformed');
      const property = source.slice(0, separator).trim().toLowerCase();
      const rawValue = source.slice(separator + 1).trim();
      if (!rawValue.endsWith('!important')) throw new Error('PDF CSS declaration must be explicit');
      const value = sanitizeCspCssValue(property, rawValue.slice(0, -10));
      if (value === null) throw new Error(`PDF CSS property is not allowed: ${property}`);
      declarations.set(property, value);
    }
    if (declarations.size === 0) continue;
    const canonical = Array.from(declarations.entries()).sort(([a], [b]) => a.localeCompare(b));
    const rule = `.${className}{${canonical.map(([property, value]) => `${property}:${value}!important`).join(';')}}`;
    const previous = rules.get(className);
    if (previous && previous !== rule) throw new Error('PDF CSS class is duplicated with conflicting declarations');
    rules.set(className, rule);
  }
  if (cssText.slice(offset).trim() !== '') throw new Error('PDF CSS contains an unsupported selector');
  return Array.from(rules.values()).join('\n');
}

export function buildPdfCsp(nonce: string): string {
  if (!/^[A-Za-z0-9+/]{16,128}={0,2}$/.test(nonce)) throw new Error('Invalid PDF CSP nonce');
	  return [
	    "default-src 'none'",
	    "script-src 'none'",
	    'img-src data:',
    'font-src data:',
    `style-src 'nonce-${nonce}'`,
    "style-src-attr 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
