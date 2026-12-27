'use client';
import { useRef, useState } from 'react';
import { NotificationCenterPanel } from '@/components/notifications/NotificationCenterPanel';
import { SuperAdminReauthDialog } from './SuperAdminReauthDialog';

const EVENTS: [string, string][] = [['login_success','平台登录成功'],['login_failed','平台多次登录失败'],['backup_failed','整库备份失败'],['backup_sync_failed','异地备份同步失败'],['disk_low','备份磁盘空间不足']];

export function PlatformNotificationCenter({ totpEnabled = false }: { totpEnabled?: boolean }) {
  const [reauthOpen, setReauthOpen] = useState(false);
  const reauthResolverRef = useRef<((ok: boolean) => void) | null>(null);

  function requestReauth(): Promise<boolean> {
    return new Promise((resolve) => {
      reauthResolverRef.current = resolve;
      setReauthOpen(true);
    });
  }

  async function handleReauthSubmit(password: string, totpCode: string): Promise<string | null> {
    const res = await fetch('/api/superadmin/reauth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, ...(totpCode ? { totpCode } : {}) }),
    });
    const resData = await res.json().catch(() => ({}));
    if (!res.ok) return resData.error || '二次验证失败，请重试。';
    setReauthOpen(false);
    const resolve = reauthResolverRef.current;
    reauthResolverRef.current = null;
    resolve?.(true);
    return null;
  }

  function handleReauthClose() {
    setReauthOpen(false);
    const resolve = reauthResolverRef.current;
    reauthResolverRef.current = null;
    resolve?.(false);
  }

  return (
    <>
      <NotificationCenterPanel
        apiBase="/api/superadmin/notifications"
        title="平台通知中心"
        subtitle="配置平台级通知渠道、事件与严重程度。"
        events={EVENTS}
        accent="violet"
        savedNotice="平台通知配置已保存。"
        loadErrorFallback="读取失败；请确认当前账号有通知管理权限。"
        noConfigText="当前账号可能无权查看平台通知配置。"
        beforeSave={requestReauth}
      />
      {reauthOpen && (
        <SuperAdminReauthDialog
          title="确认保存平台通知配置"
          description={`此操作将修改平台级 SMTP / Telegram / Webhook 告警通道或凭据。\n请输入超级管理员登录密码${totpEnabled ? '和 2FA 动态口令' : ''}确认。`}
          totpEnabled={totpEnabled}
          confirmLabel="验证并保存"
          onSubmit={handleReauthSubmit}
          onClose={handleReauthClose}
        />
      )}
    </>
  );
}
