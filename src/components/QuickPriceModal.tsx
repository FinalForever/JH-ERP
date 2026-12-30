'use client';

import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { SearchClearButton } from '@/components/SearchClearButton';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { CustomerItem, CurrentUser, ProductItem, fmtMoney } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';

interface QuickPriceModalProps {
  open: boolean;
  onClose: () => void;
  currentUser: CurrentUser;
  /** v2.2.78：设置项「快速查价显示进货价（仅老板）」；false 时即使老板也不显示进货价列 */
  showPurchasePriceInQuickPrice?: boolean;
}

export function QuickPriceModal({ open, onClose, currentUser, showPurchasePriceInQuickPrice = true }: QuickPriceModalProps) {
  const [q, setQ] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [items, setItems] = useState<ProductItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasQueried, setHasQueried] = useState(false);
  // v2.1.91：进货价列按 sensitive.purchasePrice（旧代码只看 role === 'ADMIN'）
  // v2.2.78：再叠加设置项「快速查价显示进货价（仅老板）」，关闭后老板在快速查价里也不显示进货价
  const canSeePurchase = hasUserPermission(currentUser, 'sensitive.purchasePrice') && showPurchasePriceInQuickPrice !== false;
  // v2.1.91：无 customers.view 时不拉客户列表、不显示客户筛选（接口会 403）
  const canViewCustomers = hasUserPermission(currentUser, 'customers.view');
  const [error, setError] = useState('');
  /** v2.1.95：快速查价的请求序号 + AbortController。扫码枪/回车连发时，前一个关键词的慢响应
   *  后回来会把后一个关键词的结果（或错误提示）盖掉，看到的商品对不上输入框里的关键词。 */
  const searchSeq = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || !canViewCustomers) return;
    const controller = new AbortController();
    fetch('/api/customers?page=1&pageSize=50&includeDisabled=1', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => { if (!controller.signal.aborted) setCustomers(d.items || []); })
      .catch(() => {});
    return () => controller.abort();
  }, [open, canViewCustomers]);

  /** v2.1.99：弹窗关闭时作废在途查价，避免关掉弹窗后慢响应把 loading 留在 true。 */
  useEffect(() => {
    if (open) return;
    searchSeq.current += 1;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setLoading(false);
    // v2.2.03：关闭时同步清空上一次的结果/错误/已查标记，重开不再闪现旧客户的结果
    setItems([]);
    setError('');
    setHasQueried(false);
  }, [open]);

  /** v2.2.00：卸载 cleanup 单独成 effect（依赖 `[]`）。旧写法把 cleanup 写在 `if (open) return;` 之后，
   *  弹窗打开期间组件直接卸载时根本不会注册 cleanup，在途查价跑完仍会写 state。 */
  useEffect(() => () => {
    searchSeq.current += 1;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setLoading(false);
  }, []);

  async function submitQuickPriceSearch() {
    const seq = ++searchSeq.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setHasQueried(true);
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ q: q.trim(), limit: '20' });
      if (customerId && canViewCustomers) params.set('customerId', customerId);
      const response = await fetch(`/api/products/quick-price?${params}`, { signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (seq !== searchSeq.current) return;
      if (!response.ok) {
        // v2.1.91：403 等失败要明示，不能静默显示「未找到匹配商品」
        setItems([]);
        setError(data.error || (response.status === 403 ? '权限不足：没有快速查价权限，请联系管理员' : `查询失败（${response.status}），请重试`));
        return;
      }
      setItems(data.items || []);
    } catch {
      if (seq !== searchSeq.current) return;
      setItems([]);
      setError('查询失败，请检查网络连接后重试');
    } finally {
      if (seq === searchSeq.current) setLoading(false);
    }
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center pt-12 px-4">
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-4xl overflow-hidden border border-slate-200">
        <div className="flex items-center justify-between px-4 py-3 bg-[#0d2247] text-white">
          <div className="flex items-center gap-2 font-medium text-sm">
            <Search className="w-4 h-4 text-brand-200" />
            <span>快速查价（支持拼音首字母 / 规格 / 条码）</span>
          </div>
          <button type="button" onClick={onClose} className="hover:text-brand-200">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-3 bg-slate-50 border-b border-slate-200 flex flex-wrap gap-2">
          <div className="relative flex-1 min-w-[220px]">
            <input
              type="text"
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              // v2.1.91：回车直接查询（旧代码只能点按钮，扫码枪回车后没反应）
              onKeyDown={onEnterKeyDown(() => { void submitQuickPriceSearch(); })}
              placeholder="输入商品名称、拼音首字母（如 zt）、规格或扫条形码..."
              className="w-full h-9 pl-3 pr-8 border border-slate-300 rounded-sm bg-white text-sm focus:border-brand-500 focus:outline-hidden"
            />
            <SearchClearButton
              visible={Boolean(q)}
              onClear={() => {
                searchSeq.current += 1;
                searchAbortRef.current?.abort();
                searchAbortRef.current = null;
                setQ('');
                setItems([]);
                setError('');
                setHasQueried(false);
                setLoading(false);
              }}
            />
          </div>
          <button
            type="button"
            onClick={submitQuickPriceSearch}
            title="查询价格"
            aria-label="查询价格"
            className="h-9 px-3 rounded-sm bg-brand-500 text-white hover:bg-brand-600"
          >
            <Search className="w-4 h-4" />
          </button>
          {canViewCustomers && (
          <select
            value={customerId}
            onChange={(e) => {
              setCustomerId(e.target.value);
              // v2.2.03：切客户时作废在途查价并清空上一次的结果/错误/已查标记——旧响应回来
              // 不能再把上一个客户的价格显示在新客户名下
              searchSeq.current += 1;
              searchAbortRef.current?.abort();
              searchAbortRef.current = null;
              setItems([]);
              setError('');
              setHasQueried(false);
              setLoading(false);
            }}
            className="h-9 px-3 border border-slate-300 rounded-sm bg-white text-xs focus:border-brand-500 focus:outline-hidden"
          >
            <option value="">全部客户（通用报价）</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                客户：{c.name}
              </option>
            ))}
          </select>
          )}
        </div>

        {error && (
          <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-red-700 text-xs">{error}</div>
        )}

        <div className="max-h-[65vh] overflow-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-100 text-slate-600 sticky top-0">
              <tr>
                <th className="py-2 px-3">商品名称 / 规格</th>
                <th className="py-2 px-2">条形码</th>
                <th className="py-2 px-2 text-right">当前库存</th>
                <th className="py-2 px-2 text-right">批发价</th>
                <th className="py-2 px-2 text-right">零售价</th>
                {customerId && canViewCustomers && <th className="py-2 px-2 text-right text-brand-600">该客户上次价</th>}
                <th className="py-2 px-2 text-right">历史最低 / 最高</th>
                {canSeePurchase && <th className="py-2 px-2 text-right text-amber-700">进货价(仅老板)</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7 + (canSeePurchase ? 1 : 0) + (customerId && canViewCustomers ? 1 : 0)} className="py-8 text-center text-slate-400">
                    正在查询价格...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7 + (canSeePurchase ? 1 : 0) + (customerId && canViewCustomers ? 1 : 0)} className="py-8 text-center text-slate-400">
                    {error ? '查询未成功，请按上方提示处理后重试' : hasQueried ? '未找到匹配商品' : '输入条件后点击放大镜查询'}
                  </td>
                </tr>
              ) : (
                items.map((p) => (
                  <tr key={p.id} className="hover:bg-brand-50/40">
                    <td className="py-2 px-3">
                      <div className="font-medium text-slate-800">{p.name}</div>
                      <div className="text-[11px] text-slate-400">{p.spec || '-'} · {p.primaryUnit}</div>
                    </td>
                    <td className="py-2 px-2 text-slate-500">
                      <div>{p.skuCode || '-'}</div>
                      <div className="text-[10px] text-slate-400">{p.barcode || ''}</div>
                    </td>
                    <td className={`py-2 px-2 text-right font-mono ${p.stockQty <= p.minStock ? 'text-red-600 font-semibold' : ''}`}>
                      {p.stockQty} {p.primaryUnit}
                    </td>
                    <td className="py-2 px-2 text-right font-mono font-semibold text-brand-600">
                      ¥{fmtMoney(p.wholesalePrice)}
                    </td>
                    <td className="py-2 px-2 text-right font-mono">¥{fmtMoney(p.retailPrice)}</td>
                    {customerId && canViewCustomers && (
                      <td className="py-2 px-2 text-right font-mono font-bold text-brand-700">
                        {p.customerPrice?.lastSalePrice != null
                          ? `¥${fmtMoney(p.customerPrice.lastSalePrice)}`
                          : p.customerPrice?.customPrice != null
                          ? `专属 ¥${fmtMoney(p.customerPrice.customPrice)}`
                          : '-'}
                      </td>
                    )}
                    <td className="py-2 px-2 text-right font-mono text-slate-500">
                      {p.historyMinPrice != null
                        ? `¥${fmtMoney(p.historyMinPrice)} ~ ¥${fmtMoney(p.historyMaxPrice)}`
                        : '-'}
                    </td>
                    {canSeePurchase && (
                      <td className="py-2 px-2 text-right font-mono text-amber-700">
                        ¥{fmtMoney(p.purchasePrice)}
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
