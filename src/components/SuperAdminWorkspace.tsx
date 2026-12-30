'use client';

import { appAlert, appConfirm, appPrompt } from '@/lib/app-dialog';
import { useCallback, useEffect, useRef, useState } from 'react';
import { navigateWithFullReload } from '@/lib/full-page-navigation';
import { useSessionGuard } from '@/lib/use-session-guard';
import Image from 'next/image';
import {
  Bell,
  Building2,
  CheckCircle2,
  Copy,
  KeyRound,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  Users,
  X,
  FileText,
  DatabaseBackup,
  Globe2,
  Settings2,
  SlidersHorizontal,
  Server,
  ZoomIn,
  ZoomOut,
  RotateCcw,
} from 'lucide-react';
import { InviteCodePanel } from '@/components/superadmin/InviteCodePanel';
import { ServerUpdateButton } from '@/components/ServerUpdateButton';
import { markSkipNextPageHideLogout } from '@/lib/app-update-check';
import { SuperAdminReauthDialog } from '@/components/superadmin/SuperAdminReauthDialog';
import { TenantBackupPanel } from '@/components/superadmin/TenantBackupPanel';
import { IpDatabaseManager } from '@/components/modules/IpDatabaseManager';
import { PlatformNotificationCenter } from '@/components/superadmin/PlatformNotificationCenter';
import { PlatformBackupSettings } from '@/components/superadmin/PlatformBackupSettings';

import { getAuditActionLabel } from '@/lib/audit-action-labels';
import { formatBusinessDateTime } from '@/lib/business-date';

/**
 * v2.2.05：审计日志的「时间」列按北京时间（UTC+8）展示。
 * 旧写法 `l.createdAt.slice(0, 16).replace('T', ' ')` 直接切 ISO 字符串，切出来的是 **UTC**：
 * 北京时间 00:00–07:59 的操作会被显示成前一天的 16:00–23:59，翻日志查「早上谁改的」会找错天。
 * 与邀请码、导出文件名等其它业务时间同一口径（`src/lib/business-date.ts`）；
 * 极端情况下解析不了的值（空串 / 脏数据）回退到原来的切片，至少不把整行变成空白。
 */
function formatAuditLogTime(value: string): string {
  return formatBusinessDateTime(value) || (value || '').slice(0, 16).replace('T', ' ');
}

interface SuperAdminWorkspaceProps {
  initialAdmin: {
    id: string;
    username: string;
    name: string;
  };
}

interface TenantRow {
  id: string;
  accountCode: string;
  email: string | null;
  shopName: string;
  schemaName: string;
  isOwner: boolean;
  isActive: boolean;
  remark?: string;
  userCount?: number;
  createdAt: string;
}

interface TenantUserRow {
  id: string;
  username: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: 'ADMIN' | 'STAFF';
  roleLabel: string;
  isActive: boolean;
  totpEnabled: boolean;
  createdAt: string;
}

interface AuditLogRow {
  id: string;
  username: string;
  action: string;
  ipAddress: string;
  summary: string;
  createdAt: string;
}

const TEMP_PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const TEMP_PASSWORD_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const TEMP_PASSWORD_DIGITS = '23456789';
const TEMP_PASSWORD_SYMBOLS = '!@#$%';
/** 15 个字母 + 8 个数字 + 5 个符号，共 56 个可选字符；去掉了易混的 I/O/0/1/l/o */
const TEMP_PASSWORD_CHARS = TEMP_PASSWORD_UPPER + TEMP_PASSWORD_LOWER + TEMP_PASSWORD_DIGITS + TEMP_PASSWORD_SYMBOLS;
export const TEMP_PASSWORD_LENGTH = 12;

/** 取 CSPRNG（浏览器 `window.crypto`，Node 20+ 的 `globalThis.crypto`）；拿不到就报错，绝不退回 Math.random。 */
function webCryptoApi(): Crypto {
  const api = typeof window !== 'undefined' ? window.crypto : globalThis.crypto;
  if (!api || typeof api.getRandomValues !== 'function') {
    throw new Error('当前环境不支持安全随机数（crypto.getRandomValues），无法生成临时密码');
  }
  return api;
}

/**
 * v2.1.85：临时密码改用 `crypto.getRandomValues` 生成，不再用 `Math.random()`。
 *
 * `Math.random()` 是可预测的伪随机（V8 的 xorshift128+，拿到少量输出就能推算出后续序列），而这个串会进
 * 剪贴板、被截图发微信、写进值班记录，等于是给超管账号设的新密码——谁预测到就能直接登进去。
 * 采样用拒绝采样（rejection sampling）兜掉取模偏置：`0x100000000 % 56 !== 0` 时直接 `% 56` 会让前几个字符
 * 出现概率略高；只接受 `< floor(2^32 / 56) * 56` 的取值，分布才是平的。
 * 另外固定抽一枚大写/小写/数字/符号再洗牌，保证生成结果一定满足「至少一个字母和一个数字」的密码策略。
 */
function randomInts(count: number, max: number): number[] {
  const api = webCryptoApi();
  const limit = Math.floor(0x100000000 / max) * max;
  const buffer = new Uint32Array(1);
  const out: number[] = [];
  while (out.length < count) {
    api.getRandomValues(buffer);
    if (buffer[0] < limit) out.push(buffer[0] % max);
  }
  return out;
}

function pickRandom(pool: string): string {
  return pool[randomInts(1, pool.length)[0]];
}

