import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isMutationOriginAllowed, mutationHostFromHeaders } from '../src/lib/csrf';

test('Electron password unlock sends the configured same-origin Origin required by CSRF', () => {
  const main = readFileSync('desktop/main.js', 'utf8');
  const fn = main.slice(main.indexOf('async function verifyDesktopAccountPassword'), main.indexOf('function startIdleLockTimer'));
  assert.match(fn, /(?:fetch|fetchImpl)\(unlockUrl,[\s\S]*?Origin: server\.origin/);

  const origin = 'https://erp.example.test:8443';
  const headers = new Headers({ origin, host: new URL(origin).host });
  assert.equal(isMutationOriginAllowed({
    origin: headers.get('origin'),
    host: mutationHostFromHeaders(headers),
    hasSessionCookie: true,
  }), true);
  assert.equal(isMutationOriginAllowed({ origin: null, host: new URL(origin).host, hasSessionCookie: true }), false);
  assert.equal(isMutationOriginAllowed({ origin: 'https://attacker.example', host: new URL(origin).host, hasSessionCookie: true }), false);
});
