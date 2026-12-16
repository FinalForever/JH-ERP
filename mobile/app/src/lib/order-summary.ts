/**
 * 单据金额汇总与「单据」文字分享内容（纯函数，便于单元测试）。
 *
 * 销售单字段（prisma SalesOrder）：goodsAmount 商品金额、discountPercent 整单折扣率、
 * discountedAmount 折后金额、freightAmount 运费、receivableAmount 应收（含抹零规则）。
 * 进货单没有整单折扣字段，不显示折扣信息。
 */

import { shanghaiDate } from './format.ts';

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

export interface DiscountInfo {
  /** 整单折扣率（%），100 表示不打折 */
  rate: number;
  /** 整单优惠金额 = 商品金额 − 折后金额 */
  discountAmount: number;
  /** 抹零（应收与「折后金额 + 运费」的差额，正数表示少收） */
  roundingAmount: number;
  hasDiscount: boolean;
}

export function orderDiscountInfo(order: { goodsAmount?: unknown; discountPercent?: unknown; discountedAmount?: unknown; freightAmount?: unknown; receivableAmount?: unknown }): DiscountInfo {
  const parsedRate = Number(order.discountPercent);
  const rate = Number.isFinite(parsedRate) && order.discountPercent !== null && order.discountPercent !== undefined && order.discountPercent !== '' ? parsedRate : 100;
  const goods = round2(Number(order.goodsAmount) || 0);
  const discounted = order.discountedAmount === undefined || order.discountedAmount === null ? round2(goods * rate / 100) : round2(Number(order.discountedAmount) || 0);
  const discountAmount = Math.max(0, round2(goods - discounted));
  const receivable = round2(Number(order.receivableAmount) || 0);
  const roundingAmount = round2(discounted + round2(Number(order.freightAmount) || 0) - receivable);
  return { rate, discountAmount, roundingAmount: Math.abs(roundingAmount) < 0.005 ? 0 : roundingAmount, hasDiscount: rate < 100 || discountAmount > 0 };
}

/** 折扣率显示：100 → 100%，95.5 → 95.5%，并附「九五折」这类中文说明（整数成数时）。 */
export function formatDiscountRate(rate: number): string {
  const text = `${Number(rate.toFixed(2))}%`;
  if (rate >= 100 || rate <= 0) return text;
  const tenth = rate / 10;
  if (Number.isInteger(rate) && rate % 10 === 0) return `${text}（${tenth} 折）`;
  if (Number.isInteger(rate)) return `${text}（${tenth.toFixed(1)} 折）`;
  return text;
}

export interface SummaryOrder {
  orderNo: string;
  orderDate: string;
  customerName: string;
  orderType?: string;
  status?: string;
  totalQty?: unknown;
  goodsAmount?: unknown;
  discountPercent?: unknown;
  discountedAmount?: unknown;
  freightAmount?: unknown;
  receivableAmount?: unknown;
  receivedAmount?: unknown;
  unpaidAmount?: unknown;
  remark?: string | null;
  items: Array<{ productName: string; spec?: string | null; qty: unknown; unit: string; unitPrice: unknown; amount: unknown; discountPercent?: unknown }>;
}

const yuan = (value: unknown) => `¥${round2(Number(value) || 0).toFixed(2)}`;
/**
 * v2.1.93：金额是否真实下发。undefined / null / '' / NaN 都是「被服务端按权限剔除或缺失」，
 * 与真的 0 严格区分——旧代码 `Number(undefined) || 0` 会把它印成 ¥0.00，把「看不到」谎报成「零元」。
 */
const isKnownAmount = (value: unknown) => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
/** 无权限或缺失 → `***`，不印假 ¥0.00 */
const moneyText = (value: unknown, hidden = false) => (hidden || !isKnownAmount(value) ? '***' : yuan(value));
const qtyText = (value: unknown) => String(Number((Number(value) || 0).toFixed(2)));

