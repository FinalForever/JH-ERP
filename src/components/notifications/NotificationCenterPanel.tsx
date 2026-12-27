'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, ChevronDown, Loader2, Mail, MessageCircle, Send, Save, Webhook } from 'lucide-react';

/**
 * v2.1.35：账套与平台通知中心共用的配置面板。
 * - 三种渠道改为标签页，一次只显示一个渠道的表单，标签上显示启用状态；
 * - 邮件：常用邮箱一键预设，端口与加密方式联动，发件人改为选填（留空使用用户名）；
 * - 测试失败时显示服务端给出的具体原因与 HTTP 状态码。
 * 只使用 class，不使用内联 style（CSP 设置了 style-src-attr 'none'）。
 */
type Severity = 'low' | 'medium' | 'high' | 'critical';
type EventConfig = { enabled: boolean; severity: Severity; template: string };
type Channel = 'telegram' | 'webhook' | 'email';
type Config = {
  telegramEnabled: boolean; telegramConfigured: boolean; telegramChatId: string; webhookEnabled: boolean; webhookConfigured: boolean;
  emailEnabled: boolean; emailConfigured: boolean; smtpHost: string; smtpPort: number; smtpSecure: boolean; smtpUsername: string; smtpFrom: string; emailTo: string; smtpPasswordConfigured: boolean;
  events: Record<string, EventConfig>;
};

export type NotificationCenterPanelProps = {
  apiBase: string;
  title: string;
  subtitle: string;
  events: [string, string][];
  accent: 'blue' | 'violet';
  savedNotice: string;
  loadErrorFallback: string;
  noConfigText: string;
  beforeSave?: () => Promise<boolean>;
};

const DEFAULT_EVENT: EventConfig = { enabled: false, severity: 'medium', template: '{{event}}：{{detail}}' };
const card = 'rounded-xl border border-slate-200 bg-white p-4 sm:p-5';
const input = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';
const hint = 'text-xs text-slate-500';

/** 常用邮箱的 SMTP 参数；均使用 465 隐式 SSL/TLS，Outlook 只支持 587 STARTTLS。 */
const MAIL_PRESETS: { id: string; label: string; host: string; port: number; secure: boolean; note?: string }[] = [
  { id: 'qq', label: 'QQ 邮箱', host: 'smtp.qq.com', port: 465, secure: true, note: '密码处填写 QQ 邮箱「设置 → 账号」中开启 SMTP 后生成的授权码。' },
  { id: '163', label: '网易 163', host: 'smtp.163.com', port: 465, secure: true, note: '密码处填写 163 邮箱设置中开启 SMTP 后生成的授权码。' },
  { id: '126', label: '网易 126', host: 'smtp.126.com', port: 465, secure: true, note: '密码处填写 126 邮箱设置中开启 SMTP 后生成的授权码。' },
  { id: 'exmail', label: '腾讯企业邮', host: 'smtp.exmail.qq.com', port: 465, secure: true },
  { id: 'aliyun', label: '阿里企业邮', host: 'smtp.qiye.aliyun.com', port: 465, secure: true },
  { id: 'gmail', label: 'Gmail', host: 'smtp.gmail.com', port: 465, secure: true, note: '需在 Google 账号中开启两步验证并生成「应用专用密码」。' },
  { id: 'outlook', label: 'Outlook / Microsoft 365', host: 'smtp.office365.com', port: 587, secure: false },
];

/** 与服务端 smtpTlsModeMismatch 规则一致，仅用于即时提示；最终以服务端校验为准。 */
function tlsMismatch(port: number, secure: boolean): string {
  if (port === 465 && !secure) return '端口 465 的加密方式需选择「SSL/TLS」。';
  if ((port === 587 || port === 2525 || port === 25) && secure) return `端口 ${port} 的加密方式需选择「STARTTLS」，或把端口改为 465。`;
  return '';
}

const looksLikeEmail = (value: string) => /^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(value.trim());

