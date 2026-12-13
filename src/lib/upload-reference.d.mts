export type UploadReferenceKind = 'image' | 'attachment';
export const IMAGE_VARIANT_WIDTHS: readonly number[];
export function normalizeUploadReference(value: unknown, kind?: UploadReferenceKind): string | null;
export function isValidImageUploadReference(value: unknown): boolean;
export function isValidAttachmentUploadReference(value: unknown): boolean;
export function getImageUploadReferenceCandidates(value: unknown): string[];
export function getUploadReferenceCandidates(value: unknown, kind?: UploadReferenceKind): string[];
