/** v2.1.21：原生打印示例版面（CI 打印测试与单元测试共用） */
import { buildNativePrintLayout, type NativePrintLayout } from './print-native-layout';
import { SAMPLE_PRINT_CONTEXT, createHalfPaperSalesLayout, type PrintTemplateRecord } from './print-template';

export function nativeSampleTemplate(): PrintTemplateRecord {
  return {
    id: 'native_sample', name: '二等分（原生打印示例）', docType: 'SALES_ORDER', isDefault: false, paperType: 'HALF',
    widthMm: 241, heightMm: 139.7, marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5,
    repeatHeader: true, repeatFooter: true, footerHeightMm: 8, layoutJson: createHalfPaperSalesLayout(),
  };
}

/** 8 个商品行（固定 6 行/页 → 2 页） */
export function nativeSampleLayout(): NativePrintLayout {
  const base = SAMPLE_PRINT_CONTEXT.items;
  const items = Array.from({ length: 8 }, (_, i) => ({ ...base[i % base.length], lineNo: i + 1 }));
  return buildNativePrintLayout(nativeSampleTemplate(), { ...SAMPLE_PRINT_CONTEXT, items }, { mode: 'hardware_print', printFont: 'template' });
}
