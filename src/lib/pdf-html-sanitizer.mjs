// v2.1.25：PDF 导出 HTML 净化核心（纯 JS，供 Next 路由同步调用，也供 worker 线程直接加载）。
// 修复 N1：解析前线性预扫描（体积 / 元素数 / 嵌套深度上限），序列化改为显式栈的非递归实现，
// 并在序列化时只对 <img src> 收集本地附件引用，不再对整段 HTML 做字符串替换（修复旧 I1）。
import { parseFragment } from 'parse5';
import { IMAGE_VARIANT_WIDTHS } from './upload-reference.mjs';

export const PDF_HTML_DEFAULT_LIMITS = Object.freeze({
  /** 净化前 HTML 字符数上限（请求体另有字节上限）。 */
  maxHtmlChars: 4_000_000,
  /** 开始标签数上限：一千行明细的对账单约 1 万个元素。 */
  maxElements: 60_000,
  /** 估算嵌套深度上限：正常单据通常 < 40 层。 */
  maxDepth: 256,
});

/** @typedef {{ maxHtmlChars?: number, maxElements?: number, maxDepth?: number }} PdfHtmlLimitsInput */

export class PdfHtmlLimitError extends Error {
  /** @param {'too_large' | 'too_many_elements' | 'too_deep'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PdfHtmlLimitError';
    this.code = code;
  }
}

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SAFE_TAGS = new Set([
  'address', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'code', 'col',
  'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins',
  'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 's', 'section', 'small', 'span',
  'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'u', 'ul',
]);
const DROP_SUBTREE_TAGS = new Set([
  'applet', 'audio', 'base', 'button', 'embed', 'form', 'frame', 'frameset', 'iframe',
  'input', 'link', 'math', 'meta', 'object', 'portal', 'script', 'select', 'source',
  'style', 'svg', 'template', 'textarea', 'track', 'video',
]);
const VOID_TAGS = new Set(['br', 'col', 'hr', 'img']);
// v2.1.91：图片引用白名单与全站统一（`src/lib/upload-reference.mjs`）。上传接口会生成
// `/api/uploads/<uuid>.jpg?w=320` 这类缩略图变体，旧正则只认不带查询串的规范地址，
// 于是打印页里用变体地址的图片在净化时因「没有安全 src」被整张丢弃，PDF 里也从未被内联。
// 现在允许同一份白名单宽度（`IMAGE_VARIANT_WIDTHS`），但仍只捕获规范文件名交给 `export/pdf` 取原图。
const UPLOAD_VARIANT_SUFFIX = String.raw`(?:\?w=(?:${IMAGE_VARIANT_WIDTHS.join('|')}))?`;
const UPLOAD_FILE_SOURCE = String.raw`\/api\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp))`;
const SAFE_UPLOAD_SRC = new RegExp(`^${UPLOAD_FILE_SOURCE}${UPLOAD_VARIANT_SUFFIX}$`, 'i');
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i;
const SAFE_ATTRIBUTES = new Set(['alt', 'class', 'colspan', 'dir', 'height', 'id', 'lang', 'rowspan', 'scope', 'src', 'title', 'width']);

// 预扫描只用于“快速拒绝”，必须对 HTML5 解析器的真实深度偏保守（宁可高估）。
const PRESCAN_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const PRESCAN_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function findTagEnd(html, from) {
  let quote = 0;
  for (let i = from; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
  }
  return html.length;
}

/**
 * 线性预扫描：在交给 parse5 之前估算元素数与嵌套深度，超限直接抛 PdfHtmlLimitError。
 * 结束标签只在能与已打开元素同名匹配时才出栈（与 HTML5 解析器一致，忽略游离结束标签），
 * 因此不能用 `<div></x>` 之类的写法压低估算深度。
 * @param {string} html
 * @param {PdfHtmlLimitsInput} [limits]
 */
export function prescanPdfHtml(html, limits = {}) {
  const maxHtmlChars = limits.maxHtmlChars ?? PDF_HTML_DEFAULT_LIMITS.maxHtmlChars;
  const maxElements = limits.maxElements ?? PDF_HTML_DEFAULT_LIMITS.maxElements;
  const maxDepth = limits.maxDepth ?? PDF_HTML_DEFAULT_LIMITS.maxDepth;
  if (html.length > maxHtmlChars) {
    throw new PdfHtmlLimitError('too_large', `PDF HTML exceeds ${maxHtmlChars} characters`);
  }
  /** @type {string[]} */
  const stack = [];
  let elements = 0;
  let maxSeenDepth = 0;
  let i = 0;
  const length = html.length;
  while (i < length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const next = html.charCodeAt(lt + 1);
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      i = close < 0 ? length : close + 3;
      continue;
    }
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      i = findTagEnd(html, lt + 2) + 1;
      continue;
    }
    if (next === 47 /* / */ && isAsciiLetter(html.charCodeAt(lt + 2))) {
      let j = lt + 2;
      while (j < length && /[A-Za-z0-9-]/.test(html[j])) j += 1;
      const name = html.slice(lt + 2, j).toLowerCase();
      const index = stack.lastIndexOf(name);
      if (index >= 0) stack.length = index;
      i = findTagEnd(html, j) + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < length && /[A-Za-z0-9-]/.test(html[j])) j += 1;
    const name = html.slice(lt + 1, j).toLowerCase();
    const end = findTagEnd(html, j);
    elements += 1;
    if (elements > maxElements) {
      throw new PdfHtmlLimitError('too_many_elements', `PDF HTML has more than ${maxElements} elements`);
    }
    i = end + 1;
    if (name === 'plaintext') break; // 其后全部是文本
    if (PRESCAN_VOID_TAGS.has(name)) continue;
    if (PRESCAN_RAW_TEXT_TAGS.has(name)) {
      // 大小写不敏感地向后查找结束标签（不对整段 HTML 调 toLowerCase，避免 O(n²) 与 Unicode 长度变化）
      const closer = new RegExp(`</${name}`, 'gi');
      closer.lastIndex = i;
      const found = closer.exec(html);
      i = found ? found.index : length;
      continue;
    }
    stack.push(name);
    if (stack.length > maxSeenDepth) maxSeenDepth = stack.length;
    if (stack.length > maxDepth) {
      throw new PdfHtmlLimitError('too_deep', `PDF HTML nesting exceeds ${maxDepth} levels`);
    }
  }
  return { elements, depth: maxSeenDepth };
}

