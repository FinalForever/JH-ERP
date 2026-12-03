import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFullReloadPath } from '../src/lib/full-page-navigation';

test('browser and Windows builds keep root-relative login/workspace paths', () => {
  assert.equal(resolveFullReloadPath('/', ''), '/');
  assert.equal(resolveFullReloadPath('/login', ''), '/login');
});

test('iOS static build adds /erp basePath and trailing slash so Capacitor serves the exported page', () => {
  assert.equal(resolveFullReloadPath('/', '/erp'), '/erp/');
  assert.equal(resolveFullReloadPath('/login', '/erp'), '/erp/login/');
});
