import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const customers = readFileSync('src/app/api/customers/route.ts', 'utf8');
const customerDetail = readFileSync('src/app/api/customers/[id]/route.ts', 'utf8');
const customerImport = readFileSync('src/app/api/customers/import/route.ts', 'utf8');
const salesImport = readFileSync('src/app/api/sales/import/route.ts', 'utf8');
const suppliers = readFileSync('src/app/api/suppliers/route.ts', 'utf8');
const accounts = readFileSync('src/app/api/finance/accounts/route.ts', 'utf8');
const roles = readFileSync('src/app/api/roles/route.ts', 'utf8');
const reauth = readFileSync('src/app/api/auth/reauth/route.ts', 'utf8');

test('customer creation, rename, import and automatic defaults share a transaction-scoped name lock', () => {
  assert.match(customers, /jh-erp:customer-name-unique/);
  assert.match(customers, /hasNameConflict\(d\.name, existingNames\)/);
  // v1.36: names come from the decrypted in-memory index, read after the advisory lock is held
  assert.match(customers, /listCustomerNames\(/);
  assert.match(customerDetail, /jh-erp:customer-name-unique/);
  assert.match(customerImport, /jh-erp:customer-name-unique/);
  assert.match(salesImport, /jh-erp:customer-name-unique/);
  assert.match(customers, /normalizeUniqueName\(customer\.name\)/);
});

test('supplier, fund-account and role names are normalized and protected against concurrent writes', () => {
  for (const source of [suppliers, accounts, roles]) {
    assert.match(source, /hasNameConflict\(/);
    assert.match(source, /pg_advisory_xact_lock\(hashtext\(\$\{lockName\}\)\)/);
  }
  assert.match(suppliers, /jh-erp:supplier-name-unique/);
  assert.match(accounts, /jh-erp:fund-account-name-unique/);
  assert.match(roles, /jh-erp:role-name-unique/);
});

test('staff login identifiers and platform account identifiers retain database uniqueness constraints', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  assert.match(reauth, /sessionVersion: auth\.user\.sessionVersion/);
  assert.match(schema, /username\s+String\s+@unique/);
  assert.match(schema, /accountCode\s+String\s+@unique/);
  assert.match(schema, /name\s+String\s+@unique/);
});
