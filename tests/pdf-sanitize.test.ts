import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPdfCsp, sanitizePdfHtml, sanitizePdfStyleSheet } from '../src/lib/pdf-sanitize';
import { PRINT_LAYOUT_CSS } from '../src/lib/print-layout';

test('PDF HTML5 allowlist removes active content, malformed tag reconstruction and unsafe attributes', () => {
  const payloads = [
    '<iframe src="file:///etc/hostname">SECRET</iframe>',
    '<IFRAME SRC=file:///etc/hostname>SECRET',
    '<object data="file:///etc/hostname">SECRET</object>',
    '<embed src="http://169.254.169.254/">',
    '<meta http-equiv="refresh" content="0;url=file:///etc/hostname">',
    '<link rel="stylesheet" href="http://internal/">',
    '<base href="file:///">',
    '<script>alert(1)</script>',
    '<style>@import url(file:///etc/passwd)</style>',
    '<svg><image href="file:///etc/passwd" /></svg>',
    '<img src="file:///etc/passwd" onerror="alert(1)">',
    '<img src="data:text/html;base64,PHNjcmlwdD4=" onerror=alert(1)>',
    '<a href="javascript:alert(1)">navigate</a>',
    '<div style="background:url(file:///etc/passwd)" onclick="alert(1)">safe text</div>',
  ];
  for (const payload of payloads) {
    const out = sanitizePdfHtml(payload).toLowerCase();
    assert.doesNotMatch(out, /<(?:iframe|object|embed|meta|link|base|script|style|svg)\b/);
    assert.doesNotMatch(out, /onerror|onclick|javascript:|file:|data:text\/html/);
  }

  // Confirm the previously observed regex-reassembly shape does not become a live meta refresh.
  const malformed = '<met<iframe src="file:///tmp/canary.txt">discard</iframe> http-equiv="refresh" content="0;url=file:///tmp/canary.txt">';
  const safeMalformed = sanitizePdfHtml(malformed);
  assert.doesNotMatch(safeMalformed, /<meta\b|<iframe\b/i);
  assert.doesNotMatch(safeMalformed, /src\s*=\s*["']?file:/i);
  assert.doesNotMatch(safeMalformed, /<[^>]*\bcanary\.txt\b/i);
});

test('PDF sanitizer preserves safe print markup, local uploads and raster data images only', () => {
  const html = '<div class="erp-print-sheet" style="width:241mm"><table><tr><td>正常内容</td></tr></table><img alt="盖章" src="data:image/png;base64,AAAA"></div>';
  assert.equal(sanitizePdfHtml(html), '<div class="erp-print-sheet"><table><tbody><tr><td>正常内容</td></tr></tbody></table><img alt="盖章" src="data:image/png;base64,AAAA"></div>');
  assert.equal(sanitizePdfHtml('<img src="/api/uploads/123e4567-e89b-12d3-a456-426614174000.png">'), '<img src="/api/uploads/123e4567-e89b-12d3-a456-426614174000.png">');
  assert.equal(sanitizePdfHtml('<style>.x{color:red}</style><p style="color:red">x</p>'), '<p>x</p>');
  assert.equal(sanitizePdfHtml('<a href="https://example.test">print</a>'), 'print');
});

test('PDF sanitizer preserves only the print root id required to suppress accumulated flex gaps', () => {
  const html = '<div id="erp-print-area" class="inline-flex"><div class="erp-print-sheet">one</div><div class="erp-print-sheet">two</div></div>';
  assert.equal(sanitizePdfHtml(html), html);
  assert.equal(sanitizePdfHtml('<div id="anything-else">safe</div><span id="erp-print-area">safe</span>'), '<div>safe</div><span>safe</span>');
  assert.match(PRINT_LAYOUT_CSS, /#erp-print-area\s*\{[^}]*display:\s*block\s*!important;[^}]*gap:\s*0\s*!important;/s);
});

test('PDF CSP only permits the nonce stylesheet and inert image/font data', () => {
  const nonce = 'Y3VlLXNlY3VyZS1ub25jZS0xMjM0';
  const csp = buildPdfCsp(nonce);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /img-src data:/);
  assert.match(csp, new RegExp(`style-src 'nonce-${nonce}'`));
  assert.doesNotMatch(csp, /style-src 'unsafe-inline'/);
  assert.match(csp, /style-src-attr 'none'/);
  assert.throws(() => buildPdfCsp('bad; default-src *'));
});

test('pdf stylesheet accepts allowlisted numbered rules and rejects selectors or active values', () => {
  assert.equal(sanitizePdfStyleSheet('.jh-pdf-0{color:rgb(0, 0, 0)!important;width:20px!important}'), '.jh-pdf-0{color:rgb(0, 0, 0)!important;width:20px!important}');
  assert.throws(() => sanitizePdfStyleSheet('body{background-image:url(https://example.test/x)}'));
  assert.throws(() => sanitizePdfStyleSheet('.jh-pdf-1{background-image:url(https://example.test/x)!important}'));
});

test('print layout neutralizes serialized flex geometry and avoids a trailing page break', () => {
  assert.match(PRINT_LAYOUT_CSS, /#erp-print-area\s*\{[^}]*display:\s*block\s*!important;[^}]*height:\s*auto\s*!important;[^}]*gap:\s*0\s*!important;/s);
  assert.match(PRINT_LAYOUT_CSS, /\.erp-print-sheet\s*\{[^}]*page-break-after:\s*auto\s*!important;[^}]*break-after:\s*auto\s*!important;/s);
  assert.match(PRINT_LAYOUT_CSS, /\.erp-print-sheet:not\(:last-child\)\s*\{[^}]*page-break-after:\s*always\s*!important;[^}]*break-after:\s*page\s*!important;/s);
  assert.doesNotMatch(PRINT_LAYOUT_CSS, /\.erp-print-sheet:last-child/);
});
