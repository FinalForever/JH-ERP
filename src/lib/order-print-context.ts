import { SalesOrderRow, SystemSettings, fmtMoney, toChineseMoney } from '@/lib/types';
import { PrintRenderContext } from '@/lib/print-template';
import { resolvePrintDebt } from '@/lib/print-debt';
import { formatBusinessDate } from '@/lib/business-date';
import { resolveLineTaxCode } from '@/lib/line-tax-code';

/**
 * 构造单张销售单/退货单/报价单的打印渲染上下文。
 * 单张打印弹窗（PrintOrderModal）与批量打印弹窗（BatchPrintOrdersModal）共用同一套口径，
 * 保证敏感欠款权限剥离、此前/累计欠款反推、多规格税收编码与图片取值完全一致。
 */
export function buildSalesOrderPrintContext(
  order: SalesOrderRow,
  settings: SystemSettings | null,
  customerDebt?: number,
): PrintRenderContext {
  const debt = resolvePrintDebt(order, customerDebt);
  const isKnownMoney = (value: unknown) =>
    value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
  const unpaidKnown = isKnownMoney(order.unpaidAmount);
  const liveDebtKnown = isKnownMoney(
    customerDebt ?? (order as { customer?: { debtBalance?: unknown } | null }).customer?.debtBalance,
  );
  const totalDebtKnown = liveDebtKnown || unpaidKnown;
  const prevDebtKnown = unpaidKnown || (order.status !== 'COMPLETED' && liveDebtKnown);
  const discountAmt = Math.max(0, order.goodsAmount - order.discountedAmount);

  return {
    shopLogoUrl: settings?.shopLogoUrl || null,
    shopStampUrl: settings?.shopStampUrl || null,
    variables: {
      shop_name: settings?.shopName || '嘉恒进销存',
      shop_address: settings?.shopAddress || '',
      shop_phone: settings?.shopPhone || '',
      shop_bank: '',
      shop_bank_account: '',
      customer_name: order.customerName,
      customer_tax_no: '',
      delivery_address: order.deliveryAddress || '',
      receiver_phone: order.receiverPhone || '',
      receiver_name: order.receiverName || '',
      customer_remark: '',
      order_no: order.orderNo,
      order_date: formatBusinessDate(order.orderDate),
      salesperson_name: order.salespersonName || '',
      creator_name: order.creatorName || '',
      discount_percent: `${order.discountPercent}%`,
      discount_amount: fmtMoney(discountAmt),
      discounted_amount: fmtMoney(order.discountedAmount),
      freight_amount: fmtMoney(order.freightAmount),
      rounding_amount: fmtMoney(debt.roundingAmount),
      receivable_amount: fmtMoney(order.receivableAmount),
      account_name: debt.accountName,
      received_amount: fmtMoney(order.receivedAmount),
      unpaid_amount: unpaidKnown ? fmtMoney(order.unpaidAmount) : '—',
      previous_debt: prevDebtKnown ? fmtMoney(debt.prevDebt) : '—',
      total_debt: totalDebtKnown ? fmtMoney(debt.totalDebt) : '—',
      amount_upper: toChineseMoney(order.receivableAmount),
      order_remark: order.remark || '',
    },
    items: order.items.map((it) => ({
      lineNo: it.lineNo,
      productName: it.productName,
      spec: it.spec || '',
      skuCode: it.skuCode || '',
      barcode: it.barcode || '',
      brand: it.product?.brand || '',
      category: it.product?.category || '',
      supplierName: it.product?.supplierName || '',
      weight: it.product?.weight || '',
      origin: it.product?.origin || '',
      taxCode: resolveLineTaxCode(it) || it.product?.taxCode || '',
      imageUrl: (it.variantId ? it.product?.variants?.find((v) => v.id === it.variantId)?.image : null) || it.product?.images?.[0] || '',
      customAttrs: it.product?.customAttrs || {},
      unit: it.unit,
      qty: it.qty,
      unitPrice: it.unitPrice,
      discountPercent: it.discountPercent ?? 100,
      amount: it.amount,
      remark: it.remark || '',
    })),
  };
}
