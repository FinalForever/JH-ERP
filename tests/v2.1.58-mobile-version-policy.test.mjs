// 回归服务端与移动端版本策略；v2.2.79 起服务端独立迭代（桌面端随服务端 2.2.79），移动 App 保持 2.2.78，最低兼容 2.1.38。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const read = (p) => readFileSync(p, 'utf8');
test('当前移动 App 版本与客户端标识同步为 2.2.78 / 默认 Android 构建号 2027801 / iOS Build 1', () => {
  assert.equal(JSON.parse(read('package.json')).version, '2.2.79');
  assert.equal(JSON.parse(read('mobile/package.json')).version, '2.2.78');
  assert.match(read('mobile/android/app/build.gradle'), /versionName "2\.2\.78"/);
  assert.match(read('mobile/android/app/build.gradle'), /\?: '2027801'/);
  assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /MARKETING_VERSION = 2\.2\.78;/);
  assert.equal((read('mobile/ios/App/App.xcodeproj/project.pbxproj').match(/CURRENT_PROJECT_VERSION = 1;/g) || []).length, 2);
  assert.match(read('mobile/capacitor.config.json'), /JHERPMobile\/2\.2\.78/);
  assert.match(read('mobile/www/erp-mobile-bridge.js'), /APP_VERSION = '2\.2\.78'/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_VERSION = '2\.2\.78'/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_MIN_VERSION = '2\.1\.38'/);
  assert.match(read('INSTALL.md'), /服务端 \/ Windows 客户端 2\.2\.79；手机 App 2\.2\.78/);
  assert.match(read('AI-AGENT-HANDOFF.md'), /Android\/iOS App 版本同步为 `2\.2\.78`/);
  assert.match(read('mobile/README-移动端.md'), /App v2\.2\.78/);
});
