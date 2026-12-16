import { z } from 'zod';
import {
  PRINT_TEMPLATE_FOOTER_HEIGHT_MM,
  PRINT_TEMPLATE_HEIGHT_MM,
  PRINT_TEMPLATE_MARGIN_MM,
  PRINT_TEMPLATE_NAME_MAX,
  PRINT_TEMPLATE_WIDTH_MM,
} from './print-template-limits';

/**
 * v2.1.93：打印模板的**共用字段 schema**（新建 / 导入 / 编辑三处同一套范围）
 *
 * 旧代码新建与导入各写一份 zod schema，范围还不一样：导入侧更严（name≤60、width 30–500、
 * height≤600、margin≤50、footer≤80），于是「本系统导出的模板导不回来」。
 * 现在范围只在 `print-template-limits.ts` 写一次，schema 也只在这里写一次，
 * 路由按需 `.extend()` 各自独有的字段（新建的 `isDefault`、导入/新建各自的 `layoutJson`）。
 */
export const PRINT_TEMPLATE_DOC_TYPES = [
  'SALES_ORDER',
  'QUOTE',
  'PURCHASE_ORDER',
  'RECEIPT',
  'CUSTOMER_STATEMENT',
  'PRODUCT_LABEL',
] as const;

export const PRINT_TEMPLATE_PAPER_TYPES = ['HALF', 'A4', 'FULL', 'THIRD', 'RECEIPT_80', 'CUSTOM'] as const;

export const printTemplateFieldsSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '模板名称不能为空')
    .max(PRINT_TEMPLATE_NAME_MAX, `模板名称不能超过 ${PRINT_TEMPLATE_NAME_MAX} 个字符`),
  docType: z.enum(PRINT_TEMPLATE_DOC_TYPES).default('SALES_ORDER'),
  paperType: z.enum(PRINT_TEMPLATE_PAPER_TYPES).default('HALF'),
  widthMm: z.coerce.number().min(PRINT_TEMPLATE_WIDTH_MM.min).max(PRINT_TEMPLATE_WIDTH_MM.max).default(241),
  heightMm: z.coerce.number().min(PRINT_TEMPLATE_HEIGHT_MM.min).max(PRINT_TEMPLATE_HEIGHT_MM.max).default(140),
  marginTop: z.coerce.number().min(PRINT_TEMPLATE_MARGIN_MM.min).max(PRINT_TEMPLATE_MARGIN_MM.max).default(5),
  marginBottom: z.coerce.number().min(PRINT_TEMPLATE_MARGIN_MM.min).max(PRINT_TEMPLATE_MARGIN_MM.max).default(6),
  marginLeft: z.coerce.number().min(PRINT_TEMPLATE_MARGIN_MM.min).max(PRINT_TEMPLATE_MARGIN_MM.max).default(5),
  marginRight: z.coerce.number().min(PRINT_TEMPLATE_MARGIN_MM.min).max(PRINT_TEMPLATE_MARGIN_MM.max).default(5),
  repeatHeader: z.boolean().default(true),
  repeatFooter: z.boolean().default(true),
  footerHeightMm: z.coerce.number().min(PRINT_TEMPLATE_FOOTER_HEIGHT_MM.min).max(PRINT_TEMPLATE_FOOTER_HEIGHT_MM.max).default(8),
});
