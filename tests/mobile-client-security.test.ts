import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDevice } from '../src/lib/device-sessions';

test('JH mobile iOS UA and existing iPad UA count as mobile devices', () => {
  assert.equal(classifyDevice('Mozilla/5.0 JHERPMobile/2.1.13 (iOS)'), 'MOBILE');
  assert.equal(classifyDevice('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'), 'MOBILE');
  assert.equal(classifyDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0'), 'PC');
});
