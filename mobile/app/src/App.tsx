import { useEffect, type ReactElement } from 'react';
import { useApp } from './lib/app-context.tsx';
import { guardRoute, type RoutePattern } from './lib/router.ts';
import { bridge, isNativeApp, openServerSettings } from './lib/bridge.ts';
import { isSwipeBackAllowedPath, useSwipeBack } from './lib/swipe-back.ts';
import { LoginPage } from './pages/Login.tsx';
import { HomePage } from './pages/Home.tsx';
import { FunctionsPage } from './pages/Functions.tsx';
import { AnalyticsPage } from './pages/Analytics.tsx';
import { MinePage, ShopPage, StaffPage, DevicesPage, MessagesPage, SettingsPage } from './pages/Mine.tsx';
import { ShopEditPage } from './pages/ShopEdit.tsx';
import { AuditLogsPage } from './pages/AuditLogs.tsx';
import { SalesListPage } from './pages/SalesList.tsx';
import { SalesDetailPage } from './pages/SalesDetail.tsx';
import { SalesEditorPage } from './pages/SalesEditor.tsx';
import { QuickPricePage } from './pages/QuickPrice.tsx';
import { ProductsPage, ProductDetailPage } from './pages/Products.tsx';
import { ProductEditorPage } from './pages/ProductEditor.tsx';
import { CustomersPage, CustomerDetailPage, CustomerEditorPage, SuppliersPage, SupplierEditorPage } from './pages/Parties.tsx';
import { PurchasesPage, PurchaseDetailPage, PurchaseEditorPage } from './pages/Purchases.tsx';
import { StocktakeListPage, StocktakeEditorPage, StockAlertsPage } from './pages/Inventory.tsx';
import { FinanceOrdersPage, FinanceOrderEditorPage, DailyFinancePage, DailyFinanceEditorPage, FundFlowsPage, AccountsPage, ReconciliationPage, ReconciliationDetailPage } from './pages/Finance.tsx';
import { Page } from './components/ui.tsx';

const PAGES: Record<RoutePattern, () => ReactElement> = {
  '/': () => <HomePage />,
  '/analytics': () => <AnalyticsPage />,
  '/mine': () => <MinePage />,
  '/login': () => <LoginPage />,
  '/functions': () => <FunctionsPage />,
  '/sales': () => <SalesListPage />,
  '/sales/new': () => <SalesEditorPage />,
  '/sales/:id': () => <SalesDetailPage />,
  '/sales/:id/edit': () => <SalesEditorPage />,
  '/quick-price': () => <QuickPricePage />,
  '/products': () => <ProductsPage />,
  '/products/new': () => <ProductEditorPage />,
  '/products/:id': () => <ProductDetailPage />,
  '/products/:id/edit': () => <ProductEditorPage />,
  '/customers': () => <CustomersPage />,
  '/customers/new': () => <CustomerEditorPage />,
  '/customers/:id': () => <CustomerDetailPage />,
  '/customers/:id/edit': () => <CustomerEditorPage />,
  '/suppliers': () => <SuppliersPage />,
  '/suppliers/new': () => <SupplierEditorPage />,
  '/suppliers/:id/edit': () => <SupplierEditorPage />,
  '/purchases': () => <PurchasesPage />,
  '/purchases/new': () => <PurchaseEditorPage />,
  '/purchases/:id': () => <PurchaseDetailPage />,
  '/inventory': () => <ProductsPage mode="inventory" />,
  '/stocktake': () => <StocktakeListPage />,
  '/stocktake/new': () => <StocktakeEditorPage />,
  '/stock-alerts': () => <StockAlertsPage />,
  '/finance/orders': () => <FinanceOrdersPage />,
  '/finance/orders/new': () => <FinanceOrderEditorPage />,
  '/finance/daily': () => <DailyFinancePage />,
  '/finance/daily/new': () => <DailyFinanceEditorPage />,
  '/finance/flows': () => <FundFlowsPage />,
  '/finance/accounts': () => <AccountsPage />,
  '/reconciliation': () => <ReconciliationPage />,
  '/reconciliation/:kind/:id': () => <ReconciliationDetailPage />,
  '/messages': () => <MessagesPage />,
  '/shop': () => <ShopPage />,
  '/staff': () => <StaffPage />,
  '/devices': () => <DevicesPage />,
  '/settings': () => <SettingsPage />,
  '/settings/shop': () => <ShopEditPage />,
  '/settings/audit-logs': () => <AuditLogsPage />,
};

export function App() {
  const { route, user, booting, bootError, refreshSession, navigate, back } = useApp();
  const redirect = booting || bootError ? null : guardRoute(route.path, Boolean(user));
  // v2.2.62：左侧边缘右滑返回（仅非一级 Tab / 非登录页；弹层或输入中不误触）
  const swipeBack = useSwipeBack(
    !booting && !bootError && Boolean(user) && !user?.isSuperAdmin && !redirect && isSwipeBackAllowedPath(route.path),
    () => back('/'),
  );

  useEffect(() => {
    if (redirect) navigate(redirect, undefined, { replace: true });
  }, [redirect, navigate]);

  // 路由切换回到页面顶部
  useEffect(() => { window.scrollTo(0, 0); }, [route.path]);

  if (booting) return <div className="loading" style={{ paddingTop: '40vh' }}>正在连接服务器…</div>;
  if (bootError) {
    return (
      <div className="login-wrap">
        <div className="login-card center">
          <div style={{ fontSize: 18, fontWeight: 600 }}>暂时无法连接服务器</div>
          <p className="sub" style={{ lineHeight: 1.7 }}>{bootError}。请检查网络或切换服务器地址。</p>
          <button type="button" className="btn primary block" onClick={() => void refreshSession()}>重试</button>
          {isNativeApp() ? <button type="button" className="btn ghost block" style={{ marginTop: 10 }} onClick={() => void openServerSettings()}>切换服务器</button> : null}
        </div>
      </div>
    );
  }
  if (user?.isSuperAdmin) {
    return (
      <div className="login-wrap">
        <div className="login-card center">
          <p>平台超级管理员请使用电脑版管理控制台。</p>
          <button type="button" className="btn primary block" onClick={() => {
            // v2.1.94：超管退出同样要清原生层令牌与图片缓存（旧代码只发一个 logout 请求就 reload，
            // 设备上的 mobileToken 与 imageBlobCache 原样留着）
            void fetch('/api/auth/logout', { method: 'POST' }).finally(async () => {
              try { await bridge()?.clearAuthContext?.(); } catch { /* 桥不可用时忽略 */ }
              window.location.reload();
            });
          }}>退出</button>
        </div>
      </div>
    );
  }
  if (redirect) return null;
  const render = route.pattern ? PAGES[route.pattern] : null;
  if (!render) {
    return <Page title="页面不存在" backFallback="/"><div className="empty">页面不存在，<button type="button" className="accent" onClick={() => navigate('/', undefined, { replace: true })}>返回首页</button></div></Page>;
  }
  return (
    <>
      <div className="app" key={route.path}>{render()}</div>
      <div className={`swipe-back-indicator${swipeBack.active ? ' active' : ''}`} style={{ opacity: swipeBack.active ? 0.35 + swipeBack.progress * 0.65 : 0 }} aria-hidden="true">
        <span style={{ transform: `translateX(${Math.round(swipeBack.progress * 14)}px)` }} />
      </div>
    </>
  );
}
