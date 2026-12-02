export function normalizeBarcode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized || null;
}

/** Normalize every string-valued JSON property whose key contains "barcode". */
export function normalizeBarcodeFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeBarcodeFields);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      key.toLowerCase().includes('barcode') && typeof child === 'string'
        ? normalizeBarcode(child)
        : normalizeBarcodeFields(child),
    ])
  );
}
