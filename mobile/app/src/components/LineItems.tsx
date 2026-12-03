import { useState, type ReactNode } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { resolveBarcode, type ScanSource } from '../lib/scan.ts';
import { addOrMergeLine, buildLine, changeLineUnit, lineAmount, type LineMode, type LineProduct, type LineVariant, type OrderLine } from '../lib/order-lines.ts';
import { ProductPicker, thumbUrl } from './pickers.tsx';
import { Sheet, ScanButton, StickyBar, Thumb } from './ui.tsx';
import { Icon } from './Icon.tsx';
import { money, qty as fmtQty } from '../lib/format.ts';

/**
 * 扫码加商品：与扫码枪回车同一流程（resolveBarcode），多规格父条码弹出规格选择，未找到不建档。
 */
export function useScanAdd(options: { source: ScanSource; mode: LineMode; customerId?: string | null; onAdd: (line: OrderLine, code: string | null) => void }) {
  const { api, toast, settings } = useApp();
  const [variantOf, setVariantOf] = useState<{ product: LineProduct; code: string } | null>(null);

  const make = (product: LineProduct, variant: LineVariant | null, unit?: { unit: string; rate: number } | null) => buildLine(product, variant, options.mode, {
    enableMultiUnit: settings?.enableMultiUnit !== false,
    autoFillCustomerPrice: Boolean(settings?.autoFillCustomerPrice),
    unit: unit || null,
  });

  async function handleCode(code: string) {
    try {
      const result = await resolveBarcode<LineProduct & { id: string; name: string }>(api, code, { source: options.source, customerId: options.customerId });
      if (result.kind === 'variant') { options.onAdd(make(result.product, result.variant as LineVariant, result.unit), code); toast(`已添加：${result.product.name}`); }
      else if (result.kind === 'product') { options.onAdd(make(result.product, null, result.unit), code); toast(`已添加：${result.product.name}`); }
      else if (result.kind === 'multi-spec-parent') setVariantOf({ product: result.product, code });
      else toast(`未找到条码「${result.code}」，未创建商品`);
    } catch (err) {
      toast(`条码「${code}」查询失败：${err instanceof Error ? err.message : '网络错误'}`);
    }
  }

  const variantSheet = variantOf ? (
    <Sheet title={`选择规格 · ${variantOf.product.name}`} onClose={() => setVariantOf(null)}>
      {(variantOf.product.variants || []).filter((variant) => !variant.isDisabled).map((variant) => (
        <button key={variant.id || variant.specName} type="button" className="option" onClick={() => {
          options.onAdd(make(variantOf.product, variant), variantOf.code);
          setVariantOf(null);
        }}>
          <span className="grow">{variant.specName}</span>
          <span className="sub">库存 {fmtQty(variant.stockQty)}</span>
        </button>
      ))}
    </Sheet>
  ) : null;

  return { handleCode, variantSheet, make };
}

