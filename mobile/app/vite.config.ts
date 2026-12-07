import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(appDir, '..');
const rootDir = path.resolve(mobileDir, '..');

/**
 * 内置界面构建标识：服务器/UI 代码版本、目标原生 App 版本、提交和构建时间。写入 JS 与 build-info.json，
 * 分别校验内嵌 UI 是否为本次服务端代码构建，以及它是否面向当前移动 App 版本。
 */
function gitCommit(): string {
  const fromEnv = process.env.JH_UI_COMMIT || process.env.GITHUB_SHA || '';
  if (fromEnv) return fromEnv.slice(0, 12);
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}
const uiBuild = {
  version: String(JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version),
  appVersion: String(JSON.parse(readFileSync(path.join(mobileDir, 'package.json'), 'utf8')).version),
  commit: gitCommit(),
  builtAt: new Date().toISOString(),
  builtAtMs: Date.now(),
};

/**
 * 嘉恒进销存 App 内置移动端界面（React SPA）。
 * - 产物输出到 mobile/www/erp/，由 `npx cap sync ios` 复制进 App；启动文件 erp/index.html（ServerStore.activeAppStartPath）。
 * - base 使用相对路径，所有资源都是带扩展名的文件，不依赖 Capacitor 的目录路由。
 * - 复用服务端仓库 src/ 下的纯前端模块（打印模板渲染、扫码规则、原生桥封装），React 只从 mobile/node_modules 解析一份。
 */
export default defineConfig({
  root: appDir,
  base: './',
  plugins: [
    react(),
    {
      name: 'jh-ui-build-info',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'build-info.json', source: `${JSON.stringify(uiBuild, null, 2)}\n` });
      },
    },
  ],
  resolve: {
    alias: [
      { find: /^next\/image$/, replacement: path.join(appDir, 'src/shims/next-image.tsx') },
      { find: /^@\/(.*)$/, replacement: path.join(rootDir, 'src/$1') },
      { find: /^react$/, replacement: path.join(mobileDir, 'node_modules/react') },
      { find: /^react\/(.*)$/, replacement: path.join(mobileDir, 'node_modules/react/$1') },
      { find: /^react-dom$/, replacement: path.join(mobileDir, 'node_modules/react-dom') },
      { find: /^react-dom\/(.*)$/, replacement: path.join(mobileDir, 'node_modules/react-dom/$1') },
      { find: /^html-to-image$/, replacement: path.join(mobileDir, 'node_modules/html-to-image') },
    ],
    dedupe: ['react', 'react-dom'],
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'production'),
    __JH_UI_BUILD__: JSON.stringify(uiBuild),
  },
  // 不读取仓库根目录的 postcss.config.js（Tailwind 只用于电脑版）
  css: { postcss: { plugins: [] } },
  server: { fs: { allow: [rootDir] } },
  build: {
    outDir: path.join(mobileDir, 'www/erp'),
    emptyOutDir: true,
    target: ['safari16', 'es2020'],
    sourcemap: false,
    // pdf.js（分享面板 PDF 预览）按需加载，worker 模块约 1.4MB，仅打包在 App 本地
    chunkSizeWarningLimit: 1600,
    assetsInlineLimit: 0,
  },
});
