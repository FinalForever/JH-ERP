export const IMAGE_VARIANT_WIDTHS = [48, 72, 96, 128, 160, 240, 320, 480, 640, 960, 1280] as const;
export type ImageVariantWidth = (typeof IMAGE_VARIANT_WIDTHS)[number];
export type ImageVariantFormat = 'avif' | 'webp';
