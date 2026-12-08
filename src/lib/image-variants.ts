import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { getFallbackUploadDir, getUploadDir, isSafeUploadFilename } from './upload';
import { isValidTenantSchema } from './prisma';
import { IMAGE_VARIANT_WIDTHS, ImageVariantFormat, ImageVariantWidth } from './image-variant-constants';

export type ImageVariantResult = {
  buffer: Buffer;
  mime: 'image/avif' | 'image/webp' | 'image/jpeg' | 'image/png';
  cache: 'HIT' | 'MISS' | 'BYPASS';
};

const MAX_IMAGE_PIXELS = 40_000_000;

export function parseImageVariantWidth(raw: string | null): ImageVariantWidth | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const width = Number(raw);
  return IMAGE_VARIANT_WIDTHS.includes(width as ImageVariantWidth) ? (width as ImageVariantWidth) : null;
}

export function selectImageVariantFormat(accept: string | null): ImageVariantFormat | null {
  if (!accept) return null;
  const qualities = new Map<ImageVariantFormat, number>();
  for (const entry of accept.toLowerCase().split(',')) {
    const [mediaType, ...parameters] = entry.trim().split(';');
    if (mediaType !== 'image/avif' && mediaType !== 'image/webp') continue;
    const qParameter = parameters.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const quality = qParameter ? Number(qParameter.slice(2)) : 1;
    if (Number.isFinite(quality) && quality > 0 && quality <= 1) {
      qualities.set(mediaType === 'image/avif' ? 'avif' : 'webp', quality);
    }
  }
  const avifQuality = qualities.get('avif');
  const webpQuality = qualities.get('webp');
  if (avifQuality !== undefined && avifQuality >= (webpQuality ?? 0)) return 'avif';
  if (webpQuality !== undefined) return 'webp';
  return null;
}

function cacheDirectories(tenantSchema: string): string[] {
  if (!isValidTenantSchema(tenantSchema)) throw new Error('无效租户 Schema');
  return [
    path.join(getUploadDir(), tenantSchema, '.image-cache'),
    path.join(os.tmpdir(), 'jh-erp-image-cache', tenantSchema),
    path.join(getFallbackUploadDir(), tenantSchema, '.image-cache'),
  ];
}

function cacheFilename(filename: string, width: ImageVariantWidth, format: ImageVariantFormat): string {
  if (!isSafeUploadFilename(filename) || filename.toLowerCase().endsWith('.pdf')) {
    throw new Error('无效图片文件名');
  }
  return `${filename}.${width}.${format}`;
}

export async function deleteImageVariantCache(tenantSchema: string, filename: string): Promise<void> {
  if (!isSafeUploadFilename(filename) || filename.toLowerCase().endsWith('.pdf')) return;
  const directories = cacheDirectories(tenantSchema);
  await Promise.all(directories.flatMap((directory) =>
    IMAGE_VARIANT_WIDTHS.flatMap((width) => (['avif', 'webp'] as const).map(async (format) => {
      await fs.rm(path.join(directory, cacheFilename(filename, width, format)), { force: true });
    }))
  ));
}

function mimeForFormat(format: ImageVariantFormat): 'image/avif' | 'image/webp' {
  return format === 'avif' ? 'image/avif' : 'image/webp';
}

export async function createImageVariantBuffer(
  source: Buffer,
  width: ImageVariantWidth,
  format: ImageVariantFormat
): Promise<Buffer | null> {
  const input = sharp(source, { limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true });
  const metadata = await input.metadata();
  if (!metadata.width || !metadata.height) throw new Error('无法读取图片尺寸');
  if (!['jpeg', 'png', 'webp'].includes(metadata.format || '')) throw new Error('不支持的图片格式');
  // 保留动画 WebP 的原始帧，不把动图静默转换为单帧图片。
  if (metadata.pages && metadata.pages > 1) return null;

  const pipeline = sharp(source, { limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true })
    .rotate()
    .resize({ width, fit: 'inside', withoutEnlargement: true });
  if (format === 'avif') return pipeline.avif({ quality: 62, effort: 4 }).toBuffer();
  return pipeline.webp({ quality: 78, effort: 4 }).toBuffer();
}

async function writeCachedVariant(directories: string[], filename: string, buffer: Buffer): Promise<void> {
  for (const directory of directories) {
    let temporaryPath: string | undefined;
    try {
      await fs.mkdir(directory, { recursive: true });
      const cachePath = path.join(directory, filename);
      temporaryPath = `${cachePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(temporaryPath, buffer, { flag: 'wx' });
      await fs.rename(temporaryPath, cachePath);
      return;
    } catch {
      if (temporaryPath) await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
  // 缓存不可写时仍返回已生成的图片；缓存仅用于提速，不影响访问与租户隔离。
}

export async function getOrCreateImageVariant(
  source: Buffer,
  tenantSchema: string,
  filename: string,
  width: ImageVariantWidth,
  format: ImageVariantFormat
): Promise<ImageVariantResult> {
  const directories = cacheDirectories(tenantSchema);
  const variantFilename = cacheFilename(filename, width, format);
  for (const directory of directories) {
    try {
      const buffer = await fs.readFile(path.join(directory, variantFilename));
      return { buffer, mime: mimeForFormat(format), cache: 'HIT' };
    } catch {
      // Cache miss or unavailable directory: try other tenant-scoped cache roots.
    }
  }

  const buffer = await createImageVariantBuffer(source, width, format);
  if (!buffer) {
    const originalMime = path.extname(filename).toLowerCase() === '.jpg' ? 'image/jpeg' :
      path.extname(filename).toLowerCase() === '.png' ? 'image/png' : 'image/webp';
    return { buffer: source, mime: originalMime, cache: 'BYPASS' };
  }
  await writeCachedVariant(directories, variantFilename, buffer);
  return { buffer, mime: mimeForFormat(format), cache: 'MISS' };
}
