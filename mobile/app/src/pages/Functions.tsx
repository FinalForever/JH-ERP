import { useApp } from '../lib/app-context.tsx';
import { Page } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';

/** 功能列表：只列出服务器 API 实际支持的模块（无套餐、组装拆分等功能）。 */
export const FUNCTION_GROUPS = [
  {
    title: '销售',
    items: [
      { label: '销售', icon: 'receipt', path: '/sales', color: '#3f8cff' },
      { label: '商品', icon: 'box', path: '/products', color: '#00b4c8' },
      { label: '客户', icon: 'users', path: '/customers', color: '#f59e0b' },
      { label: '报价', icon: 'doc', path: '/sales?tab=QUOTE', color: '#8b5cf6' },
      { label: '商品查价', icon: 'tag', path: '/quick-price', color: '#14b8a6' },
    ],
  },
  {
    title: '进货',
    items: [
      { label: '进货', icon: 'truck', path: '/purchases', color: '#6366f1' },
      { label: '供应商', icon: 'shop', path: '/suppliers', color: '#0ea5e9' },
    ],
  },
  {
    title: '库存',
    items: [
      { label: '库存查询', icon: 'stock', path: '/inventory', color: '#0ea5e9' },
      { label: '盘点', icon: 'layers', path: '/stocktake', color: '#10b981' },
      { label: '库存预警', icon: 'alert', path: '/stock-alerts', color: '#ef4444' },
    ],
  },
  {
    title: '资金',
    items: [
      { label: '收付款', icon: 'wallet', path: '/finance/orders', color: '#10b981' },
      { label: '日常收支', icon: 'money', path: '/finance/daily', color: '#f97316' },
      { label: '对账', icon: 'doc', path: '/reconciliation', color: '#ef6c57' },
      { label: '资金流水', icon: 'swap', path: '/finance/flows', color: '#3b82f6' },
      { label: '账户', icon: 'bank', path: '/finance/accounts', color: '#64748b' },
    ],
  },
] as const;

export function FunctionsPage() {
  const { navigate } = useApp();
  return (
    <Page title="功能列表" backFallback="/">
      {FUNCTION_GROUPS.map((group) => (
        <section key={group.title} className="card">
          <div className="card-title">{group.title}</div>
          <div className="grid">
            {group.items.map((item) => (
              <button key={item.label} type="button" className="grid-item" onClick={() => {
                const [path, search] = item.path.split('?');
                navigate(path, Object.fromEntries(new URLSearchParams(search || '')));
              }}>
                <span className="grid-icon" style={{ background: item.color }}><Icon name={item.icon} size={24} /></span>
                {item.label}
              </button>
            ))}
          </div>
        </section>
      ))}
    </Page>
  );
}
