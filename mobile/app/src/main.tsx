import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CspNonceProvider } from '../../../src/lib/csp-nonce.tsx';
import { AppProvider } from './lib/app-context.tsx';
import { App } from './App.tsx';
import './styles.css';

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
        <App />
      </AppProvider>
    </CspNonceProvider>
  </StrictMode>,
);
