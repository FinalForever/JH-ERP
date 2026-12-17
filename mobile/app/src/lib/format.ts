/** 金额、日期、单据状态等展示格式（东八区业务日期，与服务器一致）。 */

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function money(value: unknown, decimals = 2): string {
  return toNumber(value).toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function yuan(value: unknown, decimals = 2): string {
  return `¥${money(value, decimals)}`;
}

export function qty(value: unknown, decimals = 2): string {
  const num = toNumber(value);
  return Number.isInteger(num) ? String(num) : num.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

export function round2(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  return (sign * Math.round(scaled * (1 + Number.EPSILON))) / 100 || 0;
}

/** 某个时刻在东八区的 YYYY-MM-DD。 */
export function shanghaiDate(input: Date | string | number = new Date()): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function shanghaiTime(input: Date | string | number = new Date()): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16);
}

export function addDays(day: string, delta: number): string {
  const base = new Date(`${day}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
}

export function weekdayOf(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? '' : WEEKDAYS[date.getUTCDay()];
}

/** 列表日期分组标题：2026-12-03 星期四（今天/昨天特别标注）。 */
export function dayHeading(day: string, today = shanghaiDate()): string {
  const suffix = day === today ? '今天' : day === addDays(today, -1) ? '昨天' : weekdayOf(day);
  return `${day} ${suffix}`;
}

export type QuickRange = 'yesterday' | 'today' | 'lastMonth' | 'thisMonth' | 'last7' | 'last30';

export function quickRange(kind: QuickRange, today = shanghaiDate()): { startDate: string; endDate: string } {
  const [y, m] = today.split('-').map(Number);
  const monthStart = `${today.slice(0, 7)}-01`;
  switch (kind) {
    case 'yesterday': {
      const d = addDays(today, -1);
      return { startDate: d, endDate: d };
    }
    case 'today':
      return { startDate: today, endDate: today };
    case 'thisMonth':
      return { startDate: monthStart, endDate: today };
    case 'lastMonth': {
      const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
      return { startDate: `${prevMonth}-01`, endDate: addDays(monthStart, -1) };
    }
    case 'last7':
      return { startDate: addDays(today, -6), endDate: today };
    case 'last30':
      return { startDate: addDays(today, -29), endDate: today };
  }
}

/** 区间内每天的日期列表（含首尾）。 */
export function daysBetween(startDate: string, endDate: string, max = 62): string[] {
  const out: string[] = [];
  let cursor = startDate;
  while (cursor <= endDate && out.length < max) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

/** 按业务日期分组（保持原有顺序）。 */
export function groupByDay<T>(rows: T[], getDate: (row: T) => string): Array<{ day: string; rows: T[] }> {
  const groups: Array<{ day: string; rows: T[] }> = [];
  for (const row of rows) {
    const day = shanghaiDate(getDate(row));
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.rows.push(row);
    else groups.push({ day, rows: [row] });
  }
  return groups;
}

export const ORDER_TYPE_LABELS: Record<string, string> = { SALE: '销售单', RETURN: '销售退货单', QUOTE: '报价单' };
export const PAYMENT_STATUS_LABELS: Record<string, string> = { UNPAID: '未结清', PARTIAL: '部分结清', PAID: '已结清' };
export const INVOICE_STATUS_LABELS: Record<string, string> = { UNINVOICED: '未开票', INVOICED: '已开票' };
export const ACCOUNT_TYPE_LABELS: Record<string, string> = { CASH: '现金', WECHAT: '微信', ALIPAY: '支付宝', BANK: '银行卡' };
export const FLOW_TYPE_LABELS: Record<string, string> = {
  SALE_RECEIPT: '销售收款',
  SALE_REFUND: '销售退款',
  PURCHASE_PAYMENT: '进货付款',
  SUPPLIER_REFUND: '供应商退款',
  CUSTOMER_RECEIPT: '客户收款',
  SUPPLIER_PAYMENT: '供应商付款',
  OTHER_IN: '其他收入',
  OTHER_OUT: '其他支出',
  TRANSFER: '账户转账',
};
export const INVENTORY_BIZ_LABELS: Record<string, string> = {
  INIT: '期初', SALE: '销售出库', SALE_EDIT: '改单调整', SALE_VOID: '销售作废', RETURN: '销售退货',
  PURCHASE: '进货入库', PURCHASE_VOID: '进货作废', PURCHASE_RETURN: '进货退货', PURCHASE_RETURN_VOID: '退货作废', STOCKTAKE: '盘点调整',
};

export function orderStatusText(order: { status?: string; orderType?: string; paymentStatus?: string }): string {
  if (order.status === 'VOIDED') return '已作废';
  if (order.status === 'DRAFT') return '草稿';
  if (order.orderType === 'QUOTE') return '报价';
  return PAYMENT_STATUS_LABELS[order.paymentStatus || ''] || '';
}