export function LineItemsEditor({ lines, setLines, mode, source, customerId, showDiscount, priceLabel = '单价', extra }: {
  lines: OrderLine[];
  setLines: (updater: (prev: OrderLine[]) => OrderLine[]) => void;
  mode: LineMode;
  source: ScanSource;
  customerId?: string | null;
  showDiscount?: boolean;
  priceLabel?: string;
  extra?: ReactNode;
}) {
  const { settings } = useApp();
  const [picking, setPicking] = useState(false);
  const merge = Boolean(settings?.mergeSameProductOnScan);
  const add = (line: OrderLine, code: string | null) => setLines((prev) => addOrMergeLine(prev, line, code, merge));
  const scan = useScanAdd({ source, mode, customerId, onAdd: add });
  const update = (key: string, patch: Partial<OrderLine>) => setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  return (
    <>
      <StickyBar>
        <button type="button" className="btn blue" onClick={() => setPicking(true)}><Icon name="plus" size={18} />选择商品</button>
        <ScanButton className="btn primary" label="扫码添加" onScan={scan.handleCode} prompt="扫描商品条码" />
      </StickyBar>
      {lines.map((line, index) => (
        <div key={line.key} className="line-item">
          <div className="row">
            <Thumb src={thumbUrl(line.image, 96)} size={40} />
            <div className="grow">
              <div className="name ellipsis">{index + 1}. {line.productName}</div>
              <div className="sub ellipsis">{[line.spec, line.barcode].filter(Boolean).join(' · ') || ' '}{line.stockQty !== null ? ` · 库存 ${fmtQty(line.stockQty)}` : ''}</div>
            </div>
            <button type="button" className="icon-btn" aria-label="删除" onClick={() => setLines((prev) => prev.filter((item) => item.key !== line.key))}>
              <Icon name="trash" size={18} className="muted" />
            </button>
          </div>
          <div className="line-grid" style={{ gridTemplateColumns: showDiscount ? 'repeat(4, 1fr)' : 'repeat(3, 1fr)' }}>
            <div>
              <label>数量</label>
              <div className="stepper">
                <button type="button" aria-label="减少" onClick={() => update(line.key, { qty: Math.max(0, Math.round((Number(line.qty) - 1) * 100) / 100) })}>−</button>
                <PriceInput value={line.qty} onChange={(value) => update(line.key, { qty: value })} />
                <button type="button" aria-label="增加" onClick={() => update(line.key, { qty: Math.round((Number(line.qty) + 1) * 100) / 100 })}>+</button>
              </div>
            </div>
            <div>
              <label>单位</label>
              {line.unitOptions.length > 1 ? (
                <select value={line.unit} onChange={(e) => setLines((prev) => prev.map((item) => (item.key === line.key ? changeLineUnit(item, e.target.value, mode) : item)))}>
                  {line.unitOptions.map((option) => <option key={option.unit} value={option.unit}>{option.unit}{option.rate !== 1 ? `(×${option.rate})` : ''}</option>)}
                </select>
              ) : <input value={line.unit} readOnly aria-label="单位" />}
            </div>
            <div>
              <label>{priceLabel}</label>
              <PriceInput value={line.unitPrice} onChange={(value) => update(line.key, { unitPrice: value })} />
            </div>
            {showDiscount ? (
              <div>
                <label>折扣%</label>
                <PriceInput value={line.discountPercent} onChange={(value) => update(line.key, { discountPercent: Math.min(100, value) })} />
              </div>
            ) : null}
          </div>
          <div className="row between" style={{ marginTop: 8 }}>
            <input className="input" style={{ height: 32, fontSize: 13 }} placeholder="行备注" value={line.remark} onChange={(e) => update(line.key, { remark: e.target.value })} />
            <span className="num" style={{ fontWeight: 600, marginLeft: 10, whiteSpace: 'nowrap' }}>¥{money(lineAmount(line, showDiscount))}</span>
          </div>
        </div>
      ))}
      {lines.length === 0 ? <div className="empty">还没有商品，点「选择商品」或「扫码添加」</div> : null}
      {extra}
      {picking ? (
        <ProductPicker source={source} customerId={customerId} onClose={() => setPicking(false)}
          onPick={(product, variant, code, unit) => add(scan.make(product, variant, unit), code)} />
      ) : null}
      {scan.variantSheet}
    </>
  );
}

/** 金额输入：保留用户正在输入的文本（如「12.」），失焦时规范为数字。 */
export function PriceInput({ value, onChange, placeholder }: { value: number; onChange: (value: number) => void; placeholder?: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <input inputMode="decimal" placeholder={placeholder} value={text ?? (Number.isFinite(value) ? String(value) : '')}
      onFocus={(e) => { setText(String(value ?? '')); e.target.select(); }}
      onChange={(e) => {
        const raw = e.target.value.replace(/[^\d.]/g, '');
        setText(raw);
        const parsed = Number(raw);
        if (raw !== '' && Number.isFinite(parsed)) onChange(parsed);
        if (raw === '') onChange(0);
      }}
      onBlur={() => setText(null)} />
  );
}
