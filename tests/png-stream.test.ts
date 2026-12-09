import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { buildSegmentedPngZip, pngBlobToBytes, pngBlobToDataUrl, planPngExport } from '../src/lib/share-image';
import { encodePngSegments, type PngRasterSegment } from '../src/lib/png-stream';

function solidSegment(width: number, height: number, rgba: readonly [number, number, number, number]): PngRasterSegment {
  const pixels = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(rgba, offset);
  return {
    width,
    height,
    readRows: async (y, rowCount) => pixels.subarray(y * width * 4, (y + rowCount) * width * 4),
  };
}

async function decode(blob: Blob): Promise<{ width: number; height: number; pixels: Buffer }> {
  const result = await sharp(Buffer.from(await blob.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: result.info.width, height: result.info.height, pixels: result.data };
}

test('encodes multiple page segments into one PNG without changing their order or RGBA pixels', async () => {
  const blob = await encodePngSegments([
    solidSegment(2, 2, [255, 0, 0, 255]),
    solidSegment(2, 1, [0, 255, 0, 255]),
  ]);
  const image = await decode(blob);

  assert.equal(blob.type, 'image/png');
  assert.equal(image.width, 2);
  assert.equal(image.height, 3);
  assert.deepEqual([...image.pixels], [
    255, 0, 0, 255, 255, 0, 0, 255,
    255, 0, 0, 255, 255, 0, 0, 255,
    0, 255, 0, 255, 0, 255, 0, 255,
  ]);
});

test('reads tall raster segments in bounded row batches and releases each segment', async () => {
  const width = 512;
  const height = 600;
  const pixels = new Uint8Array(width * height * 4);
  const reads: Array<[number, number]> = [];
  let disposed = 0;
  const segment: PngRasterSegment = {
    width,
    height,
    readRows: async (y, rowCount) => {
      reads.push([y, rowCount]);
      return pixels.subarray(y * width * 4, (y + rowCount) * width * 4);
    },
    dispose: () => { disposed += 1; },
  };

  const blob = await encodePngSegments([segment]);
  const image = await decode(blob);
  assert.equal(image.width, width);
  assert.equal(image.height, height);
  assert.ok(reads.length > 1, 'expected encoding to split the tall segment into multiple batches');
  assert.equal(reads[0][0], 0);
  assert.equal(reads.at(-1)?.[0]! + reads.at(-1)?.[1]!, height);
  assert.equal(disposed, 1);
});

test('uses fflate when CompressionStream is unavailable', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
  try {
    Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, writable: true, value: undefined });
    const blob = await encodePngSegments([solidSegment(1, 1, [10, 20, 30, 255])]);
    const image = await decode(blob);
    assert.deepEqual([...image.pixels], [10, 20, 30, 255]);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'CompressionStream', descriptor);
    else Reflect.deleteProperty(globalThis, 'CompressionStream');
  }
});

test('rejects mismatched page widths and malformed pixel reads, cleaning up resources', async () => {
  await assert.rejects(() => encodePngSegments([
    solidSegment(2, 1, [0, 0, 0, 255]),
    solidSegment(3, 1, [0, 0, 0, 255]),
  ]), /尺寸不一致/);

  let disposed = 0;
  await assert.rejects(() => encodePngSegments([{
    width: 1,
    height: 1,
    readRows: async () => new Uint8Array([1, 2, 3]),
    dispose: () => { disposed += 1; },
  }]), /尺寸不匹配/);
  assert.equal(disposed, 1);
});

test('rejects oversized transfer payloads with an explicit no-downsampling message', async () => {
  const blob = new Blob([new Uint8Array(9)], { type: 'image/png' });
  await assert.rejects(() => pngBlobToBytes(blob, 8), /未降低分辨率/);
  await assert.rejects(() => pngBlobToDataUrl(blob, 8), /未降低分辨率/);
});

test('keeps six pages in one PNG and plans seven-page documents as six-page ZIP segments', () => {
  assert.deepEqual(planPngExport(6), { format: 'png', ranges: [{ startPage: 1, endPage: 6 }] });
  assert.deepEqual(planPngExport(7), { format: 'zip', ranges: [{ startPage: 1, endPage: 6 }, { startPage: 7, endPage: 7 }] });
  assert.deepEqual(planPngExport(40).ranges, [
    { startPage: 1, endPage: 6 }, { startPage: 7, endPage: 12 }, { startPage: 13, endPage: 18 },
    { startPage: 19, endPage: 24 }, { startPage: 25, endPage: 30 }, { startPage: 31, endPage: 36 }, { startPage: 37, endPage: 40 },
  ]);
  assert.throws(() => planPngExport(0), /页数无效/);
});

