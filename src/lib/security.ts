import { decryptResultDeep } from '@/lib/crypto-field';
import { UserRole } from '@/generated/prisma/enums';

/**
 * 员工角色严格禁止在接口返回值中看到的敏感财务字段
 */
const STAFF_FORBIDDEN_FIELDS = new Set([
  'purchasePrice',
  'costPrice',
  'initialCost',
  'unitCost',
  'costAmount',
  'grossProfit',
  'profitMargin',
  'totalCost',
  'totalProfit',
  'totpSecret',
  'passwordHash',
  'contact',
  'phone',
  'address',
  'remark',
  'currentDebt',
  'currentDebtBalance',
  'totalDebt',
  'debtBalance',
  'creditLimit',
  'payableBalance',
  'unpaidAmount',
  'receiverPhone',
  'deliveryAddress',
  'balance',
  'accountBalance',
]);
const SENSITIVE_FIELD_PERMISSIONS: Record<string, string> = {
  contact: 'sensitive.customerPhone', phone: 'sensitive.customerPhone', address: 'sensitive.customerAddress', remark: 'sensitive.customerAddress',
  currentDebt: 'sensitive.customerDebt', totalDebt: 'sensitive.customerDebt', debtBalance: 'sensitive.customerDebt', creditLimit: 'sensitive.customerDebt',
  currentDebtBalance: 'sensitive.customerDebt',
  payableBalance: 'sensitive.supplierDebt', unpaidAmount: 'sensitive.unpaidAmount',
  receiverPhone: 'sensitive.customerPhone', deliveryAddress: 'sensitive.customerAddress',
  balance: 'sensitive.accountBalance', accountBalance: 'sensitive.accountBalance',
  purchasePrice: 'sensitive.purchasePrice', initialCost: 'sensitive.costPrice', unitCost: 'sensitive.costPrice',
  costPrice: 'sensitive.costPrice', grossProfit: 'sensitive.grossProfit', profitMargin: 'sensitive.grossProfit',
  totalCost: 'sensitive.costPrice', totalProfit: 'sensitive.grossProfit', costAmount: 'sensitive.costPrice',
};

/**
 * 序列化 Prisma Decimal 并按角色在接口返回层彻底剔除进货价、成本价与毛利字段
 */
export function serializeForRole<T>(data: T, role: UserRole, permissions?: Record<string, boolean> | null): T {
  data = decryptResultDeep(data);
  const isStaff = role !== UserRole.ADMIN;

  function transform(value: unknown): unknown {
    if (value === null || value === undefined) return value;

    if (value instanceof Date) {
      return value.toISOString();
    }

    // Prisma Decimal 实例检测
    if (
      typeof value === 'object' &&
      value !== null &&
      'toNumber' in value &&
      typeof (value as { toNumber: unknown }).toNumber === 'function'
    ) {
      return Number((value as { toNumber: () => number }).toNumber());
    }

    if (Array.isArray(value)) {
      return value.map(transform);
    }

    if (typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'passwordHash' || key === 'totpSecret') continue;
        if (isStaff && STAFF_FORBIDDEN_FIELDS.has(key) && (!SENSITIVE_FIELD_PERMISSIONS[key] || permissions?.[SENSITIVE_FIELD_PERMISSIONS[key]] !== true)) continue;
        result[key] = transform(val);
      }
      return result;
    }

    return value;
  }

  return transform(data) as T;
}
