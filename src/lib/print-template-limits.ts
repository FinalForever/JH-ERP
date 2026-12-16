/**
 * v2.1.93：打印模板的字段范围（新建 / 导入 / 编辑共用一个来源）
 *
 * 导出（`GET /api/print-templates`）会把模板的尺寸字段原样导成 JSON，导入必须能把它原样收回。
 * 旧代码三处各写一套：新建与 PATCH 是 name≤80、widthMm 20–600、heightMm 20–1000、
 * margin 0–150、footerHeightMm 0–150，而导入侧收紧成 name≤60、widthMm 30–500、
 * heightMm 20–600、margin 0–50、footerHeightMm 0–80 —— 尺过界/名字长的模板「自己导出的文件
 * 导不回来」，用户只能改数据库或重画模板。
 *
 * 这里按**新建接口的完整范围**统一，三处都引用同一个常量，以后再加字段只改这一处。
 */
export const PRINT_TEMPLATE_NAME_MAX = 80;
/** 模板宽度（mm） */
export const PRINT_TEMPLATE_WIDTH_MM = { min: 20, max: 600 } as const;
/** 模板高度（mm） */
export const PRINT_TEMPLATE_HEIGHT_MM = { min: 20, max: 1000 } as const;
/** 上/下/左/右页边距（mm） */
export const PRINT_TEMPLATE_MARGIN_MM = { min: 0, max: 150 } as const;
/** 页脚高度（mm） */
export const PRINT_TEMPLATE_FOOTER_HEIGHT_MM = { min: 0, max: 150 } as const;
