import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(appDir, '..');
const rootDir = path.resolve(mobileDir, '..');

/**
 * 嘉恒进销存 App 内置移动端界面（React SPA）。
 * - 产物输出到 mobile/www/erp/，由 `npx cap sync ios` 复制进 App；启动文件 erp/index.html（ServerStore.activeAppStartPath）。
 * - base 使用相对路径，所有资源都是带扩展名的文件，不依赖 Capacitor 的目录路由。
 * - 复用服务端仓库 src/ 下的纯前端模块（打印模板渲染、扫码规则、原生桥封装），React 只从 mobile/node_modules 解析一份。
 */
export default defineConfig({
  root: appDir,
  base: './',
  plugins: [react()],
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
