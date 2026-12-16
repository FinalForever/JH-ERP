import { useEffect, useRef, useState } from 'react';
import { Sheet, SearchBar, Loading, Empty, ErrorBox, Thumb, Amount } from './ui.tsx';
import { Icon } from './Icon.tsx';
import { useApp } from '../lib/app-context.tsx';
import { resolveBarcode, looksLikeBarcode, type ScanSource } from '../lib/scan.ts';
import { getImageVariantUrl } from '../../../../src/lib/image-variant-url.ts';
import type { LineProduct, LineVariant } from '../lib/order-lines.ts';
import { qty as fmtQty } from '../lib/format.ts';

export interface PartyOption {
  id: string;
  name: string;
  phone?: string | null;
  debtBalance?: number;
  payableBalance?: number;
  isDefaultWalkIn?: boolean;
  isDefaultWholesale?: boolean;
  address?: string | null;
}

export function thumbUrl(src?: string | null, width = 128): string | null {
  return src ? getImageVariantUrl(src, width) : null;
}

/** 通用搜索型选择器（客户 / 供应商）。 */
export function PartyPicker({ kind, onPick, onClose, selectedId }: { kind: 'customer' | 'supplier'; onPick: (party: PartyOption) => void; onClose: () => void; selectedId?: string | null }) {
  const { api, hideAmounts } = useApp();
  const [q, setQ] = useState('');
  const [items, setItems] = useState<PartyOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef(0);

  useEffect(() => {
    const id = ++seq.current;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const path = kind === 'customer' ? '/api/customers' : '/api/suppliers';
        const query = kind === 'customer' ? { q, page: 1, pageSize: 50, sort: 'picker' } : { q, page: 1, pageSize: 50 };
        const data = await api.get<{ items: PartyOption[] }>(path, query);
        if (id === seq.current) setItems(data.items || []);
      } catch (err) {
        if (id === seq.current) setError(err);
      } finally {
        if (id === seq.current) setLoading(false);
      }
    }, q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [api, kind, q]);

  return (
    <Sheet title={kind === 'customer' ? '选择客户' : '选择供应商'} onClose={onClose} full>
      <SearchBar value={q} onChange={setQ} placeholder={kind === 'customer' ? '客户名称 / 简拼 / 电话' : '供应商名称 / 简拼 / 联系人'} />
      <ErrorBox error={error} />
      {loading && items.length === 0 ? <Loading /> : null}
      {!loading && items.length === 0 && !error ? <Empty /> : null}
      {items.map((item) => (
        <button key={item.id} type="button" className={`option ${selectedId === item.id ? 'selected' : ''}`} onClick={() => onPick(item)}>
          <div className="grow">
            <div className="row">
              <span className="ellipsis">{item.name}</span>
              {item.isDefaultWalkIn ? <span className="tag">零售</span> : null}
              {item.isDefaultWholesale ? <span className="tag">批发</span> : null}
            </div>
            {item.phone ? <div className="sub">{item.phone}</div> : null}
          </div>
          {kind === 'customer' && item.debtBalance !== undefined && Number(item.debtBalance) !== 0 ? (
            <span className="sub">欠款 <span className="danger"><Amount value={item.debtBalance} hide={hideAmounts} /></span></span>
          ) : null}
          {kind === 'supplier' && item.payableBalance !== undefined && Number(item.payableBalance) !== 0 ? (
            <span className="sub">应付 <span className="danger"><Amount value={item.payableBalance} hide={hideAmounts} /></span></span>
          ) : null}
        </button>
      ))}
    </Sheet>
  );
}

/**
 * 商品选择器：关键字联想 + 扫码。条码（扫码或 8 位以上数字回车）走与扫码枪相同的精确匹配流程，
 * 多规格商品弹出规格选择；选择后由调用方生成明细行。
 */
