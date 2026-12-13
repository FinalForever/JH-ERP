import test from 'node:test';
import assert from 'node:assert/strict';
import { UserRole } from '@/generated/prisma/enums';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '@/lib/security';

test('staff sensitive financial summaries require their exact permissions', () => {
  const payload = {
    totalBalance: 120,
    supplierPayableBalance: 75,
    sourceOrder: { unitPrice: 9.5 },
  };
  const hidden = serializeForRole(payload, UserRole.STAFF, {} as Record<string, boolean>, PURCHASE_SERIALIZATION_OPTIONS) as Record<string, unknown>;
  assert.deepEqual(hidden, { sourceOrder: {} });
  const allowed = serializeForRole(payload, UserRole.STAFF, {
    'sensitive.accountBalance': true,
    'sensitive.supplierDebt': true,
    'sensitive.purchasePrice': true,
  } as Record<string, boolean>, PURCHASE_SERIALIZATION_OPTIONS) as Record<string, unknown>;
  assert.deepEqual(allowed, payload);
});

test('sales unitPrice remains visible unless a purchase response explicitly applies purchase-price permission', () => {
  const salesPayload = { unitPrice: 12.5 };
  assert.deepEqual(serializeForRole(salesPayload, UserRole.STAFF, {}), salesPayload);
  assert.deepEqual(serializeForRole(salesPayload, UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS), {});
});

test('purchase return remark and nested unitPrice are hidden from staff without matching permissions', () => {
  const order = { remark: 'synthetic private remark', items: [{ unitPrice: 12.5, qty: 2 }] };
  assert.deepEqual(serializeForRole(order, UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS), { items: [{ qty: 2 }] });
  assert.deepEqual(serializeForRole(order, UserRole.STAFF, {
    'sensitive.customerAddress': true,
    'sensitive.purchasePrice': true,
  }, PURCHASE_SERIALIZATION_OPTIONS), order);
  assert.deepEqual(serializeForRole(order, UserRole.ADMIN, {}, PURCHASE_SERIALIZATION_OPTIONS), order);
});

test('administrator retains existing sensitive-field visibility', () => {
  const payload = { totalBalance: 120, supplierPayableBalance: 75, unitPrice: 9.5 };
  assert.deepEqual(serializeForRole(payload, UserRole.ADMIN, {}), payload);
});
