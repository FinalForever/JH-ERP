'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import { Shield, CheckCircle2, Printer, AlertTriangle, Download, Upload, RotateCcw, Lock, KeyRound, X } from 'lucide-react';
import { CurrentUser, SystemSettings } from '@/lib/types';
import { AttachmentUploader } from '@/components/AttachmentUploader';
import { PrintTemplatesManager } from '@/components/print/PrintTemplatesManager';
import { PaperPrinterSettings } from '@/components/print/PaperPrinterSettings';
import { RolePermissionsManager } from '@/components/modules/RolePermissionsManager';
import { EmployeeAccountSecurityManager } from '@/components/modules/EmployeeAccountSecurityManager';
import { DesktopIdleLockSettings } from '@/components/modules/DesktopIdleLockSettings';
import { AuditLogsView } from '@/components/modules/AuditLogsView';
import { NotificationCenter } from '@/components/modules/NotificationCenter';
import { DeviceSessionsManager } from '@/components/modules/DeviceSessionsManager';
import { DEFAULT_SALES_PRICE_HINT_FIELDS, SALES_PRICE_HINT_OPTIONS } from '@/lib/sales-price-hint';
import { hasUserPermission } from '@/lib/ui-permissions';
import { ADMIN_ONLY_SETTINGS_FIELDS, PRODUCT_SETTINGS_FIELDS, SETTINGS_EDITABLE_PRODUCT_FIELDS } from '@/lib/settings-patch-permissions';
import { appAlert, appConfirm } from '@/lib/app-dialog';
import { navigateWithFullReload } from '@/lib/full-page-navigation';

interface SettingsViewProps {
  user: CurrentUser;
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onCurrentUserUpdated?: (patch: Partial<CurrentUser>) => void;
  onProductsBatchUpdated?: () => void;
}

type SubPage = 'basic' | 'product' | 'partner' | 'order' | 'print' | 'general' | 'security' | 'notifications' | 'devices' | 'audit' | 'init';
type SecurityView = 'account' | 'employees';
const SECURITY_IDLE_TIMEOUT_MS = 60_000;
const SECURITY_ACTIVITY_RENEWAL_THROTTLE_MS = 10_000;

