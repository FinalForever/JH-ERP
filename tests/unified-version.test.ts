import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MOBILE_ANDROID_CLIENT_ID, MOBILE_APP_VERSION, MOBILE_IOS_CLIENT_ID } from '../src/lib/mobile-client';

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

test('v2.1.25 统一版本：服务端、Windows 客户端、iOS、Android、移动端 UI 与服务端移动标识使用同一版本号', () => {
  const version = json('package.json').version as string;
  assert.equal(version, '2.1.25');
  assert.equal(json('package-lock.json').version, version);
  assert.equal(json('package-lock.json').packages[''].version, version);
  assert.equal(json('desktop/package.json').version, version, 'Windows 客户端不再使用独立的 1.2.x 版本');
  assert.equal(json('mobile/package.json').version, version);
  assert.equal(json('mobile/package-lock.json').version, version);
  const cap = json('mobile/capacitor.config.json');
  assert.equal(cap.appendUserAgent, `JHERPMobile/${version}`);
  assert.equal(cap.ios.appendUserAgent, `JHERPMobile/${version} (iOS)`);
  assert.equal(cap.android.appendUserAgent, `JHERPMobile/${version} (Android)`);
  assert.match(readFileSync('mobile/www/erp-mobile-bridge.js', 'utf8'), new RegExp(`var APP_VERSION = '${version.replace(/\./g, '\\.')}'`));
  const pbx = readFileSync('mobile/ios/App/App.xcodeproj/project.pbxproj', 'utf8');
  assert.deepEqual([...new Set([...pbx.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]))], [version]);
  assert.deepEqual([...new Set([...pbx.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]))], ['1']);
  const androidGradle = readFileSync('mobile/android/app/build.gradle', 'utf8');
  assert.match(androidGradle, new RegExp(`versionName "${version.replace(/\./g, '\\.') }"`));
  assert.match(androidGradle, /versionCode\(\(project\.findProperty\('jhVersionCode'\) \?: '2012501'\) as Integer\)/);
  assert.equal(MOBILE_APP_VERSION, version);
  assert.equal(MOBILE_IOS_CLIENT_ID, `jh-mobile-ios/${version}`);
  assert.equal(MOBILE_ANDROID_CLIENT_ID, `jh-mobile-android/${version}`);
});
