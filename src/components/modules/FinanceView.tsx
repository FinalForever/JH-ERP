'use client';

import { appAlert } from '@/lib/app-dialog';
import { formatBusinessDate } from '@/lib/business-date';
import { fetchJson } from '@/lib/client-fetch';
import { onEnterKeyDown } from '@/lib/keyboard-shortcuts';
import { SearchClearButton } from '@/components/SearchClearButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Plus,
  Wallet,
  ArrowLeftRight,
  ArrowDownCircle,
  ArrowUpCircle,
  Search,
  X,
} from 'lucide-react';
import { CurrentUser, SystemSettings, fmtMoney } from '@/lib/types';
import { hasUserPermission } from '@/lib/ui-permissions';
import { PaginationBar } from '@/components/PaginationBar';
import { FinanceOrderManager } from '@/components/modules/FinanceOrderManager';
import { ReconciliationView } from '@/components/modules/ReconciliationView';

export type FinanceSection =
  | 'accounts'
  | 'transfers'
  | 'receipts'
  | 'payments'
  | 'other-in'
  | 'other-out'
  | 'customer-recon'
  | 'supplier-recon'
  | 'flows';

interface AccountItem {
  id: string;
  name: string;
  type: string;
  /** 无 sensitive.accountBalance 时接口剥离 balance（undefined），不能渲染成假 ¥0.00 */
  balance?: number;
  isDefault?: boolean;
}

interface FlowItem {
  id: string;
  flowNo: string;
  flowType: string;
  status: string;
  direction: 'IN' | 'OUT';
  amount: number;
  discountAmount?: number;
  bizDate: string;
  category?: string | null;
  operatorName: string;
  remark: string | null;
  account: { id: string; name: string; type: string };
  customer?: { id: string; name: string } | null;
  supplier?: { id: string; name: string } | null;
}

interface TransferItem {
  id: string;
  transferNo: string;
  bizDate: string;
  fromAccount: { id: string; name: string };
  toAccount: { id: string; name: string } | null;
  amount: number;
  operatorName: string;
  remark: string | null;
}

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  CASH: '现金账户',
  WECHAT: '微信收款',
  ALIPAY: '支付宝',
  BANK: '银行卡/对公',
};

const FLOW_TYPE_LABELS: Record<string, string> = {
  SALE_RECEIPT: '销售现结',
  CUSTOMER_RECEIPT: '客户收款单',
  SUPPLIER_PAYMENT: '供应商付款单',
  PURCHASE_PAYMENT: '进货现付',
  SALE_REFUND: '销售退货退款',
  OTHER_IN: '其他收入',
  OTHER_OUT: '其他支出',
  TRANSFER: '账户转账',
};

interface Props {
  currentUser: CurrentUser;
  settings: SystemSettings | null;
  initialSection?: FinanceSection;
  initialOrderAction?: 'list' | 'create';
  navNonce?: number;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
}

function getTodayStr() {
  // v2.1.93：默认业务日期按 Asia/Shanghai 业务日（与单据日期口径一致）
  return formatBusinessDate(new Date());
}

const FINANCE_SECTION_ORDER: FinanceSection[] = [
  'receipts',
  'payments',
  'accounts',
  'transfers',
  'other-in',
  'other-out',
  'customer-recon',
  'supplier-recon',
  'flows',
];

function checkFinanceSectionAccess(
  sec: FinanceSection,
  perms: {
    canViewFinance: boolean;
    canManageAccount: boolean;
    canCollectFinance: boolean;
    canPayFinance: boolean;
    canRecordFinance: boolean;
    canViewCustomerRecon: boolean;
    canViewSupplierRecon: boolean;
  }
): boolean {
  switch (sec) {
    case 'accounts':
      return perms.canViewFinance || perms.canManageAccount;
    case 'transfers':
    case 'other-in':
    case 'other-out':
      return perms.canViewFinance || perms.canRecordFinance;
    case 'receipts':
      return perms.canViewFinance || perms.canCollectFinance;
    case 'payments':
      return perms.canViewFinance || perms.canPayFinance;
    case 'customer-recon':
      return perms.canViewCustomerRecon;
    case 'supplier-recon':
      return perms.canViewSupplierRecon;
    case 'flows':
      return perms.canViewFinance;
  }
}

