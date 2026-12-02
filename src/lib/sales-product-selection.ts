export interface SalesProductSelectionIdentity {
  id: string;
  spec?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
}

export interface ExistingSalesProductRowIdentity {
  productId: string | null;
  spec: string;
  skuCode: string;
  barcode: string;
}

/**
 * Returns an existing row only for the configured exact-barcode scan merge path.
 * Manual product selection must never collapse a second row into an existing one.
 * Multi-spec items are compared by their concrete variant identity, not just productId.
 */
export function findScannedDuplicateSalesRowIndex(
  rows: readonly ExistingSalesProductRowIdentity[],
  currentRowIndex: number,
  selected: SalesProductSelectionIdentity,
  searchInput: string,
  mergeSameProductOnScan: boolean
): number {
  const scannedBarcode = searchInput.trim();
  const selectedBarcode = selected.barcode?.trim() || '';
  if (!mergeSameProductOnScan || !scannedBarcode || scannedBarcode !== selectedBarcode) return -1;

  const selectedSpec = selected.spec || '';
  const selectedSkuCode = selected.skuCode || '';
  return rows.findIndex(
    (row, index) =>
      index !== currentRowIndex &&
      row.productId === selected.id &&
      (row.spec || '') === selectedSpec &&
      (row.skuCode || '') === selectedSkuCode &&
      (row.barcode || '') === selectedBarcode
  );
}
