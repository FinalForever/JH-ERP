import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MOBILE_ANDROID_CLIENT_ID, MOBILE_APP_MIN_VERSION, MOBILE_APP_VERSION, MOBILE_IOS_CLIENT_ID, compareAppVersions, isSupportedMobileAppVersion } from '../src/lib/mobile-client';

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const iosWorkflow = readFileSync('.github/workflows/ios.yml', 'utf8');
const androidWorkflow = readFileSync('.github/workflows/android.yml', 'utf8');
test('当前服务端、Windows 与移动 App 版本同步；默认 Android 构建号为 Build 1', () => {
  const serverVersion = json('package.json').version as string;
  assert.match(serverVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(json('package-lock.json').version, serverVersion);
  assert.equal(json('package-lock.json').packages[''].version, serverVersion);
  assert.equal(json('desktop/package.json').version, serverVersion, 'Windows 客户端版本与服务端一致');

  // 移动 App 版本以 mobile/package.json 为准，各移动工程文件与服务端识别常量必须彼此一致，
  // 但不要求等于服务端版本：服务端只按 MOBILE_APP_MIN_VERSION（最低兼容版本）判断能否连接。
  const appVersion = json('mobile/package.json').version as string;
  const esc = appVersion.replace(/\./g, '\\.');
  assert.equal(json('mobile/package-lock.json').version, appVersion);
  const cap = json('mobile/capacitor.config.json');
  assert.equal(cap.appendUserAgent, `JHERPMobile/${appVersion}`);
  assert.equal(cap.ios.appendUserAgent, `JHERPMobile/${appVersion} (iOS)`);
  assert.equal(cap.android.appendUserAgent, `JHERPMobile/${appVersion} (Android)`);
  assert.match(readFileSync('mobile/www/erp-mobile-bridge.js', 'utf8'), new RegExp(`var APP_VERSION = '${esc}'`));
  const pbx = readFileSync('mobile/ios/App/App.xcodeproj/project.pbxproj', 'utf8');
  assert.deepEqual([...new Set([...pbx.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]))], [appVersion]);
  const androidGradle = readFileSync('mobile/android/app/build.gradle', 'utf8');
  assert.match(androidGradle, new RegExp(`versionName "${esc}"`));
  const [ma, mi, pa] = appVersion.split('.').map(Number);
  assert.match(androidGradle, new RegExp(`versionCode\\(\\(project\\.findProperty\\('jhVersionCode'\\) \\?: '${ma * 1000000 + mi * 10000 + pa * 100 + 1}'\\) as Integer\\)`));
  assert.match(androidGradle, /parse\(file\('\.\.\/\.\.\/\.\.\/package\.json'\)\)\.version/);
  assert.match(androidGradle, /info\.appVersion != jhExpectedAppVersion/);
  assert.match(androidGradle, /if \(info\.version != jhExpectedUiVersion\)/);
  assert.doesNotMatch(androidGradle, /jhExpectedUiVersion = android\.defaultConfig\.versionName/);
  assert.equal(MOBILE_APP_VERSION, appVersion);
  assert.equal(MOBILE_APP_MIN_VERSION, '2.1.38');
  assert.ok(compareAppVersions(MOBILE_APP_MIN_VERSION, appVersion) <= 0, '最低兼容版本不得高于当前 App');
  assert.ok(compareAppVersions(appVersion, serverVersion) <= 0, 'App 版本不应超过服务端版本');
  assert.ok(isSupportedMobileAppVersion(MOBILE_APP_MIN_VERSION) && isSupportedMobileAppVersion(appVersion));
  assert.ok(!isSupportedMobileAppVersion('2.1.37'));
  assert.ok(!isSupportedMobileAppVersion('2.1.28'));
  assert.equal(MOBILE_IOS_CLIENT_ID, `jh-mobile-ios/${appVersion}`);
  assert.equal(MOBILE_ANDROID_CLIENT_ID, `jh-mobile-android/${appVersion}`);
  assert.match(iosWorkflow, /IOS_VERSION.*SERVER_APP_VERSION/);
  assert.match(iosWorkflow, /SERVER_APP_VERSION.*IOS_VERSION/);
  assert.match(iosWorkflow, /server_version=\$\{ROOT_VERSION\}/);
  assert.match(iosWorkflow, /steps\.version\.outputs\.server_version/);
  assert.match(iosWorkflow, /appVersion.*steps\.version\.outputs\.version/);
  assert.match(androidWorkflow, /SERVER_VERSION.*MOBILE_VERSION/);
  assert.match(androidWorkflow, /MOBILE_VERSION.*SERVER_VERSION/);
  assert.match(androidWorkflow, /UA_MARKER.*MOBILE_VERSION/);
  assert.match(androidWorkflow, /TAG_PREFIX="android-v\$\{MOBILE_VERSION\}-"/);
  assert.match(androidWorkflow, /VERSION_CODE=\$\(\( MAJOR \* 1000000 \+ MINOR \* 10000 \+ PATCH \* 100 \+ BUILD \)\)/);
  assert.match(androidWorkflow, /server_version=\$\{ROOT_VERSION\}/);
  assert.match(androidWorkflow, /appVersion.*\$\{VERSION\}/);
});
