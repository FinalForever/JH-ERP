'use client';

import { useEffect, useState } from 'react';
import {
  FilePlus2,
  AlertTriangle,
  TrendingUp,
  Users,
  ArrowRight,
  RefreshCw,
  SlidersHorizontal,
  GripVertical,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  EyeOff,
  Check,
  ReceiptText,
} from 'lucide-react';
import { CurrentUser, fmtMoney } from '@/lib/types';
import { formatBusinessDate } from '@/lib/business-date';
import { hasAnyUserPermission, hasUserPermission } from '@/lib/ui-permissions';
import { fetchJson } from '@/lib/client-fetch';
import {
  DASHBOARD_CARDS,
  DASHBOARD_SIZE_OPTIONS,
  DashboardCardId,
  DashboardCardLayoutItem,
  DashboardCardSize,
  getCardGridSpanClass,
  getDashboardCardMeta,
  getDefaultDashboardLayout,
  loadDashboardLayout,
  moveDashboardCard,
  reorderDashboardCards,
  saveDashboardLayout,
  setDashboardCardSize,
  toggleDashboardCard,
} from '@/lib/dashboard-layout';

interface DashboardData {
  /** 无 sensitive.unpaidAmount 时接口不下发 receivedAmount / unpaidAmount（undefined），不能渲染成假 ¥0.00 */
  today: { orderCount: number; salesAmount: number; receivedAmount?: number; unpaidAmount?: number; grossProfit?: number };
  month: { orderCount: number; salesAmount: number; receivedAmount?: number; unpaidAmount?: number; grossProfit?: number };
  /** v2.1.91：无 `sensitive.customerDebt` 时接口不带这两个字段 */
  totalReceivableDebt?: number;
  debtorCount?: number;
  topDebtors: Array<{ id: string; name: string; phone: string | null; debtBalance: number; creditLimit: number }>;
  lowStockProducts: Array<{ id: string; name: string; barcode?: string | null; stock_qty: number; min_stock: number; primary_unit: string }>;
  recentOrders: Array<{
    id: string;
    orderNo: string;
    orderType?: string;
    orderDate: string;
    customerName: string;
    receivableAmount: number;
    receivedAmount?: number;
    unpaidAmount?: number;
    paymentStatus: string;
  }>;
}

const EMPTY_DASHBOARD_DATA: DashboardData = {
  today: { orderCount: 0, salesAmount: 0 },
  month: { orderCount: 0, salesAmount: 0 },
  topDebtors: [],
  lowStockProducts: [],
  recentOrders: [],
};

interface DashboardViewProps {
  /** v2.1.91：毛利卡片按 sensitive.grossProfit（旧代码只看 role === 'ADMIN'） */
  currentUser: CurrentUser;
  onNavigate: (tabKey: string) => void;
}