export function ProductPicker({ source, customerId, onPick, onClose, title = '选择商品', multiple = true }: {
  source: ScanSource;
  customerId?: string | null;
  onPick: (product: LineProduct, variant: LineVariant | null, scannedCode: string | null, unit?: { unit: string; rate: number }) => void;
  onClose: () => void;
  title?: string;
  multiple?: boolean;
}) {
  const { api, toast, can, hideAmounts } = useApp();
  // v2.1.91：采购模式进货价按 sensitive.purchasePrice；无权限/后端剔除（undefined）显示 ***，
  // 不再 purchasePrice ?? 0 假 ¥0.00；销售价同样接入 hideAmounts 脱敏。
  const canSeePurchasePrice = can('sensitive.purchasePrice');
  const priceNode = (purchasePrice: number | null | undefined, salePrice: number | null | undefined) => (
    source === 'purchase'
      ? (canSeePurchasePrice && purchasePrice !== undefined && purchasePrice !== null
        ? <Amount value={purchasePrice} hide={hideAmounts} /> : '***')
      : <Amount value={salePrice ?? 0} hide={hideAmounts} />
  );
  const [q, setQ] = useState('');
  const [items, setItems] = useState<LineProduct[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [variantOf, setVariantOf] = useState<{ product: LineProduct; code: string | null } | null>(null);
  const [picked, setPicked] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const id = ++seq.current;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        let data: { items?: LineProduct[] };
        if (source === 'products') data = await api.get('/api/products', { q, page: 1, pageSize: 30 });
        else if (source === 'purchase') data = await api.get('/api/products/quick-price', { for: 'purchase', q, limit: 30 });
        else data = await api.get('/api/products/quick-price', { q, limit: 30, mode: 'suggest', customerId: customerId || undefined });
        if (id === seq.current) setItems(data.items || []);
      } catch (err) {
        if (id === seq.current) setError(err);
      } finally {
        if (id === seq.current) setLoading(false);
      }
    }, q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [api, source, customerId, q]);

  function choose(product: LineProduct, code: string | null) {
    const active = (product.variants || []).filter((variant) => !variant.isDisabled);
    // v2.1.91：多规格商品的规格全部停用时，旧代码会落到 `done(product, null, code)`，
    // 以 `variantId: null` 塞进一张子规格全停用的商品，库存/价格对不上任何一行；直接拦住。
    if (product.hasMultiSpec) {
      if (active.length > 0) {
        setVariantOf({ product, code });
        return;
      }
      toast('该商品暂无可用规格');
      return;
    }
    done(product, null, code);
  }

  function done(product: LineProduct, variant: LineVariant | null, code: string | null, unit?: { unit: string; rate: number }) {
    onPick(product, variant, code, unit);
    setPicked((n) => n + 1);
    toast(`已添加：${product.name}${variant ? `（${variant.specName}）` : ''}`);
    setVariantOf(null);
    if (!multiple) onClose();
  }

  async function handleBarcode(code: string) {
    try {
      const result = await resolveBarcode<LineProduct & { id: string; name: string }>(api, code, { source, customerId });
      if (result.kind === 'variant') done(result.product, result.variant as LineVariant, code, result.unit);
      else if (result.kind === 'product') done(result.product, null, code, result.unit);
      else if (result.kind === 'multi-spec-parent') setVariantOf({ product: result.product, code });
      else if (result.kind === 'no-active-variant') toast('该多规格商品暂无可用规格');
      else toast(`未找到条码「${result.code}」，未创建商品`);
    } catch (err) {
      toast(`条码「${code}」查询失败：${err instanceof Error ? err.message : ''}`);
    }
  }

  return (
    <Sheet title={picked ? `${title}（已选 ${picked}）` : title} onClose={onClose} full
      footer={multiple ? <button type="button" className="btn primary" onClick={onClose}>完成</button> : undefined}>
      <SearchBar value={q} onChange={setQ} placeholder="名称 / 规格 / 条码 / 货号 / 简拼"
        onSubmit={(value) => { if (looksLikeBarcode(value)) void handleBarcode(value); }}
        onScan={(code) => void handleBarcode(code)} />
      <ErrorBox error={error} />
      {loading && items.length === 0 ? <Loading /> : null}
      {!loading && items.length === 0 && !error ? <Empty text="没有匹配的商品" /> : null}
      {items.map((product) => (
        <button key={product.id} type="button" className="option" onClick={() => choose(product, null)}>
          <Thumb src={thumbUrl(product.images?.[0], 96)} size={44} />
          <div className="grow">
            <div className="ellipsis" style={{ fontWeight: 600 }}>{product.name}</div>
            <div className="sub ellipsis">
              {[product.spec, product.skuCode, product.barcode].filter(Boolean).join(' · ') || '—'}
            </div>
          </div>
          <div style={{ textAlign: 'right', fontSize: 13 }}>
            <div className="danger">{priceNode(product.purchasePrice, product.wholesalePrice || product.retailPrice)}</div>
            <div className="muted">库存 {fmtQty(product.stockQty)}</div>
          </div>
          {product.hasMultiSpec ? <span className="tag gray">多规格</span> : null}
        </button>
      ))}
      {variantOf ? (
        <Sheet title={`选择规格 · ${variantOf.product.name}`} onClose={() => setVariantOf(null)}>
          {(variantOf.product.variants || []).filter((variant) => !variant.isDisabled).map((variant) => (
            <button key={variant.id || variant.specName} type="button" className="option" onClick={() => done(variantOf.product, variant, variantOf.code)}>
              <div className="grow">
                <div>{variant.specName}</div>
                <div className="sub">{[variant.skuCode, variant.barcode].filter(Boolean).join(' · ')}</div>
              </div>
              <div style={{ textAlign: 'right', fontSize: 13 }}>
                <div className="danger">{priceNode(variant.purchasePrice, variant.wholesalePrice || variant.retailPrice)}</div>
                <div className="muted">库存 {fmtQty(variant.stockQty)}</div>
              </div>
            </button>
          ))}
        </Sheet>
      ) : null}
    </Sheet>
  );
}

