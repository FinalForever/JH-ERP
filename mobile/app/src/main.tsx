import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CspNonceProvider } from '../../../src/lib/csp-nonce.tsx';
import { AppProvider } from './lib/app-context.tsx';
import { App } from './App.tsx';
import { BiometricGate } from './components/BiometricGate.tsx';
import './styles.css';
import { hydrateOrderEntryStyleFromNative } from './lib/app-prefs.ts';

// v2.1.19：开单界面样式以原生本机存储为准（WKWebView localStorage 异步落盘可能丢失）
void hydrateOrderEntryStyleFromNative();

/** 打印模板渲染器（PrintRenderer）通过 CspNonceProvider 生成样式表；App 内置页面没有服务器 CSP nonce，使用本地随机值。 */
function localNonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CspNonceProvider nonce={localNonce()}>
      <AppProvider>
        {/* v2.1.16 生物识别解锁：开启后启动 / 从后台返回时遮罩界面并要求验证 */}
        <BiometricGate>
          <App />
        </BiometricGate>
      </AppProvider>
    </CspNonceProvider>
  </StrictMode>,
);
