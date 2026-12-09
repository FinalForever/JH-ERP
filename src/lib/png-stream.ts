import { Zlib } from 'fflate';

export type PngBytes = Uint8Array<ArrayBuffer>;
export type RasterBytes = Uint8Array<ArrayBufferLike> | Uint8ClampedArray<ArrayBufferLike>;

export interface PngRasterSegment {
  width: number;
  height: number;
  readRows: (y: number, rowCount: number) => Promise<RasterBytes>;
  /** Release page-sized resources after the segment is encoded or when encoding fails. */
  dispose?: () => void;
}

const PNG_SIGNATURE: PngBytes = new Uint8Array(new ArrayBuffer(8));
PNG_SIGNATURE.set([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_MAX_DIMENSION = 0x7fffffff;
// Larger bounded batches avoid thousands of tiny async writes on long exports
// while keeping each intermediate scanline buffer near 1 MiB.
const DEFLATE_BATCH_BYTES = 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function ownedBytes(bytes: RasterBytes): PngBytes {
  const result: PngBytes = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  result.set(bytes);
  return result;
}

function writeUint32(target: PngBytes, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function crc32(bytes: PngBytes): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: 'IHDR' | 'IDAT' | 'IEND', data: PngBytes): PngBytes {
  const chunk: PngBytes = new Uint8Array(new ArrayBuffer(12 + data.byteLength));
  writeUint32(chunk, 0, data.byteLength);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  writeUint32(chunk, 8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)));
  return chunk;
}

interface DeflateWriter {
  write: (bytes: PngBytes) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

function createDeflateWriter(pngParts: BlobPart[]): DeflateWriter {
  const appendIdat = (bytes: RasterBytes): void => {
    if (bytes.byteLength > 0) pngParts.push(pngChunk('IDAT', ownedBytes(bytes)));
  };

  if (typeof CompressionStream !== 'undefined') {
    const stream = new CompressionStream('deflate');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const readTask = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        appendIdat(value);
      }
    })();
    return {
      write: async (bytes) => {
        await writer.write(bytes);
      },
      close: async () => {
        await writer.close();
        await readTask;
      },
      abort: async () => {
        try {
          await writer.abort();
        } catch {
          // The reader may already have closed after a stream error.
        }
        await readTask.catch(() => undefined);
      },
    };
  }

  // PNG stores zlib-wrapped DEFLATE data, so use Zlib (not the raw Deflate class).
  const deflate = new Zlib({ level: 6 }, (bytes) => appendIdat(bytes));
  return {
    write: async (bytes) => {
      deflate.push(bytes, false);
    },
    close: async () => {
      deflate.push(new Uint8Array(new ArrayBuffer(0)), true);
    },
    abort: async () => undefined,
  };
}

/**
 * Encodes same-width RGBA raster segments into one PNG without allocating a canvas
 * whose height grows with the number of pages. Each scanline uses PNG filter 0.
 */
export async function encodePngSegments(segments: readonly PngRasterSegment[]): Promise<Blob> {
  if (segments.length === 0) throw new Error('PNG 至少需要一段图像内容');
  const width = segments[0].width;
  if (!Number.isSafeInteger(width) || width < 1 || width > PNG_MAX_DIMENSION) {
    throw new Error('PNG 图像宽度无效');
  }
  const bytesPerRow = width * 4;
  if (!Number.isSafeInteger(bytesPerRow) || bytesPerRow + 1 > 0xffffffff) {
    throw new Error('PNG 图像行宽超出安全范围');
  }

  let height = 0;
  for (const segment of segments) {
    if (segment.width !== width || !Number.isSafeInteger(segment.height) || segment.height < 1) {
      throw new Error('PNG 分段尺寸不一致');
    }
    height += segment.height;
    if (!Number.isSafeInteger(height) || height > PNG_MAX_DIMENSION) {
      throw new Error('PNG 图像高度超出格式上限');
    }
  }

  const ihdr: PngBytes = new Uint8Array(new ArrayBuffer(13));
  writeUint32(ihdr, 0, width);
  writeUint32(ihdr, 4, height);
  ihdr[8] = 8; // 8-bit channels
  ihdr[9] = 6; // RGBA
  const pngParts: BlobPart[] = [PNG_SIGNATURE, pngChunk('IHDR', ihdr)];
  const compressor = createDeflateWriter(pngParts);
  const scanlineBytes = bytesPerRow + 1;
  const rowsPerBatch = Math.max(1, Math.floor(DEFLATE_BATCH_BYTES / scanlineBytes));
  const disposed = new Set<PngRasterSegment>();
  const disposeSegment = (segment: PngRasterSegment): void => {
    if (disposed.has(segment)) return;
    disposed.add(segment);
    try {
      segment.dispose?.();
    } catch {
      // Cleanup must not hide an encoding error.
    }
  };

  try {
    for (const segment of segments) {
      try {
        for (let y = 0; y < segment.height;) {
          const rowCount = Math.min(rowsPerBatch, segment.height - y);
          const rgba = await segment.readRows(y, rowCount);
          if (rgba.byteLength !== bytesPerRow * rowCount) {
            throw new Error('读取 PNG 像素数据时尺寸不匹配');
          }
          const scanlines: PngBytes = new Uint8Array(new ArrayBuffer(scanlineBytes * rowCount));
          for (let row = 0; row < rowCount; row += 1) {
            const targetOffset = row * scanlineBytes;
            scanlines[targetOffset] = 0;
            scanlines.set(rgba.subarray(row * bytesPerRow, (row + 1) * bytesPerRow), targetOffset + 1);
          }
          await compressor.write(scanlines);
          y += rowCount;
          if (y < segment.height) await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      } finally {
        disposeSegment(segment);
      }
    }
    await compressor.close();
    pngParts.push(pngChunk('IEND', new Uint8Array(new ArrayBuffer(0))));
    return new Blob(pngParts, { type: 'image/png' });
  } catch (error) {
    await compressor.abort();
    throw error;
  } finally {
    for (const segment of segments) disposeSegment(segment);
  }
}
