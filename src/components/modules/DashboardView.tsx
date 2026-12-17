'use client';

import { useEffect, useState } from 'react';
import { FilePlus2, AlertTriangle, TrendingUp, Users, ArrowRight, RefreshCw } from 'lucide-react';
import { CurrentUser, fmtMoney } from '@/lib/types';
import { hasAnyUserPermission, hasUserPermission } from '@/lib/ui-permissions';
import { fetchJson } from '@/lib/client-fetch';

interface DashboardData {
  /** 无 sensitive.unpaidAmount 时接口不下发 unpaidAmount（undefined），不能渲染成假 ¥0.00 */
  today: { orderCount: number; salesAmount: number; receivedAmount: number; unpaidAmount?: number; grossProfit?: number };
  month: { orderCount: number; salesAmount: number; receivedAmount: number; unpaidAmount?: number; grossProfit?: number };
  /** v2.1.91：无 `sensitive.customerDebt` 时接口不带这两个字段 */
  totalReceivableDebt?: number;
  debtorCount?: number;
  topDebtors: Array<{ id: string; name: string; phone: string | null; debtBalance: number; creditLimit: number }>;
  lowStockProducts: Array<{ id: string; name: string; barcode?: string | null; stock_qty: number; min_stock: number; primary_unit: string }>;
  recentOrders: Array<{
    id: string;
    orderNo: string;
    orderDate: string;
    customerName: string;
    receivableAmount: number;
    receivedAmount: number;
    unpaidAmount: number;
    paymentStatus: string;
  }>;
}

const EMPTY_DASHBOARD_DATA: DashboardData = {
  today: { orderCount: 0, salesAmount: 0, receivedAmount: 0 },
  month: { orderCount: 0, salesAmount: 0, receivedAmount: 0 },
  topDebtors: [],
  lowStockProducts: [],
  recentOrders: [],
};

interface DashboardViewProps {
  /** v2.1.91：毛利卡片按 sensitive.grossProfit（旧代码只看 role === 'ADMIN'） */
  currentUser: CurrentUser;
  onNavigate: (tabKey: string) => void;
}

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
  // v2.2.13：与服务端 GET /api/dashboard 权限口径对齐；无看板查看权限时跳过请求，避免全屏 403 遮蔽快捷入口。
  const canLoadDashboard = hasAnyUserPermission(currentUser, [
    'analytics.view', 'sales.view', 'inventory.view', 'customers.view', 'finance.view',
  ]);
  const [data, setData] = useState<DashboardData | null>(canLoadDashboard ? null : EMPTY_DASHBOARD_DATA);
  const [loading, setLoading] = useState(canLoadDashboard);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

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
        </div>
      </div>

      {/* 今日 & 本月核心指标卡片 */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
        {canSeeSalesData && (
        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>今日销售额 ({data.today.orderCount} 单)</span>
            <TrendingUp className="w-4 h-4 text-brand-500" />
          </div>
          <div className="text-2xl font-bold text-slate-800 font-mono mt-1.5">¥{fmtMoney(data.today.salesAmount)}</div>
          <div className="text-[11px] text-slate-500 mt-2 flex justify-between">
            <span>今日实收：<b className="text-emerald-600">¥{fmtMoney(data.today.receivedAmount)}</b></span>
            {data.today.unpaidAmount !== undefined && data.today.unpaidAmount !== null && <span>今日待收：<b className="text-red-500">¥{fmtMoney(data.today.unpaidAmount)}</b></span>}
          </div>
        </div>
        )}

        {canSeeSalesData && (
        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs text-slate-500">本月销售额 ({data.month.orderCount} 单)</div>
          <div className="text-2xl font-bold text-brand-600 font-mono mt-1.5">¥{fmtMoney(data.month.salesAmount)}</div>
          <div className="text-[11px] text-slate-500 mt-2 flex justify-between">
            <span>本月实收：<b className="text-emerald-600">¥{fmtMoney(data.month.receivedAmount)}</b></span>
            {data.month.unpaidAmount !== undefined && data.month.unpaidAmount !== null && <span>本月待收：<b className="text-red-500">¥{fmtMoney(data.month.unpaidAmount)}</b></span>}
          </div>
        </div>
        )}

        {/* v2.1.91：无 `sensitive.customerDebt` 权限时接口不下发 `totalReceivableDebt`，
            旧代码照样渲染一张「￥0.00 / 欠款客户数： 家」的假卡片，看起来像客户都不欠钱。 */}
        {data.totalReceivableDebt !== undefined && data.totalReceivableDebt !== null ? (
          <div className="bg-white p-4 rounded-lg border border-slate-200">
            <div className="text-xs text-slate-500">客户累计欠款总额</div>
            <div className="text-2xl font-bold text-red-600 font-mono mt-1.5">¥{fmtMoney(data.totalReceivableDebt)}</div>
            <div className="text-[11px] text-slate-500 mt-2 flex justify-between">
              <span>欠款客户数：{data.debtorCount ?? 0} 家</span>
              {canViewCustomers && (
                <button type="button" onClick={() => onNavigate('customers')} className="text-brand-600 hover:underline">
                  去催收对账 →
                </button>
              )}
            </div>
          </div>
        ) : null}

        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs text-slate-500">
            {canSeeProfit && canSeeSalesData ? '本月估算毛利（需毛利查看权限）' : '低库存预警商品'}
          </div>
          {canSeeProfit && canSeeSalesData ? (
            <>
              <div className="text-2xl font-bold text-emerald-600 font-mono mt-1.5">
                ¥{fmtMoney(data.month.grossProfit ?? 0)}
              </div>
              <div className="text-[11px] text-slate-500 mt-2 flex justify-between">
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
      </div>

      {/* 欠款排行 + 低库存预警 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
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
          <div className="divide-y divide-slate-100">
            {!canSeeCustomerDebt ? (
              <div className="p-6 text-center text-slate-400 text-xs">暂无查看权限</div>
            ) : data.topDebtors.length === 0 ? (
              <div className="p-6 text-center text-slate-400 text-xs">暂无客户欠款</div>
            ) : (
              data.topDebtors.map((c, idx) => (
                <div key={c.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center ${
                        idx < 3 ? 'bg-red-100 text-red-600' : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {idx + 1}
                    </span>
                    <div>
                      <div className="font-medium text-slate-800">{c.name}</div>
                      {/* v2.1.93：无 sensitive.customerPhone 时接口不下发 phone，显示「—」而不是「未留电话」 */}
                      <div className="text-[11px] text-slate-400">{canSeeCustomerPhone ? (c.phone || '未留电话') : '—'}</div>
                    </div>
                  </div>
                  <div className="text-right">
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

        <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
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
          <div className="divide-y divide-slate-100">
            {!canSeeInventoryData ? (
              <div className="p-6 text-center text-slate-400 text-xs">暂无查看权限</div>
            ) : data.lowStockProducts.length === 0 ? (
              <div className="p-6 text-center text-slate-400 text-xs">库存充足，暂无预警商品</div>
            ) : (
              data.lowStockProducts.map((p) => (
                <div key={p.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50">
                  <div>
                    <div className="font-medium text-slate-800">{p.name}</div>
                    <div className="text-[11px] text-slate-400">条码：{p.barcode || '-'}</div>
                  </div>
                  <div className="text-right font-mono">
                    <span className="text-red-600 font-bold">{p.stock_qty}</span>
                    <span className="text-slate-400"> / 预警 {p.min_stock} {p.primary_unit}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