function escapeText(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

function safeAttribute(tag, name, value) {
  if (!SAFE_ATTRIBUTES.has(name)) return null;
  // 分页 CSS 依赖这个唯一根标识取消预览 flex/gap；其他 id 一律不进入导出文档。
  if (name === 'id') return tag === 'div' && value === 'erp-print-area' ? value : null;
  if (name === 'src') {
    if (tag !== 'img' || (!SAFE_UPLOAD_SRC.test(value) && !SAFE_DATA_IMAGE.test(value))) return null;
    return value;
  }
  if (name === 'class') {
    const normalized = value.trim();
    return normalized.length <= 512 && /^[a-z0-9_ -]*$/i.test(normalized) ? normalized : null;
  }
  if (name === 'alt' || name === 'title') return value.slice(0, 1000);
  if (name === 'dir') return /^(?:ltr|rtl|auto)$/i.test(value) ? value.toLowerCase() : null;
  if (name === 'lang') return /^[a-z0-9-]{1,35}$/i.test(value) ? value : null;
  if (name === 'scope') return /^(?:row|col|rowgroup|colgroup)$/i.test(value) ? value.toLowerCase() : null;
  if (name === 'width' || name === 'height' || name === 'colspan' || name === 'rowspan') {
    if (!/^\d{1,4}$/.test(value)) return null;
    const number = Number(value);
    const limit = name === 'width' || name === 'height' ? 5000 : 100;
    return number >= 1 && number <= limit ? String(number) : null;
  }
  return null;
}

/**
 * 非递归序列化：用显式栈遍历 parse5 树，按白名单重建惰性 HTML。
 * 返回值与旧递归实现逐字节一致；另外返回 <img src> 中出现的本地附件文件名（小写原样）。
 */
function serializeSafeTree(root, maxDepth) {
  const out = [];
  /** @type {Set<string>} */
  const uploadRefs = new Set();
  // 栈元素：节点（待展开）或字符串（待输出的结束标签）
  const stack = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      out.push(item);
      continue;
    }
    const { node, depth } = item;
    if (depth > maxDepth) {
      throw new PdfHtmlLimitError('too_deep', `PDF HTML nesting exceeds ${maxDepth} levels`);
    }
    if (node.nodeName === '#text') {
      out.push(escapeText(node.value || ''));
      continue;
    }
    if (node.nodeName === '#comment' || node.nodeName === '#documentType') continue;
    if (node.namespaceURI && node.namespaceURI !== HTML_NAMESPACE) continue;

    const children = node.childNodes || [];
    const pushChildren = () => {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push({ node: children[index], depth: depth + 1 });
      }
    };
    const tag = node.tagName ? String(node.tagName).toLowerCase() : '';
    if (!tag) {
      pushChildren();
      continue;
    }
    if (DROP_SUBTREE_TAGS.has(tag)) continue;
    if (!SAFE_TAGS.has(tag)) {
      pushChildren();
      continue;
    }

    /** @type {Map<string, string>} */
    const attrs = new Map();
    for (const attr of node.attrs || []) {
      const name = String(attr.name).toLowerCase();
      if (attrs.has(name)) continue;
      const value = safeAttribute(tag, name, attr.value);
      if (value !== null) attrs.set(name, value);
    }
    if (tag === 'img' && !attrs.has('src')) {
      // 与旧实现一致：没有安全 src 的 img 连同子节点一并丢弃（img 本身无子节点）
      continue;
    }
    if (tag === 'img') {
      const match = SAFE_UPLOAD_SRC.exec(attrs.get('src') || '');
      if (match) uploadRefs.add(match[1]);
    }
    const serializedAttrs = Array.from(attrs.entries())
      .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
      .join('');
    if (VOID_TAGS.has(tag)) {
      // 旧实现对 void 元素同样丢弃其（不可能出现的）子节点
      out.push(`<${tag}${serializedAttrs}>`);
      continue;
    }
    out.push(`<${tag}${serializedAttrs}>`);
    stack.push(`</${tag}>`);
    pushChildren();
  }
  return { html: out.join(''), uploadRefs: Array.from(uploadRefs) };
}

