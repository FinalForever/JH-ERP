'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { FileText, RefreshCw, Search, ShieldAlert, RotateCcw } from 'lucide-react';
import { PaginationBar } from '@/components/PaginationBar';
import { getAuditActionLabel } from '@/lib/audit-action-labels';
import { formatAuditLogSummary } from '@/lib/system-setting-audit';

interface AuditLogItem {
  id: string;
  userId: string | null;
  username: string;
  operatorName: string;
  action: string;
  entityType: string;
  entityId: string | null;
  ipAddress: string;
  ipLocation?: string;
  summary: string;
  createdAt: string;
}

interface OperatorOption {
  id: string;
  username: string;
  name: string;
  role: string;
}

const CATEGORY_OPTIONS = [
  { value: '', label: '全部操作模块' },
  { value: 'sales', label: '销售单 / 退货 / 报价' },
  { value: 'purchases', label: '进货入库单' },
  { value: 'products', label: '商品档案' },
  { value: 'partners', label: '客户与供应商' },
  { value: 'inventory', label: '库存盘点' },
  { value: 'finance', label: '资金与收付款' },
  { value: 'settings', label: '系统与敏感设置' },
  { value: 'security', label: '账号权限与登录' },
];

const ACTION_META: Record<string, { label: string; badge: string }> = {
  SALES_CREATE: { label: '新增销售单', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  SALES_UPDATE: { label: '修改销售单', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  SALES_VOID: { label: '作废销售单', badge: 'bg-red-50 text-red-700 border-red-200' },
  SALES_INVOICE: { label: '开票状态变更', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  SALES_PRINT: { label: '打印销售单', badge: 'bg-slate-100 text-slate-600 border-slate-200' },
  SALES_IMPORT: { label: '批量导入销售单', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  ORDER_STATUS_CHANGE: { label: '变更销售单状态', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  PURCHASE_CREATE: { label: '新增进货单', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  PURCHASE_EDIT: { label: '修改进货单', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  PURCHASE_UPDATE: { label: '修改进货单', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  PURCHASE_VOID: { label: '作废进货单', badge: 'bg-red-50 text-red-700 border-red-200' },
  PURCHASE_RETURN_CREATE: { label: '新增采购退货单', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  PURCHASE_RETURN_VOID: { label: '作废采购退货单', badge: 'bg-red-50 text-red-700 border-red-200' },
  CREATE: { label: '新增采购退货单', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  VOID: { label: '执行作废操作', badge: 'bg-red-50 text-red-700 border-red-200' },
  PRODUCT_CREATE: { label: '新增商品', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  PRODUCT_UPDATE: { label: '修改商品', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  PRODUCT_DELETE: { label: '删除商品', badge: 'bg-red-50 text-red-700 border-red-200' },
  PRODUCT_IMPORT: { label: '导入商品', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  PRODUCT_BATCH_STOCK_ALERT: { label: '批量调整库存预警', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  CUSTOMER_CREATE: { label: '新增客户', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  CUSTOMER_UPDATE: { label: '修改客户', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  CUSTOMER_DELETE: { label: '删除客户', badge: 'bg-red-50 text-red-700 border-red-200' },
  CUSTOMER_IMPORT: { label: '导入客户', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  CUSTOMER_PRICE_UPDATE: { label: '调整客户专属价', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  CUSTOMER_COLLECT: { label: '客户收款核销', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  CUSTOMER_RECALC_DEBT: { label: '校准客户欠款', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  CUSTOMER_DEBT_RECALC: { label: '校准客户欠款', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  SUPPLIER_CREATE: { label: '新增供应商', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  SUPPLIER_UPDATE: { label: '修改供应商', badge: 'bg-teal-50 text-teal-700 border-teal-200' },
  SUPPLIER_DELETE: { label: '删除供应商', badge: 'bg-red-50 text-red-700 border-red-200' },
  STOCKTAKE: { label: '库存盘点调账', badge: 'bg-purple-50 text-purple-700 border-purple-200' },
  STOCKTAKE_CREATE: { label: '库存盘点调账', badge: 'bg-purple-50 text-purple-700 border-purple-200' },
  FINANCE_ORDER_CREATE: { label: '新增收付款单', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FINANCE_ORDER_UPDATE: { label: '修改收付款单', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FINANCE_ORDER_VOID: { label: '作废收付款单', badge: 'bg-red-50 text-red-700 border-red-200' },
  PAYMENT_CREATE: { label: '新增资金收付记录', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FUND_FLOW_CREATE: { label: '记录其他收支', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FUND_TRANSFER: { label: '账户内部转账', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  ACCOUNT_TRANSFER: { label: '账户内部转账', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FUND_ACCOUNT_CREATE: { label: '新增资金账户', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  FUND_ACCOUNT_UPDATE: { label: '修改资金账户', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  SETTINGS_UPDATE: { label: '修改系统设置', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  NOTIFICATION_SETTINGS_UPDATE: { label: '修改通知设置', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  DEVICE_LIMIT_UPDATE: { label: '调整在线设备上限', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  DATA_BACKUP: { label: '导出全量备份', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  DATA_RESTORE: { label: '导入并恢复全量备份', badge: 'bg-red-50 text-red-700 border-red-200' },
  DATA_EXPORT: { label: '导出数据', badge: 'bg-slate-100 text-slate-700 border-slate-200' },
  SYSTEM_RESET: { label: '执行系统初始化', badge: 'bg-red-100 text-red-800 border-red-300 font-bold' },
  PRINT_TEMPLATE_CREATE: { label: '新建打印模板', badge: 'bg-slate-100 text-slate-700 border-slate-200' },
  PRINT_TEMPLATE_UPDATE: { label: '修改打印模板', badge: 'bg-slate-100 text-slate-700 border-slate-200' },
  PRINT_TEMPLATE_DELETE: { label: '删除打印模板', badge: 'bg-red-50 text-red-700 border-red-200' },
  PRINT_TEMPLATE_IMPORT: { label: '导入打印模板', badge: 'bg-slate-100 text-slate-700 border-slate-200' },
  LOGIN: { label: '登录系统', badge: 'bg-slate-100 text-slate-600 border-slate-200' },
  LOGIN_FAILED: { label: '登录失败', badge: 'bg-red-50 text-red-700 border-red-200' },
  LOGIN_DEVICE_LIMIT_REACHED: { label: '登录达设备数量上限', badge: 'bg-amber-50 text-amber-800 border-amber-200' },
  LOGOUT: { label: '退出登录', badge: 'bg-slate-100 text-slate-500 border-slate-200' },
  SECURITY_REAUTH: { label: '高危二次验证', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  PERMISSION_CHANGE: { label: '权限/2FA变更', badge: 'bg-red-50 text-red-700 border-red-200' },
  PASSWORD_CHANGE: { label: '修改本人登录密码', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  DEVICE_SESSION_REVOKE: { label: '下线在线设备', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  DEVICE_RECOVERY_CHALLENGE_USED: { label: '使用设备恢复验证码', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  USER_CREATE: { label: '新增员工账号', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  USER_UPDATE: { label: '修改员工账号', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  USER_DELETE: { label: '删除员工账号', badge: 'bg-red-50 text-red-700 border-red-200' },
  ROLE_CREATE: { label: '新增角色', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  ROLE_UPDATE: { label: '修改角色权限', badge: 'bg-orange-50 text-orange-800 border-orange-200' },
  ROLE_DELETE: { label: '删除角色', badge: 'bg-red-50 text-red-700 border-red-200' },
};

function formatDateTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19).replace('T', ' ');
  // 固定东八区展示，不随浏览器本地时区漂移
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(d).replaceAll('/', '-');
}

export function AuditLogsView() {
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [operators, setOperators] = useState<OperatorOption[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [scanLimit, setScanLimit] = useState(10000);
  /** v2.1.95：审计日志列表的请求序号 + AbortController（只让最新一次请求写回日志、总数与加载态） */
  const loadSeq = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  /** v2.2.01：卸载时先递增序号再 abort 并置空句柄——切模块后迟到的日志响应不会再写回已卸载的组件 */
  useEffect(() => () => {
    loadSeq.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  // 筛选条件
  const [category, setCategory] = useState('');
  const [userId, setUserId] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [q, setQ] = useState('');
  const [submittedFilters, setSubmittedFilters] = useState({
    category: '',
    userId: '',
    startDate: '',
    endDate: '',
    q: '',
  });

  const load = useCallback(async () => {
    // v2.1.95：切页/改筛选时，先发的慢响应后回来会把新条件下的日志与总数覆盖成旧条件的
    const seq = ++loadSeq.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (submittedFilters.category) qs.set('category', submittedFilters.category);
      if (submittedFilters.userId) qs.set('userId', submittedFilters.userId);
      if (submittedFilters.startDate) qs.set('startDate', submittedFilters.startDate);
      if (submittedFilters.endDate) qs.set('endDate', submittedFilters.endDate);
      if (submittedFilters.q.trim()) qs.set('q', submittedFilters.q.trim());

      const res = await fetch(`/api/audit-logs?${qs.toString()}`, { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (seq !== loadSeq.current) return;
      if (!res.ok) {
        setError(d.error || '无权查看操作日志');
        setItems([]);
        setTruncated(false);
        return;
      }
      setItems(d.items || []);
      setTotal(d.total || 0);
      setTotalPages(d.totalPages || 1);
      setTruncated(Boolean(d.truncated));
      if (typeof d.scanLimit === 'number' && d.scanLimit > 0) setScanLimit(d.scanLimit);
      if (Array.isArray(d.operators)) setOperators(d.operators);
    } catch {
      // v2.1.91：网络中断/非 JSON 响应时旧代码会把异常抛到 finally 外，热屏上只有空表没有任何提示。
      if (seq !== loadSeq.current) return;
      setError('加载操作日志失败，请稍后重试');
      setItems([]);
      setTruncated(false);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [page, pageSize, submittedFilters]);

  useEffect(() => {
    load();
  }, [load]);

  function resetFilters() {
    setCategory('');
    setUserId('');
    setStartDate('');
    setEndDate('');
    setQ('');
    // v2.1.91：只清草稿输入不清已提交筛选，列表仍按旧条件显示，看起来像「清空无效」。
    setSubmittedFilters({ category: '', userId: '', startDate: '', endDate: '', q: '' });
    setPage(1);
  }

  function submitFilters() {
    setSubmittedFilters({ category, userId, startDate, endDate, q });
    setPage(1);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-bold text-slate-800 flex items-center gap-1.5">
            <FileText className="w-4 h-4 text-brand-500" /> 系统操作日志
          </h2>
          <p className="text-[11px] text-slate-500 mt-0.5">
            完整记录所有人员的增删改查单据、商品/往来档案维护、库存盘点、资金收支及敏感系统设置，仅管理员及经授权人员可见（不可删除篡改）。
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="px-3 py-1.5 border border-slate-300 hover:border-brand-500 rounded-sm text-slate-600 flex items-center gap-1"
        >
          <RefreshCw className="w-3.5 h-3.5" /> 刷新
        </button>
      </div>

      {/* 多维筛选工具栏 */}
      <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center gap-2.5 text-xs">
        <select
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
        >
          {CATEGORY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>

        <select
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
        >
          <option value="">全部操作人员</option>
          {operators.map((op) => (
            <option key={op.id} value={op.id}>
              {op.name} ({op.username})
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5">
          <input
            type="date"
            value={startDate}
            onChange={(e) => { const v = e.target.value; setStartDate(v); if (v && endDate && v > endDate) setEndDate(v); setPage(1); }}
            onKeyDown={onEnterKeyDown(submitFilters)}
            className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
          />
          <span className="text-slate-400">至</span>
          <input
            type="date"
            value={endDate}
            onChange={(e) => { const v = e.target.value; setEndDate(v); if (v && startDate && v < startDate) setStartDate(v); setPage(1); }}
            onKeyDown={onEnterKeyDown(submitFilters)}
            className="h-8 px-2 border border-slate-300 rounded-sm bg-white"
          />
        </div>

        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onEnterKeyDown(submitFilters)}
            placeholder="搜单号 / 商品 / 客户 / 操作摘要 / IP..."
            className="w-full h-8 pl-8 pr-7 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
          />
          <SearchClearButton
            visible={Boolean(q)}
            onClear={() => {
              setQ('');
              setSubmittedFilters({ category, userId, startDate, endDate, q: '' });
              setPage(1);
            }}
          />
        </div>

        <button
          type="button"
          onClick={resetFilters}
          className="h-8 px-3 border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 rounded-sm flex items-center gap-1"
        >
          <RotateCcw className="w-3 h-3" /> 重置
        </button>
        <button
          type="button"
          onClick={submitFilters}
          className="h-8 px-3 bg-brand-600 hover:bg-brand-700 text-white rounded-sm flex items-center gap-1"
        >
          <Search className="w-3 h-3" /> 查询
        </button>
      </div>

      {!error && truncated && (
        <div className="px-3.5 py-2.5 bg-amber-50 border border-amber-200 text-amber-800 rounded-md flex items-center gap-2 text-xs">
          <ShieldAlert className="w-4 h-4 shrink-0 text-amber-600" />
          <span>关键词检索仅扫描最近 {scanLimit.toLocaleString()} 条日志，可能未包含更早记录；请配合日期范围或操作人缩小筛选范围。</span>
        </div>
      )}

      {error ? (
        <div className="p-4 bg-amber-50 border border-amber-200 text-amber-800 rounded-sm flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" /> {error}
        </div>
      ) : (
        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-3 whitespace-nowrap w-40">操作时间</th>
                  <th className="py-2.5 px-3 whitespace-nowrap w-32">操作人员</th>
                  <th className="py-2.5 px-3 whitespace-nowrap w-32">操作类型</th>
                  <th className="py-2.5 px-3">详细内容</th>
                  <th className="py-2.5 px-3 whitespace-nowrap w-40">来源 IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-400">
                      正在加载操作日志...
                    </td>
                  </tr>
                ) : items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-400">
                      暂无符合条件的操作日志记录
                    </td>
                  </tr>
                ) : (
                  items.map((l) => {
                    const meta = ACTION_META[l.action] || {
                      label: '其他系统操作',
                      badge: 'bg-slate-100 text-slate-600 border-slate-200',
                    };
                    const label = getAuditActionLabel(l.action);
                    return (
                      <tr key={l.id} className="hover:bg-slate-50/70">
                        <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap">
                          {formatDateTime(l.createdAt)}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className="font-medium text-slate-800">{l.operatorName}</span>
                          {l.operatorName !== l.username && (
                            <span className="text-[10px] text-slate-400 font-mono ml-1">({l.username})</span>
                          )}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className={`inline-block px-2 py-0.5 rounded-sm border text-[11px] ${meta.badge}`}>
                            {label}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-700 leading-5 break-all">
                          {formatAuditLogSummary(l.action, l.summary)}
                        </td>
                        <td className="py-2 px-3 text-[11px]">
                          <div className="font-mono text-slate-600 break-all">{l.ipAddress}</div>
                          <div className="mt-0.5 max-w-48 whitespace-normal break-words text-[10px] text-slate-400" title={l.ipLocation || '未定位'}>
                            {l.ipLocation || '未定位'}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <PaginationBar
            page={page}
            totalPages={totalPages}
            total={total}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={(next) => {
              setPageSize(next);
              setPage(1);
            }}
          />
        </div>
      )}
    </div>
  );
}
