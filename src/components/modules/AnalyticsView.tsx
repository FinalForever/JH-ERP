'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { appAlert } from '@/lib/app-dialog';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { Role, fmtMoney } from '@/lib/types';

function shanghaiDateString(date: Date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date);
}

interface AnalyticsData {
  isAdmin: boolean;
  /** v2.1.91：后端按权限回传的可见标记（老响应没有这两个字段，前端按 role 兜底） */
  canViewGrossProfit?: boolean;
  canViewCost?: boolean;
  overview: {
    orderCount: number;
    totalQty: number;
    salesAmount: number;
    receivedAmount: number;
    /** 无 sensitive.unpaidAmount 时后端不下发（undefined），不能渲染成假 ¥0.00 */
    unpaidAmount?: number;
    costAmount?: number;
    grossProfit?: number;
    profitMargin?: number;
  };
  topProducts: Array<{ productId: string; productName: string; primaryUnit?: string; qty: number; amount: number; grossProfit?: number }>;
  topCustomers: Array<{ customerId: string; customerName: string; orderCount: number; salesAmount: number; unpaidAmount?: number; grossProfit?: number }>;
}

export function AnalyticsView({ role }: { role: Role }) {
  const [startDate, setStartDate] = useState(() => {
    const today = shanghaiDateString(new Date());
    return `${today.slice(0, 7)}-01`;
  });
  const [endDate, setEndDate] = useState(() => shanghaiDateString(new Date()));
  const [submittedStartDate, setSubmittedStartDate] = useState(startDate);
  const [submittedEndDate, setSubmittedEndDate] = useState(endDate);
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loadError, setLoadError] = useState('');
  /** v2.1.94：列表/分析的请求序号，只有最新一次请求能写状态（丢过期响应） */
  const loadSeq = useRef(0);
  /** v2.2.01：经营分析的请求补中止句柄与卸载 cleanup。旧代码只有序号没有 abort：切模块后请求仍会跑完，
   *  选中的区间也一直占着连接；卸载时先递增序号再 abort 并置空句柄。 */
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeq.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);
  /**
   * v2.1.91：毛利/成本按权限展示，不再硬编码「只有管理员」——与后端
   * `sensitive.grossProfit` / `sensitive.costPrice` 判定一致（老响应用 role 兜底）。
   */
  const canViewGrossProfit = data ? (data.canViewGrossProfit ?? role === 'ADMIN') : role === 'ADMIN';
  // 待收金额被脱敏时后端不下发 unpaidAmount：与毛利同风格，整卡/整列隐藏，而不是显示假 ¥0.00
  const canViewUnpaidAmount = data?.overview.unpaidAmount !== undefined && data?.overview.unpaidAmount !== null;

  const load = useCallback(async () => {
    // v2.1.94：连续改区间再点「查询」时，先发出的慢响应可能后回来，把新区间的图覆盖成旧区间。
    // 自增序号 + 落状态前比对，丢过期响应（错误提示也不弹，否则连续切换会弹一串）。
    // v2.2.01：再加上 AbortController，直接把上一轮旧区间的请求掐掉，不再等它跑完。
    const id = ++loadSeq.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const res = await fetchJson<AnalyticsData>(`/api/analytics?startDate=${submittedStartDate}&endDate=${submittedEndDate}`, { signal: controller.signal }, '加载经营分析失败');
    // 主动 abort（切区间/卸载）不算失败：fetchJson 会把 AbortError 收成 ok:false，这里必须先滤掉
    if (controller.signal.aborted || id !== loadSeq.current) return;
    if (!res.ok) {
      // 保留上一次成功的统计结果，只提示错误
      setLoadError(res.error);
      appAlert(res.error);
      return;
    }
    setLoadError('');
    setData(res.data);
  }, [submittedStartDate, submittedEndDate]);

  useEffect(() => {
    load();
  }, [load]);

  if (!data) {
    return (
      <div className="p-8 text-center text-slate-400">
        {loadError ? (
          <div className="space-y-3">
            <div className="text-rose-600">{loadError}</div>
            <button type="button" onClick={() => load()} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm">重新加载</button>
          </div>
        ) : (
          '正在加载经营分析...'
        )}
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4 overflow-auto h-full">
      <div className="bg-white p-3 rounded-lg border flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-slate-700">统计区间：</span>
        <input type="date" value={startDate} onChange={(e) => { const v = e.target.value; setStartDate(v); if (v && endDate && v > endDate) setEndDate(v); }} onKeyDown={onEnterKeyDown(() => { setSubmittedStartDate(startDate); setSubmittedEndDate(endDate); })} className="h-8 px-2 border rounded-sm" />
        <span>至</span>
        <input type="date" value={endDate} onChange={(e) => { const v = e.target.value; setEndDate(v); if (v && startDate && v < startDate) setStartDate(v); }} onKeyDown={onEnterKeyDown(() => { setSubmittedStartDate(startDate); setSubmittedEndDate(endDate); })} className="h-8 px-2 border rounded-sm" />
        <button type="button" onClick={() => {
          setSubmittedStartDate(startDate);
          setSubmittedEndDate(endDate);
        }} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm">统计查询</button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-white p-3.5 rounded-lg border">
          <div className="text-xs text-slate-500">区间净销售额（含退货，{data.overview.orderCount}单）</div>
          <div className="text-xl font-bold font-mono text-brand-600 mt-1">¥{fmtMoney(data.overview.salesAmount)}</div>
        </div>
        <div className="bg-white p-3.5 rounded-lg border">
          <div className="text-xs text-slate-500">区间实收</div>
          <div className="text-xl font-bold font-mono text-emerald-600 mt-1">¥{fmtMoney(data.overview.receivedAmount)}</div>
        </div>
        {canViewUnpaidAmount && (
          <div className="bg-white p-3.5 rounded-lg border">
            <div className="text-xs text-slate-500">区间新增挂账</div>
            <div className="text-xl font-bold font-mono text-red-600 mt-1">¥{fmtMoney(data.overview.unpaidAmount)}</div>
          </div>
        )}
        {canViewGrossProfit && (
          <>
            <div className="bg-white p-3.5 rounded-lg border">
              <div className="text-xs text-slate-500">销售毛利</div>
              <div className="text-xl font-bold font-mono text-emerald-700 mt-1">¥{fmtMoney(data.overview.grossProfit ?? 0)}</div>
            </div>
            <div className="bg-white p-3.5 rounded-lg border">
              <div className="text-xs text-slate-500">综合毛利率</div>
              <div className="text-xl font-bold font-mono text-slate-800 mt-1">{data.overview.profitMargin ?? 0}%</div>
            </div>
          </>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-lg border overflow-hidden">
          <div className="px-4 py-2.5 bg-slate-50 border-b font-semibold text-xs text-slate-700">商品销量排行 (Top 15)</div>
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/60 border-b text-slate-500">
              <tr>
                <th className="py-2 px-3">商品名称</th>
                <th className="py-2 px-2 text-right">销量</th>
                <th className="py-2 px-2 text-right">销售额</th>
                {canViewGrossProfit && <th className="py-2 px-3 text-right">毛利</th>}
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.topProducts.map((p) => (
                <tr key={p.productId}>
                  <td className="py-2 px-3 font-medium">{p.productName}</td>
                  <td className="py-2 px-2 text-right font-mono">{p.qty}{p.primaryUnit ? ` ${p.primaryUnit}` : ''}</td>
                  <td className="py-2 px-2 text-right font-mono text-brand-600">¥{fmtMoney(p.amount)}</td>
                  {canViewGrossProfit && <td className="py-2 px-3 text-right font-mono text-emerald-600">¥{fmtMoney(p.grossProfit ?? 0)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="bg-white rounded-lg border overflow-hidden">
          <div className="px-4 py-2.5 bg-slate-50 border-b font-semibold text-xs text-slate-700">客户销售与欠款分析 (Top 15)</div>
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/60 border-b text-slate-500">
              <tr>
                <th className="py-2 px-3">客户名称</th>
                <th className="py-2 px-2 text-right">单数</th>
                <th className="py-2 px-2 text-right">销售额</th>
                {canViewUnpaidAmount && <th className="py-2 px-3 text-right">区间待收</th>}
              </tr>
            </thead>
            <tbody className="divide-y">
              {data.topCustomers.map((c) => (
                <tr key={c.customerId}>
                  <td className="py-2 px-3 font-medium">{c.customerName}</td>
                  <td className="py-2 px-2 text-right font-mono">{c.orderCount}</td>
                  <td className="py-2 px-2 text-right font-mono text-brand-600">¥{fmtMoney(c.salesAmount)}</td>
                  {canViewUnpaidAmount && <td className="py-2 px-3 text-right font-mono text-red-600">{c.unpaidAmount === undefined || c.unpaidAmount === null ? '***' : `¥${fmtMoney(c.unpaidAmount)}`}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
