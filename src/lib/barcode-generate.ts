/**
 * v2.1.91：商品条码自动生成（前端「自动生成条码」按钮用）。
 *
 * 旧代码写在 `ProductEditor.tsx` 里：
 *   `for (;;) { const code = (prefix + body).slice(0, 13); if (!used.has(code)) return code; }`
 * 设置里 `barcodePrefix` 最长允许 32 位，一旦前缀达到 13 位以上，截断后 `code` 恒等于前缀本身：
 * 只要这个编码已经在表单里出现过，循环就永远退不出来（整个商品编辑页卡死）。
 * 现在前缀截到 11 位（与移动端 `generateBarcode` 同口径），重试封顶 1000 次，用尽就抛错由界面提示。
 */

/** 条码前缀最大长度：13 位条码里至少留 2 位随机数，避免同一前缀只能生成一份编码。 */
export const BARCODE_PREFIX_MAX_LENGTH = 11;
/** 单次生成的最大重试次数，超出即报错，绝不无限循环。 */
export const BARCODE_MAX_ATTEMPTS = 1000;

/** 取生效前缀：空值回退 `690`，超长截断到 11 位。 */
export function barcodePrefixOf(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return text ? text.slice(0, BARCODE_PREFIX_MAX_LENGTH) : '690';
}

/**
 * 生成一个不在 `used` 里的 13 位条码（前缀 + 随机数字，截到 13 位）。
 * `used` 只读，调用方自己负责把结果登记进去；`random` 供测试注入。
 */
export function generateUniqueBarcode(
  prefix: unknown,
  used: ReadonlySet<string>,
  random: () => number = Math.random,
): string {
  const head = barcodePrefixOf(prefix);
  for (let attempt = 0; attempt < BARCODE_MAX_ATTEMPTS; attempt += 1) {
    const body = String(Math.floor(random() * 1e12)).padStart(12, '0');
    const code = (head + body).slice(0, 13);
    if (!used.has(code)) return code;
  }
  throw new Error(
    `条码前缀「${head}」可用的编码已用尽（已尝试 ${BARCODE_MAX_ATTEMPTS} 次），请缩短前缀或手动填写条码`,
  );
}
