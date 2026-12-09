'use client';
import { NotificationCenterPanel } from '@/components/notifications/NotificationCenterPanel';

const EVENTS: [string, string][] = [['login_success','登录成功'],['login_failed','多次登录失败'],['sales_created','销售单创建'],['sales_updated','销售单修改'],['sales_voided','销售单作废'],['purchase_created','进货单创建'],['purchase_updated','进货单修改'],['purchase_voided','进货单作废'],['purchase_return_created','采购退货创建'],['purchase_return_voided','采购退货作废'],['stocktake_completed','库存盘点完成'],['user_changed','用户/角色变更'],['settings_changed','账套设置变更']];

export function NotificationCenter() {
  return <NotificationCenterPanel
    apiBase="/api/notifications/tenant"
    title="租户通知中心"
    subtitle="配置通知渠道及需要接收的系统事件。"
    events={EVENTS}
    accent="blue"
    savedNotice="通知配置已保存。"
    loadErrorFallback="读取通知配置失败；请确认当前账号有通知设置权限。"
    noConfigText="当前无法加载配置。请确认账号已获通知配置权限后重试。"
  />;
}