export function SettingsView({ user, settings, onSettingsUpdated, onCurrentUserUpdated, onProductsBatchUpdated }: SettingsViewProps) {
  const [sub, setSub] = useState<SubPage>('order');
  const [form, setForm] = useState<SystemSettings>(settings);
  const [saving, setSaving] = useState(false);
  // v2.1.93：写操作防重入（同一 tick 内连点两次时 state 还没更新，必须用 ref 拦住）。
  const savingRef = useRef(false);
  const [stockAlertBusy, setStockAlertBusy] = useState<'enable' | 'disable' | null>(null);
  const stockAlertBusyRef = useRef(false);
  /**
   * v2.2.10：设置页在标签页切走后仍是「挂着但 hidden」的常驻面板，而这两段活动监听都绑在
   * `window` 上：只要在其他页面上动鼠标/敲键盘，隐藏的账号与安全页照样每秒最多续期一次
   * 高权限（reauth / system-init）会话，锁屏空转。根容器 ref 用来看这一页当前是否真的可见。
   */
  const containerRef = useRef<HTMLDivElement>(null);
  /** v2.1.97：账号与安全页五个写操作的同步闩。这些函数旧代码只判 `reauthSubmitting` / `totpSaving` /
   *  `passwordSaving` / `backupWorking` 这些异步 state，同一 tick 内回车连发、双击按钮都能进两次：
   *  管理员二次验证发两遍、双重验证开关发两遍（开启/关闭来回跳）、改密码发两遍（第一遍就已把全部设备登出），
   *  全量备份则并发打包两份整库文件（磁盘与内存双倍）。 */
  const reauthBusyRef = useRef(false);
  const initReauthBusyRef = useRef(false);
  const totpBusyRef = useRef(false);
  const passwordBusyRef = useRef(false);
  const systemBackupBusyRef = useRef(false);
  const [msg, setMsg] = useState('');
  const msgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (msgTimerRef.current) clearTimeout(msgTimerRef.current); }, []);
  const [serverVersion, setServerVersion] = useState('');
  const [serverVersionLoading, setServerVersionLoading] = useState(true);
  const [uiFontPx, setUiFontPx] = useState<number>(() => {
    if (typeof window === 'undefined') return 16;
    const saved = Number(localStorage.getItem('erp_ui_font_px') || '16');
    return [14, 16, 18, 20].includes(saved) ? saved : 16;
  });

  function applyUiFontPx(px: number) {
    setUiFontPx(px);
    if (typeof window !== 'undefined') {
      localStorage.setItem('erp_ui_font_px', String(px));
      document.documentElement.dataset.erpUiFont = String(px);
    }
  }

  // 2FA + 审计日志
  const [totpInfo, setTotpInfo] = useState<{ totpEnabled: boolean; secret?: string; qrCodeDataUrl?: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpPassword, setTotpPassword] = useState('');
  const [totpLoading, setTotpLoading] = useState(false);
  const [totpSaving, setTotpSaving] = useState(false);
  const [totpError, setTotpError] = useState('');
  const [totpMessage, setTotpMessage] = useState('');
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '', totpCode: '' });
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordMessage, setPasswordMessage] = useState('');

  // 系统初始化状态
  const [initGateChecking, setInitGateChecking] = useState(false);
  const [initAuthorized, setInitAuthorized] = useState(false);
  const [initAccessDenied, setInitAccessDenied] = useState(false);
  const [initHasTotp, setInitHasTotp] = useState(false);
  const [initReauthPassword, setInitReauthPassword] = useState('');
  const [initReauthTotp, setInitReauthTotp] = useState('');
  const [initReauthError, setInitReauthError] = useState('');
  const [initReauthSubmitting, setInitReauthSubmitting] = useState(false);
  const lastInitActivityRenewedAt = useRef(0);
  const [initAck, setInitAck] = useState(false);
  const [keepPrintTemplates, setKeepPrintTemplates] = useState(false);
  const [showInitConfirmModal, setShowInitConfirmModal] = useState(false);
  const [initWorking, setInitWorking] = useState(false);
  const initWorkingRef = useRef(false);
  const [backupWorking, setBackupWorking] = useState(false);
  const [initError, setInitError] = useState('');
  const [initSuccess, setInitSuccess] = useState('');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restoreAck, setRestoreAck] = useState(false);
  const [restoreWorking, setRestoreWorking] = useState(false);
  /** v2.1.95：备份恢复是整库覆盖写，必须同步防重入——`restoreWorking` 是异步 state，
   *  双击「确认恢复」或回车连发能在同一个 tick 里进两次，同一份备份被并发导入两次。 */
  const restoreWorkingRef = useRef(false);
  const [showRestoreConfirmModal, setShowRestoreConfirmModal] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [restoreSuccess, setRestoreSuccess] = useState('');

  // 敏感设置区（员工与角色权限 / 主账号与注册管理）二次密码 + 2FA 验证状态
  const [reauthChecking, setReauthChecking] = useState(false);
  const [reauthCheckedSub, setReauthCheckedSub] = useState<SubPage | null>(null);
  const [reauthElevated, setReauthElevated] = useState(false);
  const [reauthHasTotp, setReauthHasTotp] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthTotp, setReauthTotp] = useState('');
  const [reauthError, setReauthError] = useState('');
  const [reauthSubmitting, setReauthSubmitting] = useState(false);
  const [securityView, setSecurityView] = useState<SecurityView>('account');
  const lastSecurityActivityRenewedAt = useRef(0);

  const isAdmin = user.role === 'ADMIN';
  const canViewAuditLogs = isAdmin || Boolean(user.permissions?.['settings.auditLogs.view']);
  /**
   * v2.1.91：设置页的可编辑状态按权限开放（与 `PATCH /api/settings` 的字段级校验一致）：
   * 系统参数看 `settings.edit`，商品字段显示/自定义属性看 `products.settings.edit`；
   * 主账号标识与邮箱仍只允许管理员修改（下表单独用 isAdmin 判定）。
   */
  const canEditSettings = isAdmin || Boolean(user.permissions?.['settings.edit']);
  const canEditProductSettings = isAdmin || Boolean(user.permissions?.['products.settings.edit']);
  const canBatchToggleStockAlert = isAdmin || hasUserPermission(user, 'products.edit');
  const canEditAnySettings = canEditSettings || canEditProductSettings;
  // 打印模板写操作与后端 settings.print.manage 对齐（管理员天然拥有）；无此权限时只读查看模板列表
  const canManagePrintTemplates = isAdmin || hasUserPermission(user, 'settings.print.manage');
  const inAccountSecurity = sub === 'security';

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    let active = true;
    fetch('/api/version', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('版本接口不可用');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string' || !data.version.trim()) {
          throw new Error('版本接口响应无效');
        }
        return data.version.trim();
      })
      .then((version) => { if (active) setServerVersion(version); })
      .catch(() => { if (active) setServerVersion(''); })
      .finally(() => { if (active) setServerVersionLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (sub !== 'security') return;
    if (isAdmin && (reauthCheckedSub !== 'security' || !reauthElevated)) {
      setTotpInfo(null);
      setTotpLoading(false);
      return;
    }
    let cancelled = false;
    setTotpLoading(true);
    setTotpError('');
    fetch('/api/auth/2fa', { cache: 'no-store' })
      .then(async (response) => ({ ok: response.ok, data: await response.json().catch(() => ({})) }))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok) throw new Error(data.error || '无法读取双重验证状态');
        setTotpInfo(data);
      })
      .catch((error) => {
        if (!cancelled) {
          setTotpInfo(null);
          setTotpError(error instanceof Error ? error.message : '无法读取双重验证状态');
        }
      })
      .finally(() => { if (!cancelled) setTotpLoading(false); });
    return () => { cancelled = true; };
  }, [sub, isAdmin, reauthCheckedSub, reauthElevated]);

  useEffect(() => {
    if (!isAdmin || sub !== 'init') return;
    let cancelled = false;
    setInitGateChecking(true);
    setInitAuthorized(false);
    setInitAccessDenied(false);
    setInitReauthError('');
    fetch('/api/settings/system-init/access', { cache: 'no-store' })
      .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }))
      .then(({ ok, status, data }) => {
        if (cancelled) return;
        setInitAuthorized(ok && Boolean(data.authorized));
        setInitAccessDenied(!ok && status === 403 && !data.requireReauth);
        setInitHasTotp(Boolean(data.totpEnabled));
        if (!ok) setInitReauthError(data.error || '无法检查系统初始化授权状态');
      })
      .catch(() => {
        if (!cancelled) {
          setInitAuthorized(false);
          setInitReauthError('无法连接服务器检查授权状态');
        }
      })
      .finally(() => {
        if (!cancelled) setInitGateChecking(false);
      });
    return () => { cancelled = true; };
  }, [isAdmin, sub]);

  useEffect(() => {
    if (sub !== 'init') {
      setInitReauthPassword('');
      setInitReauthTotp('');
    }
  }, [sub]);

  useEffect(() => {
    if (sub !== 'init' || !initAuthorized || initWorking || backupWorking || restoreWorking) return;

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let renewalPending = false;
    let disposed = false;
    const clearIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
    };
    const scheduleIdleExpiry = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        setInitAuthorized(false);
        setInitReauthError('因 1 分钟无操作，系统初始化授权已过期，请重新验证管理员身份');
        setInitAck(false);
        setRestoreAck(false);
        setShowInitConfirmModal(false);
        setShowRestoreConfirmModal(false);
      }, 60_000);
    };
    const onActivity = () => {
      if (disposed || !containerRef.current || containerRef.current.closest('[hidden]')) return;
      scheduleIdleExpiry();
      if (renewalPending) return;
      const now = Date.now();
      if (now - lastInitActivityRenewedAt.current < 1_000) {
        return;
      }

      renewalPending = true;
      lastInitActivityRenewedAt.current = now;
      fetch('/api/settings/system-init/access/activity', { method: 'POST' })
        .then(async (res) => ({ ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) }))
        .then(({ ok, status, data }) => {
          if (disposed) return;
          if (!ok) {
            if (status === 403 && !data.requireReauth) setInitAccessDenied(true);
            setInitAuthorized(false);
            setInitReauthError(data.error || '系统初始化授权已失效，请重新验证管理员身份');
            setInitAck(false);
            setRestoreAck(false);
            setShowInitConfirmModal(false);
            setShowRestoreConfirmModal(false);
            return;
          }
          scheduleIdleExpiry();
        })
        .catch(() => {
          if (!disposed) {
            lastInitActivityRenewedAt.current = 0;
            scheduleIdleExpiry();
          }
        })
        .finally(() => { renewalPending = false; });
    };

    scheduleIdleExpiry();
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'input', 'change'];
    for (const eventName of events) window.addEventListener(eventName, onActivity, { passive: true });
    return () => {
      disposed = true;
      clearIdleTimer();
      for (const eventName of events) window.removeEventListener(eventName, onActivity);
    };
  }, [sub, initAuthorized, initWorking, backupWorking, restoreWorking]);

  useEffect(() => {
    if (!inAccountSecurity) {
      setSecurityView('account');
      setReauthElevated(false);
      return;
    }
    return () => {
      void fetch('/api/auth/reauth', { method: 'DELETE' }).catch(() => undefined);
    };
  }, [inAccountSecurity]);

  // 进入「账号与安全」时核验管理员状态；员工与角色权限是本页内部视图，共享同一提权状态。
  useEffect(() => {
    if (!isAdmin || !inAccountSecurity) {
      setReauthCheckedSub(null);
      return;
    }
    let cancelled = false;
    const checkedSub: SubPage = 'security';
    setReauthChecking(true);
    setReauthCheckedSub(null);
    setReauthError('');
    fetch('/api/auth/reauth', { cache: 'no-store' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (cancelled) return;
        setReauthElevated(Boolean(d.elevated));
        setReauthHasTotp(Boolean(d.totpEnabled));
        setReauthCheckedSub(checkedSub);
      })
      .catch(() => {
        if (cancelled) return;
        setReauthElevated(false);
        setReauthCheckedSub(checkedSub);
      })
      .finally(() => {
        if (!cancelled) setReauthChecking(false);
      });
    return () => { cancelled = true; };
  }, [isAdmin, inAccountSecurity]);

  useEffect(() => {
    if (!isAdmin || sub !== 'security' || !reauthElevated) return;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let renewalPending = false;
    let disposed = false;
    const clearIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
    };
    const expireAccess = (message = '因 1 分钟无操作，账号与安全授权已过期，请重新验证管理员身份') => {
      if (disposed) return;
      setReauthElevated(false);
      setReauthError(message);
      setReauthPassword('');
      setReauthTotp('');
      void fetch('/api/auth/reauth', { method: 'DELETE' }).catch(() => undefined);
    };
    const scheduleIdleExpiry = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => expireAccess(), SECURITY_IDLE_TIMEOUT_MS);
    };
    const onActivity = () => {
      if (disposed || !containerRef.current || containerRef.current.closest('[hidden]')) return;
      scheduleIdleExpiry();
      const now = Date.now();
      if (renewalPending || now - lastSecurityActivityRenewedAt.current < SECURITY_ACTIVITY_RENEWAL_THROTTLE_MS) return;
      renewalPending = true;
      lastSecurityActivityRenewedAt.current = now;
      fetch('/api/auth/reauth/activity', { method: 'POST' })
        .then(async (response) => {
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || '账号与安全授权已失效，请重新验证管理员身份');
        })
        .catch((error) => {
          if (!disposed) expireAccess(error instanceof Error ? error.message : undefined);
        })
        .finally(() => { renewalPending = false; });
    };

    lastSecurityActivityRenewedAt.current = Date.now() - SECURITY_ACTIVITY_RENEWAL_THROTTLE_MS;
    scheduleIdleExpiry();
    onActivity();
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'input', 'change'];
    for (const eventName of events) window.addEventListener(eventName, onActivity, { passive: true });
    return () => {
      disposed = true;
      clearIdleTimer();
      for (const eventName of events) window.removeEventListener(eventName, onActivity);
    };
  }, [isAdmin, sub, reauthElevated]);

  async function handleReauthSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (reauthBusyRef.current) return;
    reauthBusyRef.current = true;
    setReauthError('');
    setReauthSubmitting(true);
    try {
      const res = await fetch('/api/auth/reauth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: reauthPassword,
          ...(reauthHasTotp ? { totpCode: reauthTotp.trim() } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReauthError(d.error || '身份验证失败');
        return;
      }
      lastSecurityActivityRenewedAt.current = Date.now();
      setReauthElevated(true);
      setReauthPassword('');
      setReauthTotp('');
    } catch {
      // v2.1.95：网络中断/非 JSON 响应时旧代码没有 catch——fetch 抛错只留下一个未处理的 Promise，
      // reauthError 一直是空字符串，界面上「身份验证失败」的原因一个字都不显示。
      setReauthError('无法连接服务器，身份验证失败');
    } finally {
      reauthBusyRef.current = false;
      setReauthSubmitting(false);
    }
  }

  async function handleSystemInitReauthSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (initReauthBusyRef.current) return;
    initReauthBusyRef.current = true;
    setInitReauthError('');
    setInitReauthSubmitting(true);
    try {
      const res = await fetch('/api/settings/system-init/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: initReauthPassword,
          ...(initHasTotp ? { totpCode: initReauthTotp.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 403 && !data.requireReauth) setInitAccessDenied(true);
        setInitReauthError(data.error || '身份验证失败');
        return;
      }
      setInitAccessDenied(false);
      setInitAuthorized(true);
    } catch {
      setInitReauthError('无法连接服务器，身份验证失败');
    } finally {
      setInitReauthPassword('');
      setInitReauthTotp('');
      initReauthBusyRef.current = false;
      setInitReauthSubmitting(false);
    }
  }

  function handleSystemInitAccessExpired(message?: string) {
    setInitAuthorized(false);
    setInitReauthError(message || '系统初始化授权已失效，请重新验证管理员身份');
  }

  async function saveSettings(patch?: Partial<SystemSettings>) {
    if (!canEditAnySettings || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setMsg('');
    // 只提交当前用户有权限修改的字段（与 PATCH /api/settings 的字段级校验对齐，整表提交会被后端 403）：
    // 非管理员剔除主账号字段；只有 settings.edit 时剔除商品专属字段（下列 5 个系统级开关
    // allowNegativeStock/priceDecimals/qtyDecimals/mergeSameProductOnScan/autoCreateProduct
    // 后端已放宽为 settings.edit 也可改，不剔除）；只有 products.settings.edit 时只提交商品字段（含这 5 个）。
    const payload: Record<string, unknown> = { ...(patch ? { ...form, ...patch } : form) };
    if (!isAdmin) {
      for (const field of ADMIN_ONLY_SETTINGS_FIELDS) delete payload[field];
    }
    if (!canEditSettings) {
      for (const field of Object.keys(payload)) {
        if (!(PRODUCT_SETTINGS_FIELDS as readonly string[]).includes(field)) delete payload[field];
      }
    } else if (!canEditProductSettings) {
      for (const field of PRODUCT_SETTINGS_FIELDS) {
        if (!(SETTINGS_EDITABLE_PRODUCT_FIELDS as readonly string[]).includes(field)) delete payload[field];
      }
    }
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      // v2.1.91：网络中断/非 JSON 错误体时 `res.json()` 会抛错，旧代码没有 try/finally，
      // `setSaving(false)` 永远不执行，保存按钮从此锁死。
      const d = await res.json().catch(() => ({}));
      if (res.ok && d.settings) {
        setForm(d.settings);
        onSettingsUpdated(d.settings);
        setMsg('配置已保存并立即生效');
        if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
        msgTimerRef.current = setTimeout(() => { setMsg(''); msgTimerRef.current = null; }, 2500);
      } else {
        setMsg(d.error || '保存失败');
      }
    } catch {
      setMsg('网络异常，配置保存失败，请重试');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handleBatchStockAlert(enabled: boolean) {
    if (!canBatchToggleStockAlert || stockAlertBusyRef.current) return;
    const actionLabel = enabled ? '开启' : '关闭';
    const ok = await appConfirm(
      `确定要一键${actionLabel}全部在售商品的库存预警吗？\n\n这只会批量修改商品的「库存预警开关」，不会改动各商品原本设置的预警下限数量。`,
    );
    if (!ok) return;
    stockAlertBusyRef.current = true;
    setStockAlertBusy(enabled ? 'enable' : 'disable');
    try {
      const res = await fetch('/api/products/stock-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        await appAlert(d.error || `批量${actionLabel}库存预警失败`);
        return;
      }
      const updatedCount = Number(d.updatedCount ?? 0);
      const activeCount = Number(d.activeCount ?? 0);
      onProductsBatchUpdated?.();
      setMsg(`已为全部 ${activeCount} 个在售商品${actionLabel}库存预警（本次变更 ${updatedCount} 个）`);
      if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
      msgTimerRef.current = setTimeout(() => { setMsg(''); msgTimerRef.current = null; }, 3500);
    } catch {
      await appAlert(`网络异常，批量${actionLabel}库存预警失败，请重试`);
    } finally {
      stockAlertBusyRef.current = false;
      setStockAlertBusy(null);
    }
  }

  async function handleToggle2fa(action: 'enable' | 'disable') {
    if (totpBusyRef.current) return;
    totpBusyRef.current = true;
    setTotpSaving(true);
    setTotpError('');
    setTotpMessage('');
    try {
      const res = await fetch('/api/auth/2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, password: totpPassword, secret: totpInfo?.secret, code: totpCode }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTotpError(d.error || '双重验证操作失败');
        return;
      }
      setTotpCode('');
      setTotpPassword('');
      setTotpInfo({ totpEnabled: action === 'enable' });
      if (action === 'disable') {
        setTotpMessage('已关闭双重验证；所有登录设备已退出，请使用密码重新登录。');
        window.setTimeout(() => navigateWithFullReload('/login'), 1200);
      } else {
        setTotpMessage('双重验证已开启。下次登录时需要输入验证器动态口令。');
      }
    } catch {
      setTotpError('无法连接服务器，安全设置未完成');
    } finally {
      totpBusyRef.current = false;
      setTotpSaving(false);
    }
  }

  async function handlePasswordChange(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.97：同步闩要先拿——后面的「两次密码不一致」只是校验，不影响两个提交同时发出
    if (passwordBusyRef.current) return;
    passwordBusyRef.current = true;
    setPasswordError('');
    setPasswordMessage('');
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      passwordBusyRef.current = false;
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    setPasswordSaving(true);
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(passwordForm),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPasswordError(data.error || '修改密码失败');
        return;
      }
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '', totpCode: '' });
      setPasswordMessage('密码已修改，所有登录设备已退出；即将返回登录页，请使用新密码登录。');
      window.setTimeout(() => navigateWithFullReload('/login'), 1200);
    } catch {
      setPasswordError('无法连接服务器，密码未能修改');
    } finally {
      passwordBusyRef.current = false;
      setPasswordSaving(false);
    }
  }

  async function downloadSystemBackup(): Promise<boolean> {
    // v2.1.97：全量备份是整库导出+打包，并发两次就是两份文件、双倍内存；同步闩，已在跑时直接返回。
    if (systemBackupBusyRef.current) return false;
    systemBackupBusyRef.current = true;
    setInitError('');
    setBackupWorking(true);
    try {
      const res = await fetch('/api/settings/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        if (d.requireReauth) handleSystemInitAccessExpired(d.error);
        setInitError(d.error || '无法生成全量备份');
        return false;
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const match = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const filename = match ? decodeURIComponent(match[1]) : `嘉恒进销存全量备份-${Date.now()}.json`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return true;
    } catch {
      setInitError('无法连接服务器，无法生成全量备份');
      return false;
    } finally {
      systemBackupBusyRef.current = false;
      setBackupWorking(false);
    }
  }

  async function importSystemBackup() {
    if (!restoreFile) {
      setRestoreError('请选择全量备份 JSON 文件');
      return;
    }
    if (restoreWorkingRef.current) return;
    restoreWorkingRef.current = true;

    setRestoreWorking(true);
    setRestoreError('');
    setRestoreSuccess('');
    try {
      const payload = new FormData();
      payload.append('backupFile', restoreFile);
      const res = await fetch('/api/settings/backup/import', { method: 'POST', body: payload });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.requireReauth) handleSystemInitAccessExpired(data.error);
        setRestoreError(data.error || '备份恢复失败，当前数据未变更');
        return;
      }
      setShowRestoreConfirmModal(false);
      setRestoreAck(false);
      setRestoreSuccess(`${data.message || '全量备份恢复成功。'} 页面将在 2 秒后刷新...`);
      setTimeout(() => window.location.reload(), 2000);
    } catch {
      setRestoreError('无法连接服务器，备份未能恢复');
    } finally {
      restoreWorkingRef.current = false;
      setRestoreWorking(false);
    }
  }

  async function executeSystemInit(withBackup: boolean) {
    // v2.1.93：系统初始化是不可逆写操作，必须防重入；并且网络异常要有明确提示——
    // 旧代码没有 catch，fetch 抛错时只留下一个未处理的 Promise，界面没有任何反馈。
    if (initWorkingRef.current) return;
    initWorkingRef.current = true;
    setInitWorking(true);
    setInitError('');
    setInitSuccess('');
    try {
      if (withBackup) {
        const ok = await downloadSystemBackup();
        if (!ok) {
          setInitWorking(false);
          return;
        }
      }

      const res = await fetch('/api/settings/system-init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keepPrintTemplates,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (d.requireReauth) handleSystemInitAccessExpired(d.error);
        setInitError(d.error || '系统初始化失败');
        return;
      }

      setShowInitConfirmModal(false);
      setInitAck(false);
      setInitSuccess(
        withBackup
          ? '全量备份已开始下载，且系统数据已完成初始化清空！页面将在 2 秒后自动刷新...'
          : '系统数据已完成初始化清空！页面将在 2 秒后自动刷新...'
      );
      setTimeout(() => {
        window.location.reload();
      }, 2000);
    } catch {
      setInitError('无法连接服务器，系统初始化未执行或结果未知；请刷新页面确认后再重试');
    } finally {
      initWorkingRef.current = false;
      setInitWorking(false);
    }
  }

  const navItems: Array<{ key: SubPage; label: string; nested?: boolean }> = [
    { key: 'basic', label: '基础设置' },
    { key: 'product', label: '商品设置' },
    { key: 'partner', label: '客户/供应商设置' },
    { key: 'order', label: '单据设置' },
    { key: 'print', label: '打印设置' },
    { key: 'general', label: '通用设置' },
    { key: 'security', label: '账号与安全' },
    ...(isAdmin ? ([{ key: 'notifications', label: '通知中心' }, { key: 'devices', label: '设备会话' }] as Array<{ key: SubPage; label: string; nested?: boolean }>) : []),
    ...(canViewAuditLogs ? ([{ key: 'audit', label: '操作日志' }] as Array<{ key: SubPage; label: string; nested?: boolean }>) : []),
    { key: 'init', label: '系统初始化' },
  ];

  return (
    <div ref={containerRef} className="flex flex-col md:flex-row h-full bg-white">
      {/* 左侧 5 个设置子导航（严格对标截图1） */}
      {/* v2.1.16：手机上为不换行、可横向滑动的标签条（按钮 shrink-0，修复文字互相重叠） */}
      <div data-mobile-tabs className="w-full md:w-44 shrink-0 border-b md:border-b-0 md:border-r border-slate-200 flex md:flex-col overflow-x-auto bg-white">
        {navItems.map(({ key, label, nested }) => (
          <button
            key={key}
            type="button"
            data-nav-nested={nested ? 'true' : undefined}
            aria-current={sub === key ? 'page' : undefined}
            onClick={() => setSub(key)}
            className={`shrink-0 ${nested ? 'px-3.5 md:ml-3 md:pl-7 md:pr-4 md:border-l md:border-slate-200' : 'px-3.5 md:px-4'} py-3 text-xs text-left whitespace-nowrap transition ${
              sub === key
                ? 'text-brand-600 font-semibold bg-brand-50/50 md:border-r-2 md:border-brand-500'
                : 'text-slate-600 hover:bg-slate-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 右侧配置内容区 */}
      <div className="flex-1 min-w-0 min-h-0 w-full overflow-auto p-3 sm:p-6 space-y-5 sm:space-y-6 text-xs">
        {!canEditAnySettings && (
          <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-sm">
            当前账号没有修改系统设置的权限，设置仅供查看；个人密码与安全验证可在「账号与安全」中自行管理。
          </div>
        )}

        {msg && (
          <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-sm flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" /> {msg}
          </div>
        )}

        {inAccountSecurity && isAdmin && (reauthChecking || reauthCheckedSub !== 'security') && (
          <div className="py-12 text-center text-slate-400">正在检查「账号与安全」的管理员验证状态…</div>
        )}

        {inAccountSecurity && isAdmin && !reauthChecking && reauthCheckedSub === 'security' && !reauthElevated && (
          <form onSubmit={handleReauthSubmit} className="max-w-md mx-auto mt-6 p-6 bg-white border border-slate-200 rounded-xl shadow-xs space-y-4">
            <div className="flex items-center gap-2.5 text-slate-800">
              <div className="w-9 h-9 rounded-lg bg-brand-50 text-brand-600 flex items-center justify-center shrink-0"><Lock className="w-5 h-5" /></div>
              <div>
                <div className="font-bold text-sm">管理员二次安全验证</div>
                <div className="text-[11px] text-slate-500">进入「账号与安全」需验证登录密码{reauthHasTotp ? '及 2FA 动态口令' : ''}；1 分钟无操作后会再次要求验证。</div>
              </div>
            </div>
            {reauthError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm text-xs">{reauthError}</div>}
            <label className="block space-y-1">
              <span className="text-slate-600 font-medium">管理员登录密码 *</span>
              <input type="password" required autoFocus value={reauthPassword} onChange={(e) => setReauthPassword(e.target.value)} placeholder="请输入当前账号登录密码" className="w-full h-9 px-3 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden" />
            </label>
            {reauthHasTotp && (
              <label className="block space-y-1">
                <span className="text-brand-700 font-medium flex items-center gap-1"><KeyRound className="w-3.5 h-3.5" />2FA 双重验证 6 位动态口令 *</span>
                <input type="text" inputMode="numeric" maxLength={6} required value={reauthTotp} onChange={(e) => setReauthTotp(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="请输入验证器 6 位数字" className="w-full h-9 px-3 border border-brand-300 rounded-sm font-mono tracking-[0.35em] text-center focus:border-brand-500 focus:outline-hidden" />
              </label>
            )}
            <button type="submit" disabled={reauthSubmitting} className="w-full py-2 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50">{reauthSubmitting ? '正在验证身份…' : '验证并进入'}</button>
          </form>
        )}

        {sub === 'security' && (!isAdmin || (reauthCheckedSub === 'security' && reauthElevated)) && (
          <div className="max-w-2xl space-y-5">
            <h2 className="text-base font-bold text-slate-800">账号与安全</h2>
            {isAdmin && (
              <div role="tablist" aria-label="账号与安全设置" className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
                <button type="button" role="tab" aria-selected={securityView === 'account'} onClick={() => setSecurityView('account')} className={`rounded-lg px-3 py-2 text-sm ${securityView === 'account' ? 'bg-brand-50 text-brand-700 font-semibold' : 'text-slate-600 hover:bg-slate-50'}`}>账号安全</button>
                <button type="button" role="tab" aria-selected={securityView === 'employees'} onClick={() => setSecurityView('employees')} className={`rounded-lg px-3 py-2 text-sm ${securityView === 'employees' ? 'bg-brand-50 text-brand-700 font-semibold' : 'text-slate-600 hover:bg-slate-50'}`}>员工与角色权限</button>
              </div>
            )}
            {securityView === 'account' ? (
              <>
            <section className="space-y-3 rounded-sm border border-slate-200 p-4">
              <div>
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5"><Lock className="w-4 h-4 text-brand-500" />修改登录密码</h3>
                <p className="mt-1 text-[11px] text-slate-500">新密码需为 8–64 位（不超过 72 字节，中文等字符按 3 字节计），并至少包含一个英文字母和一个数字。修改后所有设备都会退出登录。</p>
              </div>
              {passwordError && <p role="alert" className="text-red-600">{passwordError}</p>}
              {passwordMessage && <p role="status" className="text-emerald-700">{passwordMessage}</p>}
              <form onSubmit={handlePasswordChange} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 sm:col-span-2">当前密码
                  <input required type="password" autoComplete="current-password" value={passwordForm.currentPassword} onChange={(e) => setPasswordForm({ ...passwordForm, currentPassword: e.target.value })} className="w-full h-9 px-2 border rounded-sm bg-white" />
                </label>
                <label className="space-y-1">新密码
                  <input required minLength={8} maxLength={64} type="password" autoComplete="new-password" value={passwordForm.newPassword} onChange={(e) => setPasswordForm({ ...passwordForm, newPassword: e.target.value })} className="w-full h-9 px-2 border rounded-sm bg-white" />
                </label>
                <label className="space-y-1">确认新密码
                  <input required minLength={8} maxLength={64} type="password" autoComplete="new-password" value={passwordForm.confirmPassword} onChange={(e) => setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })} className="w-full h-9 px-2 border rounded-sm bg-white" />
                </label>
                {totpInfo?.totpEnabled && <label className="space-y-1 sm:col-span-2">验证器 6 位动态口令
                  <input required type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={passwordForm.totpCode} onChange={(e) => setPasswordForm({ ...passwordForm, totpCode: e.target.value.replace(/\D/g, '').slice(0, 6) })} className="w-full h-9 px-2 border rounded-sm bg-white font-mono" />
                </label>}
                <div className="sm:col-span-2">
                  <button type="submit" disabled={passwordSaving} className="px-4 py-2 bg-brand-500 text-white rounded-sm disabled:opacity-50">{passwordSaving ? '正在修改…' : '修改密码并退出所有设备'}</button>
                </div>
              </form>
            </section>

            <section className="space-y-3 rounded-sm border border-slate-200 p-4">
              <div>
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5"><Shield className="w-4 h-4 text-brand-500" />TOTP 双重验证（2FA）</h3>
                <p className="mt-1 text-[11px] text-slate-500">可使用 Google Authenticator、微软验证器或 1Password。启用或关闭时都需验证当前密码；关闭后所有设备需要重新登录。</p>
              </div>
              {totpError && <p role="alert" className="text-red-600">{totpError}</p>}
              {totpMessage && <p role="status" className="text-emerald-700">{totpMessage}</p>}
              {totpLoading ? <p className="text-slate-500">正在读取安全状态…</p> : totpInfo?.totpEnabled ? (
                <div className="space-y-3 rounded-sm border border-emerald-200 bg-emerald-50 p-3">
                  <p className="font-medium text-emerald-700">已开启；登录时需要输入 6 位验证器动态口令。</p>
                  <label className="block space-y-1">当前登录密码
                    <input type="password" autoComplete="current-password" value={totpPassword} onChange={(e) => setTotpPassword(e.target.value)} className="w-full max-w-sm h-9 px-2 border rounded-sm bg-white" />
                  </label>
                  <label className="block space-y-1">验证器 6 位动态口令
                    <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={totpCode} onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))} className="w-full max-w-sm h-9 px-2 border rounded-sm bg-white font-mono" />
                  </label>
                  <button type="button" disabled={totpSaving || !totpPassword || totpCode.length !== 6} onClick={() => void handleToggle2fa('disable')} className="px-4 py-2 bg-red-600 text-white rounded-sm disabled:opacity-50">{totpSaving ? '正在处理…' : '关闭双重验证并退出所有设备'}</button>
                </div>
              ) : totpInfo?.qrCodeDataUrl ? (
                <div className="flex flex-wrap items-start gap-4 rounded-sm border bg-slate-50 p-3">
                  <Image src={totpInfo.qrCodeDataUrl} alt="TOTP 双重验证二维码" width={160} height={160} unoptimized className="w-40 h-40 border bg-white p-1 rounded-sm" />
                  <div className="min-w-[240px] flex-1 space-y-3">
                    <p className="text-slate-700">使用验证器扫描二维码，或手动添加下方密钥；输入验证器生成的 6 位口令完成绑定。</p>
                    <p className="break-all font-mono text-[11px] text-slate-500">密钥：{totpInfo.secret}</p>
                    <label className="block space-y-1">当前登录密码
                      <input type="password" autoComplete="current-password" value={totpPassword} onChange={(e) => setTotpPassword(e.target.value)} className="w-full h-9 px-2 border rounded-sm bg-white" />
                    </label>
                    <label className="block space-y-1">验证器 6 位动态口令
                      <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={totpCode} onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))} className="w-full h-9 px-2 border rounded-sm bg-white font-mono" />
                    </label>
                    <button type="button" disabled={totpSaving || !totpPassword || totpCode.length !== 6} onClick={() => void handleToggle2fa('enable')} className="px-4 py-2 bg-brand-500 text-white rounded-sm disabled:opacity-50">{totpSaving ? '正在处理…' : '验证并开启 2FA'}</button>
                  </div>
                </div>
              ) : <p className="text-slate-500">无法读取双重验证状态；请刷新页面后重试。</p>}
            </section>
            <DesktopIdleLockSettings />
              </>
            ) : (
              <div className="space-y-5">
                <RolePermissionsManager currentUser={user} onCurrentUserUpdated={onCurrentUserUpdated} />
                <EmployeeAccountSecurityManager />
              </div>
            )}
          </div>
        )}

        {/* 子页面 1：基础设置 */}
        {sub === 'basic' && (
          <div className="space-y-6">
            <section className="space-y-3">
              <h2 className="text-base font-bold text-slate-800">基础设置 · 店铺信息</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-600">登录主账号（三行登录第 1 行）</span>
                  <input disabled={!isAdmin} value={form.orgAccount || ''} onChange={(e) => setForm({ ...form, orgAccount: e.target.value })} placeholder="请输入主账号标识" className="w-full h-8 px-2.5 border rounded-sm font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-600">主账号绑定邮箱（也可用于登录第 1 行）</span>
                  <input disabled={!isAdmin} type="email" value={form.orgEmail || ''} onChange={(e) => setForm({ ...form, orgEmail: e.target.value })} placeholder="选填，如 boss@example.com" className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-600">店铺名称（打印单据抬头）</span>
                  <input disabled={!canEditSettings} value={form.shopName} onChange={(e) => setForm({ ...form, shopName: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-600">联系电话</span>
                  <input disabled={!canEditSettings} value={form.shopPhone} onChange={(e) => setForm({ ...form, shopPhone: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <label className="md:col-span-2 space-y-1">
                  <span className="text-slate-600">店铺地址</span>
                  <input disabled={!canEditSettings} value={form.shopAddress} onChange={(e) => setForm({ ...form, shopAddress: e.target.value })} className="w-full h-8 px-2.5 border rounded-sm" />
                </label>
                <div className="md:col-span-2 space-y-1.5 pt-1">
                  <span className="text-slate-600 block">店铺 Logo（选填，上传后将显示在系统左上角顶栏，并可在打印模板中使用）</span>
                  {canEditSettings ? (
                    <AttachmentUploader
                      urls={form.shopLogoUrl ? [form.shopLogoUrl] : []}
                      onChange={(urls) => setForm((prev) => ({ ...prev, shopLogoUrl: urls[0] || null }))}
                      label="上传店铺 Logo"
                      maxCount={1}
                    />
                  ) : form.shopLogoUrl ? (
                    <Image src={getImageVariantUrl(form.shopLogoUrl, 128)} alt="店铺Logo" width={64} height={64} unoptimized className="w-16 h-16 rounded-sm border object-contain bg-white p-1" />
                  ) : (
                    <span className="text-slate-400">未上传</span>
                  )}
                </div>
              </div>
              {canEditSettings && (
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" disabled={saving} onClick={() => saveSettings()} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm font-medium">
                    保存店铺信息
                  </button>
                  <button type="button" onClick={() => setSub('print')} className="text-brand-600 hover:underline">
                    打印模板管理请前往「打印设置」→
                  </button>
                </div>
              )}
            </section>

            {canViewAuditLogs && (
              <section className="pt-4 border-t flex items-center justify-between">
                <span className="text-slate-600">查看全员单据、商品、资金及敏感设置操作记录</span>
                <button
                  type="button"
                  onClick={() => setSub('audit')}
                  className="text-brand-600 hover:underline font-medium"
                >
                  前往「操作日志」→
                </button>
              </section>
            )}
          </div>
        )}

        {/* 子页面 2：商品设置 */}
        {sub === 'product' && (
          <div className="space-y-4">
            <h2 className="text-base font-bold text-slate-800">商品设置</h2>
            <div className="grid grid-cols-2 gap-3 max-w-md">
              <label className="space-y-1">
                <span>默认主单位</span>
                <input disabled={!canEditProductSettings} value={form.defaultUnit} onChange={(e) => setForm({ ...form, defaultUnit: e.target.value })} className="w-full h-8 px-2 border rounded-sm" />
              </label>
              <label className="space-y-1">
                <span>自动生成条码前缀</span>
                <input disabled={!canEditProductSettings} value={form.barcodePrefix} maxLength={11} placeholder="690" onChange={(e) => setForm({ ...form, barcodePrefix: e.target.value })} className="w-full h-8 px-2 border rounded-sm font-mono" />
                <span className="block text-xs text-slate-500">最多 11 位（13 位条码至少留 2 位随机数），留空默认 690</span>
              </label>
            </div>
            <label className="flex items-center gap-2"><input type="checkbox" disabled={!canEditProductSettings} checked={form.enableMultiUnit} onChange={(e) => setForm({ ...form, enableMultiUnit: e.target.checked })} className="accent-brand-500" /> 开启多单位换算（如 1箱=12件）</label>
            <label className="flex items-center gap-2"><input type="checkbox" disabled={!canEditProductSettings} checked={form.enableMultiSpec} onChange={(e) => setForm({ ...form, enableMultiSpec: e.target.checked })} className="accent-brand-500" /> 开启多规格管理</label>
            <label className="flex items-center gap-2"><input type="checkbox" disabled={!canEditProductSettings} checked={form.defaultLowStockAlert} onChange={(e) => setForm({ ...form, defaultLowStockAlert: e.target.checked })} className="accent-brand-500" /> 新增商品默认开启库存预警</label>
            {canEditProductSettings && <button type="button" onClick={() => saveSettings()} className="px-5 py-1.5 bg-brand-500 text-white rounded-sm">保存商品设置</button>}

            <div className="pt-4 mt-2 border-t border-slate-200 max-w-xl">
              <div className="p-4 rounded-lg border border-slate-200 bg-slate-50/70 space-y-2.5">
                <div className="font-semibold text-slate-800">存量商品库存预警一键开关</div>
                <p className="text-xs text-slate-500 leading-5">
                  上方「新增商品默认开启库存预警」仅对新建商品生效；如需对现有全部在售商品统一开启或关闭库存预警，可点击下方按钮一键批量操作（保留各商品原预警下限值，也可在「商品列表」勾选指定商品后批量操作）。
                </p>
                {canBatchToggleStockAlert ? (
                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      disabled={stockAlertBusy !== null}
                      onClick={() => void handleBatchStockAlert(true)}
                      className="px-4 py-1.5 rounded-sm bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium disabled:opacity-50"
                    >
                      {stockAlertBusy === 'enable' ? '正在开启…' : '一键全部开启预警'}
                    </button>
                    <button
                      type="button"
                      disabled={stockAlertBusy !== null}
                      onClick={() => void handleBatchStockAlert(false)}
                      className="px-4 py-1.5 rounded-sm border border-rose-300 bg-white hover:bg-rose-50 text-rose-600 text-xs font-medium disabled:opacity-50"
                    >
                      {stockAlertBusy === 'disable' ? '正在关闭…' : '一键全部关闭预警'}
                    </button>
                  </div>
                ) : (
                  <div className="text-xs text-amber-700">当前账号缺少「商品修改」权限，暂不可批量调整存量商品库存预警。</div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 子页面 3：客户/供应商设置 */}
        {sub === 'partner' && (
          <div className="space-y-5 max-w-xl">
            <h2 className="text-base font-bold text-slate-800">客户/供应商设置</h2>

            <div className="p-5 bg-slate-50/70 border border-slate-200 rounded-lg space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="sm:w-36 text-slate-700 font-medium shrink-0">默认零售客户名称</label>
                <input
                  disabled={!canEditSettings}
                  value={form.defaultCustomerName}
                  onChange={(e) => setForm({ ...form, defaultCustomerName: e.target.value })}
                  placeholder="例如：零售客户"
                  className="flex-1 h-9 px-3 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                />
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="sm:w-36 text-slate-700 font-medium shrink-0">默认批发客户名称</label>
                <input
                  disabled={!canEditSettings}
                  value={form.defaultWholesaleCustomerName ?? '批发客户'}
                  onChange={(e) => setForm({ ...form, defaultWholesaleCustomerName: e.target.value })}
                  placeholder="例如：批发客户"
                  className="flex-1 h-9 px-3 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                />
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="sm:w-36 text-slate-700 font-medium shrink-0">默认账期</label>
                <input
                  disabled={!canEditSettings}
                  value={form.defaultPaymentTerms}
                  onChange={(e) => setForm({ ...form, defaultPaymentTerms: e.target.value })}
                  placeholder="例如：月结30天、季结、15天"
                  className="flex-1 h-9 px-3 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                />
              </div>

              <div className="pt-2 border-t border-slate-200">
                <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                  <input
                    type="checkbox"
                    disabled={!canEditSettings}
                    checked={form.enableCreditLimitWarn}
                    onChange={(e) => setForm({ ...form, enableCreditLimitWarn: e.target.checked })}
                    className="accent-brand-500"
                  />
                  <span>客户赊销欠款超过授信额度时在首页与开单页标红提醒</span>
                </label>
              </div>
              <div className="pt-2 border-t border-slate-200">
                <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                  <input
                    type="checkbox"
                    disabled={!canEditSettings}
                    checked={form.showUnpaidSalesOrders ?? false}
                    onChange={(e) => setForm({ ...form, showUnpaidSalesOrders: e.target.checked })}
                    className="accent-brand-500"
                  />
                  <span>客户详情页显示未结销售单（默认关闭）</span>
                </label>
              </div>
            </div>

            {canEditSettings && (
              <button
                type="button"
                disabled={saving}
                onClick={() => saveSettings()}
                className="px-6 py-2 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
              >
                {saving ? '保存中...' : '保存往来设置'}
              </button>
            )}
          </div>
        )}

        {/* 子页面 4：单据设置（严格落实全部实用开关，对标截图1） */}
        {sub === 'order' && (
          <div className="space-y-5">
            <h2 className="text-base font-bold text-slate-800">单据设置</h2>

            <div className="space-y-2.5">
              <div className="font-semibold text-slate-700">报价设置</div>
              <div className="flex flex-wrap items-center gap-4">
                <span className="text-slate-500">报价参考：</span>
                {([
                  ['LATEST', '最新报价'],
                  ['COST', '成本价'],
                  ['PURCHASE', '进货价'],
                  ['HISTORY_RANGE', '历史最高价/最低价'],
                ] as const).map(([val, lbl]) => (
                  <label key={val} className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="priceRefMode"
                      disabled={!canEditSettings}
                      checked={form.priceRefMode === val}
                      onChange={() => setForm({ ...form, priceRefMode: val })}
                      className="accent-brand-500"
                    />
                    <span>{lbl}</span>
                  </label>
                ))}
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.autoFillCustomerPrice} onChange={(e) => setForm({ ...form, autoFillCustomerPrice: e.target.checked })} className="accent-brand-500" />
                管理客户报价，并在销售时自动带出客户最新报价和折扣
              </label>
            </div>

            <div className="space-y-3 pt-2 border-t">
              <div className="font-semibold text-slate-700">单据偏好设置</div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditAnySettings} checked={form.allowNegativeStock} onChange={(e) => setForm({ ...form, allowNegativeStock: e.target.checked })} className="accent-brand-500 mt-0.5" />
                <div>
                  <div>允许负库存</div>
                  <div className="text-[11px] text-slate-400">勾选后，商品库存为负也可继续销售开单，适用于先卖货后补录进货单的批发场景</div>
                </div>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.enableLineDiscount} onChange={(e) => setForm({ ...form, enableLineDiscount: e.target.checked })} className="accent-brand-500" />
                启用单行折扣
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.warnBelowPurchasePrice} onChange={(e) => setForm({ ...form, warnBelowPurchasePrice: e.target.checked })} className="accent-brand-500" />
                销售开单，价格低于进货价提醒
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditAnySettings} checked={form.mergeSameProductOnScan} onChange={(e) => setForm({ ...form, mergeSameProductOnScan: e.target.checked })} className="accent-brand-500" />
                扫码商品条形码时，若商品相同时，进行合并（默认开）
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.defaultFullPayment} onChange={(e) => setForm({ ...form, defaultFullPayment: e.target.checked })} className="accent-brand-500" />
                销售/进货本次收付款默认全额（默认关，留空为 0 便于赊销挂账）
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.showProfitOnSalesOrder} onChange={(e) => setForm({ ...form, showProfitOnSalesOrder: e.target.checked })} className="accent-brand-500" />
                销售单显示商品毛利润（仅管理员生效，默认关）
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" disabled={!isAdmin} checked={form.showPurchasePriceInQuickPrice !== false} onChange={(e) => setForm({ ...form, showPurchasePriceInQuickPrice: e.target.checked })} className="accent-brand-500 mt-0.5" />
                <div>
                  <div>快速查价显示进货价（仅老板）</div>
                  <div className="text-[11px] text-slate-400">关闭后，老板在快速查价里也不显示进货价，方便当着客户面查价（其他页面的进货价权限不受影响）</div>
                </div>
              </label>
              <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50 p-3">
                <div className="font-medium text-slate-700">销售开单价格提示显示内容</div>
                <div className="text-[11px] text-slate-500">单价旁的信息按钮显示哪些参考价；进货价仍仅管理员可见。</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {SALES_PRICE_HINT_OPTIONS.map(({ key, label }) => (
                    <label key={key} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canEditProductSettings}
                        checked={(form.salesPriceHintFields ?? DEFAULT_SALES_PRICE_HINT_FIELDS).includes(key)}
                        onChange={(event) => {
                          const current = form.salesPriceHintFields ?? [...DEFAULT_SALES_PRICE_HINT_FIELDS];
                          const next = event.target.checked
                            ? [...current, key]
                            : current.filter((field) => field !== key);
                          setForm({ ...form, salesPriceHintFields: next });
                        }}
                        className="accent-brand-500"
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.enableMultiSpecBatch} onChange={(e) => setForm({ ...form, enableMultiSpecBatch: e.target.checked })} className="accent-brand-500" />
                多规格商品支持批量选择（默认开）
              </label>

              <div className="space-y-1.5">
                <div className="text-slate-700">销售单抹零规则：</div>
                <div className="flex flex-wrap gap-4 pl-2">
                  {([
                    ['NONE', '不抹零'],
                    ['DROP_FEN', '抹分'],
                    ['DROP_JIAO', '抹角'],
                    ['ROUND_YUAN', '四舍五入到元'],
                  ] as const).map(([val, lbl]) => (
                    <label key={val} className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input type="radio" name="roundingRule" disabled={!canEditSettings} checked={form.roundingRule === val} onChange={() => setForm({ ...form, roundingRule: val })} className="accent-brand-500" />
                      <span>{lbl}</span>
                    </label>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditAnySettings} checked={form.autoCreateProduct} onChange={(e) => setForm({ ...form, autoCreateProduct: e.target.checked })} className="accent-brand-500" />
                开单时，支持自动新增商品（默认开）
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={!canEditSettings} checked={form.priceIncludesTax} onChange={(e) => setForm({ ...form, priceIncludesTax: e.target.checked })} className="accent-brand-500" />
                开单时，商品价格包含税额（默认开）
              </label>
            </div>

            {canEditAnySettings && (
              <button type="button" disabled={saving} onClick={() => saveSettings()} className="px-6 py-2 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium">
                {saving ? '保存中...' : '保存单据设置'}
              </button>
            )}
          </div>
        )}

        {/* 子页面 5：打印设置（可视化打印模板中心；单据抬头自动读取基础设置店铺信息，印章/图片可在模板内直接添加） */}
        {sub === 'print' && (
          <div className="space-y-4">
            <h2 className="text-base font-bold text-slate-800 flex items-center gap-1.5">
              <Printer className="w-4 h-4 text-brand-500" /> 打印设置
            </h2>

            {/* 可视化打印模板中心 */}
            <section className="pt-2">
              {!canManagePrintTemplates && (
                <div className="mb-3 p-3 bg-slate-50 border rounded-sm text-slate-500">
                  当前账号没有「管理打印模板与印章」权限，打印模板仅供查看，不能新增、编辑、设为默认或删除。
                </div>
              )}
              <PrintTemplatesManager shopLogoUrl={form.shopLogoUrl} shopStampUrl={form.shopStampUrl} canManagePrintTemplates={canManagePrintTemplates} />
            </section>
            <PaperPrinterSettings />
          </div>
        )}

        {/* 子页面 6：通用设置（对标截图1底部） */}
        {sub === 'general' && (
          <div className="space-y-5">
            <h2 className="text-base font-bold text-slate-800">通用设置</h2>
            <section className="max-w-lg rounded-sm border border-slate-200 bg-slate-50 p-3" data-current-version={serverVersion || undefined}>
              <div className="flex items-center justify-between gap-3">
                <span className="font-semibold text-slate-700">当前版本</span>
                <span className="font-mono text-slate-800">{serverVersionLoading ? '读取中…' : serverVersion ? `v${serverVersion}` : '暂不可用'}</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">显示当前连接的服务端版本；Windows 客户端与服务器使用同一版本号。</p>
            </section>
            {/* 界面字体大小自定义调节（所有角色均可按个人屏幕习惯调节，等比缩放不越界，不影响打印尺寸） */}
            <div className="space-y-2 pb-4 border-b border-slate-200 max-w-lg">
              <div className="font-semibold text-slate-800">界面字体大小（本机实时生效）</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {([
                  [14, '紧凑 (14px)'],
                  [16, '标准 (16px)'],
                  [18, '较大 (18px)'],
                  [20, '大号 (20px)'],
                ] as const).map(([px, label]) => (
                  <button
                    key={px}
                    type="button"
                    onClick={() => applyUiFontPx(px)}
                    className={`py-2 px-3 rounded-sm border text-center font-medium transition ${
                      uiFontPx === px
                        ? 'border-brand-500 bg-brand-50 text-brand-700'
                        : 'border-slate-200 hover:border-brand-300 text-slate-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="text-[11px] text-slate-400">
                所有按钮、表格与输入框会随字号等比例自适应放大，防止遮挡越界；且不会改变打印单据的真实毫米尺寸。
              </div>
            </div>

            <div className="space-y-4 max-w-sm">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">价格小数位设置</span>
                  <select
                    disabled={!canEditAnySettings}
                    value={form.priceDecimals}
                    onChange={(e) => setForm({ ...form, priceDecimals: Number(e.target.value) })}
                    className="h-8 w-20 px-2 border rounded-sm bg-white"
                  >
                    {[0, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </div>
                <div className="text-[11px] text-slate-400">商品价格及金额显示支持的小数位数</div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">数量小数位设置</span>
                  <select
                    disabled={!canEditAnySettings}
                    value={form.qtyDecimals}
                    onChange={(e) => setForm({ ...form, qtyDecimals: Number(e.target.value) })}
                    className="h-8 w-20 px-2 border rounded-sm bg-white"
                  >
                    {[0, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </div>
                <div className="text-[11px] text-slate-400">开单数量及库存支持的小数位数</div>
              </div>
            </div>
            {canEditAnySettings && (
              <button type="button" disabled={saving} onClick={() => saveSettings()} className="px-6 py-2 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium">
                保存通用设置
              </button>
            )}
          </div>
        )}

        {/* 子页面：系统操作日志（仅管理员及经授权人员可见） */}
        {sub === 'audit' && canViewAuditLogs && (
          <AuditLogsView />
        )}

        {sub === 'notifications' && isAdmin && <NotificationCenter />}
        {sub === 'devices' && isAdmin && <DeviceSessionsManager />}

        {/* 子页面 7：系统初始化及全量备份恢复 */}
        {sub === 'init' && (
          <div className="space-y-5 max-w-2xl">
            <h2 className="text-base font-bold text-red-700 flex items-center gap-1.5">
              <RotateCcw className="w-4 h-4" /> 系统初始化
            </h2>

            {!isAdmin ? (
              <div className="p-4 bg-amber-50 border border-amber-200 text-amber-800 rounded-sm">
                仅管理员（老板）可执行系统初始化与全量数据备份。
              </div>
            ) : initGateChecking ? (
              <div className="py-12 text-center text-slate-400">正在检查系统初始化授权状态...</div>
            ) : initAccessDenied ? (
              <div className="p-4 bg-amber-50 border border-amber-200 text-amber-800 rounded-sm">
                当前账号已无管理员权限，不能进入系统初始化与全量备份。
              </div>
            ) : !initAuthorized ? (
              <form
                onSubmit={handleSystemInitReauthSubmit}
                className="max-w-md mx-auto mt-6 p-6 bg-white border border-slate-200 rounded-xl shadow-xs space-y-4"
              >
                <div className="flex items-center gap-2.5 text-slate-800">
                  <div className="w-9 h-9 rounded-lg bg-brand-50 text-brand-600 flex items-center justify-center shrink-0">
                    <Lock className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="font-bold text-sm">系统初始化管理员验证</div>
                    <div className="text-[11px] text-slate-500">
                      进入「系统初始化」前需验证登录密码{initHasTotp ? '及 2FA 动态口令' : ''}；闲置 1 分钟后需重新验证，备份/恢复/初始化执行期间暂停计时
                    </div>
                  </div>
                </div>

                {initReauthError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm text-xs">
                    {initReauthError}
                  </div>
                )}

                <label className="block space-y-1">
                  <span className="text-slate-600 font-medium">管理员登录密码 *</span>
                  <input
                    type="password"
                    required
                    autoFocus
                    autoComplete="current-password"
                    value={initReauthPassword}
                    onChange={(e) => setInitReauthPassword(e.target.value)}
                    placeholder="请输入当前账号登录密码"
                    className="w-full h-9 px-3 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
                  />
                </label>

                {initHasTotp && (
                  <label className="block space-y-1">
                    <span className="text-brand-700 font-medium flex items-center gap-1">
                      <KeyRound className="w-3.5 h-3.5" /> 2FA 双重验证 6 位动态口令 *
                    </span>
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      value={initReauthTotp}
                      onChange={(e) => setInitReauthTotp(e.target.value)}
                      placeholder="请输入验证器 6 位数字"
                      className="w-full h-9 px-3 border border-brand-300 rounded-sm font-mono tracking-[0.35em] text-center focus:border-brand-500 focus:outline-hidden"
                    />
                  </label>
                )}

                <button
                  type="submit"
                  disabled={initReauthSubmitting}
                  className="w-full py-2 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {initReauthSubmitting ? '正在验证身份...' : '验证并进入'}
                </button>
              </form>
            ) : (
              <>
                <div className="p-4 bg-red-50 border border-red-200 rounded-lg space-y-2 text-red-800">
                  <div className="font-bold flex items-center gap-1.5 text-sm">
                    <AlertTriangle className="w-4 h-4 shrink-0" /> 危险操作提示：仅初始化当前主账号（{form.orgAccount || '当前账套'}），绝不影响其他主账号
                  </div>
                  <ul className="list-disc pl-5 space-y-1 text-xs leading-5">
                    <li><strong>将被彻底清空并重置</strong>：当前主账号下的全部销售单、退货单、报价单、进货单、商品档案与多规格、客户与历史报价、供应商、库存流水、盘点单、资金收付款流水、核销记录、单据流水号，以及<strong>全部系统设置与打印模板（恢复出厂默认）</strong>。</li>
                    <li><strong>仅保留登录必需项</strong>：当前主账号标识、绑定邮箱、员工登录账号、角色权限与 2FA 安全配置保持不变；资金账户余额归零并重建默认「零售客户」；其他独立主账号的数据与设置完全隔离不受任何影响。</li>
                  </ul>
                </div>

                {initError && (
                  <div className="p-3 bg-red-50 border border-red-300 text-red-700 rounded-sm font-medium">
                    {initError}
                  </div>
                )}

                {initSuccess && (
                  <div className="p-3 bg-emerald-50 border border-emerald-300 text-emerald-700 rounded-sm font-medium flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" /> {initSuccess}
                  </div>
                )}

                <div className="p-4 border border-slate-200 rounded-lg space-y-4 bg-white">
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2">
                    <div className="font-bold text-amber-900 flex items-center gap-1.5"><Upload className="w-4 h-4" /> 从全量备份恢复</div>
                    <p className="text-xs leading-5 text-amber-900">
                      导入会替换当前账套的商品、往来单位、单据、库存/资金流水、系统设置和打印模板；员工账号、角色权限、登录密码、2FA 与审计历史不会被备份覆盖。只接受当前账套标识匹配的嘉恒进销存全量 JSON 备份。JSON 不包含 uploads 目录中的图片/附件实体，跨设备迁移还需单独备份该目录。
                    </p>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-slate-700">全量备份文件 (.json)</span>
                      <input
                        type="file"
                        accept=".json,application/json"
                        disabled={restoreWorking}
                        onChange={(e) => {
                          setRestoreFile(e.target.files?.[0] || null);
                          setRestoreError('');
                          setRestoreSuccess('');
                          setRestoreAck(false);
                        }}
                        className="block w-full text-xs file:mr-3 file:rounded-sm file:border-0 file:bg-white file:px-3 file:py-2 file:text-slate-700"
                      />
                    </label>
                    {restoreFile && <div className="text-[11px] text-slate-600">已选择：{restoreFile.name}（{(restoreFile.size / 1024 / 1024).toFixed(2)} MB）</div>}
                    <label className="flex items-start gap-2 cursor-pointer text-xs font-medium text-red-700">
                      <input
                        type="checkbox"
                        checked={restoreAck}
                        onChange={(e) => setRestoreAck(e.target.checked)}
                        className="mt-0.5 accent-red-600"
                      />
                      <span>我已确认导入会覆盖当前账套的业务数据和系统设置，并且选中的是当前账套备份</span>
                    </label>
                    {restoreError && <div className="p-2 bg-red-50 border border-red-200 text-red-700 rounded-sm text-xs">{restoreError}</div>}
                    {restoreSuccess && <div className="p-2 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-sm text-xs">{restoreSuccess}</div>}
                    <button
                      type="button"
                      disabled={restoreWorking || !restoreFile || !restoreAck}
                      onClick={() => {
                        setRestoreError('');
                        setShowRestoreConfirmModal(true);
                      }}
                      className="px-4 py-2 bg-amber-700 hover:bg-amber-800 text-white rounded-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <Upload className="w-4 h-4" /> 选择备份并恢复
                    </button>
                  </div>

                  <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                    <input
                      type="checkbox"
                      checked={keepPrintTemplates}
                      onChange={(e) => setKeepPrintTemplates(e.target.checked)}
                      className="accent-brand-500"
                    />
                    <span>仅保留已自定义的打印模板（默认不勾选，初始化会将打印模板一并恢复为默认状态）</span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer text-red-700 font-medium">
                    <input
                      type="checkbox"
                      checked={initAck}
                      onChange={(e) => setInitAck(e.target.checked)}
                      className="accent-red-600"
                    />
                    <span>我已确认：仅初始化当前主账号，清空业务数据并将系统设置与打印模板恢复默认</span>
                  </label>

                  <div className="flex flex-wrap items-center gap-3 pt-2 border-t">
                    <button
                      type="button"
                      disabled={initWorking}
                      onClick={async () => {
                        if (initWorkingRef.current) return;
                        initWorkingRef.current = true;
                        setInitWorking(true);
                        setInitSuccess('');
                        try {
                          const ok = await downloadSystemBackup();
                          if (ok) setInitSuccess('全量备份文件已生成并开始下载。');
                        } finally {
                          initWorkingRef.current = false;
                          setInitWorking(false);
                        }
                      }}
                      className="px-4 py-2 border border-brand-500 text-brand-600 hover:bg-brand-50 rounded-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <Download className="w-4 h-4" /> 仅下载全量备份 (.json)
                    </button>

                    <button
                      type="button"
                      disabled={initWorking || !initAck}
                      onClick={() => {
                        setInitError('');
                        setShowInitConfirmModal(true);
                      }}
                      className="px-5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                    >
                      <RotateCcw className="w-4 h-4" /> 执行系统初始化
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* 系统初始化删除前备份询问弹窗 */}
      {showInitConfirmModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-red-600 text-white flex items-center justify-between">
              <span className="font-semibold text-sm flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" /> 删除前确认：是否先生成备份数据？
              </span>
              <button type="button" disabled={initWorking} onClick={() => setShowInitConfirmModal(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-slate-700 leading-5">
                <strong>即将初始化当前主账号：清空全部业务数据，并将系统设置与打印模板恢复至初始默认状态</strong>（其他主账号不受影响）。
                为防止误删，建议先生成一份全量 JSON 备份文件下载到本机留存。
              </p>

              {initError && (
                <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm">
                  {initError}
                </div>
              )}

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={initWorking}
                  onClick={() => executeSystemInit(true)}
                  className="w-full py-2.5 px-4 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  {initWorking ? '正在备份并初始化...' : '先生成并下载备份数据，再清空初始化（推荐）'}
                </button>

                <button
                  type="button"
                  disabled={initWorking}
                  onClick={() => executeSystemInit(false)}
                  className="w-full py-2 px-4 border border-red-300 text-red-600 hover:bg-red-50 rounded-sm font-medium disabled:opacity-50"
                >
                  不备份，直接清空全部数据并初始化
                </button>

                <button
                  type="button"
                  disabled={initWorking}
                  onClick={() => setShowInitConfirmModal(false)}
                  className="w-full py-2 px-4 border border-slate-200 text-slate-600 hover:bg-slate-50 rounded-sm"
                >
                  取消操作
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showRestoreConfirmModal && (
        <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-lg overflow-hidden text-xs">
            <div className="px-4 py-3 bg-amber-700 text-white flex items-center justify-between">
              <span className="font-semibold text-sm flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" /> 最终确认：覆盖当前账套并恢复备份
              </span>
              <button type="button" disabled={restoreWorking} onClick={() => setShowRestoreConfirmModal(false)} aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-slate-700 leading-5">
                即将导入 <strong>{restoreFile?.name || '所选备份文件'}</strong>。该操作会在一个数据库事务内清除并替换当前账套业务数据、系统设置和打印模板；如果校验或导入失败，数据库会回滚到原状态。员工账号、权限和 2FA 不会被备份修改。确认继续？
              </p>
              {restoreError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm">{restoreError}</div>}
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={restoreWorking}
                  onClick={importSystemBackup}
                  className="w-full py-2.5 px-4 bg-amber-700 hover:bg-amber-800 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {restoreWorking ? '正在恢复备份...' : '确认覆盖恢复'}
                </button>
                <button
                  type="button"
                  disabled={restoreWorking}
                  onClick={() => setShowRestoreConfirmModal(false)}
                  className="w-full py-2 px-4 border border-slate-200 text-slate-600 hover:bg-slate-50 rounded-sm"
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
