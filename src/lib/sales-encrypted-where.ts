import type { Prisma } from '@/generated/prisma/client';

/**
 * 销售单密文筛选条件的「旧路径」回填（v2.1.79）
 *
 * 备注、行备注、快递单号、规格、货号、条码都是 AES-256-GCM 密文列（`enc:v1:` 前缀），SQL 无法
 * 直接 LIKE。正常情况下这些条件由进程内已解密索引（order-search-cache.ts）解析成精确的单据 ID
 * 集合；一旦索引不可用（超出内存预算 / 加载失败冷却 / 本次未命中），就必须把条件原样交回原有
 * 的「整表读入 + 逐行解密」路径。
 *
 * 这里集中生成那份回填条件，并且**只有在索引确实给出命中集合时才可以跳过**：
 * 旧实现把回填套在「索引没有覆盖明细条件」这个判断里，结果「索引不可用 + 有明细条件」
 * 会把 spec / skuCode / barcode / itemRemark 静默丢掉（列表与 CSV 导出一致多返回数据）。
 * 因此回填的调用点必须由 `matchedOrderIds === null` 守卫，不放这里判断。
 *
 * 语义与 Prisma 扩展的逐行解密完全一致：
 *  - 备注 / 行备注只在具备 `sensitive.customerAddress` 时生效（无权限时条件被彻底丢弃，
 *    与旧路径「筛选被忽略」的可见结果一致，不形成「搜得到 / 搜不到」的盲注侧信道）；
 *  - 规格 / 货号 / 条码 / 行备注 / 商品 ID 必须由**同一行明细**同时满足（`items: { some }`）；
 *  - 商品名称解析出的商品 ID 即使为空也必须保留：商品名称没匹配到商品时结果必须为零行，
 *    不能退化成「不带这个条件」。
 */
export interface SalesEncryptedWhereInput {
  remark: string;
  itemRemark: string;
  trackingNo: string;
  spec: string;
  skuCode: string;
  barcode: string;
  /** `sensitive.customerAddress`：没有该权限时备注 / 行备注条件不生效 */
  canViewRemark: boolean;
  /** 商品名称解析出的商品 ID；`null` = 本次没有使用商品名称条件 */
  productIds?: readonly string[] | null;
}

export interface SalesEncryptedWhereFallback {
  /** 单据级密文条件 */
  order: Pick<Prisma.SalesOrderWhereInput, 'remark' | 'trackingNo'>;
  /** 明细级密文条件（同一行明细同时满足） */
  item: Pick<Prisma.SalesOrderItemWhereInput, 'productId' | 'spec' | 'skuCode' | 'barcode' | 'remark'>;
}

function containsInsensitive(term: string) {
  return { contains: term, mode: 'insensitive' as const };
}

export function buildSalesEncryptedWhereFallback(input: SalesEncryptedWhereInput): SalesEncryptedWhereFallback {
  const order: SalesEncryptedWhereFallback['order'] = {};
  const item: SalesEncryptedWhereFallback['item'] = {};
  // 路由已经 trim 过一次；这里再 trim 一次，避免调用方传入带空白的关键字时悄悄改变命中集合
  const trackingNo = input.trackingNo.trim();
  const remark = input.remark.trim();
  const spec = input.spec.trim();
  const skuCode = input.skuCode.trim();
  const barcode = input.barcode.trim();
  const itemRemark = input.itemRemark.trim();

  if (trackingNo) order.trackingNo = containsInsensitive(trackingNo);
  if (remark && input.canViewRemark) order.remark = containsInsensitive(remark);

  // 商品 ID 用 `!== null` 判断：空数组是有意义的（商品名称没匹配到任何商品 → 零行）
  if (input.productIds !== undefined && input.productIds !== null) {
    item.productId = { in: [...input.productIds] };
  }
  if (spec) item.spec = containsInsensitive(spec);
  if (skuCode) item.skuCode = containsInsensitive(skuCode);
  if (barcode) item.barcode = containsInsensitive(barcode);
  if (itemRemark && input.canViewRemark) item.remark = containsInsensitive(itemRemark);

  return { order, item };
}
