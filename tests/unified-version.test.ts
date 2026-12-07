import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MOBILE_ANDROID_CLIENT_ID, MOBILE_APP_MIN_VERSION, MOBILE_APP_VERSION, MOBILE_IOS_CLIENT_ID } from '../src/lib/mobile-client';

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

test('v2.1.26 服务端与电脑版递增，已发布 v2.1.25 移动 App 无需重发且仍兼容', () => {
  const serverVersion = json('package.json').version as string;
  assert.equal(serverVersion, '2.1.26');
  assert.equal(json('package-lock.json').version, serverVersion);
  assert.equal(json('package-lock.json').packages[''].version, serverVersion);
  assert.equal(json('desktop/package.json').version, serverVersion, 'Windows 客户端版本与服务端一致');

  const appVersion = '2.1.25';
  assert.equal(json('mobile/package.json').version, appVersion);
  assert.equal(json('mobile/package-lock.json').version, appVersion);
  const cap = json('mobile/capacitor.config.json');
  assert.equal(cap.appendUserAgent, `JHERPMobile/${appVersion}`);
  assert.equal(cap.ios.appendUserAgent, `JHERPMobile/${appVersion} (iOS)`);
  assert.equal(cap.android.appendUserAgent, `JHERPMobile/${appVersion} (Android)`);
  assert.match(readFileSync('mobile/www/erp-mobile-bridge.js', 'utf8'), /var APP_VERSION = '2\.1\.25'/);
  const pbx = readFileSync('mobile/ios/App/App.xcodeproj/project.pbxproj', 'utf8');
  assert.deepEqual([...new Set([...pbx.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]))], [appVersion]);
  assert.deepEqual([...new Set([...pbx.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]))], ['1']);
  const androidGradle = readFileSync('mobile/android/app/build.gradle', 'utf8');
  assert.match(androidGradle, /versionName "2\.1\.25"/);
  assert.match(androidGradle, /versionCode\(\(project\.findProperty\('jhVersionCode'\) \?: '2012501'\) as Integer\)/);
  assert.equal(MOBILE_APP_VERSION, appVersion);
  assert.equal(MOBILE_APP_MIN_VERSION, '2.1.15');
  assert.equal(MOBILE_IOS_CLIENT_ID, `jh-mobile-ios/${appVersion}`);
  assert.equal(MOBILE_ANDROID_CLIENT_ID, `jh-mobile-android/${appVersion}`);
});
