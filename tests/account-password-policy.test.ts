import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '../src/lib/password-policy';

const root = process.cwd();

test('account password policy requires letters and digits without changing length or bcrypt byte bounds', () => {
  assert.equal(isValidAccountPassword('12345678'), false, 'pure numeric password is rejected');
  assert.equal(isValidAccountPassword('abcdefgh'), false, 'pure alphabetic password is rejected');
  assert.equal(isValidAccountPassword('abc12345'), true, 'alphanumeric password is accepted');
  assert.equal(isValidAccountPassword('abc123'), false, 'minimum remains eight characters');
  assert.equal(isValidAccountPassword('a'.repeat(63) + '1'), true, '64 characters remain accepted');
  assert.equal(isValidAccountPassword('a'.repeat(64) + '1'), false, 'maximum remains 64 characters');
  assert.equal(isValidAccountPassword('密'.repeat(23) + 'a1'), true, 'UTF-8 length at 71 bytes remains accepted');
  assert.equal(isValidAccountPassword('密'.repeat(24) + 'a1'), false, 'UTF-8 length above bcrypt 72-byte limit is rejected');
  assert.match(USER_PASSWORD_POLICY_ERROR, /至少包含一个字母和一个数字/);
});

test('registration schema and tenant provisioning both fail closed before tenant creation', () => {
  const route = readFileSync(path.join(root, 'src/app/api/tenants/register/route.ts'), 'utf8');
  const tenant = readFileSync(path.join(root, 'src/lib/tenant.ts'), 'utf8');
  assert.match(route, /\.refine\(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR\)/);
  assert.match(route, /const parsed = registerSchema\.safeParse\(body\)/);
  assert.match(route, /if \(!parsed\.success\)[\s\S]*?status: 400[\s\S]*?provisionTenantAccount\(parsed\.data\)/);
  assert.match(tenant, /if \(!isValidAccountPassword\(adminPassword\)\)\s*\{\s*throw new TenantInputError\(USER_PASSWORD_POLICY_ERROR\);\s*\}/);
  const validationIndex = tenant.indexOf('if (!isValidAccountPassword(adminPassword))');
  const transactionIndex = tenant.indexOf('publicPrisma.$transaction(async (tx) =>', validationIndex);
  assert.ok(validationIndex >= 0 && transactionIndex > validationIndex, 'invalid password is rejected before tenant registry transaction/provisioning');
});
