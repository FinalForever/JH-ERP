'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, CheckCircle2, Cloud, DatabaseBackup, RefreshCw, Save, Settings2 } from 'lucide-react';
import type { PlatformRuntimeSettings } from '@/lib/platform-runtime-settings';

const DEFAULT_SETTINGS: PlatformRuntimeSettings = {
  httpAllowedCidrs: '192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8',
  proxySharedSecretConfigured: false,
  backup: { retentionDays: 30, diskLowUsedPercent: 85, cron: '0 3 * * *', remote: '' },
  pdf: { exportMaxBodyBytes: 5 * 1024 * 1024, renderConcurrency: 2, renderQueueMax: 8, renderQueueTimeoutMs: 20_000, renderTimeoutMs: 40_000, sanitizeTimeoutMs: 5_000 },
  uploadCleanup: { enabled: true, minAgeHours: 72, trashDays: 30, intervalMs: 6 * 60 * 60 * 1000 },
};

const MIB = 1024 * 1024;
const MINUTE = 60_000;

export function PlatformBackupSettings() {
  const [settings, setSettings] = useState<PlatformRuntimeSettings>(DEFAULT_SETTINGS);
  const [proxySecretDraft, setProxySecretDraft] = useState('');
  const [clearProxySecret, setClearProxySecret] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/superadmin/runtime-settings', { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.settings) throw new Error(data.error || '读取平台设置失败。');
      setSettings(data.settings as PlatformRuntimeSettings);
      setProxySecretDraft('');
      setClearProxySecret(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取平台设置失败。');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function updateBackup<K extends keyof PlatformRuntimeSettings['backup']>(key: K, value: PlatformRuntimeSettings['backup'][K]) {
    setSettings((current) => ({ ...current, backup: { ...current.backup, [key]: value } }));
  }
  function updatePdf<K extends keyof PlatformRuntimeSettings['pdf']>(key: K, value: PlatformRuntimeSettings['pdf'][K]) {
    setSettings((current) => ({ ...current, pdf: { ...current.pdf, [key]: value } }));
  }
  function updateUpload<K extends keyof PlatformRuntimeSettings['uploadCleanup']>(key: K, value: PlatformRuntimeSettings['uploadCleanup'][K]) {
    setSettings((current) => ({ ...current, uploadCleanup: { ...current.uploadCleanup, [key]: value } }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/superadmin/runtime-settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...settings, proxySharedSecret: proxySecretDraft, clearProxySharedSecret: clearProxySecret }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.settings) throw new Error(data.error || '保存平台设置失败。');
      setSettings(data.settings as PlatformRuntimeSettings);
      setProxySecretDraft('');
      setClearProxySecret(false);
      setNotice(proxySecretDraft || clearProxySecret
        ? '平台设置已保存；代理共享密钥立即生效，PDF 参数立即生效，备份按新计划运行。'
        : '平台设置已保存；PDF 参数立即生效，备份按新计划运行，清理任务会在下一次检查时读取新设置。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存平台设置失败。');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <div className="flex items-center gap-2 p-5 text-slate-500"><RefreshCw className="h-4 w-4 animate-spin" />正在读取平台设置…</div>;
  }

  return (
    <div className="max-w-4xl space-y-5">
      <div>
        <h2 className="flex items-center gap-2 text-base font-bold text-slate-800">
          <Settings2 className="h-5 w-5 text-brand-600" /> 平台运行与备份设置
        </h2>
        <p className="mt-1 text-slate-500">统一管理代理访问、定时备份、PDF 导出和上传文件清理。其他运行参数首次打开沿用当前 .env 值或程序默认值，保存后以此页设置为准。</p>
      </div>

      {error && <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-red-700"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{error}</div>}
      {notice && <div role="status" className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-emerald-700"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />{notice}</div>}

      <form onSubmit={save} className="space-y-5">
        <section className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
          <h3 className="font-semibold text-slate-800">HTTP 明文访问来源白名单</h3>
          <label className="block space-y-1.5">
            <span className="font-medium text-slate-700">允许明文 HTTP 访问的 IPv4/IPv6 CIDR（逗号分隔）</span>
            <textarea rows={3} maxLength={2048} value={settings.httpAllowedCidrs} onChange={(event) => setSettings((current) => ({ ...current, httpAllowedCidrs: event.target.value }))} placeholder="192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8" className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm" />
            <span className="block text-[11px] text-slate-600">最多 64 条有效 CIDR，按实际局域网/组网网段收窄。未通过共享密钥认证的代理头不参与来源判断。</span>
          </label>
          <p className="text-[11px] leading-5 text-amber-900">保存后动态生效，无需重建镜像。缩窄或清空白名单会立即拒绝不匹配来源的明文 HTTP，可能使当前会话断开；通过受信任 HTTPS 代理的访问不受此白名单限制。</p>
        </section>

        <section className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <h3 className="font-semibold text-slate-800">HTTPS 反向代理共享密钥</h3>
          <p className="text-sm text-slate-600">当前状态：<strong className={settings.proxySharedSecretConfigured ? 'text-emerald-700' : 'text-amber-700'}>{settings.proxySharedSecretConfigured ? '已设置' : '未设置'}</strong></p>
          <label className="block max-w-2xl space-y-1.5">
            <span className="font-medium text-slate-700">设置或轮换密钥</span>
            <input type="password" autoComplete="new-password" maxLength={512} value={proxySecretDraft} disabled={clearProxySecret} onChange={(event) => setProxySecretDraft(event.target.value)} placeholder="粘贴或输入至少 24 个字符；留空表示保持不变" className="h-10 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm disabled:bg-slate-100" />
          </label>
          <p className="text-[11px] leading-5 text-slate-600">公网代理必须附加请求头 <code>X-JH-Proxy-Secret</code>，值与此处设置完全一致，并正确设置/转发 <code>X-Forwarded-For</code>。密钥只以 SHA-256 摘要保存在数据库；界面与 API 不会回显明文或摘要。保存新值后立即生效，请同步更新反向代理配置。</p>
          <label className="flex items-start gap-2 text-sm text-rose-800">
            <input type="checkbox" checked={clearProxySecret} onChange={(event) => { setClearProxySecret(event.target.checked); if (event.target.checked) setProxySecretDraft(''); }} className="mt-1 h-4 w-4 accent-rose-600" />
            <span>清除已保存的代理共享密钥。清除后代理请求会按未认证明文 HTTP 处理；公网来源通常会被拒绝，请确保仍能从允许的内网访问。</span>
          </label>
        </section>

        <section className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <h3 className="flex items-center gap-2 font-semibold text-slate-800"><DatabaseBackup className="h-4 w-4 text-brand-600" />定时加密备份</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="font-medium text-slate-700">本地备份保留天数</span>
              <div className="flex items-center gap-2"><input type="number" required min={1} max={3650} step={1} value={settings.backup.retentionDays} onChange={(event) => updateBackup('retentionDays', Number(event.target.value))} className="h-9 w-32 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">天（1–3650）</span></div>
              <span className="block text-[11px] text-slate-500">本地和远端备份均按此期限自动清理。</span>
            </label>
            <label className="block space-y-1.5">
              <span className="font-medium text-slate-700">低磁盘告警阈值</span>
              <div className="flex items-center gap-2"><input type="number" required min={1} max={99} step={1} value={settings.backup.diskLowUsedPercent} onChange={(event) => updateBackup('diskLowUsedPercent', Number(event.target.value))} className="h-9 w-32 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">% 已用（1–99）</span></div>
              <span className="block text-[11px] text-slate-500">达到阈值后发送 disk_low 平台告警。</span>
            </label>
          </div>
          <label className="block max-w-lg space-y-1.5">
            <span className="font-medium text-slate-700">定时备份 Cron 表达式</span>
            <input type="text" required maxLength={128} value={settings.backup.cron} onChange={(event) => updateBackup('cron', event.target.value)} placeholder="0 3 * * *" className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm" />
            <span className="block text-[11px] text-slate-500">5 段数字 Cron，时区为 Asia/Shanghai。默认 <code>0 3 * * *</code>，即每天凌晨 03:00。</span>
          </label>

          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex items-center gap-2 font-medium text-slate-700"><Cloud className="h-4 w-4 text-brand-600" />远端备份同步目标</div>
            <label className="block max-w-lg space-y-1.5">
              <span className="sr-only">rclone 远端目标</span>
              <input type="text" maxLength={512} value={settings.backup.remote} onChange={(event) => updateBackup('remote', event.target.value)} placeholder="留空表示仅本地；例如 s3backup:my-bucket/erp" className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 font-mono text-sm" />
              <span className="block text-[11px] text-slate-500">填写 <code>remote-name:path</code> 启用同步；留空关闭远端同步。启用前需在服务器 <code>backup/rclone.conf</code> 配好对应远端。</span>
            </label>
            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-[11px] leading-5 text-amber-900">远端账号、访问密钥和密码不会写入平台设置或 .env，只保存在 <code>backup/rclone.conf</code>；WebDAV 密码需先用 <code>rclone obscure</code> 处理。配置文件只读挂载给备份容器。</div>
          </div>
        </section>

        <section className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <div>
            <h3 className="font-semibold text-slate-800">PDF 导出限制</h3>
            <p className="mt-1 text-[11px] text-slate-500">设置有明确安全范围；每位用户仍最多 1 个运行任务和 1 个排队任务。</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">单次请求体上限</span><div className="flex items-center gap-2"><input type="number" required min={1} max={20} step={1} value={Number((settings.pdf.exportMaxBodyBytes / MIB).toFixed(2))} onChange={(event) => updatePdf('exportMaxBodyBytes', Math.round(Number(event.target.value) * MIB))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">MiB（1–20）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">全局同时渲染数</span><div className="flex items-center gap-2"><input type="number" required min={1} max={8} step={1} value={settings.pdf.renderConcurrency} onChange={(event) => updatePdf('renderConcurrency', Number(event.target.value))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">个（1–8）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">全局排队上限</span><div className="flex items-center gap-2"><input type="number" required min={0} max={64} step={1} value={settings.pdf.renderQueueMax} onChange={(event) => updatePdf('renderQueueMax', Number(event.target.value))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">个（0–64）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">队列等待期限</span><div className="flex items-center gap-2"><input type="number" required min={0.1} max={120} step={0.1} value={Number((settings.pdf.renderQueueTimeoutMs / 1000).toFixed(1))} onChange={(event) => updatePdf('renderQueueTimeoutMs', Math.round(Number(event.target.value) * 1000))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">秒（0.1–120）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">PDF 渲染硬超时</span><div className="flex items-center gap-2"><input type="number" required min={1} max={120} step={1} value={Number((settings.pdf.renderTimeoutMs / 1000).toFixed(0))} onChange={(event) => updatePdf('renderTimeoutMs', Math.round(Number(event.target.value) * 1000))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">秒（1–120）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">HTML 净化超时</span><div className="flex items-center gap-2"><input type="number" required min={0.5} max={30} step={0.5} value={Number((settings.pdf.sanitizeTimeoutMs / 1000).toFixed(1))} onChange={(event) => updatePdf('sanitizeTimeoutMs', Math.round(Number(event.target.value) * 1000))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm" /><span className="text-slate-500">秒（0.5–30）</span></div></label>
          </div>
        </section>

        <section className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <div>
            <h3 className="font-semibold text-slate-800">孤儿上传文件清理</h3>
            <p className="mt-1 text-[11px] text-slate-500">无引用文件先移入同目录回收站，达到回收站期限后才永久删除。</p>
          </div>
          <label className="flex items-center gap-2 font-medium text-slate-700"><input type="checkbox" checked={settings.uploadCleanup.enabled} onChange={(event) => updateUpload('enabled', event.target.checked)} className="h-4 w-4 accent-brand-600" />启用后台孤儿文件清理</label>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">纳入清理的最短文件年龄</span><div className="flex items-center gap-2"><input type="number" required min={24} max={8760} step={1} disabled={!settings.uploadCleanup.enabled} value={settings.uploadCleanup.minAgeHours} onChange={(event) => updateUpload('minAgeHours', Number(event.target.value))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm disabled:bg-slate-100" /><span className="text-slate-500">小时（24–8760）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">回收站保留期限</span><div className="flex items-center gap-2"><input type="number" required min={1} max={3650} step={1} disabled={!settings.uploadCleanup.enabled} value={settings.uploadCleanup.trashDays} onChange={(event) => updateUpload('trashDays', Number(event.target.value))} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm disabled:bg-slate-100" /><span className="text-slate-500">天（1–3650）</span></div></label>
            <label className="block space-y-1.5"><span className="font-medium text-slate-700">清理检查间隔</span><div className="flex items-center gap-2"><input type="number" required min={1} max={10080} step={1} disabled={!settings.uploadCleanup.enabled} value={Math.round(settings.uploadCleanup.intervalMs / MINUTE)} onChange={(event) => updateUpload('intervalMs', Number(event.target.value) * MINUTE)} className="h-9 w-28 rounded-md border border-slate-300 bg-white px-3 text-sm disabled:bg-slate-100" /><span className="text-slate-500">分钟（1–10080）</span></div></label>
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={saving} className="inline-flex h-9 items-center gap-2 rounded-md bg-brand-600 px-4 font-semibold text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-60">
            {saving ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {saving ? '保存中…' : '保存平台设置'}
          </button>
          <button type="button" onClick={() => void load()} disabled={saving} className="h-9 rounded-md border border-slate-300 bg-white px-3 text-slate-700 hover:bg-slate-100 disabled:opacity-60">重新读取</button>
          <span className="text-[11px] text-slate-500">所有保存值均经服务端范围校验并记录超管审计。</span>
        </div>
      </form>
    </div>
  );
}