/** 「单据」页签：可直接粘贴到微信的文字版单据。 */
export function orderTextSummary(
  order: SummaryOrder,
  options: {
    label: string;
    shopName?: string | null;
    partyLabel?: string;
    isPurchase?: boolean;
    /** v2.1.93：敏感字段门控。进货单的单价/行金额要 `sensitive.purchasePrice`，
     *  应付/实付对齐 `sensitive.supplierDebt`，未付/未结对齐 `sensitive.unpaidAmount`。
     *  传 false（无权限）或字段被剔除时统一输出 `***`，不再输出假 ¥0.00 或明文。 */
    canSeeUnitPrice?: boolean;
    canSeePayable?: boolean;
    canSeeUnpaid?: boolean;
  },
): string {
  const hideUnitPrice = options.canSeeUnitPrice === false;
  const hidePayable = options.canSeePayable === false;
  const hideUnpaid = options.canSeeUnpaid === false;
  const lines: string[] = [];
  if (options.shopName) lines.push(`【${options.shopName}】${options.label}`);
  else lines.push(`【${options.label}】`);
  lines.push(`单号：${order.orderNo}`);
  lines.push(`日期：${shanghaiDate(order.orderDate)}`);
  lines.push(`${options.partyLabel || '客户'}：${order.customerName}`);
  lines.push('—— 商品明细 ——');
  order.items.forEach((item, index) => {
    const spec = item.spec ? `（${item.spec}）` : '';
    const rate = Number(item.discountPercent ?? 100);
    const discount = Number.isFinite(rate) && rate !== 100 ? ` × ${Number(rate.toFixed(2))}%` : '';
    lines.push(`${index + 1}. ${item.productName}${spec}`);
    lines.push(`   ${qtyText(item.qty)}${item.unit} × ${moneyText(item.unitPrice, hideUnitPrice)}${discount} = ${moneyText(item.amount, hideUnitPrice)}`);
  });
  lines.push('——————');
  lines.push(`共 ${order.items.length} 种 · ${qtyText(order.totalQty ?? order.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0))} 件`);
  if (!options.isPurchase) {
    const info = orderDiscountInfo(order);
    lines.push(`商品金额：${moneyText(order.goodsAmount)}`);
    if (info.hasDiscount) lines.push(`整单折扣率：${Number(info.rate.toFixed(2))}%，整单优惠：${moneyText(info.discountAmount)}`);
    if (Number(order.freightAmount)) lines.push(`运费：${moneyText(order.freightAmount)}`);
    if (info.roundingAmount) lines.push(`抹零：${moneyText(info.roundingAmount)}`);
    const isReturn = order.orderType === 'RETURN';
    lines.push(`${isReturn ? '应退' : '应收'}：${moneyText(order.receivableAmount)}`);
    if (order.orderType !== 'QUOTE') {
      lines.push(`${isReturn ? '已退' : '实收'}：${moneyText(order.receivedAmount)}`);
      if (hideUnpaid || Number(order.unpaidAmount) !== 0) lines.push(`未结：${moneyText(order.unpaidAmount, hideUnpaid)}`);
    }
  } else {
    lines.push(`应付：${moneyText(order.receivableAmount, hidePayable)}`);
    lines.push(`实付：${moneyText(order.receivedAmount, hidePayable)}`);
    if (hideUnpaid || Number(order.unpaidAmount) !== 0) lines.push(`未付：${moneyText(order.unpaidAmount, hideUnpaid)}`);
  }
  if (order.remark) lines.push(`备注：${order.remark}`);
  return lines.join('\n');
}

/** 分享文字：优先系统分享（navigator.share），不支持时复制到剪贴板。返回需要提示的文字。 */
export async function shareText(text: string, title: string, nav: Partial<Navigator> | undefined = typeof navigator !== 'undefined' ? navigator : undefined): Promise<string> {
  if (nav?.share) {
    try {
      await nav.share({ title, text });
      return '';
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') return '';
    }
  }
  if (nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(text);
      return '单据文字已复制，可粘贴到微信发送';
    } catch {
      // fall through
    }
  }
  return '当前环境不支持分享文字，请长按文字手动复制';
}