const PAYMENT_STATUS_BADGE: Record<string, { label: string; className: string }> = {
  PAID: { label: '已结清', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  PARTIAL: { label: '部分收款', className: 'bg-amber-50 text-amber-700 border-amber-200' },
  UNPAID: { label: '未收款', className: 'bg-red-50 text-red-600 border-red-200' },
};

export function DashboardView({ currentUser, onNavigate }: DashboardViewProps) {
  const canSeeProfit = hasUserPermission(currentUser, 'sensitive.grossProfit');
  // v2.1.93：销售/毛利数据来自 /api/dashboard 的 `sales.view || analytics.view` 分支；
  // 两者都没有时接口返回的是全 0 的空汇总，前端再渲染「今日销售额 ¥0.00」等于谎报「今天没卖东西」。
  const canSeeSalesData = hasUserPermission(currentUser, 'sales.view') || hasUserPermission(currentUser, 'analytics.view');
  const canSeeCustomerPhone = hasUserPermission(currentUser, 'sensitive.customerPhone');
  // v2.1.91：快捷入口与卡片按细粒度权限门控（与 permissions.ts 导航口径、/api/dashboard 数据口径一致），
  // 无权限时隐藏按钮、卡片明确提示无权限，不再渲染「暂无客户欠款/库存充足」的失真空态。
  // v2.2.09：快捷开单是「销售单」入口，后端 POST /api/sales 对 SALE 必校验 `sales.create`；
  // 旧代码用 hasAnyUserPermission 把 `sales.return.create`/`sales.quote.create` 也算进来，
  // 只有退货/报价权限的账号会看到按钮、点下去开的是销售单、保存才 403。
  const canQuickCreateSales = hasUserPermission(currentUser, 'sales.create');
  const canViewCustomers = hasUserPermission(currentUser, 'customers.view');
  const canCollectCustomer = hasUserPermission(currentUser, 'finance.collect');
  const canSeeCustomerDebt = canViewCustomers && hasUserPermission(currentUser, 'sensitive.customerDebt');
  const canViewInventory = hasUserPermission(currentUser, 'inventory.view');
  const canSeeInventoryData = canViewInventory || hasUserPermission(currentUser, 'analytics.view');
  const canViewSales = hasUserPermission(currentUser, 'sales.view');
  // v2.2.13：与服务端 GET /api/dashboard 权限口径对齐；无看板查看权限时跳过请求，避免全屏 403 遮蔽快捷入口。
  const canLoadDashboard = hasAnyUserPermission(currentUser, [
    'analytics.view', 'sales.view', 'inventory.view', 'customers.view', 'finance.view',
  ]);
  const [data, setData] = useState<DashboardData | null>(canLoadDashboard ? null : EMPTY_DASHBOARD_DATA);
  const [loading, setLoading] = useState(canLoadDashboard);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  // v2.2.77：支持按用户自定义首页卡片显隐、顺序与固定尺寸档位（小 1/4、中 1/2、大 整行）
  const [layout, setLayout] = useState<DashboardCardLayoutItem[]>(() => getDefaultDashboardLayout());
  const [editingLayout, setEditingLayout] = useState(false);
  const [draggingId, setDraggingId] = useState<DashboardCardId | null>(null);
  const [dragOverId, setDragOverId] = useState<DashboardCardId | null>(null);

  useEffect(() => {
    setLayout(loadDashboardLayout(currentUser.id));
  }, [currentUser.id]);

  const updateLayout = (updater: (prev: DashboardCardLayoutItem[]) => DashboardCardLayoutItem[]) => {
    setLayout((prev) => {
      const next = updater(prev);
      saveDashboardLayout(currentUser.id, next);
      return next;
    });
  };

  // v2.1.84：首载失败（网络中断、5xx/HTML 错误页、响应体不是 JSON）原先会抛未捕获异常或把 data 留成 null，
  // 页面就永久卡在「正在加载经营数据...」；现在统一走 fetchJson，失败时明确报错并给「重试」按钮。
  useEffect(() => {
    if (!canLoadDashboard) {
      setData(EMPTY_DASHBOARD_DATA);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchJson<DashboardData>('/api/dashboard', undefined, '经营数据加载失败')
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setData(result.data);
        } else {
          setData(null);
          setError(result.error);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setData(null);
        setError(`经营数据加载失败：${err instanceof Error ? err.message : '未知错误'}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken, canLoadDashboard]);

  if (loading) {
    return <div className="p-8 text-center text-slate-400">正在加载经营数据...</div>;
  }

  if (error || !data) {
    return (
      <div className="p-8 flex flex-col items-center justify-center gap-3 text-center" role="alert">
        <div className="flex items-center gap-2 text-sm text-red-600">
          <AlertTriangle className="w-4 h-4" />
          <span>{error || '经营数据加载失败'}</span>
        </div>
        <p className="text-xs text-slate-500">工作台数据没能取到，下面的按钮会重新请求 /api/dashboard。</p>
        <button
          type="button"
          onClick={() => setReloadToken((token) => token + 1)}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium shadow-xs"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          重试
        </button>
      </div>
    );
  }

  const hasCardDataAccess = (cardId: DashboardCardId): boolean => {
    switch (cardId) {
      case 'today_sales':
      case 'month_sales':
      case 'recent_orders':
        return canSeeSalesData;
      case 'total_debt':
        return data.totalReceivableDebt !== undefined && data.totalReceivableDebt !== null;
      case 'profit_or_stock':
        return (canSeeProfit && canSeeSalesData) || canSeeInventoryData;
      case 'top_debtors':
        return canSeeCustomerDebt;
      case 'low_stock':
        return canSeeInventoryData;
    }
  };

  const renderCardContent = (cardId: DashboardCardId) => {
    switch (cardId) {
      case 'today_sales':
        return (
          <>
            {canSeeSalesData && (
              <div className="bg-white p-4 rounded-lg border border-slate-200 h-full flex flex-col justify-between">
                <div className="text-xs text-slate-500 flex items-center justify-between">
                  <span>今日销售额 ({data.today.orderCount} 单)</span>
                  <TrendingUp className="w-4 h-4 text-brand-500" />
                </div>
                <div className="text-2xl font-bold text-slate-800 font-mono mt-1.5">¥{fmtMoney(data.today.salesAmount)}</div>
                {(data.today.receivedAmount !== undefined && data.today.receivedAmount !== null) ||
                (data.today.unpaidAmount !== undefined && data.today.unpaidAmount !== null) ? (
                  <div className="text-[11px] text-slate-500 mt-2 flex justify-between gap-2 flex-wrap">
                    {data.today.receivedAmount !== undefined && data.today.receivedAmount !== null && <span>今日实收：<b className="text-emerald-600">¥{fmtMoney(data.today.receivedAmount)}</b></span>}
                    {data.today.unpaidAmount !== undefined && data.today.unpaidAmount !== null && <span>今日待收：<b className="text-red-500">¥{fmtMoney(data.today.unpaidAmount)}</b></span>}
                  </div>
                ) : null}
              </div>
            )}
          </>
        );

      case 'month_sales':
        return (
          <>
            {canSeeSalesData && (
              <div className="bg-white p-4 rounded-lg border border-slate-200 h-full flex flex-col justify-between">
                <div className="text-xs text-slate-500">本月销售额 ({data.month.orderCount} 单)</div>
                <div className="text-2xl font-bold text-brand-600 font-mono mt-1.5">¥{fmtMoney(data.month.salesAmount)}</div>
                {(data.month.receivedAmount !== undefined && data.month.receivedAmount !== null) ||
                (data.month.unpaidAmount !== undefined && data.month.unpaidAmount !== null) ? (
                  <div className="text-[11px] text-slate-500 mt-2 flex justify-between gap-2 flex-wrap">
                    {data.month.receivedAmount !== undefined && data.month.receivedAmount !== null && <span>本月实收：<b className="text-emerald-600">¥{fmtMoney(data.month.receivedAmount)}</b></span>}
                    {data.month.unpaidAmount !== undefined && data.month.unpaidAmount !== null && <span>本月待收：<b className="text-red-500">¥{fmtMoney(data.month.unpaidAmount)}</b></span>}
                  </div>
                ) : null}
              </div>
            )}
          </>
        );

      case 'total_debt':
        return (
          <>
            {/* v2.1.91：无 `sensitive.customerDebt` 权限时接口不下发 `totalReceivableDebt`，
                旧代码照样渲染一张「￥0.00 / 欠款客户数： 家」的假卡片，看起来像客户都不欠钱。 */}
            {data.totalReceivableDebt !== undefined && data.totalReceivableDebt !== null ? (
              <div className="bg-white p-4 rounded-lg border border-slate-200 h-full flex flex-col justify-between">
                <div className="text-xs text-slate-500">客户累计欠款总额</div>
                <div className="text-2xl font-bold text-red-600 font-mono mt-1.5">¥{fmtMoney(data.totalReceivableDebt)}</div>
                <div className="text-[11px] text-slate-500 mt-2 flex justify-between gap-2 flex-wrap">
                  <span>欠款客户数：{data.debtorCount ?? 0} 家</span>
                  {canViewCustomers && (
                    <button type="button" onClick={() => onNavigate('customers')} className="text-brand-600 hover:underline">
                      去催收对账 →
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          </>
        );

      case 'profit_or_stock':
        return (
          <div className="bg-white p-4 rounded-lg border border-slate-200 h-full flex flex-col justify-between">
            <div className="text-xs text-slate-500">
              {canSeeProfit && canSeeSalesData ? '本月估算毛利（需毛利查看权限）' : '低库存预警商品'}
            </div>
            {canSeeProfit && canSeeSalesData ? (
              <>
                <div className="text-2xl font-bold text-emerald-600 font-mono mt-1.5">
                  ¥{fmtMoney(data.month.grossProfit ?? 0)}
                </div>
                <div className="text-[11px] text-slate-500 mt-2 flex justify-between gap-2 flex-wrap">
                  <span>今日毛利：¥{fmtMoney(data.today.grossProfit ?? 0)}</span>
                  {canSeeInventoryData && <span>预警商品：{data.lowStockProducts.length} 个</span>}
                </div>
              </>
            ) : canSeeInventoryData ? (
              <>
                <div className="text-2xl font-bold text-amber-600 font-mono mt-1.5">{data.lowStockProducts.length} 种</div>
                {canViewInventory && (
                  <div className="text-[11px] text-slate-500 mt-2">
                    <button type="button" onClick={() => onNavigate('inventory')} className="text-brand-600 hover:underline">
                      查看库存预警清单 →
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="text-sm text-slate-400 mt-2">暂无查看权限</div>
            )}
          </div>
        );

      case 'top_debtors':
        return (
          <div className="bg-white rounded-lg border border-slate-200 overflow-hidden h-full flex flex-col">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <span className="font-semibold text-slate-700 text-xs">客户欠款排行榜 (Top 10)</span>
              {canViewCustomers && (
                <button
                  type="button"
                  onClick={() => onNavigate('customers')}
                  className="text-xs text-brand-600 flex items-center gap-0.5 hover:underline"
                >
                  全部客户 <ArrowRight className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="divide-y divide-slate-100 flex-1">
              {!canSeeCustomerDebt ? (
                <div className="p-6 text-center text-slate-400 text-xs">暂无查看权限</div>
              ) : data.topDebtors.length === 0 ? (
                <div className="p-6 text-center text-slate-400 text-xs">暂无客户欠款</div>
              ) : (
                data.topDebtors.map((c, idx) => (
                  <div key={c.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-5 h-5 shrink-0 rounded-full text-[11px] font-bold flex items-center justify-center ${
                          idx < 3 ? 'bg-red-100 text-red-600' : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800 truncate">{c.name}</div>
                        {/* v2.1.93：无 sensitive.customerPhone 时接口不下发 phone，显示「—」而不是「未留电话」 */}
                        <div className="text-[11px] text-slate-400">{canSeeCustomerPhone ? (c.phone || '未留电话') : '—'}</div>
                      </div>
                    </div>
                    <div className="text-right shrink-0 ml-2">
                      <div className="font-mono font-bold text-red-600">¥{fmtMoney(c.debtBalance)}</div>
                      {c.creditLimit > 0 && c.debtBalance > c.creditLimit && (
                        <span className="text-[10px] text-red-500">已超授信额度</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        );

      case 'low_stock':
        return (
          <div className="bg-white rounded-lg border border-slate-200 overflow-hidden h-full flex flex-col">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <span className="font-semibold text-slate-700 text-xs flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                低库存预警提醒
              </span>
              {canViewInventory && (
                <button
                  type="button"
                  onClick={() => onNavigate('inventory')}
                  className="text-xs text-brand-600 flex items-center gap-0.5 hover:underline"
                >
                  进入库存 <ArrowRight className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="divide-y divide-slate-100 flex-1">
              {!canSeeInventoryData ? (
                <div className="p-6 text-center text-slate-400 text-xs">暂无查看权限</div>
              ) : data.lowStockProducts.length === 0 ? (
                <div className="p-6 text-center text-slate-400 text-xs">库存充足，暂无预警商品</div>
              ) : (
                data.lowStockProducts.map((p) => (
                  <div key={p.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50">
                    <div className="min-w-0 pr-2">
                      <div className="font-medium text-slate-800 truncate">{p.name}</div>
                      <div className="text-[11px] text-slate-400">条码：{p.barcode || '-'}</div>
                    </div>
                    <div className="text-right font-mono shrink-0">
                      <span className="text-red-600 font-bold">{p.stock_qty}</span>
                      <span className="text-slate-400"> / 预警 {p.min_stock} {p.primary_unit}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        );

      case 'recent_orders':
        return (
          <div className="bg-white rounded-lg border border-slate-200 overflow-hidden h-full flex flex-col">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <span className="font-semibold text-slate-700 text-xs flex items-center gap-1.5">
                <ReceiptText className="w-3.5 h-3.5 text-brand-500" />
                最近销售单
              </span>
              {canViewSales && (
                <button
                  type="button"
                  onClick={() => onNavigate('sales')}
                  className="text-xs text-brand-600 flex items-center gap-0.5 hover:underline"
                >
                  全部单据 <ArrowRight className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="divide-y divide-slate-100 flex-1">
              {!canSeeSalesData ? (
                <div className="p-6 text-center text-slate-400 text-xs">暂无查看权限</div>
              ) : data.recentOrders.length === 0 ? (
                <div className="p-6 text-center text-slate-400 text-xs">暂无销售单记录</div>
              ) : (
                data.recentOrders.map((order) => {
                  const isReturn = order.orderType === 'RETURN';
                  const isQuote = order.orderType === 'QUOTE';
                  const statusMeta = PAYMENT_STATUS_BADGE[order.paymentStatus] ?? {
                    label: order.paymentStatus,
                    className: 'bg-slate-50 text-slate-600 border-slate-200',
                  };
                  const showUnpaid = !isReturn && !isQuote
                    && order.unpaidAmount !== undefined && order.unpaidAmount !== null && order.unpaidAmount > 0;
                  return (
                    <div key={order.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs hover:bg-slate-50">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-medium text-slate-800">{order.orderNo}</span>
                          {isReturn && (
                            <span className="px-1.5 py-0.5 rounded border text-[10px] font-medium bg-amber-50 text-amber-700 border-amber-200">
                              退货
                            </span>
                          )}
                          {isQuote && (
                            <span className="px-1.5 py-0.5 rounded border text-[10px] font-medium bg-slate-100 text-slate-600 border-slate-200">
                              报价单
                            </span>
                          )}
                          <span className="text-slate-600 truncate">{order.customerName}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{formatBusinessDate(order.orderDate)}</div>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <div className="text-right font-mono">
                          <div className={`font-semibold ${isReturn ? 'text-amber-700' : 'text-slate-800'}`}>
                            {isReturn ? '-' : ''}¥{fmtMoney(order.receivableAmount)}
                          </div>
                          {showUnpaid && (
                            <div className="text-[10px] text-red-500">欠 ¥{fmtMoney(order.unpaidAmount!)}</div>
                          )}
                        </div>
                        {!isReturn && !isQuote && (
                          <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${statusMeta.className}`}>
                            {statusMeta.label}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        );
    }
  };

  const hasAnyPermittedCard = DASHBOARD_CARDS.some((card) => hasCardDataAccess(card.id));
  const visibleItems = layout.filter((item) => item.visible && hasCardDataAccess(item.id));

  return (
    <div className="p-4 space-y-4">
      {/* 快捷操作条 */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-4 rounded-lg border border-slate-200">
        <div>
          <h2 className="text-base font-semibold text-slate-800">经营概况工作台</h2>
          <p className="text-xs text-slate-500 mt-0.5">批发销售与赊销挂账实时汇总（所有统计均基于 PostgreSQL 事务账本）</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canQuickCreateSales && (
            <button
              type="button"
              onClick={() => onNavigate('sales-new')}
              className="flex items-center gap-1.5 px-4 py-2 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium shadow-xs"
            >
              <FilePlus2 className="w-4 h-4" />
              快捷开单 (销售单)
            </button>
          )}
          {canViewCustomers && canCollectCustomer && (
            <button
              type="button"
              onClick={() => onNavigate('customers')}
              className="flex items-center gap-1.5 px-3 py-2 rounded-sm border border-brand-500 text-brand-600 hover:bg-brand-50 text-xs font-medium"
            >
              <Users className="w-4 h-4" />
              客户欠款核销
            </button>
          )}
          {canLoadDashboard && hasAnyPermittedCard && (
            <button
              type="button"
              onClick={() => setEditingLayout((v) => !v)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-sm border text-xs font-medium transition-colors ${
                editingLayout
                  ? 'border-brand-600 bg-brand-50 text-brand-700'
                  : 'border-slate-300 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {editingLayout ? <Check className="w-4 h-4" /> : <SlidersHorizontal className="w-4 h-4" />}
              {editingLayout ? '完成自定义' : '自定义卡片'}
            </button>
          )}
        </div>
      </div>

      {/* 卡片自定义配置条 */}
      {canLoadDashboard && hasAnyPermittedCard && editingLayout && (
        <div className="bg-brand-50/50 border border-brand-200 rounded-lg p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-slate-800">自定义首页卡片（按当前账号自动保存）</div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                点选下方标签控制显隐，拖拽卡片或用上下箭头自由组合顺序；卡片大小固定为小 (1/4)、中 (1/2)、大 (整行) 三档以保持排版整齐。
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updateLayout(() => getDefaultDashboardLayout())}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                恢复默认
              </button>
              <button
                type="button"
                onClick={() => setEditingLayout(false)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium"
              >
                <Check className="w-3.5 h-3.5" />
                完成
              </button>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {DASHBOARD_CARDS.map((card) => {
              const item = layout.find((x) => x.id === card.id);
              const isVisible = item?.visible ?? card.defaultVisible;
              const permitted = hasCardDataAccess(card.id);
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => updateLayout((prev) => toggleDashboardCard(prev, card.id))}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-colors ${
                    isVisible
                      ? 'bg-brand-500 text-white border-brand-500'
                      : 'bg-white text-slate-600 border-slate-300 hover:border-brand-400'
                  }`}
                >
                  <span>{isVisible ? '✓' : '+'}</span>
                  <span>{card.title}</span>
                  {!permitted && <span className="opacity-75 text-[10px]">(无权限)</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 自由组合 12 列网格卡片区 */}
      {!canLoadDashboard || !hasAnyPermittedCard ? null : visibleItems.length === 0 ? (
        <div className="bg-white rounded-lg border border-dashed border-slate-300 p-8 text-center space-y-3">
          <p className="text-sm text-slate-500">当前没有已显示的首页卡片</p>
          <button
            type="button"
            onClick={() => updateLayout(() => getDefaultDashboardLayout())}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-xs font-medium"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            恢复默认卡片布局
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-6 xl:grid-cols-12 gap-3">
          {visibleItems.map((item, visibleIdx) => {
            const meta = getDashboardCardMeta(item.id);
            const spanClass = getCardGridSpanClass(item.size);
            const isDragging = draggingId === item.id;
            const isDragOver = dragOverId === item.id && draggingId !== item.id;

            return (
              <div
                key={item.id}
                draggable={editingLayout}
                onDragStart={(e) => {
                  if (!editingLayout) return;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', item.id);
                  setDraggingId(item.id);
                }}
                onDragOver={(e) => {
                  if (!editingLayout || !draggingId || draggingId === item.id) return;
                  e.preventDefault();
                  setDragOverId(item.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === item.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  if (!editingLayout || !draggingId) return;
                  e.preventDefault();
                  updateLayout((prev) => reorderDashboardCards(prev, draggingId, item.id));
                  setDraggingId(null);
                  setDragOverId(null);
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDragOverId(null);
                }}
                className={`${spanClass} flex flex-col transition-all ${
                  editingLayout
                    ? `rounded-lg ring-1 ${
                        isDragOver
                          ? 'ring-2 ring-brand-500 bg-brand-50/40'
                          : 'ring-brand-200'
                      } ${isDragging ? 'opacity-50' : ''}`
                    : ''
                }`}
              >
                {editingLayout && (
                  <div className="px-2.5 py-1.5 bg-slate-100 border border-b-0 border-slate-200 rounded-t-lg flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                    <div className="flex items-center gap-1 text-slate-600 font-medium cursor-grab active:cursor-grabbing">
                      <GripVertical className="w-3.5 h-3.5 text-slate-400" />
                      <span>{meta.title}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <div className="inline-flex rounded border border-slate-300 bg-white overflow-hidden">
                        {DASHBOARD_SIZE_OPTIONS.filter((opt) => meta.allowedSizes.includes(opt.size)).map((opt) => (
                          <button
                            key={opt.size}
                            type="button"
                            title={opt.label}
                            onClick={() => updateLayout((prev) => setDashboardCardSize(prev, item.id, opt.size as DashboardCardSize))}
                            className={`px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                              item.size === opt.size
                                ? 'bg-brand-500 text-white'
                                : 'text-slate-600 hover:bg-slate-100'
                            }`}
                          >
                            {opt.shortLabel}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        title="前移"
                        disabled={visibleIdx === 0}
                        onClick={() => updateLayout((prev) => moveDashboardCard(prev, item.id, 'up', visibleItems.map((x) => x.id)))}
                        className="p-1 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="后移"
                        disabled={visibleIdx === visibleItems.length - 1}
                        onClick={() => updateLayout((prev) => moveDashboardCard(prev, item.id, 'down', visibleItems.map((x) => x.id)))}
                        className="p-1 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="隐藏此卡片"
                        onClick={() => updateLayout((prev) => toggleDashboardCard(prev, item.id))}
                        className="p-1 rounded border border-slate-300 bg-white text-slate-500 hover:text-red-600 hover:border-red-300"
                      >
                        <EyeOff className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                )}
                <div className={`flex-1 ${editingLayout ? '[&>div]:rounded-t-none [&>div]:border-t-0' : ''}`}>
                  {renderCardContent(item.id)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
