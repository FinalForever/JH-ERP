'use client';
import { NotificationCenterPanel } from '@/components/notifications/NotificationCenterPanel';

const EVENTS: [string, string][] = [['login_success','平台登录成功'],['login_failed','平台多次登录失败'],['backup_failed','整库备份失败'],['backup_sync_failed','异地备份同步失败'],['disk_low','备份磁盘空间不足']];

export function PlatformNotificationCenter() {
  return <NotificationCenterPanel
    apiBase="/api/superadmin/notifications"
    title="平台通知中心"
    subtitle="配置平台级通知渠道、事件与严重程度。"
    events={EVENTS}
    accent="violet"
    savedNotice="平台通知配置已保存。"
    loadErrorFallback="读取失败；请确认当前账号有通知管理权限。"
    noConfigText="当前账号可能无权查看平台通知配置。"
  />;
}
