/**
 * v2.1.11：移动端摄像头扫码时选择写入的明细行。
 * 规则：第一条商品名为空的行；全部已填写时在末尾追加一行（index = 现有行数）。
 */
export function pickScanTargetRowIndex(productNames: ReadonlyArray<string | null | undefined>): { index: number; append: boolean } {
  const blank = productNames.findIndex((name) => !(name || '').trim());
  if (blank >= 0) return { index: blank, append: false };
  return { index: productNames.length, append: true };
}
