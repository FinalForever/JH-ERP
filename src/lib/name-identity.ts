export function normalizeUniqueName(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('zh-CN');
}

export function hasNameConflict(candidate: unknown, existingNames: unknown[]): boolean {
  const normalized = normalizeUniqueName(candidate);
  if (!normalized) return false;
  return existingNames.some((name) => normalizeUniqueName(name) === normalized);
}
