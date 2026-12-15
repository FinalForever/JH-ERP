import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fetchAuthorizedUploadImageDataUrl, resolveSameOriginUploadImageUrl } from '../src/lib/export-html-images';

const exportImages = readFileSync('src/lib/export-html-images.ts', 'utf8');
const printModal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
const main = readFileSync('desktop/main.js', 'utf8');
const origin = 'https://erp.example.test';

test('only same-origin image upload endpoints are eligible for authenticated embedding', () => {
  assert.equal(resolveSameOriginUploadImageUrl('/api/uploads/123.png', origin)?.href, `${origin}/api/uploads/123.png`);
  assert.equal(resolveSameOriginUploadImageUrl('https://evil.example/api/uploads/123.png', origin), null);
  assert.equal(resolveSameOriginUploadImageUrl('/api/settings?scope=private', origin), null);
  assert.equal(resolveSameOriginUploadImageUrl('/api/uploads/../settings', origin), null);
});

test('authorized image fetch uses same-origin cookies, refuses redirects, and embeds only image bytes', async () => {
  let receivedInit: RequestInit | undefined;
  const result = await fetchAuthorizedUploadImageDataUrl(
    new URL('/api/uploads/123.png', origin),
    origin,
    async (_input, init) => {
      receivedInit = init;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } });
    },
  );
  assert.equal(result.dataUrl, 'data:image/png;base64,AQID');
  assert.equal(result.byteLength, 3);
  assert.equal(receivedInit?.credentials, 'same-origin');
  assert.equal(receivedInit?.redirect, 'error');
  assert.equal(receivedInit?.cache, 'no-store');
});

test('permission failures, non-image responses, and off-origin URLs fail closed', async () => {
  await assert.rejects(
    fetchAuthorizedUploadImageDataUrl(new URL('/api/uploads/123.png', origin), origin, async () => new Response('no', { status: 403 })),
    /HTTP 403.*未生成 PDF/,
  );
  await assert.rejects(
    fetchAuthorizedUploadImageDataUrl(new URL('/api/uploads/123.png', origin), origin, async () => new Response('not an image', { status: 200, headers: { 'Content-Type': 'text/html' } })),
    /格式不受支持.*未生成 PDF/,
  );
  await assert.rejects(
    fetchAuthorizedUploadImageDataUrl(new URL('https://evil.example/api/uploads/123.png'), origin, async () => { throw new Error('must not fetch'); }),
    /非同源/,
  );
});

test('Windows PDF path embeds upload images before IPC; a failed fetch is surfaced instead of silently exporting blanks', () => {
  assert.match(printModal, /inlineSameOriginUploadImages\(serializedSnapshot, window\.location\.origin\)/);
  assert.match(printModal, /serializeElementWithComputedStyles\(targetNode\)/);
  assert.match(exportImages, /credentials: 'same-origin'/);
  assert.match(exportImages, /redirect: 'error'/);
  assert.match(exportImages, /读取单据图片失败.*未生成 PDF/);
  // v2.1.91：HTML 闸门抽到 desktop/print-sandbox.js 的 hardenPrintHtml（CSP + 请求拦截同一套规则）
  assert.match(main, /hardenPrintHtml\(html\)/);
});
