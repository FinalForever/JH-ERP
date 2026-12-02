export interface HistoricalExportMetadata {
  ownerId: string;
  sensitivePermissions: string[];
}

export function canAccessHistoricalExport(input: {
  role: string;
  userId: string;
  permissions?: Record<string, boolean> | null;
  metadata: HistoricalExportMetadata | null;
}): boolean {
  if (input.role === 'ADMIN') return true;
  if (!input.metadata || input.metadata.ownerId !== input.userId) return false;
  return input.metadata.sensitivePermissions.every((permission) => input.permissions?.[permission] === true);
}
