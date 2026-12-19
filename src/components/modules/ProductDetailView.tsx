'use client';

import { useEffect, useMemo, useState } from 'react';
import { sumDecimal4 } from '@/lib/money';
import Image from 'next/image';
import { ImageIcon } from 'lucide-react';
import { ProductItem, ProductVariantItem, CurrentUser, fmtMoney } from '@/lib/types';
import { getProductOrderUnitOptions, ProductOrderUnitOption } from '@/lib/order-units';
import { hasUserPermission } from '@/lib/ui-permissions';

/**
 * v1.39：商品查看页（独立工作区标签页）。
 * 版式：左图右信息；商品价格按「规格 × 单位」；当前库存（可切换单位查看）；初始库存；库存预警；底部 返回列表 / 复制 / 编辑。
 */

interface ProductDetailViewProps {
  productId: string;
  /** v2.1.91：进货价/成本/复制/编辑按权限显示（旧代码只看 role === 'ADMIN'） */
  currentUser: CurrentUser;
  refreshKey?: number;
  onBack: () => void;
  onCopy: (product: ProductItem) => void;
  onEdit: (product: ProductItem) => void;
}

const fmtQty = (value: number) => {
  const n = Math.round(value * 100) / 100;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

function money(value: number | null | undefined) {
  return fmtMoney(Number(value) || 0);
}

export function ProductDetailView({ productId, currentUser, refreshKey = 0, onBack, onCopy, onEdit }: ProductDetailViewProps) {
  const [product, setProduct] = useState<ProductItem | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [stockUnit, setStockUnit] = useState('');
  const canSeePurchase = hasUserPermission(currentUser, 'sensitive.purchasePrice');
  const canSeeCost = hasUserPermission(currentUser, 'sensitive.costPrice');
  const canCopyProduct = hasUserPermission(currentUser, 'products.create');
  const canEditProduct = hasUserPermission(currentUser, 'products.edit');

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetch(`/api/products/${productId}`, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '读取商品详情失败');
        return data.product as ProductItem;
      })
      .then((p) => { if (!cancelled) setProduct(p); })
      .catch((err: unknown) => { if (!cancelled && !controller.signal.aborted) setError(err instanceof Error ? err.message : '读取商品详情失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; controller.abort(); };
  }, [productId, refreshKey]);

  const variants: ProductVariantItem[] = useMemo(() => (product?.hasMultiSpec ? product.variants || [] : []), [product]);
  const unitOptions: ProductOrderUnitOption[] = useMemo(() => (product ? getProductOrderUnitOptions(product, null, true) : []), [product]);
  const activeStockUnit = unitOptions.find((u) => u.unit === stockUnit) || unitOptions[0];

  if (loading) return <div className="h-full flex items-center justify-center bg-white text-sm text-slate-500">正在读取商品详情...</div>;
  if (error || !product) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 bg-white text-sm">
        <div className="text-red-600">{error || '商品不存在'}</div>
        <button type="button" onClick={onBack} className="px-4 py-1.5 border border-slate-300 rounded-sm">返回列表</button>
      </div>
    );
  }

  const p = product;
  const specHeader = p.specLabel || '规格';
  const attrs = Object.entries(p.customAttrs || {}).filter(([, v]) => v !== null && v !== '');
  const auxUnits = (p.multiUnits || []).filter((u) => u && u.unit);
  const rowsForPrice: Array<{ key: string; spec?: string; disabled?: boolean; units: ProductOrderUnitOption[]; skuCode: string }> = p.hasMultiSpec
    ? variants.map((v, idx) => ({ key: v.id || `v${idx}`, spec: v.specName, disabled: Boolean(v.isDisabled), units: getProductOrderUnitOptions(p, v, true), skuCode: v.skuCode || p.skuCode || '' }))
    : [{ key: 'main', units: unitOptions, skuCode: p.skuCode || '' }];
  const toNullableCost = (raw: unknown): number | null => (raw === undefined || raw === null || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw));
  const stockRows: Array<{ key: string; spec?: string; stock: number; initial: number; cost: number | null }> = p.hasMultiSpec
    ? variants.map((v, idx) => ({ key: v.id || `v${idx}`, spec: v.specName, stock: Number(v.stockQty) || 0, initial: Number(v.initialStock) || 0, cost: toNullableCost(v.initialCost ?? v.purchasePrice) }))
    : [{ key: 'main', stock: Number(p.stockQty) || 0, initial: Number(p.initialStock) || 0, cost: toNullableCost(p.initialCost ?? p.costPrice) }];
  const rate = activeStockUnit?.rate || 1;
  const stockText = (qty: number) => {
    const unit = activeStockUnit?.unit || p.primaryUnit;
    if (rate === 1) return `${fmtQty(qty)}${unit}`;
    const whole = Math.trunc(qty / rate);
    const rest = Math.round((qty - whole * rate) * 100) / 100;
    return rest ? `${fmtQty(qty / rate)}${unit}（${whole}${unit}${fmtQty(rest)}${p.primaryUnit}）` : `${whole}${unit}`;
  };
  const th = 'py-2.5 px-3 text-center font-semibold border-r border-slate-200 last:border-r-0';
  const td = 'py-2.5 px-3 text-center border-r border-slate-200 last:border-r-0';
  const defaultUnitsText = [
    `销售单位：${p.defaultSalesUnit || p.primaryUnit}`,
    `进货单位：${p.defaultPurchaseUnit || p.primaryUnit}`,
  ].join('；');
  const infoLines: Array<[string, string]> = [];
  if (!p.hasMultiSpec && p.skuCode) infoLines.push(['编号/货号', p.skuCode]);
  if (!p.hasMultiSpec && p.spec) infoLines.push(['规格', p.spec]);
  if (p.brand) infoLines.push(['品牌', p.brand]);
  if (p.category) infoLines.push(['商品类别', p.category]);
  if (p.supplierName) infoLines.push(['供应商', p.supplierName]);
  infoLines.push(['主单位', p.primaryUnit]);
  auxUnits.forEach((u, idx) => infoLines.push([`辅单位${idx + 1}`, `${u.unit}（1 ${u.unit} = ${fmtQty(Number(u.rate))} ${p.primaryUnit}）`]));
  if (auxUnits.length) infoLines.push(['开单默认', defaultUnitsText]);
  if (p.weight) infoLines.push(['重量', p.weight]);
  if (p.origin) infoLines.push(['产地', p.origin]);
  infoLines.push(['备注', p.remark || '--']);
  const propertyText = [p.taxCode ? `税收分类编码：${p.taxCode}` : '', ...attrs.map(([k, v]) => `${k}：${v}`)].filter(Boolean).join('　');

  return (
    <div className="flex flex-col h-full bg-white">
      <div className="flex-1 overflow-auto px-8 py-6 space-y-8 text-xs text-slate-700">
        {/* 头部 */}
        <div className="flex gap-8">
          <div className="w-52 h-52 shrink-0 rounded-sm border border-slate-100 bg-slate-50 flex items-center justify-center overflow-hidden">
            {p.images?.[0] ? (
              <Image src={p.images[0]} alt={p.name} width={208} height={208} unoptimized className="w-full h-full object-contain" />
            ) : (
              <ImageIcon className="w-16 h-16 text-slate-200" aria-label="暂无图片" />
            )}
          </div>
          <div className="min-w-0 space-y-2.5 pt-1">
            <h2 className="text-base font-semibold text-slate-800">商品名称：{p.name}</h2>
            {infoLines.map(([label, value]) => (
              <div key={label} className="leading-5"><span className="text-slate-500">{label}：</span>{value}</div>
            ))}
            {propertyText && <div className="leading-5"><span className="text-slate-500">商品属性：</span>{propertyText}</div>}
            {p.images && p.images.length > 1 && (
              <div className="flex gap-2 pt-1">
                {p.images.slice(1).map((src, idx) => (
                  <Image key={`${src}-${idx}`} src={src} alt={`${p.name} 图片 ${idx + 2}`} width={56} height={56} unoptimized className="w-14 h-14 object-cover rounded-sm border border-slate-200" />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 商品价格 */}
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-slate-800">商品价格</h3>
          <div className="overflow-x-auto">
            <table className="w-full border border-slate-200 min-w-[48rem]">
              <thead className="bg-[#f2f5f9]">
                <tr>
                  {p.hasMultiSpec && <th className={th}>{specHeader}</th>}
                  <th className={th}>单位</th>
                  <th className={th}>编号/货号</th>
                  <th className={th}>条形码</th>
                  {canSeePurchase && <th className={th}>进货价</th>}
                  <th className={th}>零售价</th>
                  <th className={th}>批发价</th>
                  {!p.hasMultiSpec && <th className={th}>自定义价</th>}
                  {p.hasMultiSpec && <th className={th}>状态</th>}
                </tr>
              </thead>
              <tbody>
                {rowsForPrice.length === 0 && (
                  <tr><td colSpan={9} className="py-6 text-center text-slate-400">暂无规格</td></tr>
                )}
                {rowsForPrice.map((row) =>
                  row.units.map((u, idx) => (
                    <tr key={`${row.key}-${u.unit}`} className={`border-t border-slate-200 ${row.disabled ? 'text-slate-400 bg-slate-50' : ''}`}>
                      {p.hasMultiSpec && idx === 0 && <td rowSpan={row.units.length} className={td}>{row.spec}</td>}
                      <td className={td}>{u.unit}</td>
                      {idx === 0 && <td rowSpan={row.units.length} className={`${td} font-mono`}>{row.skuCode || '—'}</td>}
                      <td className={`${td} font-mono`}>{u.barcode || '—'}</td>
                      {canSeePurchase && <td className={td}>{money(u.purchasePrice)}</td>}
                      <td className={td}>{money(u.retailPrice)}</td>
                      <td className={td}>{money(u.wholesalePrice)}</td>
                      {!p.hasMultiSpec && <td className={td}>{idx === 0 ? money(p.customPrice) : '—'}</td>}
                      {p.hasMultiSpec && idx === 0 && <td rowSpan={row.units.length} className={td}>{row.disabled ? '已停用' : '启用'}</td>}
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* 当前库存 */}
        <section className="space-y-3">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-semibold text-slate-800">当前库存</h3>
            {unitOptions.length > 1 && (
              <label className="flex items-center gap-1.5 text-slate-500">
                按
                <select value={activeStockUnit?.unit || ''} onChange={(e) => setStockUnit(e.target.value)} className="h-7 px-2 border border-slate-300 rounded-sm bg-white text-slate-700">
                  {unitOptions.map((u) => <option key={u.unit} value={u.unit}>{u.unit}</option>)}
                </select>
                显示
              </label>
            )}
          </div>
          <table className="w-full border border-slate-200">
            <thead className="bg-[#f2f5f9]">
              <tr>
                {p.hasMultiSpec && <th className={th}>{specHeader}</th>}
                <th className={th}>单位</th>
                <th className={th}>当前库存</th>
              </tr>
            </thead>
            <tbody>
              {stockRows.map((row) => (
                <tr key={`stock-${row.key}`} className="border-t border-slate-200">
                  {p.hasMultiSpec && <td className={td}>{row.spec}</td>}
                  <td className={td}>{activeStockUnit?.unit || p.primaryUnit}</td>
                  <td className={`${td} ${row.stock < 0 ? 'text-red-600' : ''}`}>{stockText(row.stock)}</td>
                </tr>
              ))}
              {p.hasMultiSpec && stockRows.length > 1 && (
                <tr className="border-t border-slate-200 bg-slate-50 font-semibold">
                  <td className={td}>合计</td>
                  <td className={td}>{activeStockUnit?.unit || p.primaryUnit}</td>
                  <td className={td}>{stockText(sumDecimal4(stockRows.map((r) => r.stock)))}</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>

        {/* 初始库存 */}
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-slate-800">初始库存</h3>
          <table className="w-full border border-slate-200">
            <thead className="bg-[#f2f5f9]">
              <tr>
                {p.hasMultiSpec && <th className={th}>{specHeader}</th>}
                <th className={th}>单位</th>
                <th className={th}>初始库存</th>
                {canSeeCost && <th className={th}>初始成本价</th>}
              </tr>
            </thead>
            <tbody>
              {stockRows.map((row) => (
                <tr key={`init-${row.key}`} className="border-t border-slate-200">
                  {p.hasMultiSpec && <td className={td}>{row.spec}</td>}
                  <td className={td}>{p.primaryUnit}</td>
                  <td className={td}>{fmtQty(row.initial)}</td>
                  {canSeeCost && <td className={td}>{row.cost === null ? '—' : money(row.cost)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {/* 库存预警 */}
        <section className="space-y-2 pb-4">
          <h3 className="text-sm font-semibold text-slate-800">库存预警</h3>
          <div><span className="text-slate-500">库存预警：</span>{p.stockAlertEnabled ? `已启用，低于 ${fmtQty(Number(p.minStock) || 0)}${p.primaryUnit} 时提醒` : '未启用'}</div>
        </section>
      </div>

      <div className="px-5 py-3 border-t border-slate-200 flex justify-center gap-3">
        <button type="button" onClick={onBack} className="px-6 py-1.5 rounded-sm border border-slate-300 text-slate-700 text-sm">返回列表</button>
        {canCopyProduct && <button type="button" onClick={() => onCopy(p)} className="px-6 py-1.5 rounded-sm border border-brand-500 text-brand-600 text-sm hover:bg-brand-50">复 制</button>}
        {canEditProduct && <button type="button" onClick={() => onEdit(p)} className="px-6 py-1.5 rounded-sm border border-brand-500 text-brand-600 text-sm hover:bg-brand-50">编 辑</button>}
      </div>
    </div>
  );
}