export function OptionSheet<T extends string>({ title, options, value, onPick, onClose }: { title: string; options: Array<{ value: T; label: string; sub?: string }>; value?: T | null; onPick: (value: T) => void; onClose: () => void }) {
  return (
    <Sheet title={title} onClose={onClose}>
      {options.length === 0 ? <Empty /> : null}
      {options.map((option) => (
        <button key={option.value} type="button" className={`option ${value === option.value ? 'selected' : ''}`} onClick={() => { onPick(option.value); onClose(); }}>
          <div className="grow">
            <div>{option.label}</div>
            {option.sub ? <div className="sub">{option.sub}</div> : null}
          </div>
          {value === option.value ? <Icon name="check" size={18} /> : null}
        </button>
      ))}
    </Sheet>
  );
}

export interface AccountOption { id: string; name: string; type?: string; balance?: number; isDefault?: boolean }
export interface UserOption { id: string; name: string; role?: string }

/** 结算账户（无资金查看权限的销售员/仓管也能取：账户接口按单据权限放行，不带余额）。 */
export async function loadAccounts(api: ReturnType<typeof useApp>['api']): Promise<AccountOption[]> {
  try {
    const data = await api.get<{ items: AccountOption[] }>('/api/finance/accounts?options=1');
    return data.items || [];
  } catch {
    try {
      const data = await api.get<{ accounts: AccountOption[] }>('/api/finance', { page: 1, pageSize: 20 });
      return data.accounts || [];
    } catch {
      return [];
    }
  }
}

export async function loadUsers(api: ReturnType<typeof useApp>['api']): Promise<UserOption[]> {
  try {
    const data = await api.get<{ items: UserOption[] }>('/api/users', { options: 1 });
    return data.items || [];
  } catch {
    return [];
  }
}
