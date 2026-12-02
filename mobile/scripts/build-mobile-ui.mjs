import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(mobileDir, '..');
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'jh-erp-mobile-ui-'));
const copyIfPresent = (from, to) => {
  if (existsSync(from)) cpSync(from, to, { recursive: true });
};

try {
  for (const name of ['src', 'public']) {
    copyIfPresent(path.join(rootDir, name), path.join(tempDir, name));
  }
  for (const name of ['next-env.d.ts', 'tsconfig.json', 'postcss.config.js', 'tailwind.config.mjs', 'package.json']) {
    copyIfPresent(path.join(rootDir, name), path.join(tempDir, name));
  }
  symlinkSync(path.join(rootDir, 'node_modules'), path.join(tempDir, 'node_modules'), 'dir');

  // 远端 Next.js SSR 页面与 API 路由不进入客户端产物；App 只携带 React UI，业务数据走服务器 API。
  rmSync(path.join(tempDir, 'src/app/api'), { recursive: true, force: true });
  for (const file of ['src/proxy.ts', 'src/middleware.ts', 'src/instrumentation.ts', 'src/instrumentation-node.ts']) {
    rmSync(path.join(tempDir, file), { force: true });
  }
  rmSync(path.join(tempDir, 'src/app/login/layout.tsx'), { force: true });
  // Static App assets have no request-time CSP response header; replace only the temporary export's provider.
  writeFileSync(path.join(tempDir, 'src/lib/csp-nonce.tsx'), readFileSync(path.join(mobileDir, 'scripts/csp-nonce-static.tsx'), 'utf8'));

  writeFileSync(path.join(tempDir, 'next.config.ts'), `import type { NextConfig } from 'next';\nconst nextConfig: NextConfig = { output: 'export', basePath: '/erp', trailingSlash: true, poweredByHeader: false, images: { unoptimized: true } };\nexport default nextConfig;\n`);
  writeFileSync(path.join(tempDir, 'src/app/layout.tsx'), `import type { Metadata, Viewport } from 'next';\nimport './globals.css';\nimport { AppDialogHost } from '@/components/AppDialogHost';\nimport { NumericInputSafety } from '@/components/NumericInputSafety';\nimport { CspNonceProvider } from '@/lib/csp-nonce';\nexport const metadata: Metadata = { title: '嘉恒进销存', description: '自托管进销存移动客户端', appleWebApp: { capable: true, statusBarStyle: 'default', title: '嘉恒进销存' } };\nexport const viewport: Viewport = { themeColor: '#0d2247', width: 'device-width', initialScale: 1, viewportFit: 'cover' };\nexport default function RootLayout({ children }: { children: React.ReactNode }) { return <html lang="zh-CN"><body className="antialiased"><CspNonceProvider nonce=""><NumericInputSafety />{children}<AppDialogHost /></CspNonceProvider></body></html>; }\n`);
  writeFileSync(path.join(tempDir, 'src/app/page.tsx'), `import { MobileBootstrap } from '@/components/MobileBootstrap';\nexport default function HomePage() { return <MobileBootstrap />; }\n`);

  const nextBin = path.join(rootDir, 'node_modules/next/dist/bin/next');
  const result = spawnSync(process.execPath, [nextBin, 'build', '--webpack'], {
    cwd: tempDir,
    stdio: 'inherit',
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_MOBILE_APP: '1', NODE_ENV: 'production' },
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  if (process.exitCode) throw new Error('Next.js 静态导出失败');

  const outputDir = path.join(tempDir, 'out');
  if (!existsSync(path.join(outputDir, 'index.html')) || !existsSync(path.join(outputDir, 'login/index.html'))) {
    throw new Error('静态导出缺少首页或登录页');
  }
  const packageJson = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const destDir = path.join(mobileDir, 'www/erp');
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(outputDir, destDir, { recursive: true });
  console.log(`已生成 Capacitor 内置 UI：${path.relative(rootDir, destDir)}（JH-ERP ${packageJson.version}）`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
