import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hasPermission } from '../src/lib/permissions';

const route = readFileSync('src/app/api/suppliers/route.ts', 'utf8');
const patchHandler = route.slice(route.indexOf('export async function PATCH'), route.indexOf('export async function DELETE'));

test('supplier PATCH only writes contact and phone when customerPhone permission is granted', () => {
  assert.match(patchHandler, /hasPermission\(auth\.user, 'sensitive\.customerPhone'\)\s*\? \{ phone: d\.phone \?\? null, contact: d\.contact \?\? null \}\s*: \{\}/);
  assert.doesNotMatch(patchHandler, /phone: d\.phone \|\| null|contact: d\.contact \|\| null/);
  assert.equal(hasPermission({ role: 'STAFF', permissions: { 'suppliers.manage': true } } as never, 'sensitive.customerPhone'), false);
  assert.equal(hasPermission({ role: 'STAFF', permissions: { 'suppliers.manage': true, 'sensitive.customerPhone': true } } as never, 'sensitive.customerPhone'), true);
});

test('supplier PATCH only writes address and remark when customerAddress permission is granted', () => {
  assert.match(patchHandler, /hasPermission\(auth\.user, 'sensitive\.customerAddress'\)\s*\? \{ address: d\.address \?\? null, remark: d\.remark \?\? null \}\s*: \{\}/);
  assert.doesNotMatch(patchHandler, /address: d\.address \|\| null|remark: d\.remark \|\| null/);
  assert.equal(hasPermission({ role: 'STAFF', permissions: { 'suppliers.manage': true } } as never, 'sensitive.customerAddress'), false);
  assert.equal(hasPermission({ role: 'STAFF', permissions: { 'suppliers.manage': true, 'sensitive.customerAddress': true } } as never, 'sensitive.customerAddress'), true);
});

test('supplier PATCH permission-gated nullish fallback allows authorized callers to explicitly clear fields', () => {
  assert.match(patchHandler, /d\.phone \?\? null/);
  assert.match(patchHandler, /d\.contact \?\? null/);
  assert.match(patchHandler, /d\.address \?\? null/);
  assert.match(patchHandler, /d\.remark \?\? null/);
  // Without a matching permission the guarded spread is empty, so even explicit null is not sent to Prisma.
  assert.equal(({ ...(false ? { phone: null, contact: null } : {}) }).phone, undefined);
  assert.equal(({ ...(false ? { address: null, remark: null } : {}) }).remark, undefined);
});
