'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { useEffect, useRef, useState } from 'react';
import { navigateWithFullReload } from '@/lib/full-page-navigation';
import { useSessionGuard } from '@/lib/use-session-guard';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import {
  Home,
  Package,
  FileText,
  Users,
  ShoppingCart,
  Warehouse,
  Wallet,
  BarChart3,
  Settings,
  Search,
  LogOut,
  X,
  FilePlus2,
  Menu,
  SlidersHorizontal,
  RefreshCw,
  Server,
  ZoomIn,
  ZoomOut,
  RotateCcw,
} from 'lucide-react';
import { CurrentUser, SalesOrderRow, SystemSettings } from '@/lib/types';
import { hasModuleAccess } from '@/lib/permissions';
import { hasUserPermission } from '@/lib/ui-permissions';
import { canCloseWorkspaceTab, replaceSalesCreationTabWithDetail, salesDetailTabKey } from '@/lib/document-navigation';
import { insertWorkspaceTab } from '@/lib/workspace-tabs';
import { QuickPriceModal } from '@/components/QuickPriceModal';
import { ServerUpdateButton } from '@/components/ServerUpdateButton';
import { DashboardView } from '@/components/modules/DashboardView';
import { ProductsView } from '@/components/modules/ProductsView';
import { ProductEditor } from '@/components/modules/ProductEditor';
import { ProductDetailView } from '@/components/modules/ProductDetailView';
import { SalesOrderEditor } from '@/components/modules/SalesOrderEditor';
import { SalesOrderListView } from '@/components/modules/SalesOrderListView';
import { SalesOrderDetailView } from '@/components/modules/SalesOrderDetailView';
import { CustomersView } from '@/components/modules/CustomersView';
import { PurchasesView } from '@/components/modules/PurchasesView';
import { InventoryView } from '@/components/modules/InventoryView';
import { FinanceSection, FinanceView } from '@/components/modules/FinanceView';
import { AnalyticsView } from '@/components/modules/AnalyticsView';
import { SettingsView } from '@/components/modules/SettingsView';
import { PersistentTabPanes } from '@/components/PersistentTabPanes';

interface OpenTab {
  key: string;
  title: string;
  closable: boolean;
  hasUnsavedChanges?: boolean;
  editingOrder?: SalesOrderRow | null;
}

const TAB_TITLES: Record<string, string> = {
  home: '首页',
  products: '商品列表',
  'sales-list': '销售单',
  'sales-return-list': '销售退货单',
  'sales-quote-list': '报价单',
  'product-new': '新增商品',
  'sales-new': '新增销售单',
  'sales-new-return': '新增销售退货单',
  'sales-new-quote': '新增报价单',
  customers: '客户管理',
  purchases: '进货管理',
  inventory: '库存管理',
  finance: '资金管理',
  analytics: '经营分析',
  settings: '系统设置',
};

function salesListKey(orderType: 'SALE' | 'RETURN' | 'QUOTE') {
  return orderType === 'RETURN' ? 'sales-return-list' : orderType === 'QUOTE' ? 'sales-quote-list' : 'sales-list';
}

function salesNewKey(orderType: 'SALE' | 'RETURN' | 'QUOTE') {
  return orderType === 'RETURN' ? 'sales-new-return' : orderType === 'QUOTE' ? 'sales-new-quote' : 'sales-new';
}

interface ErpWorkspaceProps {
  initialUser: CurrentUser;
  initialSettings: SystemSettings;
}