export function NotificationCenterPanel(props: NotificationCenterPanelProps) {
  const { apiBase, title, subtitle, events, accent, savedNotice, loadErrorFallback, noConfigText, beforeSave } = props;
  const [config, setConfig] = useState<Config | null>(null);
  const [tab, setTab] = useState<Channel>('email');
  const [botToken, setBotToken] = useState(''); const [chatId, setChatId] = useState(''); const [webhookUrl, setWebhookUrl] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [clearTelegram, setClearTelegram] = useState(false); const [clearWebhook, setClearWebhook] = useState(false); const [clearSmtpPassword, setClearSmtpPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  /** v2.1.97：保存与发送测试的同步闩。`busy` / `testing` 是异步 state，同一 tick 内双击「保存」
   *  或连点「发送测试」都能进两次：两次 PATCH 以各自的旧 body 互相覆盖（刚填的密钥可能被后一次的旧值抹掉），
   *  测试则向同一个渠道发两条消息。 */
  const saveBusyRef = useRef(false);
  const testBusyRef = useRef(false); const [testing, setTesting] = useState(''); const [notice, setNotice] = useState(''); const [error, setError] = useState('');
  const [presetNote, setPresetNote] = useState('');

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setError('');
    try {
      const r = await fetch(apiBase, { cache: 'no-store', signal: controller.signal });
      const d = await r.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!r.ok) throw new Error(d.error || loadErrorFallback);
      const c: Config = d.config;
      if (!c) throw new Error('服务端未返回通知配置。');
      setConfig(c); setChatId(c.telegramChatId || '');
      setTab(c.emailEnabled ? 'email' : c.telegramEnabled ? 'telegram' : c.webhookEnabled ? 'webhook' : 'email');
    } catch (e) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : '读取失败');
    }
  }, [apiBase, loadErrorFallback]);
  useEffect(() => { void load(); }, [load]);

  const patchEvent = (key: string, patch: Partial<EventConfig>) => setConfig(c => c ? ({ ...c, events: { ...c.events, [key]: { ...(c.events[key] || DEFAULT_EVENT), ...patch } } }) : c);

  function setPort(port: number) {
    if (!config) return;
    // 端口与加密方式联动：465 为隐式 SSL/TLS，25/2525/587 为 STARTTLS；其他端口保持用户选择。
    const secure = port === 465 ? true : port === 587 || port === 2525 || port === 25 ? false : config.smtpSecure;
    setConfig({ ...config, smtpPort: port, smtpSecure: secure });
  }
  function applyPreset(id: string) {
    const preset = MAIL_PRESETS.find(p => p.id === id);
    if (!preset || !config) return;
    setConfig({ ...config, smtpHost: preset.host, smtpPort: preset.port, smtpSecure: preset.secure });
    setPresetNote(preset.note || '');
  }

  async function save() {
    if (!config) return;
    // v2.1.97：先拿同步闩再用 state
    if (saveBusyRef.current) return;
    saveBusyRef.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      if (beforeSave) {
        const ok = await beforeSave();
        if (!ok) return;
      }
      const body: Record<string, unknown> = { telegramEnabled: config.telegramEnabled, telegramChatId: chatId, webhookEnabled: config.webhookEnabled, events: Object.fromEntries(events.map(([key]) => [key, config.events[key] || DEFAULT_EVENT])), emailEnabled: config.emailEnabled, smtpHost: config.smtpHost, smtpPort: config.smtpPort, smtpSecure: config.smtpSecure, smtpUsername: config.smtpUsername, emailFrom: config.smtpFrom, emailTo: config.emailTo };
      if (botToken.trim()) body.telegramBotToken = botToken.trim(); if (webhookUrl.trim()) body.webhookUrl = webhookUrl.trim(); if (smtpPassword) body.smtpPassword = smtpPassword;
      if (clearTelegram) body.clearTelegram = true; if (clearWebhook) body.clearWebhook = true; if (clearSmtpPassword) body.clearSmtpPassword = true;
      const r = await fetch(apiBase, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `保存失败（HTTP ${r.status}）；可能是当前账号配置受限。`);
      const savedConfig = d.config as Config | undefined;
      if (!savedConfig) throw new Error('服务器未返回已保存配置；请刷新页面确认保存状态。');
      setConfig(savedConfig); setChatId(savedConfig.telegramChatId || ''); setBotToken(''); setWebhookUrl(''); setSmtpPassword(''); setClearTelegram(false); setClearWebhook(false); setClearSmtpPassword(false); setNotice(savedNotice);
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); } finally { saveBusyRef.current = false; setBusy(false); }
  }

  async function test(channel: Channel) {
    if (testBusyRef.current) return;
    testBusyRef.current = true;
    setTesting(channel); setError(''); setNotice('');
    const body: Record<string, unknown> = { channel };
    if (channel === 'email' && config) {
      Object.assign(body, { smtpHost: config.smtpHost, smtpPort: config.smtpPort, smtpSecure: config.smtpSecure, smtpUsername: config.smtpUsername, emailFrom: config.smtpFrom, emailTo: config.emailTo, smtpPassword });
      if (clearSmtpPassword) body.clearSmtpPassword = true;
    }
    try {
      const r = await fetch(`${apiBase}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      // 反向代理改写了响应时也给出状态码，方便定位是网络层还是配置问题。
      if (!r.ok) throw new Error(d.error || `测试失败（HTTP ${r.status}）；服务器没有返回原因，可能被反向代理拦截或超时，请查看服务器日志。`);
      setNotice(d.message || '测试消息已发送，请检查目标渠道。');
    } catch (e) { setError(e instanceof Error ? e.message : '测试失败'); } finally { testBusyRef.current = false; setTesting(''); }
  }

  if (!config && !error) return <div className="p-6 text-sm text-slate-500">正在读取通知配置…</div>;

  const accentIcon = accent === 'violet' ? 'bg-violet-50 text-violet-700' : 'bg-blue-50 text-blue-700';
  const accentButton = accent === 'violet' ? 'bg-violet-700' : 'bg-blue-700';
  const accentTab = accent === 'violet' ? 'border-violet-600 text-violet-700' : 'border-blue-600 text-blue-700';
  const tabs: { id: Channel; label: string; icon: typeof Mail; enabled: boolean; configured: boolean }[] = config ? [
    { id: 'email', label: '邮件', icon: Mail, enabled: config.emailEnabled, configured: config.emailConfigured },
    { id: 'telegram', label: 'Telegram', icon: MessageCircle, enabled: config.telegramEnabled, configured: config.telegramConfigured },
    { id: 'webhook', label: 'Webhook', icon: Webhook, enabled: config.webhookEnabled, configured: config.webhookConfigured },
  ] : [];
  const mismatch = config ? tlsMismatch(config.smtpPort, config.smtpSecure) : '';
  const senderFallback = config && !config.smtpFrom.trim() && looksLikeEmail(config.smtpUsername) ? config.smtpUsername.trim() : '';
  const testButton = (channel: Channel, label: string) => <button type="button" disabled={!!testing} onClick={() => void test(channel)} className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-50">{testing === channel ? <Loader2 className="animate-spin" size={15}/> : <Send size={15}/>}{testing === channel ? '发送中…' : label}</button>;
  const enableToggle = (checked: boolean, onChange: (v: boolean) => void, label: string) => <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)}/>{label}</label>;

  return <section className="space-y-4 text-slate-800">
    <header className="flex items-center gap-3"><span className={`rounded-xl p-2 ${accentIcon}`}><Bell size={20}/></span><div><h2 className="text-lg font-semibold">{title}</h2><p className="text-sm text-slate-500">{subtitle}</p></div></header>
    {(error || notice) && <div role="status" className={`rounded-lg border px-3 py-2 text-sm ${error ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>{error || notice}</div>}
    {!config ? <div className={card}>{noConfigText}<button className="ml-3 underline" onClick={() => void load()}>重试</button></div> : <>
      <div className={card}>
        <div role="tablist" aria-label="通知渠道" className="-mx-1 mb-4 flex gap-1 overflow-x-auto border-b border-slate-200">
          {tabs.map(t => { const Icon = t.icon; const active = tab === t.id; return <button key={t.id} type="button" role="tab" aria-selected={active} onClick={() => setTab(t.id)} className={`-mb-px inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm ${active ? `${accentTab} font-semibold` : 'border-transparent text-slate-500 hover:text-slate-800'}`}><Icon size={16}/>{t.label}<span className={`rounded-full px-1.5 py-0.5 text-[11px] font-normal ${t.enabled ? 'bg-emerald-50 text-emerald-700' : t.configured ? 'bg-slate-100 text-slate-500' : 'bg-slate-50 text-slate-400'}`}>{t.enabled ? '已启用' : t.configured ? '未启用' : '未配置'}</span></button>; })}
        </div>

        {tab === 'email' && <div role="tabpanel" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">{enableToggle(config.emailEnabled, v => setConfig({ ...config, emailEnabled: v }), '启用邮件通知')}<span className={hint}>{config.emailConfigured ? 'SMTP 配置完整' : 'SMTP 配置不完整'} · 密码仅写入，不会回显</span></div>
          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-semibold text-slate-700">SMTP 服务器</legend>
            <label className="block text-sm">常用邮箱（可选，一键填写服务器）<select className={`${input} mt-1`} value="" onChange={e => applyPreset(e.target.value)}><option value="">选择邮箱服务商…</option>{MAIL_PRESETS.map(p => <option key={p.id} value={p.id}>{p.label}（{p.host}:{p.port}）</option>)}</select></label>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.2fr)]">
              <label className="block text-sm">服务器地址<input className={`${input} mt-1`} placeholder="smtp.qq.com" value={config.smtpHost || ''} onChange={e => setConfig({ ...config, smtpHost: e.target.value })}/></label>
              <label className="block text-sm">端口<input className={`${input} mt-1`} type="number" min="1" max="65535" value={config.smtpPort ?? ''} onChange={e => setPort(Number(e.target.value))}/></label>
              <label className="block text-sm">加密方式<select className={`${input} mt-1`} value={config.smtpSecure ? 'tls' : 'starttls'} onChange={e => setConfig({ ...config, smtpSecure: e.target.value === 'tls' })}><option value="tls">SSL/TLS（通常 465）</option><option value="starttls">STARTTLS（通常 587）</option></select></label>
            </div>
            {mismatch ? <p className="text-xs text-rose-700">{mismatch}</p> : <p className={hint}>改端口时会自动匹配加密方式；不会以明文发送。</p>}
          </fieldset>
          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-semibold text-slate-700">登录账号</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm">用户名（通常是完整邮箱地址）<input className={`${input} mt-1`} autoComplete="username" placeholder="name@qq.com" value={config.smtpUsername || ''} onChange={e => setConfig({ ...config, smtpUsername: e.target.value })}/></label>
              <label className="block text-sm">密码 / 授权码<input className={`${input} mt-1`} type="password" autoComplete="new-password" placeholder={config.smtpPasswordConfigured ? '已设置；留空表示不更改' : 'QQ/163 邮箱请填授权码'} value={smtpPassword} onChange={e => { setSmtpPassword(e.target.value); setClearSmtpPassword(false); }}/></label>
            </div>
            {presetNote && <p className="rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-800">{presetNote}</p>}
            {config.smtpPasswordConfigured && <label className="flex items-center gap-2 text-xs text-rose-700"><input type="checkbox" checked={clearSmtpPassword} onChange={e => setClearSmtpPassword(e.target.checked)}/>清除已保存的密码</label>}
          </fieldset>
          <label className="block text-sm">收件人（多个地址用逗号分隔，最多 10 个）<input className={`${input} mt-1`} placeholder="boss@example.com, ops@example.com" value={config.emailTo || ''} onChange={e => setConfig({ ...config, emailTo: e.target.value })}/></label>
          <details className="group rounded-lg border border-slate-200 px-3 py-2" open={!!config.smtpFrom && config.smtpFrom.trim() !== config.smtpUsername.trim()}>
            <summary className="flex cursor-pointer list-none items-center justify-between text-sm text-slate-600">高级：自定义发件人（一般不用填）<ChevronDown size={16} className="transition-transform group-open:rotate-180"/></summary>
            <div className="mt-3 space-y-1">
              <label className="block text-sm">发件人地址<input className={`${input} mt-1`} placeholder={senderFallback ? `留空则使用 ${senderFallback}` : '用户名不是邮箱时必填'} value={config.smtpFrom || ''} onChange={e => setConfig({ ...config, smtpFrom: e.target.value })}/></label>
              <p className={hint}>QQ、163、Gmail 等要求发件人与登录账号一致，留空即可。只有 SendGrid、阿里云邮件推送等用户名不是邮箱的服务才需要填写。</p>
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-3">{testButton('email', '发送测试邮件')}<span className={hint}>测试使用当前表单内容，不会保存；密码留空沿用已保存的密码。</span></div>
        </div>}

        {tab === 'telegram' && <div role="tabpanel" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">{enableToggle(config.telegramEnabled, v => setConfig({ ...config, telegramEnabled: v }), '启用 Telegram 通知')}<span className={hint}>{config.telegramConfigured ? '已配置凭据' : '尚未配置凭据'} · 凭据仅写入，不会回显</span></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">Bot Token<input className={`${input} mt-1`} type="password" autoComplete="new-password" placeholder={config.telegramConfigured ? '已配置；留空表示不更改' : '输入 Bot Token'} value={botToken} onChange={e => { setBotToken(e.target.value); setClearTelegram(false); }}/></label>
            <label className="block text-sm">Chat ID<input className={`${input} mt-1`} value={chatId} onChange={e => setChatId(e.target.value)} placeholder={config.telegramConfigured ? '已配置；留空表示不更改' : 'Telegram Chat ID'}/></label>
          </div>
          {config.telegramConfigured && <label className="flex items-center gap-2 text-xs text-rose-700"><input type="checkbox" checked={clearTelegram} onChange={e => setClearTelegram(e.target.checked)}/>清除已保存凭据</label>}
          <div className="border-t border-slate-100 pt-3">{testButton('telegram', '发送测试消息')}</div>
        </div>}

        {tab === 'webhook' && <div role="tabpanel" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">{enableToggle(config.webhookEnabled, v => setConfig({ ...config, webhookEnabled: v }), '启用 Webhook 通知')}<span className={hint}>{config.webhookConfigured ? '已配置地址' : '尚未配置地址'} · URL 仅写入，不会回显</span></div>
          <label className="block text-sm">Webhook URL（仅 HTTPS）<input className={`${input} mt-1`} type="password" autoComplete="new-password" placeholder={config.webhookConfigured ? '已配置；留空表示不更改' : 'https://…'} value={webhookUrl} onChange={e => { setWebhookUrl(e.target.value); setClearWebhook(false); }}/></label>
          {config.webhookConfigured && <label className="flex items-center gap-2 text-xs text-rose-700"><input type="checkbox" checked={clearWebhook} onChange={e => setClearWebhook(e.target.checked)}/>清除已保存 URL</label>}
          <div className="border-t border-slate-100 pt-3">{testButton('webhook', '发送测试消息')}</div>
        </div>}
      </div>

      <div className={`${card} space-y-3`}>
        <div><h3 className="font-semibold">事件通知</h3><p className={hint}>选择要推送的事件，并设置严重程度与消息模板。已启用的渠道都会收到。</p></div>
        <div className="divide-y divide-slate-100">{events.map(([key, label]) => { const ev = config.events[key] || DEFAULT_EVENT; return <div key={key} className="grid gap-2 py-2.5 sm:grid-cols-[minmax(140px,1fr)_100px_minmax(200px,2.5fr)] sm:items-center">
          <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={ev.enabled} onChange={e => patchEvent(key, { enabled: e.target.checked })}/>{label}</label>
          <select className={input} aria-label={`${label}严重程度`} disabled={!ev.enabled} value={ev.severity} onChange={e => patchEvent(key, { severity: e.target.value as Severity })}><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="critical">紧急</option></select>
          <input className={`${input} disabled:bg-slate-50 disabled:text-slate-400`} aria-label={`${label}消息模板`} disabled={!ev.enabled} value={ev.template} onChange={e => patchEvent(key, { template: e.target.value })} placeholder="消息模板"/>
        </div>; })}</div>
      </div>

      <div className="flex justify-end"><button type="button" onClick={() => void save()} disabled={busy} className={`inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50 ${accentButton}`}>{busy ? <Loader2 className="animate-spin" size={16}/> : <Save size={16}/>}保存配置</button></div>
    </>}
  </section>;
}
