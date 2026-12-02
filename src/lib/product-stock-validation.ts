export function hasForbiddenNegativeStock(values: readonly unknown[], allowNegativeStock: boolean): boolean {
  if (allowNegativeStock) return false;
  return values.some((value) => {
    const numeric = typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
    return Number.isFinite(numeric) && numeric < 0;
  });
}

/** Normalize an explicitly supplied stock value; null means it is not a finite numeric input. */
export function toFiniteProductStockNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export function toProductStockNumber(value: string): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}
