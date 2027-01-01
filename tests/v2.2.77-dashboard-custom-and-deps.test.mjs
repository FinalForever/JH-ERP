// v2.2.77：回归第 3 类安全/小版本依赖与镜像升级、版本号同步及首页可自定义卡片布局。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));

test('v2.2.77: 根目录、mobile、desktop 版本号及安全/同大版本依赖全部升级到位', () => {
  const rootPkg = readJson('package.json');
  const rootLock = readJson('package-lock.json');
  assert.equal(rootPkg.version, '2.2.79');
  assert.equal(rootPkg.dependencies.parse5, '8.1.1');
  assert.equal(rootPkg.overrides.mysql2, '3.27.0');
  assert.equal(rootLock.packages['node_modules/parse5'].version, '8.1.1');
  assert.equal(rootLock.packages['node_modules/mysql2'].version, '3.27.0');
  assert.equal(rootLock.packages['node_modules/jose'].version, '6.3.1');
  assert.equal(rootLock.packages['node_modules/lucide-react'].version, '1.97.0');
  assert.equal(rootLock.packages['node_modules/ip2region.js'].version, '3.2.2');
  assert.equal(rootLock.packages['node_modules/eslint-config-next'].version, '16.5.3');
  assert.equal(rootLock.packages['node_modules/postcss'].version, '8.5.35');

  const mobilePkg = readJson('mobile/package.json');
  const mobileLock = readJson('mobile/package-lock.json');
  assert.equal(mobilePkg.version, '2.2.78');
  assert.equal(mobileLock.packages['node_modules/@capacitor/core'].version, '9.2.1');
  assert.equal(mobileLock.packages['node_modules/@capacitor/barcode-scanner'].version, '4.1.0');
  assert.equal(mobileLock.packages['node_modules/tar'].version, '8.2.3');

  const desktopPkg = readJson('desktop/package.json');
  const desktopLock = readJson('desktop/package-lock.json');
  assert.equal(desktopPkg.version, '2.2.79');
  assert.equal(desktopPkg.devDependencies.electron, '45.8.3');
  assert.equal(desktopPkg.overrides['app-builder-lib'].semver, '7.8.6');
  assert.equal(desktopLock.packages['node_modules/electron'].version, '45.8.3');
  assert.equal(desktopLock.packages['node_modules/semver'].version, '7.8.6');
});

test('v2.2.77 F-NEW-02: 桌面端 tar >= 8.2.3、mobile status-bar 9.0.4 且无受影响的旧 tar', () => {
  const desktopPkg = readJson('desktop/package.json');
  const desktopLock = readJson('desktop/package-lock.json');
  assert.equal(desktopPkg.overrides.tar, '>=8.2.3');
  const tarEntries = Object.entries(desktopLock.packages).filter(([k]) => k.endsWith('/tar'));
  assert.ok(tarEntries.length > 0);
  for (const [key, meta] of tarEntries) {
    const [major, minor, patch] = meta.version.split('-')[0].split('.').map(Number);
    assert.ok(major > 8 || (major === 8 && (minor > 2 || (minor === 2 && patch >= 3))), `${key} tar=${meta.version}`);
  }
  const mobilePkg = readJson('mobile/package.json');
  const mobileLock = readJson('mobile/package-lock.json');
  assert.equal(mobilePkg.dependencies['@capacitor/status-bar'], '^9.0.4');
  assert.equal(mobileLock.packages['node_modules/@capacitor/status-bar'].version, '9.0.4');
});

test('v2.2.77: Docker 基础镜像与 npm 11.x 升级到位', () => {
  assert.match(read('Dockerfile'), /npm@11\.21\.3/);
  assert.match(read('Dockerfile.test'), /npm@11\.21\.3/);
  assert.match(read('docker-compose.yaml'), /postgres:18\.7-alpine3\.25/);
  assert.match(read('docker-compose.local.yaml'), /postgres:18\.7-alpine3\.25/);
  assert.match(read('backup/Dockerfile'), /^FROM alpine:3\.25/m);
});

test('v2.2.77: 首页仪表盘支持自定义卡片显隐、自由排序、固定三档尺寸及原权限门控不退化', () => {
  const layoutLib = read('src/lib/dashboard-layout.ts');
  assert.match(layoutLib, /export type DashboardCardSize = 'sm' \| 'md' \| 'lg';/);
  assert.match(layoutLib, /md:col-span-3 xl:col-span-3/);
  assert.match(layoutLib, /md:col-span-6 xl:col-span-6/);
  assert.match(layoutLib, /md:col-span-6 xl:col-span-12/);
  assert.match(layoutLib, /normalizeDashboardLayout/);
  assert.match(layoutLib, /reorderDashboardCards/);

  const dash = read('src/components/modules/DashboardView.tsx');
  assert.match(dash, /自定义卡片/);
  assert.match(dash, /恢复默认/);
  assert.match(dash, /draggable=\{editingLayout\}/);
  assert.match(dash, /setDashboardCardSize/);
  assert.match(dash, /recent_orders/);
  // 保留既有权限与空态回归守卫
  assert.match(dash, /const canSeeProfit = hasUserPermission\(currentUser, 'sensitive\.grossProfit'\);/);
  assert.match(dash, /const canSeeSalesData = hasUserPermission\(currentUser, 'sales\.view'\) \|\| hasUserPermission\(currentUser, 'analytics\.view'\);/);
  assert.match(dash, /const canQuickCreateSales = hasUserPermission\(currentUser, 'sales\.create'\);/);
  assert.match(dash, /data\.totalReceivableDebt !== undefined && data\.totalReceivableDebt !== null \? \(/);
  assert.match(dash, /canSeeCustomerPhone \? \(c\.phone \|\| '未留电话'\) : '—'/);
});
