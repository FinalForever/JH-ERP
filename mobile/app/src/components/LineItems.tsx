import { useState, type ReactNode } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { resolveBarcode, type ScanSource } from '../lib/scan.ts';
import { addOrMergeLine, buildLine, changeLineUnit, lineAmount, type LineMode, type LineProduct, type LineVariant, type OrderLine } from '../lib/order-lines.ts';
import { ProductPicker, thumbUrl } from './pickers.tsx';
import { Sheet, ScanButton, StickyBar, Thumb, Amount } from './ui.tsx';
import { Icon } from './Icon.tsx';
import { qty as fmtQty } from '../lib/format.ts';
import { ORDER_ENTRY_STYLE_OPTIONS, useOrderEntryStyle, writeOrderEntryStyle, type OrderEntryStyle } from '../lib/app-prefs.ts';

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
      if (result.kind === 'variant') { options.onAdd(make(result.product, result.variant as LineVariant, result.unit), result.code); toast(`已添加：${result.product.name}`); }
      else if (result.kind === 'product') { options.onAdd(make(result.product, null, result.unit), result.code); toast(`已添加：${result.product.name}`); }
      else if (result.kind === 'multi-spec-parent') setVariantOf({ product: result.product, code: result.code });
      else if (result.kind === 'no-active-variant') toast('该多规格商品暂无可用规格');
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

export function LineItemsEditor({ lines, setLines, mode, source, customerId, showDiscount, priceLabel = '单价', extra, entryStyle }: {
  lines: OrderLine[];
  setLines: (updater: (prev: OrderLine[]) => OrderLine[]) => void;
  mode: LineMode;
  source: ScanSource;
  customerId?: string | null;
  showDiscount?: boolean;
  priceLabel?: string;
  extra?: ReactNode;
  /** 不传时读取本机「设置 → 开单界面样式」，默认经典 */
  entryStyle?: OrderEntryStyle;
}) {
  const { settings, hideAmounts } = useApp();
  const savedStyle = useOrderEntryStyle();
  const style = entryStyle ?? savedStyle;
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
      {/* v2.1.19：开单页直接显示并切换当前明细样式（与 设置 → 开单界面样式 同一偏好），一眼可见当前生效的样式 */}
      {entryStyle ? null : (
        <div className="entry-style-switch" data-entry-style-switch data-effective-style={style} role="radiogroup" aria-label="明细样式">
          <span className="sub">明细样式</span>
          {ORDER_ENTRY_STYLE_OPTIONS.map((option) => (
            <button type="button" key={option.value} role="radio" aria-checked={style === option.value}
              className={style === option.value ? 'on' : ''} onClick={() => writeOrderEntryStyle(option.value)}>
              {option.value === 'compact' ? '紧凑' : option.label}
            </button>
          ))}
        </div>
      )}
      {style === 'compact' ? lines.map((line, index) => (
        <CompactLineCard key={line.key} line={line} index={index} mode={mode} showDiscount={Boolean(showDiscount)} priceLabel={priceLabel}
          update={(patch) => update(line.key, patch)}
          changeUnit={(unit) => setLines((prev) => prev.map((item) => (item.key === line.key ? changeLineUnit(item, unit, mode) : item)))}
          remove={() => setLines((prev) => prev.filter((item) => item.key !== line.key))} />
      )) : lines.map((line, index) => (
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
            {/* v2.1.93：行金额同样跟「隐藏金额」走，旧代码直接印 money() 真金额 */}
            <span className="num" style={{ fontWeight: 600, marginLeft: 10, whiteSpace: 'nowrap' }}><Amount value={lineAmount(line, showDiscount)} hide={hideAmounts} /></span>
          </div>
        </div>
      ))}
      {lines.length === 0 && style !== 'compact' ? <div className="empty">还没有商品，点「选择商品」或「扫码添加」</div> : null}
      {style === 'compact' ? (
        <button type="button" className="cl-add" onClick={() => setPicking(true)}>+ 添加一行商品</button>
      ) : null}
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

/**
 * v2.1.17 紧凑明细卡（与服务器手机网页开单同款）：商品名称 / 规格 / 单位 / 数量 / 单价 / 金额，
 * 启用行折扣时显示折扣%，并保留行备注。单位有多个时可切换（与经典样式同一 changeLineUnit 逻辑）。
 */
export function CompactLineCard({ line, index, mode, showDiscount, priceLabel, update, changeUnit, remove }: {
  line: OrderLine;
  index: number;
  mode: LineMode;
  showDiscount: boolean;
  priceLabel: string;
  update: (patch: Partial<OrderLine>) => void;
  changeUnit: (unit: string) => void;
  remove: () => void;
}) {
  // v2.1.93：行金额跟「隐藏金额」走
  const { hideAmounts } = useApp();
  return (
    <div className="line-item cl-card" data-line-style="compact" data-mode={mode}>
      <div className="cl-head">
        <span className="cl-idx">{index + 1}</span>
        <div className="cl-name ellipsis">{line.productName}</div>
        <button type="button" className="icon-btn" aria-label="删除" onClick={remove}>
          <Icon name="trash" size={18} className="muted" />
        </button>
      </div>
      <div className="cl-grid cl-spec-unit">
        <div className="cl-field">
          <label>规格</label>
          <input value={line.spec || '—'} readOnly aria-label="规格" className="cl-ro" />
        </div>
        <div className="cl-field">
          <label>单位</label>
          {line.unitOptions.length > 1 ? (
            <select aria-label="单位" value={line.unit} onChange={(e) => changeUnit(e.target.value)}>
              {line.unitOptions.map((option) => <option key={option.unit} value={option.unit}>{option.unit}{option.rate !== 1 ? `(×${option.rate})` : ''}</option>)}
            </select>
          ) : <input value={line.unit} readOnly aria-label="单位" className="cl-ro center" />}
        </div>
      </div>
      <div className="cl-grid cl-qpa">
        <div className="cl-field">
          <label>数量</label>
          <PriceInput value={line.qty} onChange={(value) => update({ qty: value })} />
        </div>
        <div className="cl-field">
          <label>{priceLabel}</label>
          <PriceInput value={line.unitPrice} onChange={(value) => update({ unitPrice: value })} />
        </div>
        <div className="cl-field">
          <label>金额</label>
          <div className="cl-amount num"><Amount value={lineAmount(line, showDiscount)} hide={hideAmounts} /></div>
        </div>
      </div>
      <div className={`cl-grid ${showDiscount ? 'cl-disc-remark' : 'cl-remark'}`}>
        {showDiscount ? (
          <div className="cl-field">
            <label>折扣%</label>
            <PriceInput value={line.discountPercent} onChange={(value) => update({ discountPercent: Math.min(100, value) })} />
          </div>
        ) : null}
        <div className="cl-field">
          <label>备注</label>
          <input placeholder="行备注" value={line.remark} onChange={(e) => update({ remark: e.target.value })} />
        </div>
      </div>
      {line.stockQty !== null ? <div className="sub cl-stock">库存 {fmtQty(line.stockQty)}{line.barcode ? ` · ${line.barcode}` : ''}</div> : null}
    </div>
  );
}
