'use client';

import { useEffect, useState } from 'react';
import { Search, X } from 'lucide-react';
import { CustomerItem, CurrentUser, ProductItem, fmtMoney } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';

interface QuickPriceModalProps {
  open: boolean;
  onClose: () => void;
  currentUser: CurrentUser;
}

export function QuickPriceModal({ open, onClose, currentUser }: QuickPriceModalProps) {
  const [q, setQ] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [items, setItems] = useState<ProductItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasQueried, setHasQueried] = useState(false);
  // v2.1.91：进货价列按 sensitive.purchasePrice（旧代码只看 role === 'ADMIN'）
  const canSeePurchase = hasUserPermission(currentUser, 'sensitive.purchasePrice');

  useEffect(() => {
    if (!open) return;
    fetch('/api/customers?page=1&pageSize=50&includeDisabled=1')
      .then((r) => r.json())
      .then((d) => setCustomers(d.items || []))
      .catch(() => {});
  }, [open]);

  async function submitQuickPriceSearch() {
    setHasQueried(true);
    setLoading(true);
    try {
      const params = new URLSearchParams({ q: q.trim(), limit: '20' });
      if (customerId) params.set('customerId', customerId);
      const response = await fetch(`/api/products/quick-price?${params}`);
      const data = await response.json();
      setItems(data.items || []);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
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
          <input
            type="text"
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            // v2.1.91：回车直接查询（旧代码只能点按钮，扫码枪回车后没反应）
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submitQuickPriceSearch(); } }}
            placeholder="输入商品名称、拼音首字母（如 zt）、规格或扫条形码..."
            className="flex-1 min-w-[220px] h-9 px-3 border border-slate-300 rounded-sm bg-white text-sm focus:border-brand-500 focus:outline-hidden"
          />
          <button
            type="button"
            onClick={submitQuickPriceSearch}
            title="查询价格"
            aria-label="查询价格"
            className="h-9 px-3 rounded-sm bg-brand-500 text-white hover:bg-brand-600"
          >
            <Search className="w-4 h-4" />
          </button>
          <select
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
            className="h-9 px-3 border border-slate-300 rounded-sm bg-white text-xs focus:border-brand-500 focus:outline-hidden"
          >
            <option value="">全部客户（通用报价）</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                客户：{c.name}
              </option>
            ))}
          </select>
        </div>

        <div className="max-h-[65vh] overflow-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-100 text-slate-600 sticky top-0">
              <tr>
                <th className="py-2 px-3">商品名称 / 规格</th>
                <th className="py-2 px-2">条形码</th>
                <th className="py-2 px-2 text-right">当前库存</th>
                <th className="py-2 px-2 text-right">批发价</th>
                <th className="py-2 px-2 text-right">零售价</th>
                {customerId && <th className="py-2 px-2 text-right text-brand-600">该客户上次价</th>}
                <th className="py-2 px-2 text-right">历史最低 / 最高</th>
                {canSeePurchase && <th className="py-2 px-2 text-right text-amber-700">进货价(仅老板)</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    正在查询价格...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    {hasQueried ? '未找到匹配商品' : '输入条件后点击放大镜查询'}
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
                    {customerId && (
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
