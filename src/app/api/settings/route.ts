import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { UserRole } from '@/generated/prisma/enums';
import { hasPermission } from '@/lib/permissions';
import { settingsPatchPermissionGap, settingsPatchPermissionMessage } from '@/lib/settings-patch-permissions';
import { enterTenantSchema, getCurrentTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAuth } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { toPinyinInitials } from '@/lib/pinyin';
import { normalizeUniqueName } from '@/lib/name-identity';
import { dispatchTenantNotification } from '@/lib/notifications';
import { serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT } from '@/lib/system-settings-response';
import { formatSystemSettingAuditSummary, formatSystemSettingLabels } from '@/lib/system-setting-audit';
import { normalizeSalesPriceHintFields } from '@/lib/sales-price-hint';
import { readJsonBody } from '@/lib/request-json';
import { validateSettingsPatch } from '@/lib/settings-validation';
import { lockCustomers, lockSalesOrdersOfCustomers } from '@/lib/row-locks';
import {
  TenantIdentityConflictError,
  TenantIdentityInputError,
  revertTenantRegistryIdentity,
  syncTenantRegistryIdentity,
} from '@/lib/tenant-registry-sync';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  // v2.2.07：独立平台超级管理员的会话落在 public，本路由会 upsert 账套 system_settings，
  // 不拦就会往 public 里写一行（或直接 500）。超级管理员按设计不进入进销存（见 lib/auth.ts getCurrentUser）。
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能访问或修改业务账套设置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);

  const settings = await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
    select: SYSTEM_SETTINGS_PUBLIC_SELECT,
  });

  return noStoreJson({ settings: serializeSystemSettingsForClient(settings) });
}

