/**
 * v2.2.04：低于进货价开单的权限闸门（`sensitive.belowPurchase`）。
 *
 * 权限项早就在 `src/lib/permissions.ts` 里定义、也在角色管理界面里能勾选，但开单 / 改单接口
 * 从来没校验过它——只有前端 `SalesOrderEditor` 拿 `warnBelowPurchasePrice` 做了个红字预警，
 * 直接调接口（或改前端）就能以任意低价开单。这里把判断口径写成一份，两个接口共用。
 *
 * 口径：以「折后基础单位成交价」比较，即
 *   unitPrice（所选单位单价） × 行折扣 × 单据折扣 ÷ 单位换算率
 * 也就是这一行最终落到**每一个基本单位**上的成交价；进货价同样是基本单位的价。
 * 换算率必须参与，否则按箱开单（rate=12）会被误判成低于进货价 12 倍。
 */

export const BELOW_PURCHASE_PERMISSION = 'sensitive.belowPurchase';

/** 浮点比较容差：单价与进货价都是两位小数，差值小于这个数不算「低于」。 */
const PRICE_EPSILON = 1e-4;

export interface BelowPurchaseLine {
  lineNo: number;
  /** 所选单位的成交单价（未含折扣） */
  unitPrice: number;
  /** 单位换算率（辅助单位 → 基本单位），必须 > 0 */
  unitRate: number;
  /** 行折扣百分比（100 = 不打折） */
  discountPercent: number;
  /** 该行商品 / 规格的进货价（基本单位）。0 或负数表示未设置，不参与判断 */
  purchasePrice: number;
}

/** 折后基础单位成交价 */
export function belowPurchaseEffectiveUnitPrice(line: {
  unitPrice: number;
  unitRate: number;
  discountPercent: number;
}, orderDiscountPercent: number): number {
  const unitRate = Number(line.unitRate) > 0 ? Number(line.unitRate) : 1;
  const lineDiscount = Number.isFinite(line.discountPercent) ? line.discountPercent : 100;
  const orderDiscount = Number.isFinite(orderDiscountPercent) ? orderDiscountPercent : 100;
  return (Number(line.unitPrice) * (lineDiscount / 100) * (orderDiscount / 100)) / unitRate;
}

/**
 * 返回第一条折后单价低于进货价的行号；没有则不返回。
 * `purchasePrice <= 0` 的行（商品档案没填进货价）一律跳过，与前端预警口径一致。
 */
export function firstBelowPurchaseLineNo(
  lines: BelowPurchaseLine[],
  orderDiscountPercent: number,
): number | null {
  for (const line of lines) {
    if (!(Number(line.purchasePrice) > 0)) continue;
    const effective = belowPurchaseEffectiveUnitPrice(line, orderDiscountPercent);
    if (effective < Number(line.purchasePrice) - PRICE_EPSILON) return line.lineNo;
  }
  return null;
}

/**
 * 无 `sensitive.belowPurchase` 权限却把某行开到进货价以下时抛出的错误。
 * 接口层捕到它回 403；提示里只带行号，不回传进货价本身——那属于 `sensitive.purchasePrice`。
 */
export class BelowPurchasePriceError extends Error {
  constructor(lineNo: number) {
    super(`第 ${lineNo} 行折后单价低于进货价，您没有低于进货价开单权限`);
    this.name = 'BelowPurchasePriceError';
  }
}
