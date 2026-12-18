import { isNonNegativeDecimal } from './decimal-validation';
import { BALANCE_SETTLED_EPSILON } from './money';

/**
 * v2.1.25：客户 PATCH 的类型校验与软删除闸门（修复 N3、N11）。
 *
 * - isActive 是软删除标记：PATCH 把它设为 false 等同于删除，必须与 DELETE 一样要求 customers.delete 权限，
 *   且不能删除系统默认客户、不能删除仍有欠款的客户；改回 true（恢复已删除客户）同样要求 customers.delete。
 * - isEnabled 是「停用 / 启用」：保持原有业务语义（customers.edit 即可；默认客户不能停用）。
 * - 布尔开关只接受 JSON 布尔值；"false"、0 等不再被静默忽略，而是返回 400。
 */

export type CustomerPatchValidation = { ok: true } | { ok: false; error: string };

const NULLABLE_TEXT_FIELDS = ['phone', 'contact', 'address', 'paymentTerms', 'remark'] as const;
const TEXT_FIELD_MAX_LENGTHS: Record<(typeof NULLABLE_TEXT_FIELDS)[number], number> = {
  phone: 32,
  contact: 50,
  address: 200,
  paymentTerms: 50,
  remark: 500,
};

export function validateCustomerPatchBody(body: unknown): CustomerPatchValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求内容必须是 JSON 对象' };
  }
  const record = body as Record<string, unknown>;
  // v2.2.33：显式拒绝只读欠款余额字段，避免调用方误以为直接改写 debtBalance 已生效
  if (Object.prototype.hasOwnProperty.call(record, 'debtBalance') && record.debtBalance !== undefined) {
    return { ok: false, error: '客户欠款余额不支持直接修改，请通过单据或收款核销调整' };
  }
  for (const field of ['isActive', 'isEnabled'] as const) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean') {
      return { ok: false, error: `${field} 必须是布尔值 true 或 false` };
    }
  }
  if (record.name !== undefined && typeof record.name !== 'string') {
    return { ok: false, error: '客户名称必须是文本' };
  }
  if (typeof record.name === 'string' && record.name.trim().length > 100) {
    return { ok: false, error: '客户名称不能超过 100 个字符' };
  }
  if (record.creditLimit !== undefined && (typeof record.creditLimit !== 'number' || !Number.isFinite(record.creditLimit))) {
    return { ok: false, error: '信用额度必须是有效数字' };
  }
  for (const field of NULLABLE_TEXT_FIELDS) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
      return { ok: false, error: `${field} 必须是文本` };
    }
    if (value !== undefined && value !== null && String(value).trim().length > TEXT_FIELD_MAX_LENGTHS[field]) {
      return { ok: false, error: `${field} 不能超过 ${TEXT_FIELD_MAX_LENGTHS[field]} 个字符` };
    }
  }
  return { ok: true };
}

export type CustomerSensitiveTextPermissions = {
  customerPhone: boolean;
  customerAddress: boolean;
};

/** 仅把调用者获准维护的敏感文本字段加入 PATCH 数据；字段缺省时不改变原值。 */
export function buildCustomerSensitiveTextPatch(
  body: Record<string, unknown>,
  permissions: CustomerSensitiveTextPermissions
): Record<string, string | null> {
  const data: Record<string, string | null> = {};
  const appendFields = (fields: readonly string[]) => {
    for (const field of fields) {
      const value = body[field];
      if (value !== undefined) data[field] = value ? String(value).trim() || null : null;
    }
  };
  if (permissions.customerPhone) appendFields(['phone', 'contact']);
  if (permissions.customerAddress) appendFields(['address', 'remark']);
  return data;
}

export type CustomerCreditLimitPatchResult =
  | { ok: true; creditLimit?: number }
  | { ok: false; status: 400 | 403; error: string };

/** 信用额度对应 sensitive.customerDebt，且必须符合 Customer.creditLimit 的 Decimal(12,2)。 */
export function validateCustomerCreditLimitPatch(
  value: unknown,
  _existingCreditLimit: unknown,
  canEditCustomerDebt: boolean
): CustomerCreditLimitPatchResult {
  if (value === undefined) return { ok: true };
  // 未授权的旧客户端可能把脱敏后的缺失值按 0 提交；敏感字段一律忽略，绝不写入。
  if (!canEditCustomerDebt) return { ok: true };
  if (!isNonNegativeDecimal(value, 12, 2)) {
    return { ok: false, status: 400, error: '信用额度必须为非负且符合 Decimal(12,2) 精度范围' };
  }
  return { ok: true, creditLimit: value };
}

export type CustomerDeleteTarget = {
  isDefaultWalkIn: boolean;
  isDefaultWholesale: boolean;
  debtBalance: unknown;
};

/** DELETE 与 PATCH {isActive:false} 共用的业务校验；返回 null 表示允许软删除。 */
export function customerSoftDeleteBlockReason(existing: CustomerDeleteTarget): string | null {
  if (existing.isDefaultWalkIn || existing.isDefaultWholesale) {
    return '系统默认零售客户/批发客户不可删除，可在设置中改名';
  }
  const debt = Number(existing.debtBalance);
  if (!Number.isFinite(debt)) {
    return '该客户欠款数据异常，无法确认是否结清，已拒绝删除';
  }
  // v2.1.85：欠款按「分」量级的容差判定（|余额| <= 0.005 才算结清），与收付款的清算判断同一口径；
  // 负数同样是「没结清」——那是客户预付/多付留下的余额，删档后无处可退，必须先把账面冲平。
  if (Math.abs(debt) > BALANCE_SETTLED_EPSILON) {
    return debt > 0
      ? `该客户尚有未结清欠款 ¥${debt.toFixed(2)}，请先核销结清后再删除`
      : `该客户账面欠款为 ¥${debt.toFixed(2)}（预付/多付余额），请先冲平后再删除`;
  }
  return null;
}
