/**
 * 商品图片 / 店铺 Logo 上传前处理：相机或相册选取的照片（iPhone 可能为 HEIC、十几 MB）
 * 统一缩放到长边 ≤ 1600 像素并转为 JPEG，满足服务器 /api/uploads 的格式（jpg/png/webp）与 10MB 上限。
 * PNG 默认保留透明（Logo、印章），只在超大时缩放。
 */

export const UPLOAD_MAX_SIDE = 1600;

export function fitWithin(width: number, height: number, maxSide = UPLOAD_MAX_SIDE): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const longest = Math.max(w, h);
  if (longest <= maxSide) return { width: w, height: h };
  const ratio = maxSide / longest;
  return { width: Math.max(1, Math.round(w * ratio)), height: Math.max(1, Math.round(h * ratio)) };
}

export function uploadFilename(original: string, mime: string): string {
  const base = String(original || 'image').replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'image';
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  return `${base}.${ext}`;
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片，请换一张试试')); };
    image.src = url;
  });
}

export async function prepareImageForUpload(file: File, options: { keepPng?: boolean } = {}): Promise<{ blob: Blob; filename: string }> {
  if (!/^image\//.test(file.type || 'image/')) throw new Error('请选择图片文件');
  const keepPng = Boolean(options.keepPng && file.type === 'image/png');
  const image = await loadImage(file);
  const size = fitWithin(image.naturalWidth || image.width, image.naturalHeight || image.height);
  const small = file.size <= 2 * 1024 * 1024 && /^image\/(jpeg|png|webp)$/.test(file.type) && size.width === (image.naturalWidth || image.width);
  if (small) return { blob: file, filename: uploadFilename(file.name, file.type) };
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法处理图片');
  const mime = keepPng ? 'image/png' : 'image/jpeg';
  if (mime === 'image/jpeg') { context.fillStyle = '#ffffff'; context.fillRect(0, 0, size.width, size.height); }
  context.drawImage(image, 0, 0, size.width, size.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.85));
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error('图片压缩失败');
  return { blob, filename: uploadFilename(file.name, mime) };
}
