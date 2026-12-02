export function stepVariantPickerIndex(currentIndex: number, step: -1 | 1, optionCount: number): number {
  if (optionCount <= 0) return -1;
  const current = Math.min(Math.max(Math.trunc(currentIndex), 0), optionCount - 1);
  return Math.min(Math.max(current + step, 0), optionCount - 1);
}