export function generateStrongTempPassword(): string {
  const chars = [
    pickRandom(TEMP_PASSWORD_UPPER),
    pickRandom(TEMP_PASSWORD_LOWER),
    pickRandom(TEMP_PASSWORD_DIGITS),
    pickRandom(TEMP_PASSWORD_SYMBOLS),
  ];
  while (chars.length < TEMP_PASSWORD_LENGTH) chars.push(pickRandom(TEMP_PASSWORD_CHARS));
  // Fisher–Yates 洗牌（同样用 CSPRNG），避免固定位置永远是某一类字符
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInts(1, i + 1)[0];
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function SuperAdminWorkspace({ initialAdmin }: SuperAdminWorkspaceProps) {
  useSessionGuard({ logoutOnPageHide: true });
  useEffect(() => {
    const onReloadShortcut = (e: KeyboardEvent) => {
      if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
        markSkipNextPageHideLogout();
      }
    };
    window.addEventListener('keydown', onReloadShortcut, true);
    return () => window.removeEventListener('keydown', onReloadShortcut, true);
  }, []);
  const [tab, setTab] = useState<'tenants' | 'backups' | 'platform-settings' | 'notifications' | 'ipdb' | 'security' | 'audit'>('tenants');
  const [adminName, setAdminName] = useState(initialAdmin.name);
  const [notice, setNotice] = useState('');

  // 主账号与注册开关状态
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [allowReg, setAllowReg] = useState(false);
  const [requireInvite, setRequireInvite] = useState(false);
  // v1.52：删除账套需验证超管密码与 2FA
  const [deleteTarget, setDeleteTarget] = useState<TenantRow | null>(null);
  const [deleteConfirmCode, setDeleteConfirmCode] = useState('');
  const [keepFinalBackup, setKeepFinalBackup] = useState(true);
  const [loadingTenants, setLoadingTenants] = useState(true);
  const [savingSwitch, setSavingSwitch] = useState(false);

  // 手动添加主账号弹窗
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  /** v2.1.94：新建主账号与启用/停用的同步防重入锁键（同一账套/同一表单只允许一个在飞） */
  const tenantBusyRef = useRef(false);
  const [createForm, setCreateForm] = useState({
    accountCode: '',
    email: '',
    shopName: '',
    adminUsername: 'admin',
    adminName: '管理员',
    adminPassword: '',
  });

  // 查看指定主账号下用户 & 密码找回/强制修改弹窗
  const [inspectTenant, setInspectTenant] = useState<TenantRow | null>(null);
  const [tenantUsers, setTenantUsers] = useState<TenantUserRow[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  /** v2.1.95：主账号用户列表的请求序号 + AbortController。连点两个主账号时，先发的慢响应
   *  后回来会把「B 的主账号」面板写成 A 的用户列表（或把 A 的错误提示弹在 B 上）。 */
  const tenantUsersSeq = useRef(0);
  const tenantUsersAbortRef = useRef<AbortController | null>(null);
  const inspectTenantIdRef = useRef<string | null>(null);
  // v2.1.99：卸载时作废主账号用户列表的在途请求
  useEffect(() => () => {
    tenantUsersSeq.current += 1;
    tenantUsersAbortRef.current?.abort();
    tenantUsersAbortRef.current = null;
    inspectTenantIdRef.current = null;
  }, []);
  const [resetTarget, setResetTarget] = useState<TenantUserRow | null>(null);
  const [newPasswordInput, setNewPasswordInput] = useState('');
  const [resettingPwd, setResettingPwd] = useState(false);
  // v2.2.38：超管高危操作（停用/启用账套、强制重置密码、解绑 2FA、启停子账号）
  // 统一先过 SuperAdminReauthDialog，提交超级管理员密码（及 2FA）后再发请求。
  const [tenantReauth, setTenantReauth] = useState<
    | { kind: 'toggle_tenant'; tenant: TenantRow }
    | { kind: 'reset_password'; tenantId: string; userId: string; username: string; newPassword: string }
    | { kind: 'reset_2fa' | 'toggle_active'; tenant: TenantRow; user: TenantUserRow }
    | { kind: 'create_tenant'; form: typeof createForm }
    | { kind: 'platform_settings'; allowPublicRegistration: boolean; requireInviteCode: boolean }
    | { kind: 'edit_remark'; tenant: TenantRow; remark: string }
    | null
  >(null);

  // 自身安全设置与审计日志
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; qrCodeDataUrl: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [twoFaCode, setTwoFaCode] = useState('');
  // v2.1.55：开关超管 2FA 需同时提供当前登录密码（不保存到任何本地存储）
  const [totpPassword, setTotpPassword] = useState('');
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);
  const [pwdForm, setPwdForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [savingSelf, setSavingSelf] = useState(false);
  const [quickActionUserId, setQuickActionUserId] = useState<string | null>(null);
  const [togglingSelf2fa, setTogglingSelf2fa] = useState(false);
  const [hasDesktopTitleBar, setHasDesktopTitleBar] = useState(false);
  const [desktopMenuOpen, setDesktopMenuOpen] = useState(false);
  const desktopMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setHasDesktopTitleBar(Boolean(window.erpDesktop?.hasCustomTitleBar));
  }, []);

  useEffect(() => {
    if (!desktopMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (desktopMenuRef.current && !desktopMenuRef.current.contains(event.target as Node)) {
        setDesktopMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDesktopMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [desktopMenuOpen]);
  // v2.1.96：超管控制台四个写操作（强制改密、主账号快捷操作、改自己的密码、开关 2FA）共用的同步闩。
  // 旧代码判的都是 state，而且 `handleUserQuickAction` 先 await appConfirm 才 set，同一 tick 的第二次点击照样发出去。
  const superAdminBusyRef = useRef(false);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current); }, []);
  function flash(msg: string) {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => { setNotice(''); noticeTimerRef.current = null; }, 3500);
  }

  const tenantsSeqRef = useRef(0);
  const tenantsAbortRef = useRef<AbortController | null>(null);
  const securitySeqRef = useRef(0);
  const securityAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    tenantsSeqRef.current += 1;
    tenantsAbortRef.current?.abort();
    tenantsAbortRef.current = null;
    securitySeqRef.current += 1;
    securityAbortRef.current?.abort();
    securityAbortRef.current = null;
  }, []);

  const loadTenants = useCallback(async () => {
    const seq = ++tenantsSeqRef.current;
    tenantsAbortRef.current?.abort();
    const controller = new AbortController();
    tenantsAbortRef.current = controller;
    setLoadingTenants(true);
    try {
      const res = await fetch('/api/tenants', { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== tenantsSeqRef.current) return;
      if (res.ok) {
        setTenants(d.tenants || []);
        setAllowReg(Boolean(d.platformSetting?.allowPublicRegistration));
        setRequireInvite(Boolean(d.platformSetting?.requireInviteCode));
      } else {
        appAlert(d.error || '读取主账号列表失败');
      }
    } catch {
      if (controller.signal.aborted || seq !== tenantsSeqRef.current) return;
      appAlert('读取主账号列表失败，请检查服务器连接');
    } finally {
      if (seq === tenantsSeqRef.current) setLoadingTenants(false);
    }
  }, []);

  const loadSecurity = useCallback(async () => {
    const seq = ++securitySeqRef.current;
    securityAbortRef.current?.abort();
    const controller = new AbortController();
    securityAbortRef.current = controller;
    try {
      const res = await fetch('/api/superadmin/security', { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== securitySeqRef.current) return;
      if (!res.ok) {
        appAlert(d.error || '读取安全信息失败');
        return;
      }
      if (d.admin?.name) setAdminName(d.admin.name);
      setTotpEnabled(Boolean(d.admin?.totpEnabled));
      setTotpSetup(d.totpSetup || null);
      setAuditLogs(d.auditLogs || []);
    } catch {
      if (controller.signal.aborted || seq !== securitySeqRef.current) return;
      appAlert('读取安全信息失败，请检查服务器连接');
    }
  }, []);

  useEffect(() => {
    loadTenants();
    loadSecurity();
  }, [loadTenants, loadSecurity]);

  async function handleLogout() {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        appAlert(data.error || '退出登录未完成，请重试');
        return;
      }
      navigateWithFullReload('/login');
    } catch {
      appAlert('退出请求未能送达，请检查网络后重试');
    }
  }

  async function savePlatformSwitch() {
    // v2.1.97：`savingSwitch` 是 state，同一 tick 连点两个开关会发两遍 PATCH（后一次以旧值为准，界面与库不一致）
    if (superAdminBusyRef.current) return;
    superAdminBusyRef.current = true;
    setSavingSwitch(true);
    try {
      // v2.2.78（M2）：修改平台注册设置要求超管二次验证（密码 + 已开启时的 2FA 动态口令）
      setTenantReauth({ kind: 'platform_settings', allowPublicRegistration: allowReg, requireInviteCode: requireInvite });
    } finally {
      superAdminBusyRef.current = false;
      setSavingSwitch(false);
    }
  }

  async function handleCreateTenant(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.94：`creating` 是异步 state，回车+点击能在同一个 tick 里发两次 POST，建出两个账套/两套数据库
    if (tenantBusyRef.current) return;
    tenantBusyRef.current = true;
    setCreating(true);
    try {
      // v2.2.78（M2）：创建账套会触发子进程 DDL，先过超管二次验证弹窗，提交逻辑统一在 submitTenantReauth 里
      setTenantReauth({
        kind: 'create_tenant',
        form: {
          accountCode: createForm.accountCode.trim(),
          email: createForm.email.trim(),
          shopName: createForm.shopName.trim(),
          adminUsername: createForm.adminUsername.trim(),
          adminName: createForm.adminName.trim(),
          adminPassword: createForm.adminPassword,
        },
      });
    } finally {
      tenantBusyRef.current = false;
      setCreating(false);
    }
  }

  function toggleTenant(t: TenantRow) {
    if (tenantBusyRef.current || tenantReauth) return;
    setTenantReauth({ kind: 'toggle_tenant', tenant: t });
  }

  async function submitToggleTenant(t: TenantRow, password: string, totpCode: string): Promise<string | null> {
    if (tenantBusyRef.current) return '操作进行中，请稍候';
    tenantBusyRef.current = true;
    try {
      const res = await fetch('/api/tenants', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: t.id, isActive: !t.isActive, password, totpCode }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return d.error || '操作失败';
      setTenantReauth(null);
      flash(`${t.isActive ? '已停用' : '已启用'}主账号 ${t.accountCode}`);
      await loadTenants();
      loadSecurity();
      return null;
    } catch {
      return '操作失败，请检查服务器连接';
    } finally {
      tenantBusyRef.current = false;
    }
  }

  async function editTenantRemark(t: TenantRow) {
    // v2.1.97：锁要在 appPrompt 之前拿——对话框还开着时再点一次「备注」会弹出第二个 prompt，
    // 两个都确认就是两次 PATCH（后写的那次把前一次的备注覆盖掉），`superAdminBusyRef` 与其他写操作共用
    if (superAdminBusyRef.current) return;
    superAdminBusyRef.current = true;
    try {
      const next = await appPrompt(`给账套「${t.accountCode}（${t.shopName}）」写备注（最多 200 字，只有超级管理员能看到；留空即清除）`, t.remark || '');
      if (next === null || next === undefined) return;
      // v2.2.78（M2）：修改账套备注先过超管二次验证弹窗，提交逻辑在 submitTenantReauth
      setTenantReauth({ kind: 'edit_remark', tenant: t, remark: next });
    } finally {
      superAdminBusyRef.current = false;
    }
  }

  function deleteTenant(t: TenantRow) {
    setDeleteConfirmCode('');
    setKeepFinalBackup(true);
    setDeleteTarget(t);
  }

  async function submitDeleteTenant(password: string, totpCode: string): Promise<string | null> {
    const t = deleteTarget;
    if (!t) return null;
    if (deleteConfirmCode.trim() !== t.accountCode) return `请输入主账号标识「${t.accountCode}」确认删除`;
    try {
      const res = await fetch('/api/tenants', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: t.id, confirmAccountCode: deleteConfirmCode.trim(), password, totpCode, keepFinalBackup }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return d.error || '删除失败';
      setDeleteTarget(null);
      flash(`已删除主账号 ${t.accountCode} 及其独立数据库${d.finalBackupId ? '，最终备份已保留在「账套备份与恢复」' : ''}`);
      await loadTenants();
      loadSecurity();
      return null;
    } catch {
      return '删除失败，请检查服务器连接';
    }
  }

  async function openTenantUsers(t: TenantRow) {
    const seq = ++tenantUsersSeq.current;
    tenantUsersAbortRef.current?.abort();
    const controller = new AbortController();
    tenantUsersAbortRef.current = controller;
    inspectTenantIdRef.current = t.id;
    setInspectTenant(t);
    setResetTarget(null);
    setNewPasswordInput('');
    // v2.2.02：先清空上一个主账号的成员列表。旧代码只在请求成功后 setTenantUsers，
    // 切换主账号（或新主账号的请求失败）时弹窗里会先显示上一个主账号的用户名/角色/2FA 状态，
    // 看起来像「这些账号属于当前主账号」，误点了强制改密/停用就作用到别人头上。
    setTenantUsers([]);
    setLoadingUsers(true);
    try {
      const res = await fetch(`/api/tenants/${t.id}/users`, { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (seq !== tenantUsersSeq.current) return;
      if (res.ok) {
        setTenantUsers(d.users || []);
      } else {
        appAlert(d.error || '读取账号列表失败');
      }
    } catch {
      if (seq !== tenantUsersSeq.current) return;
      appAlert('读取账号列表失败，请检查服务器连接');
    } finally {
      if (seq === tenantUsersSeq.current) setLoadingUsers(false);
    }
  }

  /** v2.1.99：关闭主账号用户弹窗（右上角 ×）统一走这里：作废序号 + 中止在途请求 + 复位加载态
   *  旧代码只 `setInspectTenant(null)`，慢响应回来后还在往已关闭的弹窗写列表、`loadingUsers` 卡在 true。 */
  function closeTenantUsersModal() {
    tenantUsersSeq.current += 1;
    tenantUsersAbortRef.current?.abort();
    tenantUsersAbortRef.current = null;
    inspectTenantIdRef.current = null;
    setLoadingUsers(false);
    // v2.2.02：关闭时连成员列表一起清空，下次打开先短暂显示「正在加载」而不是上一个主账号的成员
    setTenantUsers([]);
    setInspectTenant(null);
    setResetTarget(null);
  }

  async function handleForceResetPassword(e: React.FormEvent) {
    e.preventDefault();
    if (!inspectTenant || !resetTarget) return;
    // v2.1.96：同步闩。旧代码只看 `resettingPwd` state，回车连发能发两次重置
    if (superAdminBusyRef.current) return;
    if (newPasswordInput.length < 8) {
      appAlert('新密码至少 8 位');
      return;
    }
    // v2.2.38：先弹超级管理员二次验证，验证通过后才发 PATCH
    setTenantReauth({
      kind: 'reset_password',
      tenantId: inspectTenant.id,
      userId: resetTarget.id,
      username: resetTarget.username,
      newPassword: newPasswordInput,
    });
  }

  async function submitTenantReauth(password: string, totpCode: string): Promise<string | null> {
    const act = tenantReauth;
    if (!act) return null;
    if (act.kind === 'toggle_tenant') return submitToggleTenant(act.tenant, password, totpCode);
    if (superAdminBusyRef.current) return '操作进行中，请稍候';
    superAdminBusyRef.current = true;
    try {
      if (act.kind === 'create_tenant') {
        const res = await fetch('/api/tenants', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...act.form,
            email: act.form.email || null,
            adminUsername: act.form.adminUsername || 'admin',
            adminName: act.form.adminName || '管理员',
            password,
            totpCode,
          }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) return d.error || '创建主账号失败';
        setTenantReauth(null);
        setShowCreate(false);
        setCreateForm({
          accountCode: '',
          email: '',
          shopName: '',
          adminUsername: 'admin',
          adminName: '管理员',
          adminPassword: '',
        });
        flash(`主账号 ${d.tenant.accountCode} 创建成功（独立数据库空间：${d.tenant.schemaName}）`);
        await loadTenants();
        loadSecurity();
        return null;
      }
      if (act.kind === 'platform_settings') {
        const res = await fetch('/api/tenants', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'platform_settings',
            allowPublicRegistration: act.allowPublicRegistration,
            requireInviteCode: act.requireInviteCode,
            password,
            totpCode,
          }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) return d.error || '保存失败';
        setTenantReauth(null);
        flash(act.allowPublicRegistration ? '已开启登录页自主注册入口' : '已关闭登录页自主注册入口');
        await loadTenants();
        loadSecurity();
        return null;
      }
      if (act.kind === 'edit_remark') {
        const res = await fetch('/api/tenants', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'remark', id: act.tenant.id, remark: act.remark, password, totpCode }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) return d.error || '保存备注失败';
        setTenantReauth(null);
        flash(`已更新 ${act.tenant.accountCode} 的备注`);
        await loadTenants();
        return null;
      }
      if (act.kind === 'reset_password') {
        setResettingPwd(true);
        const res = await fetch(`/api/tenants/${act.tenantId}/users`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'reset_password',
            userId: act.userId,
            newPassword: act.newPassword,
            password,
            totpCode,
          }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) return d.error || '密码重置失败';
        setTenantReauth(null);
        setResetTarget(null);
        setNewPasswordInput('');
        flash(d.message || '密码已强制修改');
        loadSecurity();
        return null;
      }
      const targetTenant = act.tenant;
      const u = act.user;
      setQuickActionUserId(u.id);
      const res = await fetch(`/api/tenants/${targetTenant.id}/users`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: act.kind,
          userId: u.id,
          ...(act.kind === 'toggle_active' ? { isActive: !u.isActive } : {}),
          password,
          totpCode,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return d.error || '操作失败';
      setTenantReauth(null);
      flash(d.message || '操作成功');
      if (inspectTenantIdRef.current === targetTenant.id) {
        await openTenantUsers(targetTenant);
      }
      loadSecurity();
      return null;
    } catch {
      return '操作失败，请检查服务器连接';
    } finally {
      superAdminBusyRef.current = false;
      setResettingPwd(false);
      setQuickActionUserId(null);
    }
  }

  async function handleUserQuickAction(u: TenantUserRow, action: 'reset_2fa' | 'unlock_login' | 'toggle_active') {
    if (!inspectTenant || superAdminBusyRef.current) return;
    const targetTenant = inspectTenant;
    // 解绑 2FA、启用/停用子账号需要超管二次验证；解除登录锁定风险较低，保持直接执行
    if (action !== 'unlock_login') {
      if (action === 'reset_2fa' && !(await appConfirm(`确认强制解绑「${u.username}」的 2FA 双重验证吗？`))) return;
      setTenantReauth({ kind: action, tenant: targetTenant, user: u });
      return;
    }
    superAdminBusyRef.current = true;
    try {
      setQuickActionUserId(u.id);
      const res = await fetch(`/api/tenants/${targetTenant.id}/users`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, userId: u.id }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '操作失败');
        return;
      }
      flash(d.message || '操作成功');
      if (inspectTenantIdRef.current === targetTenant.id) {
        await openTenantUsers(targetTenant);
      }
      loadSecurity();
    } catch {
      appAlert('操作失败，请检查服务器连接');
    } finally {
      superAdminBusyRef.current = false;
      setQuickActionUserId(null);
    }
  }

  async function handleUpdateSelfPassword(e: React.FormEvent) {
    e.preventDefault();
    if (superAdminBusyRef.current) return;
    if (pwdForm.newPassword !== pwdForm.confirmPassword) {
      appAlert('两次输入的新密码不一致');
      return;
    }
    superAdminBusyRef.current = true;
    setSavingSelf(true);
    try {
      const res = await fetch('/api/superadmin/security', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: pwdForm.currentPassword,
          newPassword: pwdForm.newPassword,
          ...(totpEnabled ? { totpCode } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '修改密码失败');
        return;
      }
      setPwdForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
      if (d.requireRelogin) {
        flash('超级管理员密码已更新，请使用新密码重新登录');
        window.setTimeout(() => navigateWithFullReload('/login'), 1200);
        return;
      }
      flash('超级管理员密码已更新');
      loadSecurity();
    } catch {
      appAlert('修改密码失败，请检查服务器连接');
    } finally {
      setTotpCode('');
      superAdminBusyRef.current = false;
      setSavingSelf(false);
    }
  }

  async function handleToggleSelf2fa(action: 'enable' | 'disable') {
    if (superAdminBusyRef.current) return;
    if (!totpPassword) {
      appAlert('请输入当前登录密码');
      return;
    }
    superAdminBusyRef.current = true;
    setTogglingSelf2fa(true);
    try {
      const res = await fetch('/api/superadmin/security', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, currentPassword: totpPassword, secret: totpSetup?.secret, code: twoFaCode }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTotpPassword('');
        appAlert(d.error || '2FA 操作失败');
        return;
      }
      setTwoFaCode('');
      setTotpPassword('');
      if (action === 'disable' && d.requireRelogin) {
        // v2.1.90：关闭 2FA 会失效全部平台会话并清 Cookie，直接停在旧页面会只剩 401
        flash('已关闭超级管理员 2FA 双重验证，请重新登录');
        window.setTimeout(() => navigateWithFullReload('/login'), 1200);
        return;
      }
      flash(action === 'enable' ? '已开启超级管理员 2FA 双重验证' : '已关闭超级管理员 2FA 双重验证');
      await loadSecurity();
    } catch {
      setTotpPassword('');
      appAlert('2FA 操作失败，请检查服务器连接');
    } finally {
      superAdminBusyRef.current = false;
      setTogglingSelf2fa(false);
    }
  }

  return (
    <div className="min-h-screen min-h-dvh flex flex-col bg-slate-100 text-slate-800">
      {/* 顶部独立控制台导航栏（不含任何进销存开单/商品/资金业务菜单） */}
      <header className={`relative z-40 bg-[#0d2247] text-white px-3 sm:px-5 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] flex flex-wrap items-center justify-between gap-2 shadow-xs shrink-0 ${hasDesktopTitleBar ? 'desktop-drag-region desktop-titlebar-pad' : 'min-h-14'}`}>
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <div className="w-8 h-8 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="font-bold text-sm tracking-wide flex items-center gap-2">
              <span>嘉恒进销存</span>
              <span className="hidden sm:inline px-2 py-0.5 text-[11px] rounded-sm bg-amber-500/20 text-amber-300 border border-amber-400/30 font-medium">
                独立超级管理员控制台
              </span>
            </div>
            <div className="hidden sm:block text-[11px] text-slate-300">
              仅负责平台主账号管理、自主注册开关与密码强制重置（与业务账套完全分离，无法查看任何原密码）
            </div>
          </div>
        </div>

        <div className="desktop-no-drag ml-auto flex shrink-0 items-center gap-2 sm:gap-4 text-xs">
          <span className="max-w-[38vw] truncate text-slate-200 sm:max-w-none">
            {adminName} <span className="text-slate-400 font-mono">({initialAdmin.username})</span>
          </span>
          <ServerUpdateButton />
          {hasDesktopTitleBar && (
            <div ref={desktopMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setDesktopMenuOpen((v) => !v)}
                title="客户端菜单（服务器 / 刷新 / 缩放）"
                aria-label="客户端菜单"
                aria-expanded={desktopMenuOpen}
                className="shrink-0 p-1.5 rounded-sm hover:bg-white/10 text-slate-300 hover:text-white"
              >
                <SlidersHorizontal className="w-4 h-4" />
              </button>
              {desktopMenuOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-44 rounded-lg border border-slate-200 bg-white py-1 text-xs text-slate-700 shadow-lg z-50">
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.openServerSetup?.().catch(() => {});
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <Server className="w-3.5 h-3.5 text-slate-500" />
                    <span>切换服务器地址</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      markSkipNextPageHideLogout();
                      void window.erpDesktop?.reloadWindow?.().catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <RefreshCw className="w-3.5 h-3.5 text-slate-500" />
                      <span>刷新页面</span>
                    </span>
                    <span className="text-[10px] text-slate-400">F5</span>
                  </button>
                  <div className="my-1 border-t border-slate-100" />
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('in').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <ZoomIn className="w-3.5 h-3.5 text-slate-500" />
                      <span>放大</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+=</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('out').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <ZoomOut className="w-3.5 h-3.5 text-slate-500" />
                      <span>缩小</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+-</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      void window.erpDesktop?.adjustZoom?.('reset').catch(() => {});
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-slate-50"
                  >
                    <span className="flex items-center gap-2">
                      <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
                      <span>重置缩放</span>
                    </span>
                    <span className="text-[10px] text-slate-400">Ctrl+0</span>
                  </button>
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="px-2.5 sm:px-3 py-1.5 rounded-sm bg-white/10 hover:bg-white/20 text-white flex items-center gap-1.5 transition"
          >
            <LogOut className="w-3.5 h-3.5" /> 退出登录
          </button>
        </div>
      </header>

      <div className="flex-1 flex flex-col md:flex-row max-w-7xl w-full mx-auto p-2.5 sm:p-4 md:p-6 gap-3 md:gap-5">
        {/* 左侧精简导航 */}
        <aside className="w-full md:w-52 shrink-0">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-x-auto md:overflow-hidden flex md:flex-col">
            <button
              type="button"
              onClick={() => setTab('tenants')}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'tenants'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Building2 className="w-4 h-4 shrink-0" />
              <span>主账号与注册管理</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('backups')}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'backups'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <DatabaseBackup className="w-4 h-4 shrink-0" />
              <span>账套备份与恢复</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('platform-settings')}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'platform-settings'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Settings2 className="w-4 h-4 shrink-0" />
              <span>平台运行与备份设置</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('notifications')}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'notifications'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Bell className="w-4 h-4 shrink-0" />
              <span>平台通知中心</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('ipdb')}
              data-superadmin-tab="ipdb"
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'ipdb'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Globe2 className="w-4 h-4 shrink-0" />
              <span>IP 归属地库</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('security')}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'security'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Shield className="w-4 h-4 shrink-0" />
              <span>超管密码与 2FA 安全</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('audit');
                loadSecurity();
              }}
              className={`flex shrink-0 items-center gap-2.5 px-3 sm:px-4 py-3 text-xs font-medium text-left whitespace-nowrap transition ${
                tab === 'audit'
                  ? 'bg-brand-50 text-brand-700 md:border-r-2 md:border-brand-500 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <FileText className="w-4 h-4 shrink-0" />
              <span>平台管理审计日志</span>
            </button>
          </div>
        </aside>

        {/* 右侧主内容区 */}
        <main className="min-w-0 flex-1 bg-white rounded-xl border border-slate-200 shadow-xs p-3 sm:p-5 md:p-6 space-y-6 text-xs">
          {notice && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-lg flex items-center gap-2 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0" /> {notice}
            </div>
          )}

          {/* Tab 1: 主账号与自主注册管理 */}
          {tab === 'tenants' && (
            <div className="space-y-6">
              {/* 1. 自主注册开关 */}
              <section className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-bold text-sm text-slate-800 flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4 text-brand-500" /> 自主注册控制开关
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                      allowReg ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {allowReg ? '当前已开放自主注册' : '当前已关闭自主注册'}
                  </span>
                </div>

                <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                  <input
                    type="checkbox"
                    checked={allowReg}
                    onChange={(e) => setAllowReg(e.target.checked)}
                    className="w-4 h-4 accent-brand-500"
                  />
                  <span className="font-medium">允许在登录页自主注册新主账号（默认关闭，按需开启）</span>
                </label>

                {allowReg && (
                  <label className="flex items-center gap-2 cursor-pointer text-slate-700 pl-6">
                    <input
                      type="checkbox"
                      checked={requireInvite}
                      onChange={(e) => setRequireInvite(e.target.checked)}
                      className="w-4 h-4 accent-brand-500"
                    />
                    <span>注册时必须填写邀请码（邀请码在下方管理，可设有效期和可用次数）</span>
                  </label>
                )}

                <div>
                  <button
                    type="button"
                    disabled={savingSwitch}
                    onClick={savePlatformSwitch}
                    className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                  >
                    {savingSwitch ? '保存中...' : '保存注册开关设置'}
                  </button>
                </div>
              </section>

              {/* v1.52：注册邀请码（有效期 + 次数） */}
              <section className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                <div className="font-bold text-sm text-slate-800 flex items-center gap-1.5">
                  <KeyRound className="w-4 h-4 text-brand-500" /> 注册邀请码
                </div>
                <p className="text-[11px] text-slate-500">
                  {allowReg && requireInvite
                    ? '当前注册需要邀请码：只有状态为「有效」的邀请码可用，每注册成功一个账套扣一次。'
                    : '当前注册不要求邀请码，下列邀请码暂不起作用；勾选上方「注册时必须填写邀请码」并保存后生效。'}
                </p>
                <InviteCodePanel totpEnabled={totpEnabled} onChanged={loadSecurity} />
              </section>

              {/* 2. 主账号列表与账号密码管理 */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-bold text-sm text-slate-800">
                      全部业务主账号（共 {tenants.length} 个独立账套）
                    </h2>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      点击任意主账号的「账号与密码」可对其下属管理员/员工执行强制重置密码、解绑 2FA 或解除登录锁定（全系统不可查看任何原密码）。
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={loadTenants}
                      className="px-3 py-1.5 border border-slate-300 hover:bg-slate-50 rounded-sm text-slate-600 flex items-center gap-1"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> 刷新
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowCreate(true)}
                      className="px-3.5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" /> 添加主账号
                    </button>
                  </div>
                </div>

                <div className="border border-slate-200 rounded-lg overflow-x-auto">
                  <table className="erp-list-table w-full text-left border-collapse text-xs">
                    <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                      <tr>
                        <th className="py-2.5 px-3">主账号标识</th>
                        <th className="py-2.5 px-3">绑定邮箱</th>
                        <th className="py-2.5 px-3">企业 / 店铺名称</th>
                        <th className="py-2.5 px-3">独立 Schema</th>
                        <th className="py-2.5 px-3 text-center">子账号数</th>
                        <th className="py-2.5 px-3">状态</th>
                        <th className="py-2.5 px-3">备注</th>
                        <th className="py-2.5 px-3 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {loadingTenants ? (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-slate-400">
                            正在加载主账号列表...
                          </td>
                        </tr>
                      ) : tenants.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-slate-400">
                            暂无业务主账号
                          </td>
                        </tr>
                      ) : (
                        tenants.map((t) => (
                          <tr key={t.id} className={!t.isActive ? 'text-slate-400 bg-slate-50/50' : 'hover:bg-slate-50'}>
                            <td className="py-2.5 px-3 font-mono font-semibold text-slate-800 whitespace-nowrap">
                              {t.accountCode}
                              {t.isOwner && (
                                <span className="ml-1.5 px-1.5 py-0.5 text-[10px] bg-brand-50 text-brand-700 border border-brand-200 rounded-sm font-sans">
                                  初始主账套
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 font-mono">{t.email || '-'}</td>
                            <td className="py-2.5 px-3">{t.shopName}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-500">{t.schemaName}</td>
                            <td className="py-2.5 px-3 text-center font-mono">{t.userCount ?? '-'}</td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              {t.isActive ? (
                                <span className="text-emerald-600 font-medium">启用中</span>
                              ) : (
                                <span className="text-red-500 font-medium">已停用</span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 max-w-[220px]">
                              <button
                                type="button"
                                onClick={() => editTenantRemark(t)}
                                title={t.remark || '点击添加备注'}
                                className={`block w-full text-left truncate hover:underline ${t.remark ? 'text-slate-700' : 'text-slate-400'}`}
                              >
                                {t.remark || '+ 添加备注'}
                              </button>
                            </td>
                            <td className="py-2.5 px-2 text-right"><span className="erp-op-actions">
                              <button
                                type="button"
                                onClick={() => openTenantUsers(t)}
                                className="text-brand-600 hover:underline font-medium inline-flex items-center gap-1"
                              >
                                <Users className="w-3.5 h-3.5" /> 账号与密码
                              </button>
                              {!t.isOwner && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => toggleTenant(t)}
                                    className="text-amber-600 hover:underline"
                                  >
                                    {t.isActive ? '停用' : '启用'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => deleteTenant(t)}
                                    className="text-red-600 hover:underline"
                                  >
                                    删除账套
                                  </button>
                                </>
                              )}
                            </span></td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {tab === 'backups' && <TenantBackupPanel totpEnabled={totpEnabled} onChanged={loadSecurity} />}
          {tab === 'platform-settings' && <PlatformBackupSettings totpEnabled={totpEnabled} />}
          {tab === 'notifications' && <PlatformNotificationCenter totpEnabled={totpEnabled} />}
          {/* v2.1.18：IP 归属地库（整台服务器共用，仅平台超级管理员） */}
          {tab === 'ipdb' && <IpDatabaseManager totpEnabled={totpEnabled} />}

          {/* Tab 2: 超级管理员自身密码与 2FA */}
          {tab === 'security' && (
            <div className="space-y-6 max-w-xl">
              <section className="space-y-3">
                <h2 className="text-sm font-bold text-slate-800 flex items-center gap-1.5">
                  <Lock className="w-4 h-4 text-brand-500" /> 修改超级管理员登录密码
                </h2>
                <form onSubmit={handleUpdateSelfPassword} className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                  <label className="block space-y-1">
                    <span className="text-slate-600">当前密码 *</span>
                    <input
                      type="password"
                      required
                      value={pwdForm.currentPassword}
                      onChange={(e) => setPwdForm({ ...pwdForm, currentPassword: e.target.value })}
                      className="w-full h-8 px-2.5 border rounded-sm bg-white"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">新密码（至少 8 位）*</span>
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={pwdForm.newPassword}
                      onChange={(e) => setPwdForm({ ...pwdForm, newPassword: e.target.value })}
                      className="w-full h-8 px-2.5 border rounded-sm bg-white"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">确认新密码 *</span>
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={pwdForm.confirmPassword}
                      onChange={(e) => setPwdForm({ ...pwdForm, confirmPassword: e.target.value })}
                      className="w-full h-8 px-2.5 border rounded-sm bg-white"
                    />
                  </label>
                  {totpEnabled && (
                    <label className="block space-y-1">
                      <span className="text-slate-600">6 位动态口令 *</span>
                      <input
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        className="w-full h-8 px-2.5 border rounded-sm bg-white font-mono"
                      />
                    </label>
                  )}
                  <button
                    type="submit"
                    disabled={savingSelf}
                    className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                  >
                    {savingSelf ? '保存中...' : '保存新密码'}
                  </button>
                </form>
              </section>

              <section className="pt-4 border-t space-y-3">
                <h2 className="text-sm font-bold text-slate-800 flex items-center gap-1.5">
                  <Shield className="w-4 h-4 text-brand-500" /> 超级管理员 TOTP 双重验证（2FA）
                </h2>
                {totpEnabled ? (
                  <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-lg space-y-3">
                    <div className="text-emerald-700 font-medium">已开启 2FA 双重验证，登录超级管理台时需输入 6 位动态口令。</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="password"
                        autoComplete="current-password"
                        value={totpPassword}
                        onChange={(e) => setTotpPassword(e.target.value)}
                        placeholder="当前登录密码"
                        className="h-8 px-2.5 border rounded-sm bg-white"
                      />
                      <input
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={twoFaCode}
                        onChange={(e) => setTwoFaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="输入 6 位动态口令以关闭"
                        className="h-8 px-2.5 border rounded-sm bg-white font-mono"
                      />
                      <button
                        type="button"
                        disabled={togglingSelf2fa}
                        onClick={() => handleToggleSelf2fa('disable')}
                        className="px-4 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-sm font-medium disabled:opacity-50"
                      >
                        {togglingSelf2fa ? '处理中...' : '关闭 2FA'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center gap-4">
                    {totpSetup?.qrCodeDataUrl && (
                      <Image src={totpSetup.qrCodeDataUrl} alt="2FA二维码" width={128} height={128} unoptimized className="w-32 h-32 border bg-white p-1 rounded-sm" />
                    )}
                    <div className="space-y-2 flex-1 min-w-[220px]">
                      <div className="text-slate-700">请使用验证器 App 扫描左侧二维码绑定：</div>
                      <div className="text-[11px] font-mono text-slate-500 break-all">密钥：{totpSetup?.secret}</div>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="password"
                          autoComplete="current-password"
                          value={totpPassword}
                          onChange={(e) => setTotpPassword(e.target.value)}
                          placeholder="当前登录密码"
                          className="h-8 px-2.5 border rounded-sm bg-white"
                        />
                        <input
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={6}
                          value={twoFaCode}
                          onChange={(e) => setTwoFaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                          placeholder="输入 6 位验证码"
                          className="h-8 px-2.5 border rounded-sm bg-white font-mono"
                        />
                        <button
                          type="button"
                          disabled={togglingSelf2fa}
                          onClick={() => handleToggleSelf2fa('enable')}
                          className="px-4 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                        >
                          {togglingSelf2fa ? '处理中...' : '开启 2FA'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* Tab 3: 平台审计日志 */}
          {tab === 'audit' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-800">最近 30 条平台管理审计日志</h2>
                <button
                  type="button"
                  onClick={loadSecurity}
                  className="px-3 py-1 border border-slate-300 rounded-sm hover:bg-slate-50 flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> 刷新
                </button>
              </div>
              <div className="border rounded-lg overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-slate-50 border-b text-slate-600">
                    <tr>
                      <th className="py-2 px-3">时间</th>
                      <th className="py-2 px-3">操作账号</th>
                      <th className="py-2 px-3">来源 IP</th>
                      <th className="py-2 px-3">动作</th>
                      <th className="py-2 px-3">变动摘要</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {auditLogs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-400">暂无审计日志</td>
                      </tr>
                    ) : (
                      auditLogs.map((l) => (
                        <tr key={l.id} className="hover:bg-slate-50">
                          <td className="py-2 px-3 whitespace-nowrap">{formatAuditLogTime(l.createdAt)}</td>
                          <td className="py-2 px-3 font-mono">{l.username}</td>
                          <td className="py-2 px-3 font-mono text-slate-500">{l.ipAddress}</td>
                          <td className="py-2 px-3 font-semibold">{getAuditActionLabel(l.action)}</td>
                          <td className="py-2 px-3 text-slate-600">{l.summary}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* 手动添加新主账号弹窗 */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleCreateTenant} className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">手动添加独立主账号</span>
              <button type="button" disabled={creating} onClick={() => setShowCreate(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div className="p-2.5 bg-brand-50 border border-brand-200 text-brand-800 rounded-sm flex items-start gap-1.5">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <span>系统将自动为该主账号创建全新的独立 PostgreSQL Schema 并初始化默认角色、散客和打印模板。</span>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-600">主账号标识（登录第 1 行，3~32位字母数字）*</span>
                <input
                  required
                  value={createForm.accountCode}
                  onChange={(e) => setCreateForm({ ...createForm, accountCode: e.target.value })}
                  placeholder="例如：company2"
                  className="w-full h-8 px-2.5 border rounded-sm font-mono"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-600">绑定邮箱（选填，也可用于登录第 1 行）</span>
                <input
                  type="email"
                  value={createForm.email}
                  onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })}
                  placeholder="例如：boss@company2.com"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-600">企业 / 店铺名称 *</span>
                <input
                  required
                  value={createForm.shopName}
                  onChange={(e) => setCreateForm({ ...createForm, shopName: e.target.value })}
                  placeholder="例如：恒通建材商行"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-slate-600">初始管理员用户名 *</span>
                  <input
                    required
                    value={createForm.adminUsername}
                    onChange={(e) => setCreateForm({ ...createForm, adminUsername: e.target.value })}
                    className="w-full h-8 px-2.5 border rounded-sm font-mono"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-600">管理员姓名 *</span>
                  <input
                    required
                    value={createForm.adminName}
                    onChange={(e) => setCreateForm({ ...createForm, adminName: e.target.value })}
                    className="w-full h-8 px-2.5 border rounded-sm"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-slate-600">初始管理员密码（至少 8 位）*</span>
                <input
                  required
                  type="password"
                  minLength={8}
                  value={createForm.adminPassword}
                  onChange={(e) => setCreateForm({ ...createForm, adminPassword: e.target.value })}
                  placeholder="请设置强密码"
                  className="w-full h-8 px-2.5 border rounded-sm"
                />
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t">
                <button type="button" disabled={creating} onClick={() => setShowCreate(false)} className="px-4 py-1.5 border rounded-sm">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-5 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {creating ? '正在初始化独立数据库...' : '确认开通主账号'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* 指定主账号下的用户管理 & 密码找回/强制修改弹窗 */}
      {inspectTenant && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-[#0d2247] text-white flex items-center justify-between shrink-0">
              <div>
                <div className="font-semibold text-sm flex items-center gap-2">
                  <Users className="w-4 h-4 text-amber-300" />
                  <span>主账号「{inspectTenant.accountCode}」下属账号与密码重置</span>
                </div>
                <div className="text-[11px] text-slate-300">
                  店铺：{inspectTenant.shopName} · 独立空间：{inspectTenant.schemaName}
                </div>
              </div>
              <button type="button" onClick={closeTenantUsersModal}>
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-auto space-y-4">
              <div className="p-2.5 bg-slate-50 border border-slate-200 text-slate-600 rounded-lg flex items-center gap-2 text-[11px]">
                <Lock className="w-3.5 h-3.5 text-brand-500 shrink-0" />
                <span><strong>隐私安全保障：</strong>全系统密码均采用 bcrypt 不可逆单向加密存储，任何管理员（含超级管理员）均无法查看或还原任何账号的原密码，仅支持强制重置为新密码。</span>
              </div>
              {resetTarget && (
                <form onSubmit={handleForceResetPassword} className="p-4 bg-amber-50 border border-amber-200 rounded-lg space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="font-bold text-amber-900 flex items-center gap-1.5">
                      <KeyRound className="w-4 h-4" />
                      强制修改密码：{resetTarget.name}（用户名：{resetTarget.username}）
                    </div>
                    <button type="button" onClick={() => setResetTarget(null)} className="text-slate-500 hover:text-slate-700">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      required
                      minLength={8}
                      value={newPasswordInput}
                      onChange={(e) => setNewPasswordInput(e.target.value)}
                      placeholder="输入新密码（至少 8 位）或点右侧随机生成"
                      className="flex-1 min-w-[200px] h-8 px-2.5 border border-amber-300 rounded-sm bg-white font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setNewPasswordInput(generateStrongTempPassword())}
                      className="px-3 py-1.5 border border-amber-400 bg-white hover:bg-amber-100 text-amber-900 rounded-sm font-medium"
                    >
                      随机生成临时密码
                    </button>
                    {newPasswordInput && (
                      <button
                        type="button"
                        onClick={async () => {
                          if (!navigator.clipboard?.writeText) {
                            await appAlert('当前环境不支持自动复制，请手动复制临时密码');
                            return;
                          }
                          try {
                            await navigator.clipboard.writeText(newPasswordInput);
                            flash('已复制新密码到剪贴板');
                          } catch {
                            await appAlert('复制到剪贴板失败，请手动复制临时密码');
                          }
                        }}
                        className="px-2.5 py-1.5 border border-slate-300 bg-white hover:bg-slate-50 rounded-sm flex items-center gap-1"
                      >
                        <Copy className="w-3.5 h-3.5" /> 复制
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={resettingPwd}
                      className="px-4 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-sm font-medium disabled:opacity-50"
                    >
                      {resettingPwd ? '提交中...' : '确认强制修改'}
                    </button>
                  </div>
                  <div className="text-[11px] text-amber-800">
                    提交后会立即生效，并自动解除该账号的登录错误锁定；建议告知对方登录后尽快修改密码。
                  </div>
                </form>
              )}

              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-[#f2f5f9] text-slate-600 border-b">
                    <tr>
                      <th className="py-2 px-3">用户名</th>
                      <th className="py-2 px-3">姓名 / 角色</th>
                      <th className="py-2 px-3">手机 / 邮箱</th>
                      <th className="py-2 px-3">2FA</th>
                      <th className="py-2 px-3">状态</th>
                      <th className="py-2 px-3 text-right">密码重置与管控</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {loadingUsers ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-slate-400">正在加载账号列表...</td>
                      </tr>
                    ) : tenantUsers.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-slate-400">该主账号下暂无用户</td>
                      </tr>
                    ) : (
                      tenantUsers.map((u) => (
                        <tr key={u.id} className={!u.isActive ? 'bg-slate-50 text-slate-400' : 'hover:bg-slate-50'}>
                          <td className="py-2.5 px-3 font-mono font-semibold text-slate-800">{u.username}</td>
                          <td className="py-2.5 px-3">
                            <span>{u.name}</span>
                            <span
                              className={`ml-1.5 px-1.5 py-0.5 text-[10px] rounded-sm ${
                                u.role === 'ADMIN'
                                  ? 'bg-brand-50 text-brand-700 border border-brand-200'
                                  : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {u.roleLabel}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-slate-500">
                            {u.phone || u.email || '-'}
                          </td>
                          <td className="py-2.5 px-3">
                            {u.totpEnabled ? (
                              <span className="text-emerald-600 font-medium">已开启</span>
                            ) : (
                              <span className="text-slate-400">未开启</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            {u.isActive ? (
                              <span className="text-emerald-600">正常</span>
                            ) : (
                              <span className="text-red-500">已停用</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right space-x-2.5 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => {
                                setResetTarget(u);
                                setNewPasswordInput('');
                              }}
                              className="text-red-600 hover:underline font-medium"
                            >
                              强制改密
                            </button>
                            <button
                              type="button"
                              disabled={quickActionUserId === u.id}
                              onClick={() => handleUserQuickAction(u, 'unlock_login')}
                              className="text-brand-600 hover:underline inline-flex items-center gap-0.5 disabled:opacity-50"
                              title="清除连续输错密码导致的 15 分钟锁定"
                            >
                              <Unlock className="w-3 h-3" /> 解锁
                            </button>
                            {u.totpEnabled && (
                              <button
                                type="button"
                                disabled={quickActionUserId === u.id}
                                onClick={() => handleUserQuickAction(u, 'reset_2fa')}
                                className="text-amber-600 hover:underline disabled:opacity-50"
                              >
                                解绑2FA
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={quickActionUserId === u.id}
                              onClick={() => handleUserQuickAction(u, 'toggle_active')}
                              className="text-slate-600 hover:underline disabled:opacity-50"
                            >
                              {u.isActive ? '停用' : '启用'}
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {tenantReauth && (
        <SuperAdminReauthDialog
          title={
            tenantReauth.kind === 'toggle_tenant'
              ? (tenantReauth.tenant.isActive ? '停用账套' : '启用账套')
              : tenantReauth.kind === 'reset_password'
                ? '强制重置用户密码'
                : tenantReauth.kind === 'reset_2fa' ? '强制解绑 2FA'
                  : tenantReauth.kind === 'toggle_active' ? '启用/停用子账号'
                    : tenantReauth.kind === 'create_tenant' ? '创建新账套'
                      : tenantReauth.kind === 'platform_settings' ? '修改平台设置' : '修改账套备注'
          }
          totpEnabled={totpEnabled}
          confirmLabel="确认执行"
          description={
            tenantReauth.kind === 'toggle_tenant'
              ? `${tenantReauth.tenant.isActive ? '停用' : '启用'}主账号「${tenantReauth.tenant.accountCode}（${tenantReauth.tenant.shopName}）」属高危操作，${tenantReauth.tenant.isActive ? '停用后该账套所有账号将立即无法登录和使用。' : '启用后该账套所有账号恢复登录。'}\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
              : tenantReauth.kind === 'reset_password'
                ? `即将强制重置用户「${tenantReauth.username}」的登录密码并解除登录锁定，该账号现有登录会话会被立即下线。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                : tenantReauth.kind === 'reset_2fa'
                  ? `即将强制解绑用户「${tenantReauth.user.username}」的 2FA 双重验证，该账号现有登录会话会被立即下线。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                  : tenantReauth.kind === 'toggle_active'
                    ? `即将${tenantReauth.user.isActive ? '停用' : '启用'}主账号「${tenantReauth.tenant.accountCode}」下的用户「${tenantReauth.user.username}」。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                    : tenantReauth.kind === 'create_tenant'
                      ? `即将创建新主账号「${tenantReauth.form.accountCode}（${tenantReauth.form.shopName}）」，会为其分配独立数据库空间并执行建表。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                      : tenantReauth.kind === 'platform_settings'
                        ? `即将修改平台注册设置：自主注册${tenantReauth.allowPublicRegistration ? '开启' : '关闭'}、邀请码${tenantReauth.requireInviteCode ? '必须' : '不必须'}。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
                        : `即将修改账套「${tenantReauth.tenant.accountCode}」的备注。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`
          }
          onSubmit={submitTenantReauth}
          onClose={() => setTenantReauth(null)}
        />
      )}

      {deleteTarget && (
        <SuperAdminReauthDialog
          title="删除账套"
          totpEnabled={totpEnabled}
          confirmLabel="确认删除账套"
          canSubmit={deleteConfirmCode.trim() === deleteTarget.accountCode}
          description={`危险操作！删除主账号「${deleteTarget.accountCode}（${deleteTarget.shopName}）」后，该账套立即无法登录和使用；其独立数据库（${deleteTarget.schemaName}）会被归档封存（数据保留，只有维护人员能在服务器上恢复或永久删除）。\n需要验证超级管理员密码${totpEnabled ? '和 2FA 动态口令' : ''}。`}
          onSubmit={submitDeleteTenant}
          onClose={() => setDeleteTarget(null)}
        >
          <label className="block space-y-1">
            <span className="text-slate-600">
              请输入主账号标识 <span className="font-mono font-semibold text-slate-800">{deleteTarget.accountCode}</span> 确认
            </span>
            <input
              value={deleteConfirmCode}
              onChange={(e) => setDeleteConfirmCode(e.target.value)}
              className="w-full h-8 px-2.5 border border-slate-300 rounded-sm font-mono"
            />
          </label>
          <label className="flex items-start gap-2 text-slate-700">
            <input type="checkbox" checked={keepFinalBackup} onChange={(e) => setKeepFinalBackup(e.target.checked)} className="mt-0.5" />
            <span>删除前保留一份最终备份（只有超级管理员可见，之后可恢复到新账套，也可在「账套备份与恢复」里删除）</span>
          </label>
        </SuperAdminReauthDialog>
      )}
    </div>
  );
}