export function ErpWorkspace({ initialUser, initialSettings }: ErpWorkspaceProps) {
  useSessionGuard();
  const [currentUser, setCurrentUser] = useState<CurrentUser>(initialUser);
  const [settings, setSettings] = useState<SystemSettings>(initialSettings);
  const [tabs, setTabs] = useState<OpenTab[]>([
    { key: 'home', title: '首页', closable: false },
  ]);
  const [activeKey, setActiveKey] = useState('home');
  const [quickPriceOpen, setQuickPriceOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [salesListRefresh, setSalesListRefresh] = useState(0);
  const [productRefresh, setProductRefresh] = useState(0);
  const [financeNav, setFinanceNav] = useState<{ section: FinanceSection; action: 'list' | 'create'; nonce: number }>({
    section: 'receipts',
    action: 'list',
    nonce: 0,
  });
  const [financeMenuOpen, setFinanceMenuOpen] = useState(false);
  const [hasDesktopTitleBar, setHasDesktopTitleBar] = useState(false);
  const [desktopMenuOpen, setDesktopMenuOpen] = useState(false);
  const desktopMenuRef = useRef<HTMLDivElement | null>(null);

  function openFinance(section: FinanceSection, action: 'list' | 'create' = 'list') {
    setFinanceNav((prev) => ({ section, action, nonce: prev.nonce + 1 }));
    setFinanceMenuOpen(false);
    openTab('finance');
  }

  // 启动时恢复用户自定义的界面字体大小（默认 16px，支持 14/16/18/20px，不影响 mm 精确打印）
  useEffect(() => {
    const saved = Number(localStorage.getItem('erp_ui_font_px') || '16');
    const clamped = [14, 16, 18, 20].includes(saved) ? saved : 16;
    document.documentElement.dataset.erpUiFont = String(clamped);
  }, []);

  useEffect(() => {
    setHasDesktopTitleBar(Boolean(window.erpDesktop?.hasCustomTitleBar));
  }, []);

  useEffect(() => {
    if (!desktopMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (desktopMenuRef.current && !desktopMenuRef.current.contains(event.target as Node)) {
        setDesktopMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDesktopMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [desktopMenuOpen]);

  useEffect(() => {
    const bridge = window.erpDesktop;
    const account = String(settings.orgAccount || '').trim();
    const username = String(currentUser.username || '').trim();
    if (!bridge?.isDesktop || !account || !username) return;
    void bridge.updateIdleLockAuthContext({ account, username }).catch(() => {});
  }, [settings.orgAccount, currentUser.username]);

  function openTab(key: string, customTitle?: string, editingOrder?: SalesOrderRow | null, parentKey?: string) {
    setTabs((prev) => {
      const exists = prev.find((t) => t.key === key);
      if (exists) {
        if (editingOrder !== undefined) {
          return prev.map((t) => (t.key === key ? { ...t, title: customTitle || t.title, editingOrder } : t));
        }
        return prev;
      }
      const newTab: OpenTab = {
          key,
          title: customTitle || TAB_TITLES[key] || key,
          closable: key !== 'home',
          editingOrder,
      };
      return insertWorkspaceTab(prev, newTab, parentKey);
    });
    setActiveKey(key);
    setMobileMenuOpen(false);
  }

  const closingTabsRef = useRef<Set<string>>(new Set());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  async function closeTab(key: string) {
    if (closingTabsRef.current.has(key)) return;
    const closingTab = tabsRef.current.find((tab) => tab.key === key);
    closingTabsRef.current.add(key);
    try {
      // v1.51：应用内确认框是异步的，先问再关
      const discard = closingTab?.hasUnsavedChanges
        ? await appConfirm(`「${closingTab?.title || '此标签'}」中有未保存的单据内容，关闭后将丢失。确认关闭吗？`)
        : true;
      if (!canCloseWorkspaceTab(closingTab, () => discard)) return;

      const fallbackKey = tabsRef.current.filter((t) => t.key !== key).slice(-1)[0]?.key || 'home';
      setTabs((prev) => prev.filter((t) => t.key !== key));
      setActiveKey((current) => (current === key ? fallbackKey : current));
    } finally {
      closingTabsRef.current.delete(key);
    }
  }

  /** 保存成功或主动放弃后直接关闭（不再弹未保存确认） */
  function forceCloseTab(key: string, nextActive?: string) {
    const remaining = tabsRef.current.filter((t) => t.key !== key);
    const resolvedNext = nextActive && remaining.some((t) => t.key === nextActive)
      ? nextActive
      : remaining[remaining.length - 1]?.key || 'home';
    setTabs((prev) => prev.filter((t) => t.key !== key));
    setActiveKey((current) => (current === key ? resolvedNext : current));
  }

  // v1.39：商品新增 / 查看 / 编辑 / 复制都在独立标签页中打开
  const shortName = (name: string) => (name.length > 10 ? `${name.slice(0, 10)}…` : name);
  function openProductView(product: { id: string; name: string }, parentKey?: string) {
    openTab(`product-view-${product.id}`, `查看商品 ${shortName(product.name)}`, undefined, parentKey);
  }
  function openProductEdit(product: { id: string; name: string }, parentKey?: string) {
    openTab(`product-edit-${product.id}`, `修改商品 ${shortName(product.name)}`, undefined, parentKey);
  }
  function openProductCopy(product: { id: string; name: string }, parentKey?: string) {
    openTab(`product-copy-${product.id}`, `复制商品 ${shortName(product.name)}`, undefined, parentKey);
  }
  function returnToProductList(closingKey: string) {
    forceCloseTab(closingKey, 'products');
    openTab('products');
  }

  function updateTabUnsavedState(key: string, hasUnsavedChanges: boolean) {
    setTabs((prev) => {
      const index = prev.findIndex((tab) => tab.key === key);
      if (index < 0 || prev[index].hasUnsavedChanges === hasUnsavedChanges) return prev;
      const next = [...prev];
      next[index] = { ...next[index], hasUnsavedChanges };
      return next;
    });
  }

  useEffect(() => {
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      if (!tabs.some((tab) => tab.hasUnsavedChanges)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [tabs]);

  async function handleLogout() {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        appAlert(data.error || '退出登录未完成，请重试');
        return;
      }
      navigateWithFullReload('/login');
    } catch {
      appAlert('退出请求未能送达，请检查网络后重试');
    }
  }

  // v2.2.10：底部「开单」与左下「快捷开单」打开的都是销售开单页（sales-new），只认 sales.create。
  // 旧代码用 hasAnyUserPermission(['sales.create','sales.return.create','sales.quote.create'])：
  // 只有退货或报价权限的员工也看到「开单」，点进去 POST /api/sales 直接 403。
  const canQuickCreateSales = hasUserPermission(currentUser, 'sales.create');
  const canViewSales = hasUserPermission(currentUser, 'sales.view');
  const canImportSales = hasUserPermission(currentUser, 'sales.import');
  const canAccessSalesList = canViewSales || canQuickCreateSales || canImportSales;
  // v2.2.38：只有退货/报价开单权限（无 sales.create）的员工也要能看到对应列表入口；
  // 旧写法叠在 canQuickCreateSales（sales.create）上，结果只拿退货/报价权限的员工根本看不到列表。
  const canAccessSalesReturnList = canViewSales || hasUserPermission(currentUser, 'sales.return.create') || canImportSales;
  const canAccessSalesQuoteList = canViewSales || hasUserPermission(currentUser, 'sales.quote.create') || canImportSales;

  // 9 项左侧导航（根据当前角色权限自动过滤可见模块；销售/退货/报价按各自单据权限精确过滤）
  const navItems = [
    { key: 'home', label: '首页', icon: Home },
    { key: 'products', label: '商品', icon: Package },
    { key: 'sales-list', label: '销售单', icon: FileText },
    { key: 'sales-return-list', label: '销售退货单', icon: FileText },
    { key: 'sales-quote-list', label: '报价单', icon: FileText },
    { key: 'customers', label: '客户', icon: Users },
    { key: 'purchases', label: '进货', icon: ShoppingCart },
    { key: 'inventory', label: '库存', icon: Warehouse },
    { key: 'finance', label: '资金', icon: Wallet },
    { key: 'analytics', label: '分析', icon: BarChart3 },
    { key: 'settings', label: '设置', icon: Settings },
  ].filter((item) => {
    if (item.key === 'sales-list') return canAccessSalesList;
    if (item.key === 'sales-return-list') return canAccessSalesReturnList;
    if (item.key === 'sales-quote-list') return canAccessSalesQuoteList;
    return hasModuleAccess(item.key, currentUser.role, currentUser.permissions);
  });

  // v2.1.93：资金悬浮菜单逐项按权限显隐（与服务端 requirePermission 同一口径），
  // 旧代码「+ 新增收款/付款」「客户对账/供应商对账」对所有能进资金页的人都显示，点下去才 403。
  const canCollectFinance = hasUserPermission(currentUser, 'finance.collect');
  const canPayFinance = hasUserPermission(currentUser, 'finance.pay');
  const canRecordFinance = hasUserPermission(currentUser, 'finance.record');
  const canManageAccount = hasUserPermission(currentUser, 'finance.account.manage');
  // v2.2.12：悬浮菜单的「资金流水」入口与对账入口都依赖 finance.view（/api/finance 与
  // /api/finance/reconciliation 都按它拦），无该权限只剩空表 + 错误提示。
  const canViewFinance = hasUserPermission(currentUser, 'finance.view');
  const canCustomerRecon = canViewFinance && hasUserPermission(currentUser, 'sensitive.customerDebt');
  const canSupplierRecon = canViewFinance && hasUserPermission(currentUser, 'sensitive.supplierDebt');
  // v2.1.93：手机底部导航与 PC 左侧导航同一口径——按模块访问权过滤。
  // 旧代码是写死的四项，没有 products.view / customers.view 的员工照样看到入口，点进去才 403。
  const mobileNavItems = [
    ...(canQuickCreateSales ? [{ key: 'sales-new', label: '开单', icon: FilePlus2 }] : []),
    ...(canAccessSalesList ? [{ key: 'sales-list', label: '单据', icon: FileText }] : []),
    { key: 'products', label: '商品', icon: Package },
    { key: 'customers', label: '客户', icon: Users },
  ].filter((item) => hasModuleAccess(item.key, currentUser.role, currentUser.permissions));

  const activeTab = tabs.find((t) => t.key === activeKey) || tabs[0];

  function renderTabView(tab: OpenTab) {
    if (tab.key === 'home') {
      return <DashboardView currentUser={currentUser} onNavigate={(k) => openTab(k, undefined, undefined, tab.key)} />;
    }
    if (tab.key === 'products') {
      return (
        <ProductsView
          currentUser={currentUser}
          settings={settings}
          onSettingsUpdated={setSettings}
          refreshKey={productRefresh}
          onCreateProduct={() => openTab('product-new', undefined, undefined, tab.key)}
          onViewProduct={(product) => openProductView(product, tab.key)}
          onEditProduct={(product) => openProductEdit(product, tab.key)}
        />
      );
    }
    if (tab.key === 'product-new' || tab.key.startsWith('product-edit-') || tab.key.startsWith('product-copy-')) {
      const mode = tab.key === 'product-new' ? 'new' : tab.key.startsWith('product-edit-') ? 'edit' : 'copy';
      const productId = mode === 'new' ? null : tab.key.replace(/^product-(edit|copy)-/, '');
      return (
        <ProductEditor
          mode={mode}
          productId={productId}
          role={currentUser.role}
          canManagePurchasePrice={currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.purchasePrice'] === true}
          canManageCostPrice={currentUser.role === 'ADMIN' || currentUser.permissions?.['sensitive.costPrice'] === true}
          canEditFieldConfig={hasUserPermission(currentUser, 'products.settings.edit')}
          canViewSuppliers={hasUserPermission(currentUser, 'suppliers.view')}
          settings={settings}
          onSettingsUpdated={setSettings}
          onDirtyChange={(dirty) => updateTabUnsavedState(tab.key, dirty)}
          onCancel={() => returnToProductList(tab.key)}
          onSaved={() => {
            setProductRefresh((n) => n + 1);
            returnToProductList(tab.key);
          }}
        />
      );
    }
    if (tab.key.startsWith('product-view-')) {
      const productId = tab.key.replace(/^product-view-/, '');
      return (
        <ProductDetailView
          productId={productId}
          currentUser={currentUser}
          refreshKey={productRefresh}
          onBack={() => returnToProductList(tab.key)}
          onCopy={(product) => openProductCopy(product, tab.key)}
          onEdit={(product) => openProductEdit(product, tab.key)}
        />
      );
    }
    if (tab.key === 'sales-new' || tab.key.startsWith('sales-new-')) {
      const newOrderType = tab.key === 'sales-new-return' ? 'RETURN' : tab.key === 'sales-new-quote' ? 'QUOTE' : 'SALE';
      const listKey = salesListKey(newOrderType);
      return (
        <SalesOrderEditor
          key={tab.key}
          user={currentUser}
          settings={settings}
          initialOrderType={newOrderType}
          onUnsavedChangesChange={(dirty) => updateTabUnsavedState(tab.key, dirty)}
          onOpenHistory={() => openTab(listKey, undefined, undefined, tab.key)}
          onSaved={(order) => {
            setSalesListRefresh((n) => n + 1);
            if (!order?.id) return;
            setTabs((prev) => {
              const transition = replaceSalesCreationTabWithDetail(prev, tab.key, order);
              return transition.converted ? transition.tabs : prev;
            });
            setActiveKey((prevActive) => (prevActive === tab.key ? salesDetailTabKey(order.id) : prevActive));
          }}
        />
      );
    }
    if (tab.key.startsWith('sales-edit-')) {
      return (
        <SalesOrderEditor
          key={tab.key}
          user={currentUser}
          settings={settings}
          editingOrder={tab.editingOrder}
          onUnsavedChangesChange={(dirty) => updateTabUnsavedState(tab.key, dirty)}
          onOpenHistory={() => openTab(salesListKey(tab.editingOrder?.orderType || 'SALE'), undefined, undefined, tab.key)}
          onSaved={() => {
            const editedId = tab.editingOrder?.id;
            setSalesListRefresh((n) => n + 1);
            // v2.2.07：保存成功后要直接关页。旧写法走 closeTab，子组件此刻仍报着 hasUnsavedChanges=true，
            // 就会弹一个「有未保存的单据内容，关闭后将丢失」的确认框（已经保存了），而且编辑页与详情页两个框先后弹两次。
            forceCloseTab(tab.key);
            if (editedId) forceCloseTab(`sales-view-${editedId}`);
            openTab(salesListKey(tab.editingOrder?.orderType || 'SALE'));
          }}
        />
      );
    }
    if (tab.key.startsWith('sales-view-') && tab.editingOrder) {
      return (
        <SalesOrderDetailView
          key={tab.key}
          order={tab.editingOrder}
          settings={settings}
          currentUser={currentUser}
          onEdit={(ord) => openTab(`sales-edit-${ord.id}`, `修改 ${ord.orderNo}`, ord, tab.key)}
          onOpenHistory={() => openTab(salesListKey(tab.editingOrder?.orderType || 'SALE'), undefined, undefined, tab.key)}
          onOrderChanged={() => setSalesListRefresh((n) => n + 1)}
        />
      );
    }
    if (tab.key === 'sales-list' || tab.key === 'sales-return-list' || tab.key === 'sales-quote-list') {
      const listOrderType = tab.key === 'sales-return-list' ? 'RETURN' : tab.key === 'sales-quote-list' ? 'QUOTE' : 'SALE';
      const listLabel = listOrderType === 'RETURN' ? '销售退货单' : listOrderType === 'QUOTE' ? '报价单' : '销售单';
      return (
        <SalesOrderListView
          key={`${salesListRefresh}-${listOrderType}`}
          currentUser={currentUser}
          settings={settings}
          orderType={listOrderType}
          onNewOrder={(type) => openTab(salesNewKey(type), undefined, undefined, tab.key)}
          onViewOrder={(order) => openTab(`sales-view-${order.id}`, `查看${listLabel}`, order, tab.key)}
          onEditOrder={(order) => openTab(`sales-edit-${order.id}`, `修改 ${order.orderNo}`, order, tab.key)}
        />
      );
    }
    if (tab.key === 'customers') return <CustomersView currentUser={currentUser} settings={settings} />;
    if (tab.key === 'purchases') return <PurchasesView currentUser={currentUser} settings={settings} onUnsavedChangesChange={(dirty) => updateTabUnsavedState(tab.key, dirty)} />;
    if (tab.key === 'inventory') return <InventoryView currentUser={currentUser} onUnsavedChangesChange={(dirty) => updateTabUnsavedState(tab.key, dirty)} />;
    if (tab.key === 'finance') {
      return (
        <FinanceView
          currentUser={currentUser}
          settings={settings}
          initialSection={financeNav.section}
          initialOrderAction={financeNav.action}
          navNonce={financeNav.nonce}
          onUnsavedChangesChange={(dirty) => updateTabUnsavedState(tab.key, dirty)}
        />
      );
    }
    if (tab.key === 'analytics') return <AnalyticsView role={currentUser.role} />;
    if (tab.key === 'settings') {
      return <SettingsView user={currentUser} settings={settings} onSettingsUpdated={setSettings} onCurrentUserUpdated={(u) => setCurrentUser((prev) => ({ ...prev, ...u }))} onProductsBatchUpdated={() => setProductRefresh((n) => n + 1)} />;
    }
    return null;
  }

  return (
    <div className="fixed inset-0 md:static md:h-screen min-h-0 flex flex-col overflow-hidden bg-[#f2f5f9]">
      {/* 顶部深蓝主栏（Windows 桌面端与原生窗口按钮融为单行，节省纵向空间） */}
      <header className={`relative z-40 bg-[#0d2247] text-white flex items-center justify-between gap-2 px-2.5 sm:px-3 pt-[env(safe-area-inset-top)] shrink-0 shadow-xs ${hasDesktopTitleBar ? 'desktop-drag-region desktop-titlebar-header' : 'min-h-11'}`}>
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="desktop-no-drag md:hidden shrink-0 p-1 text-slate-200"
            aria-label="展开菜单"
          >
            <Menu className="w-5 h-5" />
          </button>
          {settings.shopLogoUrl ? (
            <Image
              src={getImageVariantUrl(settings.shopLogoUrl, 96)}
              alt="店铺Logo"
              width={24}
              height={24}
              unoptimized
              className="w-6 h-6 rounded-sm object-cover bg-white shrink-0"
            />
          ) : (
            <div className="w-6 h-6 rounded-sm bg-brand-500 flex items-center justify-center font-bold text-xs shrink-0">
              嘉
            </div>
          )}
          <span className="min-w-0 max-w-[min(42vw,11rem)] sm:max-w-none truncate font-semibold text-sm tracking-wide">
            {settings.shopName || '嘉恒进销存'}
          </span>
        </div>

        <div className="desktop-no-drag flex shrink-0 items-center gap-1.5 sm:gap-2.5">
          {/* 顶部“快速查价”胶囊按钮（v2.1.91：无 sales.quickPrice.view 不显示，避免点开才 403） */}
          {hasUserPermission(currentUser, 'sales.quickPrice.view') && (
          <button
            type="button"
            onClick={() => setQuickPriceOpen(true)}
            aria-label="快速查价"
            className="flex items-center gap-1.5 px-2 sm:px-3 py-1 rounded-full bg-white/95 hover:bg-white text-slate-700 text-xs font-medium transition shadow-xs"
          >
            <Search className="w-3.5 h-3.5 text-brand-600" />
            <span className="hidden min-[390px]:inline">快速查价</span>
          </button>
          )}

          <div className="hidden sm:flex items-center gap-1.5 text-xs text-slate-200 pl-2 border-l border-white/15">
            <span className="px-1.5 py-0.5 rounded-sm bg-brand-500/20 text-brand-200 text-[10px]">
              {currentUser.roleLabel || (currentUser.role === 'ADMIN' ? '管理员' : '员工')}
            </span>
            <span>{currentUser.name}</span>
          </div>

          <ServerUpdateButton />

          {hasDesktopTitleBar && (
            <div ref={desktopMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setDesktopMenuOpen((v) => !v)}
                title="客户端菜单（服务器 / 刷新 / 缩放）"
                aria-label="客户端菜单"
                aria-expanded={desktopMenuOpen}
                className="shrink-0 p-1.5 rounded-sm hover:bg-white/10 text-slate-300 hover:text-white"
              >
                <SlidersHorizontal className="w-4 h-4" />
              </button>
              {desktopMenuOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-44 rounded-lg border border-slate-200 bg-white py-1 text-xs text-slate-700 shadow-lg z-50">
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.openServerSetup?.().catch(() => {});
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <Server className="w-3.5 h-3.5 text-slate-500" />
                    <span>切换服务器地址</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.reloadWindow?.().catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <RefreshCw className="w-3.5 h-3.5 text-slate-500" />
                      <span>刷新页面</span>
                    </span>
                    <span className="text-[10px] text-slate-400">F5</span>
                  </button>
                  <div className="my-1 border-t border-slate-100" />
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('in').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <ZoomIn className="w-3.5 h-3.5 text-slate-500" />
                      <span>放大</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+=</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('out').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <ZoomOut className="w-3.5 h-3.5 text-slate-500" />
                      <span>缩小</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+-</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('reset').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
                      <span>重置缩放</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+0</span>
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={handleLogout}
            title="退出登录"
            className="shrink-0 p-1.5 rounded-sm hover:bg-white/10 text-slate-300 hover:text-white"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* 主体区域 */}
      <div className="flex-1 flex min-h-0 relative">
        {/* PC 端左侧 9 项导航栏 */}
        <aside className="hidden md:flex w-36 bg-[#f7f9fb] border-r border-slate-200 flex-col py-2 shrink-0 select-none">
          {navItems.map((item) => {
            const Icon = item.icon;
            const activeSalesType = activeTab.editingOrder?.orderType || (activeTab.key.includes('return') ? 'RETURN' : activeTab.key.includes('quote') ? 'QUOTE' : 'SALE');
            const isSalesRelatedTab = activeTab.key.startsWith('sales-');
            const isActive = activeKey === item.key || (isSalesRelatedTab && item.key === salesListKey(activeSalesType)) || (item.key === 'products' && activeTab.key.startsWith('product-'));
            if (item.key === 'finance') {
              return (
                <div
                  key={item.key}
                  className="relative mx-1.5 my-0.5"
                  onMouseEnter={() => setFinanceMenuOpen(true)}
                  onMouseLeave={() => setFinanceMenuOpen(false)}
                >
                  <button
                    type="button"
                    onClick={() => openTab(item.key)}
                    className={`w-full px-3 py-2.5 rounded-md flex items-center gap-2 text-xs font-medium transition ${
                      isActive
                        ? 'bg-brand-50 text-brand-600 font-semibold'
                        : 'text-slate-700 hover:bg-slate-200/60'
                    }`}
                  >
                    <Icon className={`w-4 h-4 ${isActive ? 'text-brand-500' : 'text-slate-500'}`} />
                    <span>{item.label}</span>
                  </button>
                  {financeMenuOpen && (
                    <div className="absolute left-full top-0 pl-1 z-50">
                      <div className="bg-white rounded-lg shadow-xl border border-slate-200 p-4 w-[420px] grid grid-cols-3 gap-4 text-xs">
                        <div className="space-y-1.5">
                          {(canViewFinance || canManageAccount || canRecordFinance) && (
                            <div className="font-semibold text-slate-800 pb-1">账户</div>
                          )}
                          {(canViewFinance || canManageAccount) && (
                            <button type="button" onClick={() => openFinance('accounts')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                              账户概览
                            </button>
                          )}
                          {(canViewFinance || canRecordFinance) && (
                            <button type="button" onClick={() => openFinance('transfers')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                              转账
                            </button>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          {(canViewFinance || canCollectFinance || canPayFinance || canRecordFinance) && (
                            <div className="font-semibold text-slate-800 pb-1">收支</div>
                          )}
                          {(canViewFinance || canCollectFinance) && (
                            <div className="flex items-center rounded-sm bg-slate-50 hover:bg-brand-50 overflow-hidden">
                              <button type="button" onClick={() => openFinance('receipts', 'list')} className="flex-1 text-left px-2.5 py-1.5 text-slate-700 hover:text-brand-600">
                                收款
                              </button>
                              {/* v2.1.93：悬浮菜单里的「+」也要看权限——旧代码对所有人可点，点进去表单再 403 */}
                              {canCollectFinance && (
                                <button type="button" onClick={() => openFinance('receipts', 'create')} title="新增收款单" className="px-2 py-1.5 text-slate-400 hover:text-brand-600 font-bold">
                                  +
                                </button>
                              )}
                            </div>
                          )}
                          {(canViewFinance || canPayFinance) && (
                            <div className="flex items-center rounded-sm bg-slate-50 hover:bg-brand-50 overflow-hidden">
                              <button type="button" onClick={() => openFinance('payments', 'list')} className="flex-1 text-left px-2.5 py-1.5 text-slate-700 hover:text-brand-600">
                                付款
                              </button>
                              {canPayFinance && (
                                <button type="button" onClick={() => openFinance('payments', 'create')} title="新增付款单" className="px-2 py-1.5 text-slate-400 hover:text-brand-600 font-bold">
                                  +
                                </button>
                              )}
                            </div>
                          )}
                          {(canViewFinance || canRecordFinance) && (
                            <>
                              <button type="button" onClick={() => openFinance('other-in')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                                其他收入
                              </button>
                              <button type="button" onClick={() => openFinance('other-out')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                                其他支出
                              </button>
                            </>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          {(canCustomerRecon || canSupplierRecon || canViewFinance) && (
                            <div className="font-semibold text-slate-800 pb-1">对账</div>
                          )}
                          {canCustomerRecon && (
                            <button type="button" onClick={() => openFinance('customer-recon')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                              客户对账
                            </button>
                          )}
                          {canSupplierRecon && (
                            <button type="button" onClick={() => openFinance('supplier-recon')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                              供应商对账
                            </button>
                          )}
                          {canViewFinance && (
                          <button type="button" onClick={() => openFinance('flows')} className="w-full text-left px-2.5 py-1.5 rounded-sm bg-slate-50 hover:bg-brand-50 hover:text-brand-600 text-slate-700">
                            资金流水
                          </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => openTab(item.key)}
                className={`mx-1.5 my-0.5 px-3 py-2.5 rounded-md flex items-center gap-2 text-xs font-medium transition ${
                  isActive
                    ? 'bg-brand-50 text-brand-600 font-semibold'
                    : 'text-slate-700 hover:bg-slate-200/60'
                }`}
              >
                <Icon className={`w-4 h-4 ${isActive ? 'text-brand-500' : 'text-slate-500'}`} />
                <span>{item.label}</span>
              </button>
            );
          })}

          {canQuickCreateSales && (
            <div className="mt-auto px-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => openTab('sales-new')}
                className="w-full py-2 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium flex items-center justify-center gap-1 shadow-xs"
              >
                <FilePlus2 className="w-3.5 h-3.5" /> 快捷开单
              </button>
            </div>
          )}
        </aside>

        {/* 移动端抽屉菜单（补充其余模块） */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 md:hidden flex" role="dialog" aria-modal="true" aria-label="全部功能模块">
            <div className="w-[min(18rem,86vw)] bg-white shadow-xl h-full max-h-dvh flex flex-col overflow-y-auto py-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <div className="px-4 pb-2 border-b text-xs font-semibold text-slate-500 flex justify-between">
                <span>全部功能模块</span>
                <button type="button" onClick={() => setMobileMenuOpen(false)}>
                  <X className="w-4 h-4" />
                </button>
              </div>
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => openTab(item.key)}
                    className="min-h-11 px-4 py-2.5 flex shrink-0 items-center gap-2.5 text-sm text-slate-700 hover:bg-brand-50"
                  >
                    <Icon className="w-4 h-4 text-brand-500" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex-1 bg-black/40" onClick={() => setMobileMenuOpen(false)} />
          </div>
        )}

        {/* 右侧多标签工作区 */}
        <main className="flex-1 flex flex-col min-w-0 min-h-0">
          {/* PC 端顶部多标签页切换栏 */}
          <div className="hidden md:flex items-center gap-1 px-2 pt-1.5 bg-[#f2f5f9] border-b border-slate-200 overflow-x-auto shrink-0">
            {tabs.map((tab) => {
              const isAct = tab.key === activeKey;
              return (
                <div
                  key={tab.key}
                  onClick={() => setActiveKey(tab.key)}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-t-md text-xs cursor-pointer select-none transition ${
                    isAct
                      ? 'bg-white text-brand-600 font-semibold border-t border-x border-slate-200 -mb-px'
                      : 'text-slate-600 hover:bg-white/60'
                  }`}
                >
                  <span className="whitespace-nowrap">{tab.title}</span>
                  {tab.closable && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(tab.key);
                      }}
                      className="text-slate-400 hover:text-slate-700"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* 当前视图容器 */}
          <PersistentTabPanes tabs={tabs} activeKey={activeKey} renderPane={renderTabView} />
        </main>
      </div>

      {/* 手机端自动折叠为底部高频 Tab：开单 / 单据 / 商品 / 客户 */}
      {mobileNavItems.length > 0 && (
        <nav className="md:hidden h-[calc(3.5rem+env(safe-area-inset-bottom))] bg-white border-t border-slate-200 flex shrink-0 pb-[env(safe-area-inset-bottom)]">
          {mobileNavItems.map((item) => {
            const Icon = item.icon;
            const active = activeKey === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => openTab(item.key)}
                className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-0.5 text-[11px] ${
                  active ? 'text-brand-600 font-semibold' : 'text-slate-500'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      {/* 顶部快速查价弹窗 */}
      <QuickPriceModal
        open={quickPriceOpen}
        onClose={() => setQuickPriceOpen(false)}
        currentUser={currentUser}
        showPurchasePriceInQuickPrice={settings.showPurchasePriceInQuickPrice !== false}
      />
    </div>
  );
}
