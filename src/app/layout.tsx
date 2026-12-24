import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import './globals.css';
import { PwaRegister } from '@/components/PwaRegister';
import { DesktopIdleLockGate } from '@/components/DesktopIdleLockGate';
import { AppDialogHost } from '@/components/AppDialogHost';
import { NumericInputSafety } from '@/components/NumericInputSafety';
import { GlobalKeyboardGuard } from '@/components/GlobalKeyboardGuard';
import { CspNonceProvider } from '@/lib/csp-nonce';

export const metadata: Metadata = {
  title: '嘉恒进销存',
  description: '自托管批发货品与赊销挂账进销存 Web/PWA 系统',
  manifest: '/manifest.json',
  icons: {
    icon: [{ url: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { url: '/icon-512.png', sizes: '512x512', type: 'image/png' }],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: '嘉恒进销存',
  },
};

export const viewport: Viewport = {
  themeColor: '#0d2247',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const requestHeaders = await headers();
  const nonce = requestHeaders.get('x-nonce') || '';
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        <CspNonceProvider nonce={nonce}>
          <PwaRegister />
          <NumericInputSafety />
          <GlobalKeyboardGuard />
          <DesktopIdleLockGate />
          {children}
          <AppDialogHost />
        </CspNonceProvider>
      </body>
    </html>
  );
}
