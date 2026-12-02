export const PRINT_LAYOUT_CSS = `
#erp-print-area {
  display: block !important;
  height: auto !important;
  gap: 0 !important;
}
.erp-print-sheet {
  position: relative !important;
  display: block !important;
  overflow: hidden !important;
  box-shadow: none !important;
  border: none !important;
  margin: 0 !important;
  page-break-after: auto !important;
  break-after: auto !important;
  page-break-inside: avoid !important;
  break-inside: avoid !important;
}
.erp-print-sheet:not(:last-child) {
  page-break-after: always !important;
  break-after: page !important;
}
`;
