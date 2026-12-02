import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPdfCsp, sanitizePdfHtml, sanitizePdfStyleSheet } from '../src/lib/pdf-sanitize';
import { PRINT_LAYOUT_CSS } from '../src/lib/print-layout';

test('pdf sanitizer strips unclosed frames, embeds, meta refresh and unquoted handlers', () => {
  const payloads = [
    '<iframe src="file:///etc/hostname">',
    '<IFRAME SRC=file:///etc/hostname>',
    '<object data="file:///etc/hostname"></object>',
    '<embed src="http://169.254.169.254/">',
    '<meta http-equiv="refresh" content="0;url=file:///etc/hostname">',
    '<link rel="stylesheet" href="http://internal/">',
    '<base href="file:///">',
    '<script>alert(1)',
  ];
  for (const p of payloads) {
    const out = sanitizePdfHtml(p).toLowerCase();
    assert.ok(!/<(iframe|object|embed|meta|link|base|script)/.test(out), `${p} => ${out}`);
  }
  assert.ok(!/onerror/i.test(sanitizePdfHtml('<img src=x onerror=fetch("http://x")>')));
  assert.ok(!/javascript:/i.test(sanitizePdfHtml('<a href="javascript:alert(1)">x</a>')));
});

test('pdf sanitizer keeps normal print markup and data images', () => {
  const html = '<div class="erp-print-sheet" style="width:241mm"><table><tr><td>正常内容</td></tr></table><img src="data:image/png;base64,AAAA"></div>';
  assert.equal(sanitizePdfHtml(html), '<div class="erp-print-sheet"><table><tr><td>正常内容</td></tr></table><img src="data:image/png;base64,AAAA"></div>');
  assert.equal(sanitizePdfHtml('<style>.x{color:red}</style><p style="color:red">x</p>'), '<p>x</p>');
  const nonce = 'Y3VlLXNlY3VyZS1ub25jZS0xMjM0';
	  const csp = buildPdfCsp(nonce);
	  assert.match(csp, /default-src 'none'/);
	  assert.match(csp, /script-src 'none'/);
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
