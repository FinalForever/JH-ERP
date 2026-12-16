import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { enterTenantSchema, getPrismaForSchema } from '@/lib/prisma';
import { ErpWorkspace } from '@/components/ErpWorkspace';
import { SuperAdminWorkspace } from '@/components/SuperAdminWorkspace';
import { SystemSettings } from '@/lib/types';
import { serializeSystemSettingsForClient } from '@/lib/system-settings-response';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const session = await getCurrentUser();
  if (!session) {
    redirect('/login');
  }

  // 独立平台超级管理员仅进入超级管理控制台，不进入业务进销存工作台
  if (session.isSuperAdmin) {
    return (
      <SuperAdminWorkspace
        initialAdmin={{
          id: session.userId,
          username: session.username,
          name: session.name,
        }}
      />
    );
  }

  const tenantSchema = session.tenantSchema;
  enterTenantSchema(tenantSchema);
  const tenantDb = getPrismaForSchema(tenantSchema);
  const dbSettings = await tenantDb.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });

  // v2.1.93：首屏设置统一走 serializeSystemSettingsForClient。手写的字段清单陆续漏过
  // `salesPriceHintFields`（销售开单价提示列）等新增项：服务端存在、设置页也能改，但首屏拿不到，
  // 要等用户手动进设置页保存一次才生效。白名单在此处只此一份，加字段从 SYSTEM_SETTINGS_PUBLIC_SELECT 走。
  const initialSettings = serializeSystemSettingsForClient(dbSettings) as unknown as SystemSettings;

  return (
    <ErpWorkspace
      initialUser={{
        id: session.userId,
        username: session.username,
        name: session.name,
        role: session.role,
        roleLabel: session.roleLabel ?? null,
        permissions: session.permissions ?? null,
        isSuperAdmin: false,
      }}
      initialSettings={initialSettings}
    />
  );
}