/**
 * 清理孤立（未配对）UTF-16 代理项（替换为 U+FFFD），保留合法代理对（如 emoji）。
 * 纵深防御：规避 parse5@7.3.0 Preprocessor#_processSurrogate 遇到连续低代理项
 * （如 \uDC00\uDC00）时计算越界码点 0x110000 抛出未捕获 RangeError（CVE-2026-133245）。
 * @param {string} input
 * @returns {string}
 */
export function sanitizeLoneSurrogates(input) {
  const str = String(input || '');
  if (typeof str.toWellFormed === 'function') {
    return str.toWellFormed();
  }
  let out = '';
  let lastClean = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += str.slice(lastClean, i) + '\uFFFD';
      lastClean = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += str.slice(lastClean, i) + '\uFFFD';
      lastClean = i + 1;
    }
  }
  return lastClean === 0 ? str : out + str.slice(lastClean);
}

/**
 * 预扫描 → HTML5 解析 → 白名单非递归重建。超限抛 PdfHtmlLimitError。
 * @param {string} html
 * @param {PdfHtmlLimitsInput} [limits]
 * @returns {{ html: string, uploadRefs: string[] }}
 */
export function sanitizePdfHtmlDetailed(html, limits = {}) {
  const raw = String(html || '');
  prescanPdfHtml(raw, limits);
  const source = sanitizeLoneSurrogates(raw);
  const fragment = parseFragment(source);
  // 表格隐式补 tbody/tr 等会让真实深度略高于预扫描估算；这里只作兜底，不影响正常单据
  return serializeSafeTree(fragment, (limits.maxDepth ?? PDF_HTML_DEFAULT_LIMITS.maxDepth) * 4 + 16);
}

const IMG_TAG = /<img\b[^>]*>/g;
// v2.1.91：`src` 允许带 `?w=<白名单宽度>`，替换时仍只用规范文件名 `fname` 取原图
const IMG_UPLOAD_SRC_ATTR = new RegExp(` src="${UPLOAD_FILE_SOURCE}${UPLOAD_VARIANT_SUFFIX}"`, 'i');

/**
 * 只替换已净化 HTML 中真实 <img> 标签的 src 属性。净化输出里文本的 `<`、`>` 已转义，
 * 属性值里的 `"`、`>` 也已转义，所以 `<img …>` 只可能是真实标签；正文文字和 alt/title 中的同样字符串不会被替换。
 * @param {string} sanitizedHtml
 * @param {Map<string, string> | Record<string, string>} replacements 文件名 → data URI
 */
export function replaceImgUploadSources(sanitizedHtml, replacements) {
  const lookup = replacements instanceof Map ? replacements : new Map(Object.entries(replacements));
  if (lookup.size === 0) return sanitizedHtml;
  return sanitizedHtml.replace(IMG_TAG, (tag) => tag.replace(IMG_UPLOAD_SRC_ATTR, (whole, fname) => {
    const dataUri = lookup.get(fname);
    return dataUri ? ` src="${dataUri}"` : whole;
  }));
}
