import { PaymentStatus } from '@/generated/prisma/enums';
import { calcPaymentStatus, round2 } from '@/lib/money';

export interface SalesSettlementInput {
  orderType: 'SALE' | 'RETURN' | 'QUOTE';
  status: 'DRAFT' | 'COMPLETED';
  isDefaultWalkIn: boolean;
  receivableAmount: number;
  requestedReceivedAmount: number;
}

export interface SalesSettlement {
  receivedAmount: number;
  unpaidAmount: number;
  paymentStatus: PaymentStatus;
}

/**
 * Pure settlement rules shared by sale creation and editing.
 * Quotes retain their quoted total but never create a cash receipt or customer debt.
 */
export function calculateSalesSettlement(input: SalesSettlementInput): SalesSettlement {
  const rawReceivable = Number(input.receivableAmount);
  const rawRequestedReceived = Number(input.requestedReceivedAmount);
  if (!Number.isFinite(rawReceivable) || rawReceivable < 0) {
    throw new Error('单据应收金额无效');
  }
  if (!Number.isFinite(rawRequestedReceived) || rawRequestedReceived < 0) {
    throw new Error('实收/退款金额无效');
  }
  const receivableAmount = round2(rawReceivable);
  const requestedReceivedAmount = round2(rawRequestedReceived);
  if (input.orderType === 'QUOTE') {
    if (requestedReceivedAmount > 0) throw new Error('报价单不支持收款或退款');
    return {
      receivedAmount: 0,
      unpaidAmount: 0,
      paymentStatus: PaymentStatus.UNPAID,
    };
  }

  const walkInFullPayment =
    input.isDefaultWalkIn && input.orderType === 'SALE' && input.status === 'COMPLETED';
  const receivedAmount = walkInFullPayment ? receivableAmount : requestedReceivedAmount;
  if (receivedAmount > receivableAmount + 0.005) {
    throw new Error(input.orderType === 'RETURN' ? '退款金额不能超过退货应退款金额' : '实收金额不能超过单据应收金额');
  }

  return {
    receivedAmount,
    unpaidAmount: round2(Math.max(0, receivableAmount - receivedAmount)),
    paymentStatus: calcPaymentStatus(receivableAmount, receivedAmount),
  };
}
