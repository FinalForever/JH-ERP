import assert from 'node:assert/strict';
import { createHash, randomFillSync } from 'node:crypto';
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

async function sixPageNoisePng(firstPage: number): Promise<{
  blob: Blob;
  width: number;
  height: number;
  pageHeight: number;
  sha256: string;
}> {
  const width = 4096;
  const pageHeight = 370;
  const height = pageHeight * 6;
  const pixels = Buffer.allocUnsafe(width * height * 4);
  randomFillSync(pixels);
  for (let pageOffset = 0; pageOffset < 6; pageOffset += 1) {
    const page = firstPage + pageOffset;
    const marker = Buffer.from([0x4a, page, 255 - page, 255]);
    const rowStart = pageOffset * pageHeight * width * 4;
    for (let repeat = 0; repeat < 16; repeat += 1) pixels.set(marker, rowStart + repeat * marker.length);
  }
  const sha256 = createHash('sha256').update(pixels).digest('hex');
  const png = await sharp(pixels, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 0, adaptiveFiltering: false })
    .toBuffer();
  return { blob: new Blob([png], { type: 'image/png' }), width, height, pageHeight, sha256 };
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
  const longPlan = planPngExport(125);
  assert.equal(longPlan.ranges.length, 21);
  assert.deepEqual(longPlan.ranges.slice(-2), [
    { startPage: 115, endPage: 120 },
    { startPage: 121, endPage: 125 },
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

test('exports and fully decodes an ordered 65.1 MiB+ ZIP with six-page boundaries and no duplicate or missing pages', async () => {
  const first = await sixPageNoisePng(1);
  const second = await sixPageNoisePng(7);
  const archive = await buildSegmentedPngZip([
    { startPage: 1, endPage: 6, blob: first.blob },
    { startPage: 7, endPage: 12, blob: second.blob },
  ], 'above-65.1-MiB', 12);
  assert.ok(archive.size > 65.1 * 1024 * 1024, `expected >65.1 MiB, got ${(archive.size / 1024 / 1024).toFixed(2)} MiB`);

  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  const expectedNames = [
    'above-65.1-MiB_第01-06页.png',
    'above-65.1-MiB_第07-12页.png',
  ];
  assert.deepEqual(Object.keys(entries), expectedNames, 'ZIP entry order and inclusive page boundaries must be exact');

  for (const [index, source] of [first, second].entries()) {
    const decoded = await sharp(Buffer.from(entries[expectedNames[index]]))
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([decoded.info.width, decoded.info.height], [source.width, source.height]);
    assert.equal(createHash('sha256').update(decoded.data).digest('hex'), source.sha256, 'all PNG pixel bytes must survive ZIP packaging');
    for (let pageOffset = 0; pageOffset < 6; pageOffset += 1) {
      const page = index * 6 + pageOffset + 1;
      const pixelOffset = pageOffset * source.pageHeight * source.width * 4;
      assert.deepEqual([...decoded.data.subarray(pixelOffset, pixelOffset + 4)], [0x4a, page, 255 - page, 255], `page ${page} marker must appear at the expected position`);
    }
  }
});

test('preserves export-only page dividers and keeps print/PDF layout rules separate', () => {
  const share = readFileSync('src/lib/share-image.ts', 'utf8');
  const printLayout = readFileSync('src/lib/print-layout.ts', 'utf8');
  const desktopMain = readFileSync('desktop/main.js', 'utf8');
  const desktopPreload = readFileSync('desktop/preload.js', 'utf8');
  const desktopZipTransfer = readFileSync('desktop/zip-transfer.js', 'utf8');
  const mobileBridge = readFileSync('src/lib/mobile-bridge.ts', 'utf8');
  const androidPlugin = readFileSync('mobile/android/app/src/main/java/com/jherp/mobile/JHNativePlugin.java', 'utf8');
  const iosPlugin = readFileSync('mobile/ios/App/App/JHNativePlugin.swift', 'utf8');
  assert.match(share, /pixelRatio: 2/);
  assert.match(share, /borderTop: '1px dashed #d1d5db'/);
  assert.match(share, /divider\.dataset\.imageExportPageDivider/);
  assert.match(share, /const clone = element\.cloneNode\(false\) as HTMLElement/);
  assert.match(share, /clone\.appendChild\(sourceSheets\[startIndex \+ index\]\.cloneNode\(true\)\)/);
  assert.match(share, /clone\.replaceChildren\(\)/);
  assert.match(share, /dimensions\.push\(pixelSize\(clone\)\)/);
  assert.match(share, /const capturedSize = pixelSize\(clone\)/);
  assert.match(share, /capturedSize\.width !== size\.width \|\| capturedSize\.height !== size\.height/);
  assert.match(share, /toCanvas\(clone, HD_PNG_OPTIONS\)/);
  assert.match(share, /captured\.width !== size\.width \|\| captured\.height !== size\.height/);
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
  assert.match(desktopMain, /MAX_DESKTOP_ZIP_TRANSFER_BYTES = 1024 \* 1024 \* 1024/);
  assert.match(mobileBridge, /MAX_MOBILE_ZIP_TRANSFER_BYTES = 1024 \* 1024 \* 1024/);
  assert.match(mobileBridge, /if \(!result\?\.ok\) throw new Error/);
  assert.match(desktopPreload, /copyImagePngBytes/);
  assert.match(desktopPreload, /saveImagePngBytes/);
  assert.match(desktopPreload, /saveImageZipBytes/);
  assert.match(desktopZipTransfer, /for \(let offset = 0; offset < bytes\.byteLength; offset \+= chunkBytes\)/);
  assert.match(desktopMain, /sequence !== session\.nextSequence/);
  assert.match(androidPlugin, /MAX_ZIP_TRANSFER_BYTES = 1024L \* 1024L \* 1024L/);
  assert.match(androidPlugin, /MAX_ZIP_CHUNK_BYTES = 1024 \* 1024/);
  assert.match(iosPlugin, /maxZipTransferBytes = 1024 \* 1024 \* 1024/);
  assert.match(iosPlugin, /maxZipChunkBytes = 1024 \* 1024/);
  assert.match(iosPlugin, /zipTransferQueue = DispatchQueue/);
});
