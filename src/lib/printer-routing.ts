import type { PrintDocType, PrintPaperType, PrintTemplateRecord } from './print-template';

export const PAPER_PRINTER_CATEGORIES = ['A4', 'NEEDLE', 'RECEIPT', 'LABEL'] as const;
export type PaperPrinterCategory = (typeof PAPER_PRINTER_CATEGORIES)[number];
export type PaperPrinterMappings = Partial<Record<PaperPrinterCategory, string>>;

export const PAPER_PRINTER_CATEGORY_LABELS: Record<PaperPrinterCategory, string> = {
  A4: '通用打印机（A4）',
  NEEDLE: '针式打印机（一/二/三等分）',
  RECEIPT: '小票打印机（80mm）',
  LABEL: '标签打印机（商品标签）',
};

type PrintableTemplate = Pick<PrintTemplateRecord, 'docType' | 'paperType' | 'widthMm' | 'heightMm'>;

export function inferPaperPrinterCategory(template: PrintableTemplate): PaperPrinterCategory {
  if (template.docType === 'PRODUCT_LABEL') return 'LABEL';

  switch (template.paperType as PrintPaperType) {
    case 'A4':
      return 'A4';
    case 'HALF':
    case 'FULL':
    case 'THIRD':
      return 'NEEDLE';
    case 'RECEIPT_80':
      return 'RECEIPT';
    case 'CUSTOM': {
      const width = Number.isFinite(template.widthMm) ? Math.max(0, template.widthMm) : 0;
      const height = Number.isFinite(template.heightMm) ? Math.max(0, template.heightMm) : 0;
      const shorterSide = Math.min(width, height);
      const longerSide = Math.max(width, height);

      if (shorterSide <= 100) return 'RECEIPT';
      if (width >= 180 && height >= 180) return 'A4';
      if (longerSide >= 180) return 'NEEDLE';
      return 'A4';
    }
    default:
      return 'A4';
  }
}

export function resolvePrinterForTemplate(
  template: PrintableTemplate,
  mappings: PaperPrinterMappings,
  availablePrinters: readonly { name: string }[],
  fallbackPrinter = ''
): string {
  const availableNames = new Set(availablePrinters.map((printer) => printer.name));
  const configured = mappings[inferPaperPrinterCategory(template)];
  if (configured && availableNames.has(configured)) return configured;
  if (fallbackPrinter && availableNames.has(fallbackPrinter)) return fallbackPrinter;
  return availablePrinters[0]?.name || '';
}

export type PrinterRoutingDocType = PrintDocType;
