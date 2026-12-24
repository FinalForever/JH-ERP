import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';
import { useApp } from '../lib/app-context.tsx';
import { describeError } from '../lib/api.ts';
import { bridge } from '../lib/bridge.ts';
import { scanCamera } from '../lib/scan.ts';
import { useBackClose } from '../lib/back-button.ts';
import { isPlainEnterKey } from '../../../../src/lib/keyboard-shortcuts.ts';

export function Page({
  title, back = true, backFallback, backIcon = 'back', onBack, right, children, footer, header, plain, tabbar, className,
}: {
  backIcon?: 'back' | 'close';
  /** 自定义返回动作（如未保存时先确认）；默认返回上一页 */
  onBack?: () => void;
  title?: ReactNode;
  back?: boolean;
  backFallback?: string;
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  header?: ReactNode;
  plain?: boolean;
  tabbar?: boolean;
  className?: string;
}) {
  const app = useApp();
  const pageRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  useBackClose(() => { onBack?.(); }, Boolean(back && onBack));
  // 记录顶栏实际高度（含安全区），供吸顶的「选择商品 / 扫码添加」等工具条定位在顶栏正下方
  useEffect(() => {
    const header = headerRef.current;
    const page = pageRef.current;
    if (!header || !page) return undefined;
    const apply = () => page.style.setProperty('--page-header-h', `${Math.round(header.getBoundingClientRect().height)}px`);
    apply();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(apply);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={pageRef} className={`page ${tabbar ? 'with-tabbar' : ''} ${className || ''}`}>
      <header ref={headerRef} className={`page-header ${plain ? 'plain' : ''}`}>
        {title !== undefined ? (
          <div className="header-row">
            <div className="header-side">
              {back ? (
                <button type="button" className="icon-btn" aria-label={backIcon === 'close' ? '关闭' : '返回'} onClick={() => (onBack ? onBack() : app.back(backFallback))}>
                  <Icon name={backIcon} />
                </button>
              ) : null}
            </div>
            <div className="header-title">{title}</div>
            <div className="header-side right">{right}</div>
          </div>
        ) : null}
        {header}
      </header>
      <main className="page-body">{children}</main>
      {footer ? <footer className="page-footer">{footer}</footer> : null}
      {tabbar ? <TabBar /> : null}
    </div>
  );
}

export function TabBar() {
  const { route, navigate, can } = useApp();
  const items = [
    { path: '/', label: '首页', icon: 'home' },
    ...(can('analytics.view') ? [{ path: '/analytics', label: '分析', icon: 'chart' }] : []),
    { path: '/mine', label: '我的', icon: 'user' },
  ];
  return (
    <nav className="tabbar" aria-label="主导航">
      <div className="tabbar-inner">
        {items.map((item) => (
          <button key={item.path} type="button" className={route.path === item.path ? 'active' : ''}
            onClick={() => route.path !== item.path && navigate(item.path, undefined, { replace: true })}>
            <Icon name={item.icon} size={24} />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}

export function Loading({ text = '加载中…' }: { text?: string }) {
  return <div className="loading">{text}</div>;
}

export function Empty({ text = '暂无数据' }: { text?: string }) {
  return <div className="empty">{text}</div>;
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="error-box row between">
      <span className="grow">{describeError(error)}</span>
      {onRetry ? <button type="button" className="chip" onClick={onRetry}>重试</button> : null}
    </div>
  );
}

export function Tabs<T extends string>({ value, options, onChange, variant = 'pill' }: { value: T; options: Array<{ value: T; label: string }>; onChange: (value: T) => void; variant?: 'pill' | 'underline' }) {
  return (
    <div className={variant === 'pill' ? 'tabs' : 'underline-tabs'} role="tablist">
      {options.map((option) => (
        <button key={option.value} type="button" role="tab" aria-selected={value === option.value}
          className={`tab ${value === option.value ? 'active' : ''}`} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** 摄像头扫码按钮：只在 App 内显示；取消不提示，失败给出原因。 */
export function ScanButton({ onScan, prompt, label = '扫码', className = 'icon-btn', iconOnly, iconSize }: { onScan: (code: string) => void | Promise<void>; prompt?: string; label?: string; className?: string; iconOnly?: boolean; iconSize?: number }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  /** v2.2.00：同步重入闩——busy 是异步 state，同一 tick 连点会连开两次相机 */
  const busyRef = useRef(false);
  const available = bridge() !== null;
  if (!available) return null;
  return (
    <button type="button" className={className} aria-label={label} title={iconOnly ? label : undefined} disabled={busy}
      onClick={async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const outcome = await scanCamera(bridge(), prompt);
          if (outcome.status === 'ok') await onScan(outcome.text);
          else if (outcome.status === 'error') toast(`扫码失败：${outcome.message}`);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }}>
      <Icon name="scan" size={iconSize} />
      {/* iconOnly：文字只作 aria-label / title，不显示（v2.1.20 每行「第 N 行扫码」文字会竖排溢出压住「单位」） */}
      {className !== 'icon-btn' && !iconOnly ? <span>{label}</span> : null}
    </button>
  );
}

/** 搜索框：回车 = 扫码枪回车；右侧内嵌扫码图标。 */
export function SearchBar({ value, onChange, onSubmit, onScan, placeholder, right, autoFocus }: {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  onScan?: (code: string) => void;
  placeholder?: string;
  right?: ReactNode;
  autoFocus?: boolean;
}) {
  return (
    <div className="search">
      <form className="search-box" onSubmit={(event) => { event.preventDefault(); onSubmit?.(value.trim()); (document.activeElement as HTMLElement | null)?.blur?.(); }}>
        <Icon name="search" size={18} className="muted" />
        <input type="search" enterKeyHint="search" value={value} placeholder={placeholder || '搜索'} autoFocus={autoFocus}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (!isPlainEnterKey(event) || !onSubmit) return;
            event.preventDefault();
            onSubmit(value.trim());
            (event.currentTarget as HTMLInputElement).blur();
          }}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        {value ? <button type="button" className="icon-btn" aria-label="清空" onClick={() => { onChange(''); onSubmit?.(''); }}><Icon name="close" size={16} /></button> : null}
        {onScan ? <ScanButton onScan={onScan} label="扫码搜索" /> : null}
      </form>
      {right}
    </div>
  );
}

export function Sheet({ title, onClose, children, footer, full }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; full?: boolean }) {
  useBackClose(onClose);
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
  // 挂到 body：底部操作栏（position: sticky + z-index）会形成层叠上下文，抽屉若渲染在其中会被顶栏遮住
  return createPortal(
    <div className="sheet-mask" onClick={onClose}>
      <div className={`sheet ${full ? 'full' : ''}`} role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
          <div className="t">{title}</div>
          <div style={{ width: 40 }} />
        </div>
        <div className="sheet-body">{children}</div>
        {footer ? <div className="sheet-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (value: boolean) => void; label?: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={`switch ${on ? 'on' : ''}`} onClick={() => { if (!disabled) onChange(!on); }} />;
}

export function Field({ label, required, children, onClick }: { label: string; required?: boolean; children: ReactNode; onClick?: () => void }) {
  return (
    <div className={`field ${onClick ? 'clickable' : ''}`} onClick={onClick} role={onClick ? 'button' : undefined}>
      <span className={`label ${required ? 'req' : ''}`}>{label}</span>
      {children}
      {onClick ? <Icon name="chevron" size={16} className="chev" /> : null}
    </div>
  );
}

export function KV({ k, v }: { k: ReactNode; v: ReactNode }) {
  return <div className="kv"><span className="k">{k}</span><span className="v">{v}</span></div>;
}

/** 金额显示（首页「眼睛」隐藏金额时显示 ****）。 */
export function Amount({ value, hide, prefix = '¥', decimals = 2 }: { value: unknown; hide?: boolean; prefix?: string; decimals?: number }) {
  if (hide) return <span className="num">****</span>;
  const num = Number(value ?? 0);
  const text = (Number.isFinite(num) ? num : 0).toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return <span className="num">{prefix}{text}</span>;
}

/** 分页列表：滚动到底部自动加载下一页。 */
export function usePagedList<T>(
  load: (page: number) => Promise<{ items: T[]; total: number; totalPages?: number; extra?: unknown }>,
  deps: unknown[],
) {
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [extra, setExtra] = useState<unknown>(null);
  const requestId = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const fetchPage = useCallback(async (nextPage: number, reset: boolean) => {
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    // v2.2.02：重载（换筛选/搜索词）必须同步清掉上一组条件的结果与分页信息。
    // 旧代码只在 useEffect 里 setItems([])，`total` / `page` / `totalPages` / `extra` 全部留着上一组的值，
    // 新请求在飞的时候：标题还显示上一次命中的总数与合计，且 `hasMore = page < totalPages` 仍为真，
    // 滚动到底会拿旧的 page+1 去请求，把上一组条件的第二页拼到新列表后面。
    if (reset) {
      setItems([]);
      setTotal(0);
      setPage(0);
      setTotalPages(1);
      setExtra(null);
    }
    try {
      const result = await loadRef.current(nextPage);
      if (id !== requestId.current) return;
      setItems((previous) => (reset ? result.items : [...previous, ...result.items]));
      setTotal(result.total);
      setTotalPages(result.totalPages ?? Math.max(1, Math.ceil(result.total / Math.max(1, result.items.length || 1))));
      setPage(nextPage);
      if (reset) setExtra(result.extra ?? null);
    } catch (err) {
      if (id === requestId.current) setError(err);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  const reload = useCallback(() => { void fetchPage(1, true); }, [fetchPage]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void fetchPage(1, true); }, deps);

  const hasMore = page < totalPages;
  const loadMore = useCallback(() => {
    if (!loading && hasMore && !error) void fetchPage(page + 1, false);
  }, [loading, hasMore, error, page, fetchPage]);

  return { items, setItems, total, loading, error, reload, loadMore, hasMore, extra, page };
}

export function LoadMore({ hasMore, loading, onMore, count }: { hasMore: boolean; loading: boolean; onMore: () => void; count: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || !hasMore || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onMore();
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, onMore]);
  if (loading) return <Loading />;
  if (hasMore) return <div ref={ref} className="loading"><button type="button" className="chip" onClick={onMore}>加载更多</button></div>;
  if (count === 0) return <Empty />;
  return <div className="empty" style={{ padding: 16 }}>没有更多了</div>;
}

export function Fab({ label, onClick, icon = 'plus' }: { label: string; onClick: () => void; icon?: string }) {
  return <button type="button" className="fab" onClick={onClick}><Icon name={icon} size={20} stroke={2.4} />{label}</button>;
}

export function Thumb({ src, size = 56 }: { src?: string | null; size?: number }) {
  return (
    <div className="thumb" style={{ width: size, height: size }}>
      {src ? <img src={src} alt="" loading="lazy" /> : <Icon name="box" size={Math.round(size / 2.4)} />}
    </div>
  );
}

export function ConfirmSheet({ title, message, confirmText = '确定', danger, onConfirm, onClose }: { title: string; message: ReactNode; confirmText?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  // v2.1.95：`busy` 是异步 state，同一 tick 内连点两下「确定」也能发两次。同步 ref 才能真正拦住；
  // 同时把「提交中不可关闭」也挂到 ref 上（关掉确认框会让调用方把正在提交的单据当成已取消）。
  const busyRef = useRef(false);
  // v2.1.94：提交中不能关掉确认框。旧代码 busy 只禁了确定按钮，点远罩/右上角 ✕/Android 返回键
  // 依旧会 onClose（调用方通常拿它当「取消」，例如销售单作废弹窗就把状态回退），一次慢请求
  // 期间关两次框看起来什么都没发生，下一次点又重复提交。
  const close = () => { if (busyRef.current || busy) return; onClose(); };
  return (
    <Sheet title={title} onClose={close} footer={(
      <>
        <button type="button" className="btn gray" onClick={close} disabled={busy}>取消</button>
        <button type="button" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}
          onClick={async () => {
            if (busyRef.current) return;
            busyRef.current = true;
            setBusy(true);
            try { await onConfirm(); } finally { busyRef.current = false; setBusy(false); }
          }}>{confirmText}</button>
      </>
    )}>
      <div style={{ padding: '12px 2px', lineHeight: 1.7 }}>{message}</div>
    </Sheet>
  );
}

/**
 * 吸顶工具条（开单「选择商品 / 扫码添加」）：position: sticky，top = 顶栏高度（含安全区）。
 * 吸附后加阴影，提示下方明细在其下滚动。
 */
export function StickyBar({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const check = () => {
      const top = parseFloat(getComputedStyle(node).top) || 0;
      setStuck(window.scrollY > 0 && node.getBoundingClientRect().top <= top + 0.5);
    };
    check();
    window.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => { window.removeEventListener('scroll', check); window.removeEventListener('resize', check); };
  }, []);
  return <div ref={ref} className={`add-bar sticky ${stuck ? 'stuck' : ''} ${className}`} data-sticky-toolbar="">{children}</div>;
}
