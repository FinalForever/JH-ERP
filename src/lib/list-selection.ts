export function isPageFullySelected(pageIds: readonly string[], selectedIds: readonly string[]): boolean {
  return pageIds.length > 0 && pageIds.every((id) => selectedIds.includes(id));
}

export function togglePageSelection(selectedIds: readonly string[], pageIds: readonly string[]): string[] {
  if (isPageFullySelected(pageIds, selectedIds)) {
    const pageIdSet = new Set(pageIds);
    return selectedIds.filter((id) => !pageIdSet.has(id));
  }
  return Array.from(new Set([...selectedIds, ...pageIds]));
}

export function toggleRowSelection(selectedIds: readonly string[], id: string): string[] {
  return selectedIds.includes(id) ? selectedIds.filter((selectedId) => selectedId !== id) : [...selectedIds, id];
}
