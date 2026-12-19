/**
 * v2.1.20「紧凑（网页同款）」开单界面：整页复刻服务器手机网页（SalesOrderEditor / PurchasesView 在 ≤767px 的布局）。
 *  - 头部：客户（输入即搜索的下拉，显示累计欠款）/ 业务员 / 单据日期，标签在左、输入框在右
 *  - 明细：从一开始就有一个空行；每行在「商品名称」框里直接输入名称 / 拼音 / 条码搜索（回车按条码精确匹配），
 *    下方弹出联想，多规格商品先列「选择型号 ›」再列各型号；行卡：规格 / 单位 / 数量 / 单价 / 金额 / 折扣% / 备注
 *  - 「+ 添加一行商品」再加一个空行
 *  - 结算区：整单折扣 % / 折后金额 / 运费 / 本单应收 / 本次实收 + 结算账户 + 填入全额 / 备注
 * 只使用现有接口（/api/products/quick-price、/api/customers、/api/suppliers），保存逻辑与经典样式完全相同。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { looksLikeBarcode, resolveBarcode, type ScanSource } from '../lib/scan.ts';
import { addOrMergeLine, changeLineUnit, lineAmount, type LineMode, type LineProduct, type LineVariant, type OrderLine } from '../lib/order-lines.ts';
import { useScanAdd } from './LineItems.tsx';
import { Amount, ScanButton } from './ui.tsx';
import { Icon } from './Icon.tsx';
import { describeError } from '../lib/api.ts';
import type { PartyOption } from './pickers.tsx';

/** 数字输入（允许留空）：保留正在输入的文本，空 = null。 */
export function WebNumberInput({ value, onChange, placeholder, className, readOnly, ariaLabel, qtyKey }: {
  value: number | null;
  onChange: (value: number | null) => void;
  placeholder?: string;
  className?: string;
  readOnly?: boolean;
  ariaLabel?: string;
  /** 选中商品后自动聚焦数量框（网页同款） */
  qtyKey?: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? (value === null || !Number.isFinite(value) ? '' : String(value));
  return (
    <input inputMode="decimal" aria-label={ariaLabel} data-we-qty={qtyKey} className={className} placeholder={placeholder} readOnly={readOnly} value={shown}
      onFocus={(e) => { if (!readOnly) { setText(shown); e.target.select(); } }}
      onChange={(e) => {
        if (readOnly) return;
        const raw = e.target.value.replace(/[^\d.]/g, '');
        setText(raw);
        if (raw === '') onChange(null);
        else if (Number.isFinite(Number(raw))) onChange(Number(raw));
      }}
      onBlur={() => setText(null)} />
  );
}

/** 头部「标签 + 控件」一行（手机网页 grid-cols-[5rem_1fr]）。 */
export function WebHeadRow({ label, children, required, stack }: { label: string; children: ReactNode; required?: boolean; stack?: boolean }) {
  return (
    <div className={`we-head-row ${stack ? 'stack' : ''}`}>
      <span className="we-head-label">{required ? <i className="we-req">*</i> : null}{label}</span>
      <div className="we-head-ctl">{children}</div>
    </div>
  );
}

/** 客户 / 供应商：输入即搜索的下拉（网页同款 combobox），不弹出整页选择器。 */
export function WebPartyCombo({ kind, value, onPick, placeholder }: {
  kind: 'customer' | 'supplier';
  value: PartyOption | null;
  onPick: (party: PartyOption) => void;
  placeholder: string;
}) {
  const { api, can, hideAmounts } = useApp();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [items, setItems] = useState<PartyOption[]>([]);
  const [loading, setLoading] = useState(false);
  // v2.2.02：搜索失败与「没有匹配客户/供应商」必须分开。旧代码 catch 里 setItems([])，
  // 断网/403/500 全被渲染成「没有匹配客户」，员工会以为这个客户没建档，转头去新建一个重名客户。
  const [error, setError] = useState<unknown>(null);
  const [retryTick, setRetryTick] = useState(0);
  const seq = useRef(0);
  /**
   * v2.2.09：失焦后延迟 150ms 关下拉，让 onMouseDown 的选项点击先落地。旧写法定时器 id 没托管：
   * 关下拉前又点回同一个框 / 在同一个框继续输入时，那一枪照样会打出去，把刚重新展开的下拉又关掉；
   * 组件卸载后也照样改 state。这里统一用 ref 托管，重新聚焦、输入、选中、重新失焦以及卸载时都先取消。
   */
  const blurTimer = useRef<number | null>(null);
  const clearBlurTimer = useCallback(() => {
    if (blurTimer.current !== null) { window.clearTimeout(blurTimer.current); blurTimer.current = null; }
  }, []);
  useEffect(() => () => clearBlurTimer(), [clearBlurTimer]);

  useEffect(() => {
    if (!open) return undefined;
    const id = ++seq.current;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const path = kind === 'customer' ? '/api/customers' : '/api/suppliers';
        const query = kind === 'customer' ? { q, page: 1, pageSize: 30, sort: 'picker' } : { q, page: 1, pageSize: 30 };
        const data = await api.get<{ items: PartyOption[] }>(path, query);
        if (id === seq.current) setItems(data.items || []);
      } catch (err) {
        if (id !== seq.current) return;
        setItems([]);
        setError(err);
      } finally {
        if (id === seq.current) setLoading(false);
      }
    }, q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [api, kind, q, open, retryTick]);

  return (
    <div className="we-combo">
      <input type="text" role="combobox" aria-expanded={open} aria-controls={`we-${kind}-listbox`} aria-label={kind === 'customer' ? '客户' : '供应商'} autoComplete="off"
        className="we-input" placeholder={placeholder}
        value={open ? q : value?.name || ''}
        onFocus={() => { clearBlurTimer(); setQ(''); setOpen(true); }}
        onChange={(e) => { clearBlurTimer(); setQ(e.target.value); setOpen(true); }}
        onBlur={() => {
          clearBlurTimer();
          blurTimer.current = window.setTimeout(() => { blurTimer.current = null; setOpen(false); }, 150);
        }} />
      {open ? (
        <div className="we-pop" role="listbox" id={`we-${kind}-listbox`}>
          {loading && items.length === 0 ? <div className="we-pop-hint">正在搜索…</div> : null}
          {error ? (
            <div className="we-pop-hint" data-we-combo-error>
              <span className="ellipsis">{describeError(error, kind === 'customer' ? '客户列表加载失败' : '供应商列表加载失败')}</span>
              <button type="button" className="chip" onMouseDown={(e) => e.preventDefault()} onClick={() => setRetryTick((tick) => tick + 1)}>重试</button>
            </div>
          ) : null}
          {!error && !loading && items.length === 0 ? <div className="we-pop-hint">{kind === 'customer' ? '没有匹配客户' : '没有匹配供应商'}</div> : null}
          {items.map((item) => {
            // v2.1.91：欠款按 sensitive.customerDebt / sensitive.supplierDebt，后端剔除时为 undefined；
            // 无权限/undefined 不显示（不假 0），有权限时接入 hideAmounts 脱敏。
            const debt = kind === 'customer' ? item.debtBalance : item.payableBalance;
            const canSeeDebt = can(kind === 'customer' ? 'sensitive.customerDebt' : 'sensitive.supplierDebt');
            return (
              <button type="button" role="option" aria-selected={value?.id === item.id} key={item.id} className={`we-pop-item ${value?.id === item.id ? 'on' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { clearBlurTimer(); onPick(item); setOpen(false); setQ(''); }}>
                <span className="ellipsis">{item.name}</span>
                {canSeeDebt && debt !== undefined && Number(debt) > 0 ? <span className="we-debt">{kind === 'customer' ? '欠' : '应付'} <Amount value={debt} hide={hideAmounts} /></span> : null}
              </button>
            );
          })}
          <div className="we-pop-foot">{q.trim() ? `匹配 ${items.length} 位` : kind === 'customer' ? '输入名称、拼音或电话搜索全部客户' : '输入名称、拼音或联系人搜索全部供应商'}</div>
        </div>
      ) : null}
    </div>
  );
}

const BLANK_PREFIX = 'blank-';

/**
 * 网页同款明细行：已选商品行 + 空行（从一开始就有一个）。
 * 在任意行的商品名称框里输入即可搜索并选中商品；空行选中后追加为新行，已选行选中后替换该行商品。
 */
export function WebLineRows({ lines, setLines, mode, source, customerId, showDiscount, priceLabel = '单价', showIndex = false }: {
  lines: OrderLine[];
  setLines: (updater: (prev: OrderLine[]) => OrderLine[]) => void;
  mode: LineMode;
  source: ScanSource;
  customerId?: string | null;
  showDiscount?: boolean;
  priceLabel?: string;
  /** 进货单网页卡片左侧显示行号 */
  showIndex?: boolean;
}) {
  const { api, settings, toast, can, hideAmounts } = useApp();
  const [visibleRows, setVisibleRows] = useState(1);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [queries, setQueries] = useState<Record<string, string>>({});
  const [suggestions, setSuggestions] = useState<LineProduct[]>([]);
  const [searching, setSearching] = useState(false);
  // v2.2.02：搜索失败不能被折成空数组（旧代码 catch 里 setSuggestions([]) → 界面显示「没有匹配的商品」，
  // 员工找不到商品就会新建一个重名商品或手工填名字开单）。保留错误态，就地给重试。
  const [suggestError, setSuggestError] = useState<unknown>(null);
  const [variantOf, setVariantOf] = useState<string | null>(null);
  const seq = useRef(0);
  const timer = useRef<number | null>(null);
  /** v2.2.08：同步追踪当前聚焦行 key，避免 onBlur 的 180ms 定时器用陈旧闭包误杀新行的搜索与规格面板 */
  const activeKeyRef = useRef<string | null>(null);
  const blurTimer = useRef<number | null>(null);
  const focusTimer = useRef<number | null>(null);
  /** v2.2.06：回车时「等搜索回来再选第一项」的待办（key + 当时的输入） */
  const pendingPick = useRef<{ key: string; text: string } | null>(null);
  // v2.2.06：卸载时清掉在途的防抖定时器并作废在途请求，回调不再往已卸载的组件写 state
  useEffect(() => () => {
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    if (blurTimer.current) { window.clearTimeout(blurTimer.current); blurTimer.current = null; }
    if (focusTimer.current) { window.clearTimeout(focusTimer.current); focusTimer.current = null; }
    seq.current += 1;
    pendingPick.current = null;
    activeKeyRef.current = null;
  }, []);
  const merge = Boolean(settings?.mergeSameProductOnScan);
  const scan = useScanAdd({ source, mode, customerId, onAdd: (line, code) => setLines((prev) => addOrMergeLine(prev, line, code, merge)) });

  // 销售（网页 SalesOrderEditor）：共显示 visibleRows 行，填满后空行消失；
  // 进货（网页 PurchasesView）：已填写的行之后始终保留 mobileBlankRows 个空行（默认 1）。
  const blankCount = mode === 'purchase' ? visibleRows : Math.max(0, visibleRows - lines.length);
  const blankKeys = Array.from({ length: blankCount }, (_, i) => `${BLANK_PREFIX}${i}`);

  function search(key: string, text: string) {
    // v2.2.09：重新聚焦同一行会先触发上一轮的 onBlur，它排的 180ms 关闭定时器若不清掉，
    // 会在这次搜索发起后把 activeKey/防抖/候选一起清掉（刚点回搜索框就搜不动了）。
    clearBlurTimer();
    // v2.2.07：关键词只在这里去一次首尾空白，防抖延迟、请求参数、回车时 pendingPick 的比对
    // 全部用同一个值。旧写法 search 传原始 text、回车那边用 trim 后的 text，输入末尾带一个空格
    // 时两边对不上，回车的那次搜索回来了也不选第一项（员工以为没搜到，改成手工敲名字/新建商品）。
    const keyword = text.trim();
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    const id = ++seq.current;
    activeKeyRef.current = key;
    setActiveKey(key);
    setVariantOf(null);
    // v2.2.06：防抖（220ms）期间先把上一轮候选清掉、并同步置为「搜索中」。
    // 旧写法候选要等回调才换，这期间按回车会直接选中上一个关键词留下的 suggestions[0]，
    // 把 A 商品当 B 商品落进明细行（单价、库存、条码全对不上）。
    setSuggestions([]);
    setSuggestError(null);
    setSearching(true);
    pendingPick.current = null;
    timer.current = window.setTimeout(() => {
      // v2.2.07：回调已触发，ref 里不能继续留着这个已经烧掉的定时器 id——
      // 否则回车分支的 `if (timer.current)` 会把一次早就不存在的防抖当成「还没发」，走 flushSearch 再发一遍。
      timer.current = null;
      void runSearch(key, keyword, id);
    }, keyword ? 220 : 0);
  }

  async function runSearch(key: string, text: string, id: number) {
    setSearching(true);
    setSuggestError(null);
    try {
      const data = source === 'products'
        ? await api.get<{ items?: LineProduct[] }>('/api/products', { q: text, page: 1, pageSize: 20 })
        : source === 'purchase'
          ? await api.get<{ items?: LineProduct[] }>('/api/products/quick-price', { for: 'purchase', q: text, limit: 20 })
          : await api.get<{ items?: LineProduct[] }>('/api/products/quick-price', { q: text, limit: 20, mode: 'suggest', customerId: customerId || undefined });
      if (id !== seq.current) return;
      const items = data.items || [];
      setSuggestions(items);
      // 回车时正处在「搜索中」，这时才回来的结果直接落到第一项（结果为空就不选）
      const pending = pendingPick.current;
      if (pending && pending.key === key && pending.text === text) {
        pendingPick.current = null;
        if (items[0]) pickFirst(key, items[0]);
      }
    } catch (err) {
      if (id !== seq.current) return;
      pendingPick.current = null;
      setSuggestions([]);
      setSuggestError(err);
    } finally {
      if (id === seq.current) setSearching(false);
    }
  }

  function clearBlurTimer() {
    if (blurTimer.current) { window.clearTimeout(blurTimer.current); blurTimer.current = null; }
  }

  function closeSearch(key: string) {
    // v2.2.08：blur 定时器回调可能晚于下一行聚焦才触发，必须用 ref 判断这一行是否仍是当前行。
    // 旧写法用渲染闭包里的 activeKey 且无条件 setVariantOf(null)，跨行切焦点时会清掉新行的
    // 防抖/在途搜索序号，并把新行刚展开的规格面板折回去。
    clearBlurTimer();
    if (activeKeyRef.current === key) {
      if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
      seq.current += 1;
      setSearching(false);
      activeKeyRef.current = null;
      setActiveKey((current) => (current === key ? null : current));
      setVariantOf(null);
    }
    if (pendingPick.current?.key === key) pendingPick.current = null;
    setQueries((prev) => { const next = { ...prev }; delete next[key]; return next; });
  }

  function place(key: string, line: OrderLine, code: string | null) {
    if (key.startsWith(BLANK_PREFIX)) {
      setLines((prev) => addOrMergeLine(prev, line, code, merge));
    } else {
      setLines((prev) => prev.map((item) => (item.key === key ? { ...line, key, qty: item.qty > 0 ? item.qty : line.qty, remark: item.remark } : item)));
    }
    closeSearch(key);
    if (focusTimer.current) { window.clearTimeout(focusTimer.current); focusTimer.current = null; }
    focusTimer.current = window.setTimeout(() => {
      focusTimer.current = null;
      const target = document.querySelector<HTMLInputElement>(`[data-we-qty="${key.startsWith(BLANK_PREFIX) ? line.key : key}"]`);
      target?.focus();
    }, 50);
  }

  function choose(key: string, product: LineProduct, variant: LineVariant | null, code: string | null = null, unit?: { unit: string; rate: number } | null) {
    place(key, scan.make(product, variant, unit || null), code);
  }

  /** 选中候选第一项：多规格商品先展开规格（规格全停用时只提示，不落单规格行）。 */
  function pickFirst(key: string, product: LineProduct) {
    if (product.hasMultiSpec) {
      const active = (product.variants || []).filter((variant) => !variant.isDisabled);
      // v2.1.93：同 renderSuggestions——规格全停用的多规格商品不能落进单规格分支
      if (active.length === 0) { toast('该多规格商品暂无可用规格'); return; }
      setVariantOf(product.id);
      return;
    }
    choose(key, product, null);
  }

  /**
   * v2.2.06：回车的时候立即把防抖里的搜索发出去（结果回来后在 runSearch 里确认第一项）。
   * 旧写法回车不判断在不在搜，直接拿 suggestions[0]——防抖还没发出的那次回车选的是旧候选。
   */
  function flushSearch(key: string, text: string) {
    // v2.2.09：回车会把焦点留在输入框，但扫码/点其它行再回来的那一下同样会排一个关闭定时器；统一在这里先清掉
    clearBlurTimer();
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    const id = ++seq.current;
    activeKeyRef.current = key;
    setActiveKey(key);
    setVariantOf(null);
    setSuggestions([]);
    setSearching(true);
    void runSearch(key, text, id);
  }

  async function byBarcode(key: string, code: string) {
    // v2.2.09：点扫码按钮会让输入框失焦，那个 180ms 关闭定时器随后会把 activeKey / 规格面板关掉，
    // 多规格商品查完后刚展开的「选择型号」立刻又被折回去。入口处统一取消。
    clearBlurTimer();
    // v2.2.10：条码查询是独立的一次异步请求，不能和「商品名搜索」的防抖/在途请求混在一起。
    // 旧代码不取新序号、也不清挂起的防抖：扫码后那个 220ms 防抖仍会发出去，它回来时
    // 用旧的候选把刚选中的规格面板/候选盖掉（或以旧关键词的结果覆盖条码结果），
    // 「搜索中」也可能一直挂着。这里先取消挂起的防抖、清掉回车待办、结束搜索态，
    // 把当前行设为搜索行（与 search / flushSearch 同一口径，closeSearch 才会清掉本行候选），
    // 再以新序号占用搜索通道；条码结果回来时序号变了就整轮放弃。
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    pendingPick.current = null;
    setSearching(false);
    // v2.2.11：扫码入口同步清掉上一行的候选、错误态与规格面板。旧代码只清定时器与在途序号，
    // 上一件商品的候选列表 / 「没有匹配的商品」/ 搜索结果错误会一直挂在新行上直到条码结果回来；
    // 多规格面板也被上一个商品的 variantOf 顶着，扫码命中的多规格商品展开了也看不到自己的型号。
    // 条码没命中多规格父件时不再主动展开任何面板，只由下面的 multi-spec-parent 分支展开目标行。
    setSuggestions([]);
    setSuggestError(null);
    setVariantOf(null);
    setActiveKey(null);
    const id = ++seq.current;
    activeKeyRef.current = key;
    try {
      const result = await resolveBarcode<LineProduct & { id: string; name: string }>(api, code, { source, customerId });
      if (id !== seq.current) return;
      if (result.kind === 'variant') choose(key, result.product, result.variant as LineVariant, code, result.unit);
      else if (result.kind === 'product') choose(key, result.product, null, code, result.unit);
      else if (result.kind === 'multi-spec-parent') { activeKeyRef.current = key; setActiveKey(key); setSuggestions([result.product]); setSuggestError(null); setVariantOf(result.product.id); }
      else if (result.kind === 'no-active-variant') toast('该多规格商品暂无可用规格');
      else toast(`未找到条码「${result.code}」，未创建商品`);
    } catch (err) {
      if (id !== seq.current) return;
      toast(`条码「${code}」查询失败：${err instanceof Error ? err.message : '网络错误'}`);
    }
  }

  // v2.1.91：采购单价按 sensitive.purchasePrice，无权限/undefined 显示 ***（不假 ¥0.00）；
  // 销售单价与采购单价都接入 hideAmounts 脱敏，不再明文 money()。
  const canSeePurchasePrice = can('sensitive.purchasePrice');
  const priceOf = (product: LineProduct): number | null | undefined => (source === 'purchase'
    ? product.purchasePrice
    : product.customerPrice?.lastSalePrice ?? product.wholesalePrice ?? product.retailPrice ?? 0);
  const variantPrice = (variant: LineVariant): number | null | undefined => (source === 'purchase'
    ? variant.purchasePrice
    : variant.wholesalePrice || variant.retailPrice || 0);
  const priceNode = (price: number | null | undefined) => (
    source === 'purchase' && (!canSeePurchasePrice || price === undefined || price === null)
      ? '***'
      : <Amount value={price ?? 0} hide={hideAmounts} />
  );

  function renderSuggestions(key: string) {
    if (activeKey !== key) return null;
    const text = (queries[key] || '').trim();
    if (!searching && suggestions.length === 0 && !text && !suggestError) return null;
    return (
      <div className="we-suggest" role="listbox" id={`we-suggest-${key}`}>
        {searching && suggestions.length === 0 ? <div className="we-pop-hint">正在搜索商品…</div> : null}
        {suggestError ? (
          <div className="we-pop-hint" data-we-suggest-error>
            <span className="ellipsis">{describeError(suggestError, '商品搜索失败')}</span>
            <button type="button" className="chip" onMouseDown={(e) => e.preventDefault()} onClick={() => search(key, queries[key] ?? '')}>重试</button>
          </div>
        ) : null}
        {!suggestError && !searching && suggestions.length === 0 && text ? <div className="we-pop-hint">没有匹配的商品</div> : null}
        {suggestions.map((product) => {
          const active = (product.variants || []).filter((variant) => !variant.isDisabled);
          // v2.1.93：只要是多规格商品就一律走多规格分支——旧条件 `hasMultiSpec && active.length > 0` 在
          // 「规格全部停用」时会落进单规格分支，以 `variantId: null` 把子规格全停用的商品塞进明细行，
          // 库存与价格对不上任何一行。现在这种商品直接提示并拦住。
          if (product.hasMultiSpec && active.length === 0) {
            return (
              <div key={product.id} className="we-suggest-item" data-no-active-variant>
                <span><b>{product.name}</b><small>该多规格商品暂无可用规格</small></span>
                <span className="we-price">—</span>
              </div>
            );
          }
          if (product.hasMultiSpec) {
            if (variantOf === product.id) {
              return (
                <div key={`${product.id}_variants`}>
                  <div className="we-suggest-group"><span className="ellipsis">{product.name} · 规格</span>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setVariantOf(null)}>返回商品</button></div>
                  {active.map((variant) => (
                    <button type="button" role="option" aria-selected={false} key={variant.id || variant.specName} className="we-suggest-item"
                      onMouseDown={(e) => e.preventDefault()} onClick={() => choose(key, product, variant)}>
                      <span><b>{variant.specName}</b><small>型号:{variant.skuCode || '-'} · 库存:{variant.stockQty ?? 0}{product.primaryUnit || ''}</small></span>
                      <span className="we-price">{priceNode(variantPrice(variant))}</span>
                    </button>
                  ))}
                </div>
              );
            }
            return (
              <button type="button" role="option" aria-selected={false} key={product.id} className="we-suggest-item"
                onMouseDown={(e) => e.preventDefault()} onClick={() => setVariantOf(product.id)}>
                <span><b>{product.name}</b><small>规格名称：规格</small></span>
                <span className="we-price">选择型号 ›</span>
              </button>
            );
          }
          return (
            <button type="button" role="option" aria-selected={false} key={product.id} className="we-suggest-item"
              onMouseDown={(e) => e.preventDefault()} onClick={() => choose(key, product, null)}>
              <span>{product.name} ({product.spec || product.primaryUnit || '件'})</span>
              <span className="we-price">{priceNode(priceOf(product))}</span>
            </button>
          );
        })}
      </div>
    );
  }

  function nameField(key: string, index: number, line: OrderLine | null) {
    const value = queries[key] ?? line?.productName ?? '';
    return (
      <div className="we-line-head">
        {showIndex ? <span className="we-idx">{index + 1}</span> : null}
        <div className="we-name-box">
          <input type="text" role="combobox" aria-expanded={activeKey === key} aria-controls={`we-suggest-${key}`} aria-label={`第 ${index + 1} 行商品名称`} autoComplete="off"
            data-we-name={key} value={value} placeholder={mode === 'purchase' ? (index === 0 ? '输入商品名 / 简拼 / 条码搜索...' : '') : '搜索商品名称 / 拼音 / 条码...'}
            onFocus={() => search(key, queries[key] ?? '')}
            onChange={(e) => { const text = e.target.value; setQueries((prev) => ({ ...prev, [key]: text })); search(key, text); }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const text = (queries[key] || '').trim();
              // v2.2.06：空输入不猜着选第一项（旧写法焦点一落到搜索框、候选刷出来，回车就把目录里第一件商品开进单据）
              if (!text) return;
              if (looksLikeBarcode(text)) { void byBarcode(key, text); return; }
              const first = suggestions[0];
              if (searching) {
                // 防抖未发 / 请求在途：这次回车不能直接选中（此时候选已清空）——立即搜一次，回来后确认第一项
                pendingPick.current = { key, text };
                if (timer.current) flushSearch(key, text);
                return;
              }
              if (first) pickFirst(key, first);
            }}
            onBlur={() => {
              clearBlurTimer();
              blurTimer.current = window.setTimeout(() => {
                blurTimer.current = null;
                closeSearch(key);
              }, 180);
            }} />
          {/* v2.1.22：每行商品搜索框右侧的扫码按钮（加大，44×44 点击区，图标 26px，主题色）；扫到的商品填入本行，
              本行已有商品时替换为扫到的商品并保留数量 / 备注（同 v2.1.20 place 逻辑）。文字只作 aria-label / title。 */}
          <ScanButton className="we-scan" iconOnly iconSize={26} label={`第 ${index + 1} 行扫码`} prompt="扫描商品条码" onScan={(code) => byBarcode(key, code)} />
        </div>
        <button type="button" className="we-del" aria-label={`删除第 ${index + 1} 行商品`}
          onClick={() => {
            if (line) setLines((prev) => prev.filter((item) => item.key !== line.key));
            else if (mode === 'purchase') setVisibleRows((n) => Math.max(1, n - 1));
            else setVisibleRows((n) => Math.max(1, Math.min(n, lines.length + blankCount) - 1));
            closeSearch(key);
          }}>
          <Icon name="trash" size={18} />
        </button>
      </div>
    );
  }

  return (
    <div className="we-lines" data-entry-layout="web" data-mode={mode}>
      {lines.map((line, index) => (
        <div key={line.key} className="we-card" data-line-style="compact">
          {nameField(line.key, index, line)}
          {renderSuggestions(line.key)}
          <div className="we-grid we-spec-unit">
            <label className="we-field"><span>规格</span>
              <input value={line.spec} placeholder="—" onChange={(e) => setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, spec: e.target.value } : item)))} />
            </label>
            <label className="we-field"><span>单位</span>
              {line.unitOptions.length > 1 ? (
                <select value={line.unit} onChange={(e) => setLines((prev) => prev.map((item) => (item.key === line.key ? changeLineUnit(item, e.target.value, mode) : item)))}>
                  {line.unitOptions.map((option) => <option key={`${option.unit}:${option.rate}`} value={option.unit}>{option.unit}{option.rate !== 1 ? `(×${option.rate})` : ''}</option>)}
                </select>
              ) : <input value={line.unit} readOnly className="ro center" />}
            </label>
          </div>
          <div className="we-grid we-qpa">
            <label className="we-field"><span>数量</span>
              <WebNumberInput className="num right" value={line.qty} ariaLabel="数量" qtyKey={line.key}
                onChange={(v) => setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, qty: v ?? 0 } : item)))} />
            </label>
            <label className="we-field"><span>{priceLabel}</span>
              <WebNumberInput className="num right" value={line.unitPrice} ariaLabel={priceLabel}
                onChange={(v) => setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, unitPrice: v ?? 0 } : item)))} />
            </label>
            <div className="we-field"><span>金额</span><div className="we-amount num"><Amount value={lineAmount(line, Boolean(showDiscount))} hide={hideAmounts} /></div></div>
          </div>
          <div className={`we-grid ${showDiscount ? 'we-disc-remark' : 'we-one'}`}>
            {showDiscount ? (
              <label className="we-field"><span>折扣%</span>
                <WebNumberInput className="num right" value={line.discountPercent} ariaLabel="折扣%"
                  onChange={(v) => setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, discountPercent: Math.min(100, v ?? 100) } : item)))} />
              </label>
            ) : null}
            <label className="we-field"><span>备注</span>
              <input value={line.remark} onChange={(e) => setLines((prev) => prev.map((item) => (item.key === line.key ? { ...item, remark: e.target.value } : item)))} />
            </label>
          </div>
        </div>
      ))}
      {blankKeys.map((key, i) => {
        const index = lines.length + i;
        return (
          <div key={key} className="we-card" data-blank-row>
            {nameField(key, index, null)}
            {renderSuggestions(key)}
            <div className="we-grid we-spec-unit">
              <label className="we-field"><span>规格</span><input readOnly placeholder="—" value="" /></label>
              <label className="we-field"><span>单位</span><input readOnly placeholder="—" value="" className="center" /></label>
            </div>
            <div className="we-grid we-qpa">
              <label className="we-field"><span>数量</span><input readOnly value="" className="num right" /></label>
              <label className="we-field"><span>{priceLabel}</span><input readOnly value="" className="num right" /></label>
              <div className="we-field"><span>金额</span><div className="we-amount num"><Amount value={0} hide={hideAmounts} /></div></div>
            </div>
            <div className={`we-grid ${showDiscount ? 'we-disc-remark' : 'we-one'}`}>
              {showDiscount ? <label className="we-field"><span>折扣%</span><input readOnly value="" className="num right" /></label> : null}
              <label className="we-field"><span>备注</span><input readOnly value="" /></label>
            </div>
          </div>
        );
      })}
      <button type="button" className="we-add" onClick={() => setVisibleRows((n) => (mode === 'purchase' ? n + 1 : Math.max(n, lines.length) + 1))}>+ 添加一行商品</button>
      {scan.variantSheet}
    </div>
  );
}
