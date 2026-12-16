/**
 * v2.1.93：进货单 / 销售单的文本字段长度上限（建单与改单共用一套）
 *
 * 这些字段在库里是 `String?`（text），没有长度约束；但没有上限就等于允许请求体把
 * 几十 KB 的 `remark` / `deliveryAddress` 写进单据、再被列表、打印模板、导出 Excel 反复吐出，
 * 列表接口的响应体跟着一起膨胀。上限按业务实际填写场景给足余量，并与销售单（`sales/route.ts`
 * 的 `remark: .max(1000)`）保持同一口径，避免「销售单能存、进货单存不进去」。
 *
 * 打印模板的字段上限是另一套（`src/lib/print-template-limits.ts`），不要混用。
 */

/** 单据明细行备注（`*OrderItem.remark`） */
export const ORDER_ITEM_REMARK_MAX = 500;
/** 单据主表备注（`remark`）：与销售单现有 `.max(1000)` 对齐 */
export const ORDER_DOC_REMARK_MAX = 1000;
/** 收货地址 `deliveryAddress` */
export const ORDER_DELIVERY_ADDRESS_MAX = 300;
/** 物流公司 / 运单号 / 规格 / 货号 / 条码这类短文本 */
export const ORDER_SHORT_TEXT_MAX = 100;
/** 单位 / 收货人 / 收货电话这类更短的文本 */
export const ORDER_TINY_TEXT_MAX = 50;
