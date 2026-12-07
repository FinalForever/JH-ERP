/**
 * 构建 App 内置的移动端原生风格界面（mobile/app，Vite + React + TypeScript）。
 *
 * - 产物输出到 mobile/www/erp/（启动文件 erp/index.html，见 ServerStore.activeAppStartPath），
 *   随后由 `npx cap sync ios` 复制进 iOS 工程；界面完全打包在 App 内，服务器只提供 /api 数据接口。
 * - 只依赖 mobile/node_modules（先在 mobile/ 下执行 npm ci），不再需要 prisma generate 或 Next.js 静态导出。
 * - 先做 TypeScript 类型检查，再用 Vite 打包；任一步失败即以非零状态退出，CI 会中止。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(mobileDir, '..');
const appDir = path.join(mobileDir, 'app');
const bin = (pkg, file) => path.join(mobileDir, 'node_modules', pkg, file);

function run(label, args) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(process.execPath, args, { cwd: mobileDir, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production' } });
  if (result.status !== 0) {
    console.error(`✖ ${label} 失败（退出码 ${result.status ?? result.signal}）`);
    process.exit(result.status || 1);
  }
}

for (const [pkg, file] of [['typescript', 'bin/tsc'], ['vite', 'bin/vite.js']]) {
  if (!existsSync(bin(pkg, file))) {
    console.error(`缺少 mobile/node_modules/${pkg}，请先在 mobile/ 目录执行 npm ci`);
    process.exit(1);
  }
}

run('类型检查（mobile/app）', [bin('typescript', 'bin/tsc'), '-p', path.join(appDir, 'tsconfig.json')]);
run('Vite 打包 → mobile/www/erp', [bin('vite', 'bin/vite.js'), 'build', '--config', path.join(appDir, 'vite.config.ts')]);

const outputIndex = path.join(mobileDir, 'www/erp/index.html');
if (!existsSync(outputIndex)) {
  console.error('构建产物缺少 mobile/www/erp/index.html');
  process.exit(1);
}
const html = readFileSync(outputIndex, 'utf8');
if (!/src="\.\/assets\/[^"]+\.js"/.test(html)) {
  console.error('构建产物的脚本必须使用相对路径 ./assets/*.js（Capacitor 从 erp/index.html 启动）');
  process.exit(1);
}
const version = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
const appVersion = JSON.parse(readFileSync(path.join(mobileDir, 'package.json'), 'utf8')).version;
// UI 代码版本跟随服务器；appVersion 跟随原生包，二者允许不同但均须与本次构建输入一致。
const buildInfoPath = path.join(mobileDir, 'www/erp/build-info.json');
if (!existsSync(buildInfoPath)) {
  console.error('构建产物缺少 mobile/www/erp/build-info.json');
  process.exit(1);
}
const buildInfo = JSON.parse(readFileSync(buildInfoPath, 'utf8'));
if (buildInfo.version !== version) {
  console.error(`build-info.json 版本 ${buildInfo.version} 与 package.json ${version} 不一致`);
  process.exit(1);
}
if (buildInfo.appVersion !== appVersion) {
  console.error(`build-info.json 目标 App 版本 ${buildInfo.appVersion} 与 mobile/package.json ${appVersion} 不一致`);
  process.exit(1);
}
console.log(`界面构建标识：UI ${buildInfo.version} · App ${buildInfo.appVersion} · ${buildInfo.commit} · ${buildInfo.builtAt}`);
console.log(`\n已生成 App 内置移动端界面：mobile/www/erp（UI ${version}，App ${appVersion}）`);
