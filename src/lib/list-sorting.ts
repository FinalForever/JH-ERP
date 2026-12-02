export type SortDirection = 'asc' | 'desc';

export function getDateRangeForLastDays(days: number, now = new Date()): { startDate: string; endDate: string } {
  const dayCount = Math.max(1, Math.floor(days));
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  start.setDate(start.getDate() - dayCount + 1);
  const format = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { startDate: format(start), endDate: format(end) };
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  const leftEmpty = left === null || left === undefined || left === '';
  const rightEmpty = right === null || right === undefined || right === '';
  if (leftEmpty || rightEmpty) return leftEmpty ? (rightEmpty ? 0 : 1) : -1;
  if (left instanceof Date || right instanceof Date) {
    const a = left instanceof Date ? left.getTime() : new Date(String(left)).getTime();
    const b = right instanceof Date ? right.getTime() : new Date(String(right)).getTime();
    return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0);
  }
  if (typeof left === 'number' || typeof right === 'number' || typeof left === 'bigint' || typeof right === 'bigint') {
    const a = Number(left);
    const b = Number(right);
    return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0);
  }
  if (typeof left === 'boolean' && typeof right === 'boolean') return Number(left) - Number(right);
  return collator.compare(String(left), String(right));
}

/** Stable application-side sorting for decrypted fields and deterministic pagination. Empty values stay last in either direction. */
export function sortListItems<T>(
  items: readonly T[],
  getValue: (item: T) => unknown,
  direction: SortDirection
): T[] {
  const sign = direction === 'asc' ? 1 : -1;
  return items
    .map((item, index) => ({ item, index, value: getValue(item) }))
    .sort((a, b) => {
      const comparison = compareValues(a.value, b.value);
      if (comparison === 0) return a.index - b.index;
      const aEmpty = a.value === null || a.value === undefined || a.value === '';
      const bEmpty = b.value === null || b.value === undefined || b.value === '';
      if (aEmpty || bEmpty) return aEmpty ? 1 : -1;
      return comparison * sign;
    })
    .map(({ item }) => item);
}
