import { useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { Page, ErrorBox, LoadMore, SearchBar, usePagedList } from '../components/ui.tsx';
import { OptionSheet } from '../components/pickers.tsx';
import { dayHeading, groupByDay, quickRange, shanghaiTime } from '../lib/format.ts';
import {
  AUDIT_CATEGORY_OPTIONS, auditActionLabel, auditActionTone, auditQuery, isAuditForbidden,
  type AuditFilters, type AuditLogRow, type AuditOperator,
} from '../lib/audit-logs.ts';

type RangeKey = 'today' | 'last7' | 'thisMonth' | 'lastMonth' | 'custom';
const RANGES: Array<[RangeKey, string]> = [['today', '今日'], ['last7', '近7天'], ['thisMonth', '本月'], ['lastMonth', '上月'], ['custom', '自定义']];

/**
 * 设置 → 操作日志：调用 GET /api/audit-logs（与电脑版「操作日志」同一接口），
 * 支持日期范围、操作人、操作模块与关键词筛选，滚动到底自动加载下一页。
 * 服务器仅允许管理员或被授权 settings.auditLogs.view 的人员查看；其他情况返回 403 → 显示「权限不足」。
 */
export function AuditLogsPage() {
  const { api, can } = useApp();
  const canViewAuditLogs = can('settings.auditLogs.view');
  const [range, setRange] = useState<RangeKey>('last7');
  const [custom, setCustom] = useState(() => quickRange('last7'));
  const [userId, setUserId] = useState('');
  const [category, setCategory] = useState('');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  const [operators, setOperators] = useState<AuditOperator[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [scanLimit, setScanLimit] = useState(10000);
  const [sheet, setSheet] = useState<'' | 'user' | 'category'>('');
  const dates = range === 'custom' ? custom : quickRange(range);
  const filters: AuditFilters = { startDate: dates.startDate, endDate: dates.endDate, userId, category, q };

  const list = usePagedList<AuditLogRow>(async (page) => {
    if (!canViewAuditLogs) {
      setTruncated(false);
      return { items: [], total: 0, totalPages: 1 };
    }
    const data = await api.get<{ items: AuditLogRow[]; total: number; totalPages: number; operators?: AuditOperator[]; truncated?: boolean; scanLimit?: number }>('/api/audit-logs', auditQuery(filters, page));
    if (page === 1) {
      if (data.operators) setOperators(data.operators);
      setTruncated(Boolean(data.truncated));
      if (typeof data.scanLimit === 'number' && data.scanLimit > 0) setScanLimit(data.scanLimit);
    }
    return { items: data.items || [], total: data.total, totalPages: data.totalPages };
  }, [dates.startDate, dates.endDate, userId, category, q, canViewAuditLogs]);

  const forbidden = !canViewAuditLogs || isAuditForbidden(list.error);
  const operatorLabel = userId ? (operators.find((o) => o.id === userId)?.name || '操作人') : '全部操作人';
  const categoryLabel = AUDIT_CATEGORY_OPTIONS.find((o) => o.value === category)?.label || '全部模块';

  return (
    <Page title="操作日志" backFallback="/settings" header={forbidden ? undefined : (
      <>
        {/* v2.2.07：直接用 SearchBar 去掉首尾空白后的值（清空按钮也会走 onSubmit('')），
            不再在闭包里自己读 draft——那个 draft 是上一次渲染的快照。 */}
        <SearchBar value={draft} onChange={setDraft} onSubmit={setQ} placeholder="搜索内容 / 账号 / IP" />
        <div className="chips" style={{ marginTop: 8 }}>
          {RANGES.map(([key, label]) => (
            <button key={key} type="button" className={`chip ${range === key ? 'active' : ''}`} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        {range === 'custom' ? (
          <div className="date-pair">
            <input type="date" value={custom.startDate} max={custom.endDate} onChange={(e) => setCustom((c) => ({ ...c, startDate: e.target.value }))} aria-label="开始日期" />
            <span className="muted">至</span>
            <input type="date" value={custom.endDate} min={custom.startDate} onChange={(e) => setCustom((c) => ({ ...c, endDate: e.target.value }))} aria-label="结束日期" />
          </div>
        ) : null}
        <div className="chips" style={{ marginTop: 8 }}>
          <button type="button" className={`chip ${userId ? 'active' : ''}`} onClick={() => setSheet('user')}>{operatorLabel} ▾</button>
          <button type="button" className={`chip ${category ? 'active' : ''}`} onClick={() => setSheet('category')}>{categoryLabel} ▾</button>
        </div>
        <div className="sub" style={{ marginTop: 6 }}>{dates.startDate} 至 {dates.endDate}{list.total ? ` · 共 ${list.total} 条` : ''}</div>
      </>
    )}>
      {forbidden ? (
        <div className="error-box">权限不足：操作日志仅管理员或经管理员授权的人员可查看。</div>
      ) : (
        <>
          <ErrorBox error={list.error} onRetry={list.reload} />
          {!list.error && truncated ? (
            <div style={{ background: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', borderRadius: 10, padding: '8px 12px', fontSize: 12, lineHeight: 1.5, marginBottom: 8 }}>
              关键词检索仅扫描最近 {scanLimit.toLocaleString()} 条日志，可能未包含更早记录；请配合日期范围或操作人缩小筛选范围。
            </div>
          ) : null}
          {groupByDay(list.items, (row) => row.createdAt).map((group) => (
            <div key={group.day}>
              <div className="day-head">{dayHeading(group.day)}</div>
              {group.rows.map((row) => <AuditCard key={row.id} row={row} />)}
            </div>
          ))}
          <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} count={list.items.length} />
        </>
      )}
      {sheet === 'user' ? (
        <OptionSheet title="操作人" value={userId} onClose={() => setSheet('')} onPick={(value) => { setUserId(value); setSheet(''); }}
          options={[{ value: '', label: '全部操作人' }, ...operators.map((o) => ({ value: o.id, label: o.name || o.username, sub: o.username }))]} />
      ) : null}
      {sheet === 'category' ? (
        <OptionSheet title="操作模块" value={category} onClose={() => setSheet('')} onPick={(value) => { setCategory(value); setSheet(''); }} options={AUDIT_CATEGORY_OPTIONS} />
      ) : null}
    </Page>
  );
}

function AuditCard({ row }: { row: AuditLogRow }) {
  const tone = auditActionTone(row.action);
  return (
    <div className="list-card">
      <div className="row between">
        <span className={`tag ${tone}`}>{auditActionLabel(row.action)}</span>
        <span className="sub">{shanghaiTime(row.createdAt)}</span>
      </div>
      <div style={{ marginTop: 6, wordBreak: 'break-all' }}>{row.summary || '—'}</div>
      <div className="meta" style={{ marginTop: 4 }}>
        {row.operatorName || row.username}{row.ipAddress ? ` · ${row.ipAddress}` : ''}{row.ipLocation && row.ipLocation !== '未定位' ? ` · ${row.ipLocation}` : ''}
      </div>
    </div>
  );
}