export function FinanceView({
  currentUser,
  settings,
  initialSection = 'receipts',
  initialOrderAction = 'list',
  navNonce = 0,
  onUnsavedChangesChange,
}: Props) {
  // v2.1.91：资金操作按钮按权限显示（旧代码全员可见，点进去才 403）
  const canCollectFinance = hasUserPermission(currentUser, 'finance.collect');
  const canPayFinance = hasUserPermission(currentUser, 'finance.pay');
  const canRecordFinance = hasUserPermission(currentUser, 'finance.record');
  // v2.2.12：资金流水 / 转账 / 收付款单 / 对账接口都按 `finance.view` 拦，
  // 旧代码只看具体动作位与敏感权限：没有 finance.view 的账号进来就白发三路查询（403），
  // 对账与流水入口还在、点进去却是空表 + 报错。
  const canViewFinance = hasUserPermission(currentUser, 'finance.view');
  const canManageAccount = hasUserPermission(currentUser, 'finance.account.manage');
  // v2.1.91：账户余额 / 客户欠款 / 供应商欠款按 sensitive.* 判定（无权限时接口已剥离字段，前端也不能展示假 0）
  const canViewAccountBalance = hasUserPermission(currentUser, 'sensitive.accountBalance');
  const canViewCustomerDebt = hasUserPermission(currentUser, 'sensitive.customerDebt');
  const canViewSupplierDebt = hasUserPermission(currentUser, 'sensitive.supplierDebt');
  // 对账入口需要「能看资金」+ 对应的敏感欠款权限，两者缺一就只看到空表
  const canViewCustomerRecon = canViewFinance && canViewCustomerDebt;
  const canViewSupplierRecon = canViewFinance && canViewSupplierDebt;
  const canLoadAccounts = canViewFinance || canManageAccount || canCollectFinance || canPayFinance || canRecordFinance;
  const sectionPerms = {
    canViewFinance,
    canManageAccount,
    canCollectFinance,
    canPayFinance,
    canRecordFinance,
    canViewCustomerRecon,
    canViewSupplierRecon,
  };
  const firstVisibleSection: FinanceSection =
    FINANCE_SECTION_ORDER.find((sec) => checkFinanceSectionAccess(sec, sectionPerms)) ?? 'receipts';
  const resolvedInitialSection: FinanceSection = checkFinanceSectionAccess(initialSection, sectionPerms)
    ? initialSection
    : firstVisibleSection;

  const [section, setSection] = useState<FinanceSection>(resolvedInitialSection);
  const [orderInitialView, setOrderInitialView] = useState<'list' | 'create'>(initialOrderAction);
  const [orderViewKey, setOrderViewKey] = useState(0);
  const [hasUnsavedOrderForm, setHasUnsavedOrderForm] = useState(false);

  // 响应外部菜单跳转（如左侧悬浮菜单直达某一项或点 + 新建）
  useEffect(() => {
    setSection(resolvedInitialSection);
    setOrderInitialView(initialOrderAction);
    setOrderViewKey((n) => n + 1);
  }, [resolvedInitialSection, initialOrderAction, navNonce]);

  // 全局账户列表
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [totalBalance, setTotalBalance] = useState<number | undefined>(undefined);
  /** v2.2.01：三路财务查询（账户 / 转账 / 流水）各自的请求序号 + 中止句柄，切栏与卸载时统一作废 */
  const accountSeq = useRef(0);
  const accountAbortRef = useRef<AbortController | null>(null);

  const loadAccounts = useCallback(async () => {
    if (!canLoadAccounts) return;
    // v2.2.01：账户列表补请求序号 + AbortController（旧代码两者都没有：切栏/刷新重入时旧响应会盖新结果）
    const seq = ++accountSeq.current;
    accountAbortRef.current?.abort();
    const controller = new AbortController();
    accountAbortRef.current = controller;
    const res = await fetchJson<{ items?: AccountItem[]; totalBalance?: number }>('/api/finance/accounts', { signal: controller.signal }, '加载资金账户失败');
    if (controller.signal.aborted || seq !== accountSeq.current) return;
    if (!res.ok) {
      appAlert(res.error);
      return;
    }
    setAccounts(res.data.items || []);
    setTotalBalance(typeof res.data.totalBalance === 'number' ? res.data.totalBalance : undefined);
  }, [canLoadAccounts]);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  // 当前子标签无权访问时自动回落到首个可见子标签（如只有 finance.pay 或 finance.account.manage 时）
  const isCurrentSectionAllowed = checkFinanceSectionAccess(section, sectionPerms);
  useEffect(() => {
    if (!isCurrentSectionAllowed) {
      setSection(firstVisibleSection);
    }
  }, [isCurrentSectionAllowed, firstVisibleSection]);

  // 新增账户弹窗
  const [accModalOpen, setAccModalOpen] = useState(false);
  const [newAccName, setNewAccName] = useState('');
  const [newAccType, setNewAccType] = useState<'CASH' | 'WECHAT' | 'ALIPAY' | 'BANK'>('BANK');
  const [newAccBalance, setNewAccBalance] = useState('0');
  const [newAccDefault, setNewAccDefault] = useState(false);
  const [creatingAccount, setCreatingAccount] = useState(false);
  /** v2.1.95：资金账户/转账/其他收支三处资金写入的同步防重入闩（`creating*` 是异步 state，
   *  同一 tick 内连发两次会建两个账户、转两笔账、多记一笔收支）。 */
  const createAccountBusyRef = useRef(false);

  useEffect(() => {
    if (section !== 'receipts' && section !== 'payments') setHasUnsavedOrderForm(false);
  }, [section]);

  async function handleCreateAccount(e: React.FormEvent) {
    e.preventDefault();
    const cleanedBalance = String(newAccBalance ?? '').replace(/[,，\s]/g, '');
    const parsedBalance = cleanedBalance === '' ? 0 : Number(cleanedBalance);
    if (!Number.isFinite(parsedBalance)) {
      appAlert('请输入有效的期初余额');
      return;
    }
    if (createAccountBusyRef.current) return;
    createAccountBusyRef.current = true;
    setCreatingAccount(true);
    try {
      const res = await fetch('/api/finance/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newAccName,
          type: newAccType,
          balance: parsedBalance,
          isDefault: newAccDefault,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '新增账户失败');
        return;
      }
      setAccModalOpen(false);
      setNewAccName('');
      setNewAccType('BANK');
      setNewAccBalance('0');
      setNewAccDefault(false);
      loadAccounts();
    } catch {
      appAlert('新增账户失败，请检查服务器连接');
    } finally {
      createAccountBusyRef.current = false;
      setCreatingAccount(false);
    }
  }

  // 转账状态
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [transferTotal, setTransferTotal] = useState(0);
  const [transferPage, setTransferPage] = useState(1);
  const [transferPageSize, setTransferPageSize] = useState(20);
  const [transferTotalPages, setTransferTotalPages] = useState(1);
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [fromAccId, setFromAccId] = useState('');
  const [toAccId, setToAccId] = useState('');
  const [transferAmt, setTransferAmt] = useState('');
  const [transferDate, setTransferDate] = useState(getTodayStr());
  const [transferRemark, setTransferRemark] = useState('');
  const [creatingTransfer, setCreatingTransfer] = useState(false);
  const createTransferBusyRef = useRef(false);
  /** v2.1.95：转账列表的请求序号（丢过期响应） */
  const transferSeq = useRef(0);
  /** v2.2.01：转账列表的中止句柄 */
  const transferAbortRef = useRef<AbortController | null>(null);

  const loadTransfers = useCallback(async () => {
    // v2.2.12：无 finance.view 时转账列表接口必 403，不发起查询
    if (!canViewFinance) return;
    const seq = ++transferSeq.current;
    transferAbortRef.current?.abort();
    const controller = new AbortController();
    transferAbortRef.current = controller;
    const res = await fetchJson<{ items?: TransferItem[]; total?: number; totalPages?: number }>(`/api/finance/transfers?page=${transferPage}&pageSize=${transferPageSize}`, { signal: controller.signal }, '加载转账记录失败');
    // v2.1.95：切页时先发的慢响应后回来会把新页的记录与合计盖成旧页
    // v2.2.01：主动 abort（切栏/卸载）的那次不算失败，也不提示错误
    if (controller.signal.aborted || seq !== transferSeq.current) return;
    if (!res.ok) {
      appAlert(res.error);
      return;
    }
    setTransfers(res.data.items || []);
    setTransferTotal(res.data.total || 0);
    setTransferTotalPages(res.data.totalPages || 1);
  }, [transferPage, transferPageSize, canViewFinance]);

  useEffect(() => {
    if (section === 'transfers') loadTransfers();
  }, [section, loadTransfers]);

  async function handleCreateTransfer(e: React.FormEvent) {
    e.preventDefault();
    if (createTransferBusyRef.current) return;
    createTransferBusyRef.current = true;
    setCreatingTransfer(true);
    try {
      const res = await fetch('/api/finance/transfers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromAccountId: fromAccId,
          toAccountId: toAccId,
          amount: Number(transferAmt),
          bizDate: transferDate,
          remark: transferRemark,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '转账失败');
        return;
      }
      setTransferModalOpen(false);
      setTransferAmt('');
      setTransferRemark('');
      loadAccounts();
      loadTransfers();
    } catch {
      appAlert('转账失败，请检查服务器连接');
    } finally {
      createTransferBusyRef.current = false;
      setCreatingTransfer(false);
    }
  }

  // 资金流水 / 其他收入 / 其他支出状态
  const [flows, setFlows] = useState<FlowItem[]>([]);
  const [flowTotal, setFlowTotal] = useState(0);
  const [flowPage, setFlowPage] = useState(1);
  /** v2.1.94：资金流水的请求序号，只有最新一次请求能写列表与合计（丢过期响应） */
  const flowSeq = useRef(0);
  /** v2.2.01：资金流水的中止句柄 */
  const flowAbortRef = useRef<AbortController | null>(null);
  const [flowPageSize, setFlowPageSize] = useState(20);
  const [flowTotalPages, setFlowTotalPages] = useState(1);
  const [flowSummary, setFlowSummary] = useState({ totalIn: 0, totalOut: 0, netAmount: 0 });
  const [flowAccFilter, setFlowAccFilter] = useState('');
  const [flowDirFilter, setFlowDirFilter] = useState('');
  const [flowDateFrom, setFlowDateFrom] = useState('');
  const [flowDateTo, setFlowDateTo] = useState('');
  const [flowQ, setFlowQ] = useState('');
  const [submittedFlowFilters, setSubmittedFlowFilters] = useState({
    accountId: '',
    direction: '',
    dateFrom: '',
    dateTo: '',
    q: '',
  });

  // 新增其他收入/支出弹窗
  const [otherModal, setOtherModal] = useState<'OTHER_IN' | 'OTHER_OUT' | null>(null);
  const [otherAccId, setOtherAccId] = useState('');
  const [otherCategory, setOtherCategory] = useState('');
  const [otherAmount, setOtherAmount] = useState('');
  const [otherDate, setOtherDate] = useState(getTodayStr());
  const [otherRemark, setOtherRemark] = useState('');
  const [creatingOtherFlow, setCreatingOtherFlow] = useState(false);
  const createOtherFlowBusyRef = useRef(false);

  const hasUnsavedFinancialForm = hasUnsavedOrderForm ||
    (transferModalOpen && (
      Boolean(transferAmt.trim()) || Boolean(transferRemark.trim()) || transferDate !== getTodayStr() ||
      Boolean(fromAccId && fromAccId !== (accounts[0]?.id || '')) ||
      Boolean(toAccId && toAccId !== (accounts[1]?.id || accounts[0]?.id || ''))
    )) ||
    Boolean(otherModal && (
      Boolean(otherAmount.trim()) || Boolean(otherRemark.trim()) || otherDate !== getTodayStr() ||
      Boolean(otherAccId && otherAccId !== (accounts[0]?.id || '')) ||
      otherCategory !== (otherModal === 'OTHER_IN' ? '其他收入' : '房租水电')
    )) ||
    Boolean(accModalOpen && (
      Boolean(newAccName.trim()) || Number(String(newAccBalance ?? '').replace(/[,，\s]/g, '')) !== 0 || newAccDefault || newAccType !== 'BANK'
    ));

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedFinancialForm);
  }, [hasUnsavedFinancialForm, onUnsavedChangesChange]);

  const loadFlows = useCallback(async () => {
    // v2.2.12：无 finance.view 时流水接口必 403，不发起查询
    if (!canViewFinance) return;
    // v2.1.94：切页/改筛选时旧慢响应可能后回来，把新页的流水与合计覆盖成旧页。序号比对丢过期响应。
    const id = ++flowSeq.current;
    flowAbortRef.current?.abort();
    const controller = new AbortController();
    flowAbortRef.current = controller;
    const sp = new URLSearchParams({
      page: String(flowPage),
      pageSize: String(flowPageSize),
    });
    if (section === 'other-in') sp.set('flowType', 'OTHER_IN');
    if (section === 'other-out') sp.set('flowType', 'OTHER_OUT');
    if (submittedFlowFilters.accountId) sp.set('accountId', submittedFlowFilters.accountId);
    // v2.2.04：方向筛选只属于「资金流水」栏。其他收入 / 其他支出已有独立的 flowType，
    // 旧代码把上一栏残留的方向一并带上，两栏的「合计收入 / 合计支出」会凭空少掉一半流水。
    if (section === 'flows' && submittedFlowFilters.direction) sp.set('direction', submittedFlowFilters.direction);
    if (submittedFlowFilters.dateFrom) sp.set('dateFrom', submittedFlowFilters.dateFrom);
    if (submittedFlowFilters.dateTo) sp.set('dateTo', submittedFlowFilters.dateTo);
    if (submittedFlowFilters.q.trim()) sp.set('q', submittedFlowFilters.q.trim());

    // v2.2.04：发起请求前先清空上一栏的流水与合计。旧代码只在新响应回来时才覆盖，
    // 切到「其他支出」后、新结果回来之前（或请求失败时）会把「资金流水」的列表与合计原样挂在错的一栏下。
    setFlows([]);
    setFlowTotal(0);
    setFlowTotalPages(1);
    setFlowSummary({ totalIn: 0, totalOut: 0, netAmount: 0 });

    const res = await fetchJson<{ items?: FlowItem[]; total?: number; totalPages?: number; summary?: { totalIn: number; totalOut: number; netAmount: number } }>(`/api/finance?${sp}`, { signal: controller.signal }, '加载资金流水失败');
    if (controller.signal.aborted || id !== flowSeq.current) return;
    if (!res.ok) {
      appAlert(res.error);
      return;
    }
    const d = res.data;
    setFlows(d.items || []);
    setFlowTotal(d.total || 0);
    setFlowTotalPages(d.totalPages || 1);
    setFlowSummary(d.summary || { totalIn: 0, totalOut: 0, netAmount: 0 });
  }, [section, flowPage, flowPageSize, submittedFlowFilters, canViewFinance]);

  useEffect(() => {
    if (section === 'flows' || section === 'other-in' || section === 'other-out') {
      loadFlows();
    }
  }, [section, loadFlows]);

  /**
   * v2.2.01：卸载时作废三路在途查询（账户 / 转账 / 流水）。旧代码三路都只有序号没有 abort，
   * 卸载后迟到的响应与错误提示还会写回已卸载的组件。先递增序号再 abort 并置空句柄。
   */
  const invalidateLoads = useCallback(() => {
    accountSeq.current += 1;
    accountAbortRef.current?.abort();
    accountAbortRef.current = null;
    transferSeq.current += 1;
    transferAbortRef.current?.abort();
    transferAbortRef.current = null;
    flowSeq.current += 1;
    flowAbortRef.current?.abort();
    flowAbortRef.current = null;
  }, []);
  /**
   * v2.2.01：切栏时作废转账/流水两路在途查询（旧代码切到别的栏后上一栏的请求还会跑完，流水大区间最明显）。
   * 账户列表故意不在此列：它是全局数据、切栏后仍然有效，而它只在挂载时加载一次——若切栏时正巧在途而被 abort，
   * 结果被序号丢掉后不会再重拉，新增收款/付款的账户下拉框会永久空着。所以账户只在卸载时作废。
   */
  const invalidateSectionLoads = useCallback(() => {
    transferSeq.current += 1;
    transferAbortRef.current?.abort();
    transferAbortRef.current = null;
    flowSeq.current += 1;
    flowAbortRef.current?.abort();
    flowAbortRef.current = null;
  }, []);
  // 卸载：三路全作废。切栏：只作废两路列表（section 变化时 React 先跑所有 cleanup 再跑新 setup，
  // 新一栏的查询不会被这次作废误伤）。
  useEffect(() => () => { invalidateLoads(); }, [invalidateLoads]);
  useEffect(() => () => { invalidateSectionLoads(); }, [invalidateSectionLoads, section]);

  async function handleCreateOtherFlow(e: React.FormEvent) {
    e.preventDefault();
    if (!otherModal || createOtherFlowBusyRef.current) return;
    createOtherFlowBusyRef.current = true;
    setCreatingOtherFlow(true);
    try {
      const res = await fetch('/api/finance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          flowType: otherModal,
          accountId: otherAccId || accounts[0]?.id,
          category: otherCategory || (otherModal === 'OTHER_IN' ? '其他收入' : '日常费用'),
          amount: Number(otherAmount),
          bizDate: otherDate,
          remark: otherRemark,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '保存失败');
        return;
      }
      setOtherModal(null);
      setOtherAmount('');
      setOtherCategory('');
      setOtherRemark('');
      loadAccounts();
      loadFlows();
    } catch {
      appAlert('保存失败，请检查服务器连接');
    } finally {
      createOtherFlowBusyRef.current = false;
      setCreatingOtherFlow(false);
    }
  }

  const navGroupsAll: Array<{
    group: string;
    tabs: Array<{ key: FinanceSection; label: string }>;
  }> = [
    {
      group: '账户',
      tabs: [
        { key: 'accounts', label: '账户概览' },
        { key: 'transfers', label: '转账' },
      ],
    },
    {
      group: '收支',
      tabs: [
        { key: 'receipts', label: '收款单' },
        { key: 'payments', label: '付款单' },
        { key: 'other-in', label: '其他收入' },
        { key: 'other-out', label: '其他支出' },
      ],
    },
    {
      group: '对账',
      tabs: [
        ...(canViewCustomerRecon ? [{ key: 'customer-recon' as FinanceSection, label: '客户对账' }] : []),
        ...(canViewSupplierRecon ? [{ key: 'supplier-recon' as FinanceSection, label: '供应商对账' }] : []),
        ...(canViewFinance ? [{ key: 'flows' as FinanceSection, label: '资金流水' }] : []),
      ],
    },
  ];
  const navGroups = navGroupsAll
    .map((grp) => ({ ...grp, tabs: grp.tabs.filter((t) => checkFinanceSectionAccess(t.key, sectionPerms)) }))
    .filter((grp) => grp.tabs.length > 0);

  return (
    <div className="flex flex-col h-full bg-white">
      {/* 顶部分组子导航栏（完整映射图 43：账户 / 收支 / 对账） */}
      <div className="px-3 sm:px-4 py-2 border-b border-slate-200 bg-[#f7f9fb] flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-y-1.5 sm:gap-x-5 text-xs shrink-0 overflow-x-hidden">
        {navGroups.map((grp) => (
          <div key={grp.group} className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-slate-400 font-medium mr-1">{grp.group}</span>
            {grp.tabs.map((t) => {
              const active = section === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => {
                    // v2.2.04：切栏时同步清空流水与合计（含进入非流水栏），不留上一栏的数据与合计
                    setFlows([]);
                    setFlowTotal(0);
                    setFlowTotalPages(1);
                    setFlowSummary({ totalIn: 0, totalOut: 0, netAmount: 0 });
                    setSection(t.key);
                    setOrderInitialView('list');
                    setFlowPage(1);
                    setTransferPage(1);
                  }}
                  className={`min-h-10 sm:min-h-0 px-2.5 py-2 sm:py-1 rounded-sm transition ${
                    active
                      ? 'bg-brand-500 text-white font-medium shadow-xs'
                      : 'text-slate-600 hover:bg-white hover:text-brand-600'
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* 主体内容区 */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {/* 1. 收款单 */}
        {section === 'receipts' && (
          <FinanceOrderManager
            key={`receipt-${orderViewKey}`}
            kind="RECEIPT"
            accounts={accounts}
            currentUser={currentUser}
            settings={settings}
            initialView={orderInitialView}
            onAccountsChanged={loadAccounts}
            onUnsavedChangesChange={setHasUnsavedOrderForm}
          />
        )}

        {/* 2. 付款单 */}
        {section === 'payments' && (
          <FinanceOrderManager
            key={`payment-${orderViewKey}`}
            kind="PAYMENT"
            accounts={accounts}
            currentUser={currentUser}
            settings={settings}
            initialView={orderInitialView}
            onAccountsChanged={loadAccounts}
            onUnsavedChangesChange={setHasUnsavedOrderForm}
          />
        )}

        {/* 3. 账户概览 */}
        {section === 'accounts' && (
          <div className="h-full overflow-auto p-3 sm:p-5 space-y-4 sm:space-y-5 text-xs">
            <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center justify-between gap-3 p-3 sm:p-4 rounded-xl bg-gradient-to-r from-[#0d2247] to-[#1a3a6e] text-white shadow-xs">
              <div>
                <div className="text-slate-300 text-xs">全部资金账户总余额</div>
                <div className="text-2xl font-bold font-mono mt-1">{canViewAccountBalance && typeof totalBalance === 'number' ? `¥${fmtMoney(totalBalance)}` : '—'}</div>
              </div>
              <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-stretch gap-2">
                {canCollectFinance && <button
                  type="button"
                  onClick={() => {
                    setSection('receipts');
                    setOrderInitialView('create');
                    setOrderViewKey((n) => n + 1);
                  }}
                  className="min-h-11 px-3 py-2 sm:py-1.5 rounded-sm bg-emerald-500 hover:bg-emerald-600 text-white font-medium flex items-center gap-1"
                >
                  <ArrowDownCircle className="w-3.5 h-3.5" /> 新增收款单
                </button>}
                {canPayFinance && <button
                  type="button"
                  onClick={() => {
                    setSection('payments');
                    setOrderInitialView('create');
                    setOrderViewKey((n) => n + 1);
                  }}
                  className="min-h-11 px-3 py-2 sm:py-1.5 rounded-sm bg-amber-500 hover:bg-amber-600 text-white font-medium flex items-center gap-1"
                >
                  <ArrowUpCircle className="w-3.5 h-3.5" /> 新增付款单
                </button>}
                {canRecordFinance && <button
                  type="button"
                  onClick={() => {
                    setFromAccId(accounts[0]?.id || '');
                    setToAccId(accounts[1]?.id || accounts[0]?.id || '');
                    setTransferAmt('');
                    setTransferDate(getTodayStr());
                    setTransferRemark('');
                    setTransferModalOpen(true);
                  }}
                  className="min-h-11 px-3 py-2 sm:py-1.5 rounded-sm bg-white/15 hover:bg-white/25 text-white font-medium flex items-center gap-1"
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" /> 账户转账
                </button>}
                {canManageAccount && <button
                  type="button"
                  onClick={() => {
                    setNewAccName('');
                    setNewAccType('BANK');
                    setNewAccBalance('0');
                    setNewAccDefault(false);
                    setAccModalOpen(true);
                  }}
                  className="min-h-11 px-3 py-2 sm:py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> 新增账户
                </button>}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {accounts.map((acc) => (
                <div
                  key={acc.id}
                  className="p-4 rounded-xl border border-slate-200 bg-white hover:border-brand-400 transition shadow-xs flex flex-col justify-between gap-3"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Wallet className="w-4 h-4 text-brand-500" />
                      <span className="font-semibold text-sm text-slate-800">{acc.name}</span>
                    </div>
                    <span className="px-1.5 py-0.5 rounded-sm bg-slate-100 text-slate-500 text-[10px]">
                      {ACCOUNT_TYPE_LABELS[acc.type] || acc.type}
                    </span>
                  </div>
                  <div className="text-xl font-bold font-mono text-slate-900">{canViewAccountBalance && typeof acc.balance === 'number' ? `¥${fmtMoney(acc.balance)}` : '—'}</div>
                  <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-[11px]">
                    <span className="text-slate-400">{acc.isDefault ? '默认结算账户' : '可用账户'}</span>
                    {canViewFinance && (
                      <button
                        type="button"
                        onClick={() => {
                          setFlowAccFilter(acc.id);
                          // v2.1.91：流水列表按 `submittedFlowFilters` 查询，只改 `flowAccFilter`（草稿态）
                          // 切过去还是上一个账户（或全部）的流水，看起来像「点了没反应」。
                          setSubmittedFlowFilters((prev) => ({ ...prev, accountId: acc.id }));
                          setSection('flows');
                          setFlowPage(1);
                        }}
                        className="text-brand-600 hover:underline"
                      >
                        查看流水
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 4. 账户转账 */}
        {section === 'transfers' && (
          <div className="flex flex-col h-full text-xs">
            <div className="px-3 sm:px-4 py-2.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              {canRecordFinance && <button
                type="button"
                onClick={() => {
                  setFromAccId(accounts[0]?.id || '');
                  setToAccId(accounts[1]?.id || accounts[0]?.id || '');
                  setTransferAmt('');
                  setTransferDate(getTodayStr());
                  setTransferRemark('');
                  setTransferModalOpen(true);
                }}
                className="min-h-11 flex items-center justify-center gap-1 px-3.5 py-2 sm:py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" /> 新增账户转账
              </button>}
              <span className="text-slate-500 leading-relaxed">支持现金、微信、支付宝、银行卡之间内部调拨，自动生成一出一入两条流水</span>
            </div>
            <div className="flex-1 min-w-0 overflow-auto">
              <div className="md:hidden p-3 space-y-3">
                {transfers.length === 0 ? (
                  <div className="py-12 text-center text-slate-400">{canViewFinance ? '暂无转账记录' : canRecordFinance ? '当前账号无查看转账记录权限，可通过上方按钮发起账户转账' : '当前账号无查看转账记录权限'}</div>
                ) : transfers.map((t) => (
                  <article key={t.id} className="rounded-lg border border-slate-200 bg-white p-3 space-y-2">
                    <div className="flex items-start justify-between gap-3"><span className="font-mono text-brand-600 break-all">{t.transferNo}</span><span className="shrink-0 font-mono font-semibold">¥{fmtMoney(t.amount)}</span></div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-slate-600"><span>日期：{formatBusinessDate(t.bizDate)}</span><span>经办人：{t.operatorName}</span><span className="text-rose-600">转出：{t.fromAccount?.name}</span><span className="text-emerald-600">转入：{t.toAccount?.name || '-'}</span></div>
                    {t.remark && <div className="border-t border-slate-100 pt-2 text-slate-500 break-words">{t.remark}</div>}
                  </article>
                ))}
              </div>
              <div className="hidden md:block min-w-max">
              <table className="w-full text-left border-collapse">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3">转账日期</th>
                    <th className="py-2 px-2">转账单号</th>
                    <th className="py-2 px-2">转出账户</th>
                    <th className="py-2 px-2">转入账户</th>
                    <th className="py-2 px-2 text-right">转账金额</th>
                    <th className="py-2 px-2">经办人</th>
                    <th className="py-2 px-3">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {transfers.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-16 text-center text-slate-400">{canViewFinance ? '暂无转账记录' : canRecordFinance ? '当前账号无查看转账记录权限，可通过上方按钮发起账户转账' : '当前账号无查看转账记录权限'}</td>
                    </tr>
                  ) : (
                    transfers.map((t) => (
                      <tr key={t.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3">{formatBusinessDate(t.bizDate)}</td>
                        <td className="py-2 px-2 font-mono text-brand-600">{t.transferNo}</td>
                        <td className="py-2 px-2 text-rose-600 font-medium">{t.fromAccount?.name}</td>
                        <td className="py-2 px-2 text-emerald-600 font-medium">{t.toAccount?.name || '-'}</td>
                        <td className="py-2 px-2 text-right font-mono font-semibold">¥{fmtMoney(t.amount)}</td>
                        <td className="py-2 px-2">{t.operatorName}</td>
                        <td className="py-2 px-3 text-slate-500">{t.remark || ''}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              </div>
            </div>
            <PaginationBar
              page={transferPage}
              pageSize={transferPageSize}
              total={transferTotal}
              totalPages={transferTotalPages}
              onPageChange={setTransferPage}
              onPageSizeChange={(s) => { setTransferPageSize(s); setTransferPage(1); }}
            />
          </div>
        )}

        {/* 5. 其他收入 / 其他支出 / 资金流水 */}
        {(section === 'flows' || section === 'other-in' || section === 'other-out') && (
          <div className="flex flex-col h-full text-xs">
            <div className="px-3 sm:px-4 py-3 sm:py-2.5 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 min-w-0">
              <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-stretch gap-2 min-w-0">
                {section === 'other-in' && canRecordFinance && (
                  <button
                    type="button"
                    onClick={() => {
                      setOtherAccId(accounts[0]?.id || '');
                      setOtherCategory('其他收入');
                      setOtherAmount('');
                      setOtherDate(getTodayStr());
                      setOtherRemark('');
                      setOtherModal('OTHER_IN');
                    }}
                    className="min-h-11 flex items-center justify-center gap-1 px-3.5 py-2 sm:py-1.5 rounded-sm bg-emerald-500 hover:bg-emerald-600 text-white font-medium"
                  >
                    <Plus className="w-3.5 h-3.5" /> 新增其他收入
                  </button>
                )}
                {section === 'other-out' && canRecordFinance && (
                  <button
                    type="button"
                    onClick={() => {
                      setOtherAccId(accounts[0]?.id || '');
                      setOtherCategory('房租水电');
                      setOtherAmount('');
                      setOtherDate(getTodayStr());
                      setOtherRemark('');
                      setOtherModal('OTHER_OUT');
                    }}
                    className="min-h-11 flex items-center justify-center gap-1 px-3.5 py-2 sm:py-1.5 rounded-sm bg-rose-500 hover:bg-rose-600 text-white font-medium"
                  >
                    <Plus className="w-3.5 h-3.5" /> 新增其他支出
                  </button>
                )}
                {/* v2.2.12：无 finance.view 时只隐藏查询筛选区（查询必 403），新增按钮与空态引导保留 */}
                {canViewFinance && (<>
                <select
                  value={flowAccFilter}
                  onChange={(e) => setFlowAccFilter(e.target.value)}
                  className="h-11 sm:h-7 min-w-0 w-full sm:w-auto px-2 border border-slate-300 rounded-sm bg-white"
                >
                  <option value="">全部账户</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
                {section === 'flows' && (
                  <select
                    value={flowDirFilter}
                    onChange={(e) => setFlowDirFilter(e.target.value)}
                    className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                  >
                    <option value="">全部方向</option>
                    <option value="IN">收入 (+)</option>
                    <option value="OUT">支出 (-)</option>
                  </select>
                )}
                <input
                  type="date"
                  value={flowDateFrom}
                  onChange={(e) => { const v = e.target.value; setFlowDateFrom(v); if (v && flowDateTo && v > flowDateTo) setFlowDateTo(v); setFlowPage(1); }}
                  onKeyDown={onEnterKeyDown(() => {
                    setFlowPage(1);
                    setSubmittedFlowFilters({
                      accountId: flowAccFilter,
                      direction: flowDirFilter,
                      dateFrom: flowDateFrom,
                      dateTo: flowDateTo,
                      q: flowQ,
                    });
                  })}
                  className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                />
                <span className="hidden sm:inline text-slate-400">至</span>
                <input
                  type="date"
                  value={flowDateTo}
                  onChange={(e) => { const v = e.target.value; setFlowDateTo(v); if (v && flowDateFrom && v < flowDateFrom) setFlowDateFrom(v); setFlowPage(1); }}
                  onKeyDown={onEnterKeyDown(() => {
                    setFlowPage(1);
                    setSubmittedFlowFilters({
                      accountId: flowAccFilter,
                      direction: flowDirFilter,
                      dateFrom: flowDateFrom,
                      dateTo: flowDateTo,
                      q: flowQ,
                    });
                  })}
                  className="h-7 px-2 border border-slate-300 rounded-sm bg-white"
                />
                </>)}
              </div>

              {canViewFinance && (
              <div className="flex w-full sm:w-auto min-w-0 items-center border border-slate-300 rounded-sm overflow-hidden">
                <div className="relative flex-1 sm:flex-none min-w-0">
                  <input
                    value={flowQ}
                    onChange={(e) => setFlowQ(e.target.value)}
                    onKeyDown={onEnterKeyDown(() => {
                      setFlowPage(1);
                      setSubmittedFlowFilters({
                        accountId: flowAccFilter,
                        direction: flowDirFilter,
                        dateFrom: flowDateFrom,
                        dateTo: flowDateTo,
                        q: flowQ,
                      });
                    })}
                    placeholder="单号/往来单位/科目/备注"
                    className="h-11 sm:h-7 pl-2.5 pr-7 w-full sm:w-44 outline-hidden"
                  />
                  <SearchClearButton
                    visible={Boolean(flowQ)}
                    onClear={() => {
                      setFlowQ('');
                      setFlowPage(1);
                      setSubmittedFlowFilters({
                        accountId: flowAccFilter,
                        direction: flowDirFilter,
                        dateFrom: flowDateFrom,
                        dateTo: flowDateTo,
                        q: '',
                      });
                    }}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setFlowPage(1);
                    setSubmittedFlowFilters({
                      accountId: flowAccFilter,
                      direction: flowDirFilter,
                      dateFrom: flowDateFrom,
                      dateTo: flowDateTo,
                      q: flowQ,
                    });
                  }}
                  className="h-11 w-12 sm:h-7 sm:w-auto px-2.5 bg-brand-500 text-white flex items-center justify-center shrink-0"
                >
                  <Search className="w-3.5 h-3.5" />
                </button>
              </div>
              )}
            </div>

            <div className="flex-1 min-w-0 overflow-auto">
              <div className="md:hidden p-3 space-y-3">
                {flows.length === 0 ? (
                  <div className="py-12 text-center text-slate-400">{canViewFinance ? '暂无资金流水' : canRecordFinance ? '当前账号无查看资金流水权限，可通过上方按钮记一笔收支' : '当前账号无查看资金流水权限'}</div>
                ) : flows.map((f) => (
                  <article key={f.id} className="rounded-lg border border-slate-200 bg-white p-3 space-y-2">
                    <div className="flex items-start justify-between gap-3"><span className="font-mono text-brand-600 break-all">{f.flowNo}</span><span className={`shrink-0 font-mono font-bold ${f.direction === 'IN' ? 'text-emerald-600' : 'text-rose-600'}`}>{f.direction === 'IN' ? '+' : '-'}¥{fmtMoney(f.amount)}</span></div>
                    <div className="text-slate-600">{FLOW_TYPE_LABELS[f.flowType] || f.flowType} · {formatBusinessDate(f.bizDate)}</div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-slate-600"><span>账户：{f.account?.name}</span><span>往来：{f.customer?.name || f.supplier?.name || f.category || '-'}</span><span>经办人：{f.operatorName}</span></div>
                    {f.remark && <div className="border-t border-slate-100 pt-2 text-slate-500 break-words">{f.remark}</div>}
                  </article>
                ))}
                {canViewFinance && (
                  <div className="rounded-lg bg-slate-50 p-3 space-y-1 font-medium">
                    <div>总收入 <span className="text-emerald-600 font-mono">¥{fmtMoney(flowSummary.totalIn)}</span></div>
                    <div>总支出 <span className="text-rose-600 font-mono">¥{fmtMoney(flowSummary.totalOut)}</span></div>
                    <div>净流入 <span className="text-slate-900 font-mono">¥{fmtMoney(flowSummary.netAmount)}</span></div>
                  </div>
                )}
              </div>
              <div className="hidden md:block min-w-max">
              <table className="w-full text-left border-collapse">
                <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200 sticky top-0">
                  <tr>
                    <th className="py-2 px-3">业务日期</th>
                    <th className="py-2 px-2">流水单号</th>
                    <th className="py-2 px-2">收支类型</th>
                    <th className="py-2 px-2">结算账户</th>
                    <th className="py-2 px-2">往来单位 / 科目</th>
                    <th className="py-2 px-2 text-right">收入 / 支出</th>
                    <th className="py-2 px-2">经办人</th>
                    <th className="py-2 px-3">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {flows.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-16 text-center text-slate-400">{canViewFinance ? '暂无资金流水' : canRecordFinance ? '当前账号无查看资金流水权限，可通过上方按钮记一笔收支' : '当前账号无查看资金流水权限'}</td>
                    </tr>
                  ) : (
                    flows.map((f) => (
                      <tr key={f.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3">{formatBusinessDate(f.bizDate)}</td>
                        <td className="py-2 px-2 font-mono text-brand-600">{f.flowNo}</td>
                        <td className="py-2 px-2 text-slate-600">{FLOW_TYPE_LABELS[f.flowType] || f.flowType}</td>
                        <td className="py-2 px-2">{f.account?.name}</td>
                        <td className="py-2 px-2">{f.customer?.name || f.supplier?.name || f.category || '-'}</td>
                        <td
                          className={`py-2 px-2 text-right font-mono font-bold ${
                            f.direction === 'IN' ? 'text-emerald-600' : 'text-rose-600'
                          }`}
                        >
                          {f.direction === 'IN' ? '+' : '-'}¥{fmtMoney(f.amount)}
                        </td>
                        <td className="py-2 px-2">{f.operatorName}</td>
                        <td className="py-2 px-3 text-slate-500">{f.remark || ''}</td>
                      </tr>
                    ))
                  )}
                </tbody>
                {canViewFinance && (
                  <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold sticky bottom-0">
                    <tr>
                      <td colSpan={5} className="py-2 px-3">
                        汇总：总收入 <span className="text-emerald-600 font-mono">¥{fmtMoney(flowSummary.totalIn)}</span>
                        　|　总支出 <span className="text-rose-600 font-mono">¥{fmtMoney(flowSummary.totalOut)}</span>
                        　|　净流入 <span className="text-slate-900 font-mono">¥{fmtMoney(flowSummary.netAmount)}</span>
                      </td>
                      <td colSpan={3} />
                    </tr>
                  </tfoot>
                )}
              </table>
              </div>
            </div>

            <PaginationBar
              page={flowPage}
              pageSize={flowPageSize}
              total={flowTotal}
              totalPages={flowTotalPages}
              onPageChange={setFlowPage}
              onPageSizeChange={(s) => {
                setFlowPageSize(s);
                setFlowPage(1);
              }}
            />
          </div>
        )}

        {/* 6. 客户对账 / 供应商对账（对标图 51 & 52） */}
        {section === 'customer-recon' && canViewCustomerRecon && (
          <ReconciliationView
            kind="CUSTOMER"
            currentUser={currentUser}
            settings={settings}
            onQuickSettle={canCollectFinance ? () => {
              setSection('receipts');
              setOrderInitialView('create');
              setOrderViewKey((n) => n + 1);
            } : undefined}
          />
        )}
        {section === 'supplier-recon' && canViewSupplierRecon && (
          <ReconciliationView
            kind="SUPPLIER"
            currentUser={currentUser}
            settings={settings}
            onQuickSettle={canPayFinance ? () => {
              setSection('payments');
              setOrderInitialView('create');
              setOrderViewKey((n) => n + 1);
            } : undefined}
          />
        )}
      </div>

      {/* 新增账户弹窗 */}
      {accModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={handleCreateAccount} className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm text-slate-800">新增资金账户</h3>
              <button type="button" onClick={() => setAccModalOpen(false)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">账户名称 *</label>
              <input
                required
                value={newAccName}
                onChange={(e) => setNewAccName(e.target.value)}
                placeholder="如：工商银行对公、微信收款码"
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">账户类型</label>
              <select
                value={newAccType}
                onChange={(e) => setNewAccType(e.target.value as typeof newAccType)}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm bg-white"
              >
                <option value="CASH">现金账户</option>
                <option value="WECHAT">微信收款</option>
                <option value="ALIPAY">支付宝</option>
                <option value="BANK">银行卡/对公</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">期初余额 (元)</label>
              <input
                type="text"
                inputMode="decimal"
                value={newAccBalance}
                onChange={(e) => setNewAccBalance(e.target.value)}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm font-mono"
              />
            </div>
            <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={newAccDefault}
                onChange={(e) => setNewAccDefault(e.target.checked)}
                className="accent-brand-500"
              />
              设为默认结算账户
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setAccModalOpen(false)} className="px-3.5 py-1.5 border rounded-sm">
                取消
              </button>
              <button type="submit" disabled={creatingAccount} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
                {creatingAccount ? '保存中...' : '保存账户'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 账户转账弹窗 */}
      {transferModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={handleCreateTransfer} className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm text-slate-800">账户内部转账</h3>
              <button type="button" onClick={() => setTransferModalOpen(false)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">转出账户 *</label>
              <select
                value={fromAccId}
                onChange={(e) => setFromAccId(e.target.value)}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm bg-white"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {canViewAccountBalance && typeof a.balance === 'number' ? `${a.name}（余额 ¥${fmtMoney(a.balance)}）` : a.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">转入账户 *</label>
              <select
                value={toAccId}
                onChange={(e) => setToAccId(e.target.value)}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm bg-white"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {canViewAccountBalance && typeof a.balance === 'number' ? `${a.name}（余额 ¥${fmtMoney(a.balance)}）` : a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-slate-600 mb-1">转账金额 *</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={transferAmt}
                  onChange={(e) => setTransferAmt(e.target.value)}
                  className="w-full h-8 px-2.5 border border-slate-300 rounded-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">转账日期</label>
                <input
                  type="date"
                  value={transferDate}
                  onChange={(e) => setTransferDate(e.target.value)}
                  className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">备注</label>
              <input
                value={transferRemark}
                onChange={(e) => setTransferRemark(e.target.value)}
                placeholder="如：提现至银行卡"
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setTransferModalOpen(false)} className="px-3.5 py-1.5 border rounded-sm">
                取消
              </button>
              <button type="submit" disabled={creatingTransfer} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
                {creatingTransfer ? '转账中...' : '确认转账'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 其他收入 / 其他支出弹窗 */}
      {otherModal && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form onSubmit={handleCreateOtherFlow} className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm text-slate-800">
                {otherModal === 'OTHER_IN' ? '新增其他收入' : '新增其他支出'}
              </h3>
              <button type="button" onClick={() => setOtherModal(null)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">收支科目</label>
              <input
                value={otherCategory}
                onChange={(e) => setOtherCategory(e.target.value)}
                placeholder={otherModal === 'OTHER_IN' ? '如：废品变卖、运费补贴、返利' : '如：房租水电、员工工资、物流费'}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">结算账户 *</label>
              <select
                value={otherAccId}
                onChange={(e) => setOtherAccId(e.target.value)}
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm bg-white"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-slate-600 mb-1">金额 *</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={otherAmount}
                  onChange={(e) => setOtherAmount(e.target.value)}
                  className="w-full h-8 px-2.5 border border-slate-300 rounded-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">业务日期</label>
                <input
                  type="date"
                  value={otherDate}
                  onChange={(e) => setOtherDate(e.target.value)}
                  className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">备注说明</label>
              <input
                value={otherRemark}
                onChange={(e) => setOtherRemark(e.target.value)}
                placeholder="选填"
                className="w-full h-8 px-2.5 border border-slate-300 rounded-sm"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setOtherModal(null)} className="px-3.5 py-1.5 border rounded-sm">
                取消
              </button>
              <button type="submit" disabled={creatingOtherFlow} className="px-4 py-1.5 bg-brand-500 text-white rounded-sm font-medium disabled:opacity-50">
                {creatingOtherFlow ? '保存中...' : '保存入账'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