export async function PATCH(req: NextRequest) {
  // v2.1.91：不再整条路由限定管理员——按字段分别校验 settings.edit / products.settings.edit，
  // 主账号身份类字段仍只有管理员能改（见 settings-patch-permissions.ts）。
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能访问或修改业务账套设置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const validation = validateSettingsPatch(body);
  if (!validation.success) return noStoreJson({ error: validation.error }, { status: 400 });
  const data = validation.data;
  const permissionGap = settingsPatchPermissionGap(Object.keys(data), {
    // v2.2.07：布尔的身份判定要把平台超级管理员排除在外——他的 role 也是 ADMIN，
    // 旧写法等于把「主账号身份类字段只有老板能改」这一条对他放开了。
    isAdmin: auth.user.role === UserRole.ADMIN && !auth.user.isSuperAdmin,
    settingsEdit: hasPermission(auth.user, 'settings.edit'),
    productsSettingsEdit: hasPermission(auth.user, 'products.settings.edit'),
  });
  if (permissionGap) return noStoreJson({ error: settingsPatchPermissionMessage(permissionGap) }, { status: 403 });
  if (data.salesPriceHintFields !== undefined) {
    const v = data.salesPriceHintFields;
    const fields = normalizeSalesPriceHintFields(v);
    if (!fields) return noStoreJson({ error: '开单价格提示字段配置无效' }, { status: 400 });
    data.salesPriceHintFields = fields;
  }

  const retailName = typeof data.defaultCustomerName === 'string' && data.defaultCustomerName.trim()
    ? data.defaultCustomerName.trim()
    : null;
  const wholesaleName = typeof data.defaultWholesaleCustomerName === 'string' && data.defaultWholesaleCustomerName.trim()
    ? data.defaultWholesaleCustomerName.trim()
    : null;

  // 主账号身份先写全局注册表（登录第一行的查找来源），再写账套设置；
  // 注册表冲突时直接返回 409，账套内一行都不改。
  const schemaName = getCurrentTenantSchema();
  let registrySync: Awaited<ReturnType<typeof syncTenantRegistryIdentity>> = null;
  if (data.orgAccount !== undefined || data.orgEmail !== undefined || data.shopName !== undefined) {
    try {
      registrySync = await syncTenantRegistryIdentity(schemaName, {
        orgAccount: typeof data.orgAccount === 'string' ? data.orgAccount : undefined,
        orgEmail: typeof data.orgEmail === 'string' ? data.orgEmail : undefined,
        shopName: typeof data.shopName === 'string' ? data.shopName : undefined,
      });
    } catch (err) {
      if (err instanceof TenantIdentityConflictError) return noStoreJson({ error: err.message }, { status: 409 });
      if (err instanceof TenantIdentityInputError) return noStoreJson({ error: err.message }, { status: 400 });
      throw err;
    }
  }

  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      let customers: Array<{ id: string; name: string; isDefaultWalkIn: boolean; isDefaultWholesale: boolean }> = [];
      let walkIn: (typeof customers)[number] | undefined;
      let wholesale: (typeof customers)[number] | undefined;

      if (retailName || wholesaleName) {
        const lockName = 'jh-erp:customer-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        customers = await tx.customer.findMany({
          select: { id: true, name: true, isDefaultWalkIn: true, isDefaultWholesale: true },
        });
        walkIn = customers.find((customer) => customer.isDefaultWalkIn);
        wholesale = customers.find((customer) => customer.isDefaultWholesale);

        if (retailName && !walkIn) {
          walkIn = customers.find((customer) => !customer.isDefaultWholesale && normalizeUniqueName(customer.name) === normalizeUniqueName(retailName));
        }
        if (wholesaleName && !wholesale) {
          wholesale = customers.find((customer) => !customer.isDefaultWalkIn && normalizeUniqueName(customer.name) === normalizeUniqueName(wholesaleName));
        }

        if (retailName && wholesaleName && normalizeUniqueName(retailName) === normalizeUniqueName(wholesaleName)) {
          throw new Error('CUSTOMER_NAME_DUPLICATE');
        }

        const changingIds = new Set<string>();
        if (retailName && walkIn) changingIds.add(walkIn.id);
        if (wholesaleName && wholesale) changingIds.add(wholesale.id);
        const unchangedNames = customers.filter((customer) => !changingIds.has(customer.id)).map((customer) => customer.name);
        if ((retailName && unchangedNames.some((name) => normalizeUniqueName(name) === normalizeUniqueName(retailName))) ||
            (wholesaleName && unchangedNames.some((name) => normalizeUniqueName(name) === normalizeUniqueName(wholesaleName)))) {
          throw new Error('CUSTOMER_NAME_DUPLICATE');
        }

        // v2.1.87：默认客户改名要回写历史销售单的 customerName。按全库统一锁序（主单据 → 往来方）：
        // 先把这两个客户名下的销售单按 id 升序锁齐，再锁 customers 行（两行按 id 升序一次锁齐）。
        // 旧写法「先 customer.update、再 salesOrder.updateMany」与销售改单/作废的锁序相反，会 AB/BA 死锁；
        // 默认零售客户名下往往就是全店最多的单据，这里冲突概率最高。
        // v2.1.91：这里用精确比较（`row.name !== nextName`）而不是 `normalizeUniqueName`——只改大小写/空白也要
        // 回写历史销售单的 customerName，否则单据上还是旧写法；上面的重名查重仍走归一化口径。
        const renamingCustomers = [
          { row: walkIn, nextName: retailName },
          { row: wholesale, nextName: wholesaleName },
        ].filter((item) => item.row && item.nextName && item.row.name !== item.nextName);
        if (renamingCustomers.length > 0) {
          // v2.1.90：两个默认客户可能同时改名——必须用**一条** `customer_id IN (...) ORDER BY id FOR UPDATE`
          // 一次锁齐，不能按客户分两条语句（分两条时并发顺序相反会 AB/BA 死锁）。
          await lockSalesOrdersOfCustomers(tx, renamingCustomers.map((item) => item.row!.id));
          await lockCustomers(tx, renamingCustomers.map((item) => item.row!.id));
        }
      }

      const savedSettings = await tx.systemSetting.upsert({
        where: { id: 1 },
        update: data,
        create: { id: 1, ...data },
        select: SYSTEM_SETTINGS_PUBLIC_SELECT,
      });

      if (retailName) {
        const previousName = walkIn?.name;
        const savedCustomer = walkIn
          ? await tx.customer.update({
              where: { id: walkIn.id },
              data: { name: retailName, pinyin: toPinyinInitials(retailName), isDefaultWalkIn: true, isActive: true },
            })
          : await tx.customer.create({
              data: { name: retailName, pinyin: toPinyinInitials(retailName), isDefaultWalkIn: true, creditLimit: 0, debtBalance: 0, isActive: true },
            });
        if (previousName && previousName !== retailName) {
          await tx.salesOrder.updateMany({ where: { customerId: savedCustomer.id }, data: { customerName: retailName } });
        }
      }

      if (wholesaleName) {
        const previousName = wholesale?.name;
        const savedCustomer = wholesale
          ? await tx.customer.update({
              where: { id: wholesale.id },
              data: { name: wholesaleName, pinyin: toPinyinInitials(wholesaleName), isDefaultWholesale: true, isActive: true },
            })
          : await tx.customer.create({
              data: { name: wholesaleName, pinyin: toPinyinInitials(wholesaleName), isDefaultWholesale: true, creditLimit: 0, debtBalance: 0, isActive: true },
            });
        if (previousName && previousName !== wholesaleName) {
          await tx.salesOrder.updateMany({ where: { customerId: savedCustomer.id }, data: { customerName: wholesaleName } });
        }
      }

      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'SETTINGS_UPDATE',
        entityType: 'SystemSetting',
        entityId: '1',
        ipAddress: getClientIp(req),
        summary: formatSystemSettingAuditSummary(Object.keys(data)),
      }, tx);
      return savedSettings;
    }, { maxWait: 15_000, timeout: 120_000 });
  } catch (err) {
    // 账套内保存失败时，注册表必须回到原值，否则两库身份再次分叉。
    if (registrySync) await revertTenantRegistryIdentity(schemaName, registrySync);
    if (err instanceof Error && err.message === 'CUSTOMER_NAME_DUPLICATE') {
      return noStoreJson({ error: '默认客户名称与现有客户名称重复，不能保存' }, { status: 409 });
    }
    throw err;
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'settings_changed', {
    detail: `更新配置项：${formatSystemSettingLabels(Object.keys(data))}`, operator: auth.user.name,
  });
  return noStoreJson({ settings: serializeSystemSettingsForClient(updated) });
}
