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

export function validateCustomerPatchBody(body: unknown): CustomerPatchValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求内容必须是 JSON 对象' };
  }
  const record = body as Record<string, unknown>;
  for (const field of ['isActive', 'isEnabled'] as const) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean') {
      return { ok: false, error: `${field} 必须是布尔值 true 或 false` };
    }
  }
  if (record.name !== undefined && typeof record.name !== 'string') {
    return { ok: false, error: '客户名称必须是文本' };
  }
  if (record.creditLimit !== undefined && (typeof record.creditLimit !== 'number' || !Number.isFinite(record.creditLimit))) {
    return { ok: false, error: '信用额度必须是有效数字' };
  }
  for (const field of NULLABLE_TEXT_FIELDS) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
      return { ok: false, error: `${field} 必须是文本` };
    }
  }
  return { ok: true };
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
  if (!Number.isFinite(debt) || debt !== 0) {
    return `该客户尚有未结清欠款 ¥${(Number.isFinite(debt) ? debt : 0).toFixed(2)}，请先核销结清后再删除`;
  }
  return null;
}
