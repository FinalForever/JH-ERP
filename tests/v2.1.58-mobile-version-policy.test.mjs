// v2.1.58：服务端升级不顺带升级 App（用户版本策略）。App 源码版本与文档一致为 2.1.53，最低兼容 2.1.38。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(p, 'utf8');

test('v2.1.58 移动 App 版本保持 2.1.53 / 默认构建号 2015301 / iOS 1，文档一致', () => {
  assert.equal(JSON.parse(read('mobile/package.json')).version, '2.1.53');
  assert.match(read('mobile/android/app/build.gradle'), /versionName "2\.1\.53"/);
  assert.match(read('mobile/android/app/build.gradle'), /\?: '2015301'/);
  assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /MARKETING_VERSION = 2\.1\.53;/);
  assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /CURRENT_PROJECT_VERSION = 1;/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_VERSION = '2\.1\.53'/);
  assert.match(read('src/lib/mobile-client.ts'), /MOBILE_APP_MIN_VERSION = '2\.1\.38'/);
  assert.match(read('INSTALL.md'), /手机 App 2\.1\.53（服务端接受 2\.1\.38 及以上的 App）/);
  assert.match(read('AI-AGENT-HANDOFF.md'), /Android\/iOS App 独立版本为 `2\.1\.53`/);
  assert.match(read('mobile/README-移动端.md'), /2\.1\.53/);
});
