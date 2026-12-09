export function ensureMinimumRowsAndTrailingBlank<T>(
  rows: readonly T[],
  minimumRows: number,
  isBlank: (row: T) => boolean,
  createBlankRow: (index: number) => T,
): T[] {
  const next = [...rows];
  while (next.length < minimumRows) next.push(createBlankRow(next.length));
  if (next.length > 0 && !isBlank(next[next.length - 1])) next.push(createBlankRow(next.length));
  return next;
}

export function ensureBlankRowImmediatelyBelow<T>(
  rows: readonly T[],
  editedIndex: number,
  isBlank: (row: T) => boolean,
  createBlankRow: (index: number) => T,
): T[] {
  if (editedIndex < 0 || editedIndex >= rows.length || editedIndex !== rows.length - 1 || isBlank(rows[editedIndex])) {
    return rows as T[];
  }
  if (editedIndex + 1 < rows.length && isBlank(rows[editedIndex + 1])) {
    return rows as T[];
  }
  const next = [...rows];
  next.splice(editedIndex + 1, 0, createBlankRow(editedIndex + 1));
  return next;
}

export function insertBlankRowImmediatelyBelow<T>(
  rows: readonly T[],
  focusedIndex: number,
  blankRow: T,
): T[] {
  const next = [...rows];
  const insertionIndex = focusedIndex >= 0 && focusedIndex < rows.length
    ? focusedIndex + 1
    : rows.length;
  next.splice(insertionIndex, 0, blankRow);
  return next;
}
