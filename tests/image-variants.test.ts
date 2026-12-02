import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { getImageVariantUrl } from '../src/lib/image-variant-url';
import {
  createImageVariantBuffer,
  getOrCreateImageVariant,
  parseImageVariantWidth,
  selectImageVariantFormat,
} from '../src/lib/image-variants';

test('image variants: only allow explicitly supported output widths', () => {
  assert.equal(parseImageVariantWidth('160'), 160);
  assert.equal(parseImageVariantWidth('1280'), 1280);
  assert.equal(parseImageVariantWidth('159'), null);
  assert.equal(parseImageVariantWidth('160.5'), null);
  assert.equal(parseImageVariantWidth('1e2'), null);
  assert.equal(parseImageVariantWidth(null), null);
});

test('image variants: negotiate only formats the browser explicitly accepts', () => {
  assert.equal(selectImageVariantFormat('image/avif,image/webp,image/*,*/*;q=0.8'), 'avif');
  assert.equal(selectImageVariantFormat('image/webp,*/*;q=0.8'), 'webp');
  assert.equal(selectImageVariantFormat('image/avif;q=0.4,image/webp;q=0.9'), 'webp');
  assert.equal(selectImageVariantFormat('image/avif;q=0,image/webp;q=0'), null);
  assert.equal(selectImageVariantFormat(null), null);
});

test('image variants: produce correctly sized WebP and AVIF buffers', async () => {
  const source = await sharp({
    create: { width: 400, height: 240, channels: 4, background: { r: 20, g: 120, b: 200, alpha: 1 } },
  }).png().toBuffer();

  for (const format of ['webp', 'avif'] as const) {
    const output = await createImageVariantBuffer(source, 160, format);
    assert.ok(output);
    const metadata = await sharp(output).metadata();
    assert.equal(metadata.format, format === 'avif' ? 'heif' : 'webp');
    if (format === 'avif') {
      assert.equal(metadata.mediaType, 'image/avif');
      assert.equal(metadata.compression, 'av1');
    }
    assert.equal(metadata.width, 160);
    assert.equal(metadata.height, 96);
  }
});

test('image variants: cache outputs by tenant, filename, width and format', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'jh-erp-image-variant-test-'));
  const oldUploadDir = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = cacheRoot;
  const filename = '12345678-1234-1234-1234-123456789abc.png';
  const source = await sharp({
    create: { width: 320, height: 200, channels: 3, background: { r: 180, g: 80, b: 35 } },
  }).png().toBuffer();

  try {
    const tenantAFirst = await getOrCreateImageVariant(source, 'jh_t_image_a123', filename, 160, 'webp');
    const tenantASecond = await getOrCreateImageVariant(source, 'jh_t_image_a123', filename, 160, 'webp');
    const tenantBFirst = await getOrCreateImageVariant(source, 'jh_t_image_b123', filename, 160, 'webp');
    assert.equal(tenantAFirst.cache, 'MISS');
    assert.equal(tenantASecond.cache, 'HIT');
    assert.equal(tenantBFirst.cache, 'MISS');
    assert.deepEqual(tenantASecond.buffer, tenantAFirst.buffer);
    assert.equal(tenantAFirst.mime, 'image/webp');
  } finally {
    if (oldUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = oldUploadDir;
    await fs.rm(cacheRoot, { recursive: true, force: true });
  }
});

test('image variant URL helper: sizes only local upload paths and leaves QR/external/print sources unchanged', () => {
  const local = '/api/uploads/12345678-1234-1234-1234-123456789abc.jpg';
  assert.equal(getImageVariantUrl(local, 130), `${local}?w=160`);
  assert.equal(getImageVariantUrl('data:image/png;base64,abcd', 128), 'data:image/png;base64,abcd');
  assert.equal(getImageVariantUrl('https://cdn.example.test/image.jpg', 128), 'https://cdn.example.test/image.jpg');
  assert.equal(getImageVariantUrl('/api/uploads/not-a-uuid.png', 128), '/api/uploads/not-a-uuid.png');
});
