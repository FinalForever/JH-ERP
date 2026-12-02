export interface WorkspaceTabKey {
  key: string;
}

/** Insert or reposition a tab immediately after its source; unparented new tabs append. */
export function insertWorkspaceTab<T extends WorkspaceTabKey>(tabs: readonly T[], tab: T, parentKey?: string): T[] {
  const unique: T[] = [];
  const seen = new Set<string>();
  for (const item of tabs) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    unique.push(item);
  }

  const home = unique.find((item) => item.key === 'home');
  const ordered = home ? [home, ...unique.filter((item) => item.key !== 'home')] : unique;
  const existing = ordered.find((item) => item.key === tab.key);
  const tabToInsert = existing || tab;

  if (tab.key === 'home') {
    return [tabToInsert, ...ordered.filter((item) => item.key !== 'home')];
  }
  if (!parentKey || parentKey === tab.key) {
    return existing ? ordered : [...ordered, tab];
  }

  const withoutTarget = ordered.filter((item) => item.key !== tab.key);
  const parentIndex = withoutTarget.findIndex((item) => item.key === parentKey);
  if (parentIndex < 0) {
    return existing ? ordered : [...ordered, tab];
  }

  // Home stays pinned first while its children are inserted directly after it.
  const insertionIndex = parentKey === 'home' ? 1 : parentIndex + 1;
  return [...withoutTarget.slice(0, insertionIndex), tabToInsert, ...withoutTarget.slice(insertionIndex)];
}