test('packages ordered, decodable PNG segments with explicit page ranges in a ZIP', async () => {
  const firstPng = await encodePngSegments([solidSegment(2, 2, [255, 0, 0, 255])]);
  const secondPng = await encodePngSegments([solidSegment(2, 1, [0, 0, 255, 255])]);
  const archive = await buildSegmentedPngZip([
    { startPage: 1, endPage: 6, blob: firstPng },
    { startPage: 7, endPage: 7, blob: secondPng },
  ], '销售单_合成测试.png', 7);
  assert.equal(archive.type, 'application/zip');
  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['销售单_合成测试_第01-06页.png', '销售单_合成测试_第07-07页.png']);
  const first = await sharp(Buffer.from(entries['销售单_合成测试_第01-06页.png'])).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const second = await sharp(Buffer.from(entries['销售单_合成测试_第07-07页.png'])).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([first.info.width, first.info.height], [2, 2]);
  assert.deepEqual([second.info.width, second.info.height], [2, 1]);
  assert.deepEqual([...first.data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...second.data.subarray(0, 4)], [0, 0, 255, 255]);
  await assert.rejects(() => buildSegmentedPngZip([
    { startPage: 1, endPage: 5, blob: firstPng },
    { startPage: 7, endPage: 7, blob: secondPng },
  ], 'bad', 7), /页码不连续/);
});

test('accepts a generated ZIP above the previous 48 MiB limit and below the new 64 MiB cap', async () => {
  const sizedBlob = (size: number) => ({ size, arrayBuffer: async () => new ArrayBuffer(size) }) as unknown as Blob;
  const archive = await buildSegmentedPngZip([
    { startPage: 1, endPage: 1, blob: sizedBlob(25 * 1024 * 1024) },
    { startPage: 2, endPage: 2, blob: sizedBlob(26 * 1024 * 1024) },
  ], 'above-old-limit', 2);
  assert.ok(archive.size > 48 * 1024 * 1024, `expected >48 MiB, got ${archive.size}`);
  assert.ok(archive.size <= 64 * 1024 * 1024, `expected <=64 MiB, got ${archive.size}`);
});

test('rejects oversized ZIP estimates before reading later segment buffers', async () => {
  let laterSegmentRead = false;
  const firstBlob = { size: 33 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Blob;
  const laterBlob = {
    size: 32 * 1024 * 1024,
    arrayBuffer: async () => {
      laterSegmentRead = true;
      return new ArrayBuffer(0);
    },
  } as unknown as Blob;

  await assert.rejects(() => buildSegmentedPngZip([
    { startPage: 1, endPage: 1, blob: firstBlob },
    { startPage: 2, endPage: 2, blob: laterBlob },
  ], 'oversized', 2), /超过 64 MB/);
  assert.equal(laterSegmentRead, false);
});

test('preserves export-only page dividers and keeps print/PDF layout rules separate', () => {
  const share = readFileSync('src/lib/share-image.ts', 'utf8');
  const printLayout = readFileSync('src/lib/print-layout.ts', 'utf8');
  const desktopMain = readFileSync('desktop/main.js', 'utf8');
  const desktopPreload = readFileSync('desktop/preload.js', 'utf8');
  const androidPlugin = readFileSync('mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java', 'utf8');
  const iosPlugin = readFileSync('mobile/ios/App/App/JHNativePlugin.swift', 'utf8');
  assert.match(share, /pixelRatio: 2/);
  assert.match(share, /borderTop: '1px dashed #d1d5db'/);
  assert.match(share, /divider\.dataset\.imageExportPageDivider/);
  assert.match(share, /toCanvas\(clone, HD_PNG_OPTIONS\)/);
  assert.match(share, /encodePngSegments\(segments\)/);
  assert.match(share, /captureHost\.dataset\.imageExportHost/);
  assert.match(share, /MAX_IMAGE_EXPORT_PAGES_PER_FILE = 6/);
  assert.match(share, /planPngExport\(pageCount\)/);
  assert.match(share, /buildSegmentedPngZip\(segments, baseName, pageCount\)/);
  assert.match(printLayout, /\.erp-print-sheet:not\(:last-child\)/);
  assert.doesNotMatch(printLayout, /imageExportPageDivider/);
  assert.match(share, /MAX_TRANSFERABLE_PNG_BYTES = 64 \* 1024 \* 1024/);
  assert.match(desktopMain, /MAX_DESKTOP_PNG_BYTES = 64 \* 1024 \* 1024/);
  assert.match(androidPlugin, /MAX_FILE_BYTES = 64 \* 1024 \* 1024/);
  assert.match(iosPlugin, /maxFileBytes = 64 \* 1024 \* 1024/);
  assert.match(desktopMain, /copy-image-png-bytes/);
  assert.match(desktopMain, /save-image-png-bytes/);
  assert.match(desktopMain, /save-image-zip-bytes/);
  assert.match(desktopMain, /safeZipBytes/);
  assert.match(desktopPreload, /copyImagePngBytes/);
  assert.match(desktopPreload, /saveImagePngBytes/);
  assert.match(desktopPreload, /saveImageZipBytes/);
});
