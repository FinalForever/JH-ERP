// 回归服务端与移动端版本轨道独立；当前服务端为 2.1.97、App 为 2.1.53，最低兼容 2.1.38。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const read = (p) => readFileSync(p, 'utf8');
test('当前移动 App 版本与客户端标识保持 2.1.53 / 默认 Android 构建号 2015302 / iOS Build 2', () => {
  assert.equal(JSON.parse(read('package.json')).version, '2.1.97');
  assert.equal(JSON.parse(read('mobile/package.json')).version, '2.1.53');
  assert.match(read('mobile/android/app/build.gradle'), /versionName "2\.1\.53"/);
  assert.match(read('mobile/android/app/build.gradle'), /\?: '2015302'/);
  assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /MARKETING_VERSION = 2\.1\.53;/);
  assert.equal((read('mobile/ios/App/App.xcodeproj/project.pbxproj').match(/CURRENT_PROJECT_VERSION = 2;/g) || []).length, 2);
  assert.match(read('mobile/capacitor.config.json'), /JHERPMobile\/2\.1\.53/);
  assert.match(read('mobile/www/erp-mobile-bridge.js'), /APP_VERSION = '2\.1\.53'/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_VERSION = '2\.1\.53'/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_MIN_VERSION = '2\.1\.38'/);
  assert.match(read('INSTALL.md'), /服务端 \/ Windows 客户端 2\.1\.97；手机 App 2\.1\.53/);
  assert.match(read('AI-AGENT-HANDOFF.md'), /Android\/iOS App 独立版本为 `2\.1\.53`/);
  assert.match(read('mobile/README-移动端.md'), /App v2\.1\.53/);
});
