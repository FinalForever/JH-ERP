import { NextRequest, NextResponse } from 'next/server';
import { enterTenantSchema, getCurrentTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireAdmin, requireAuth } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { toPinyinInitials } from '@/lib/pinyin';
import { normalizeUniqueName } from '@/lib/name-identity';
import { dispatchTenantNotification } from '@/lib/notifications';
import { serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT } from '@/lib/system-settings-response';
import { formatSystemSettingAuditSummary, formatSystemSettingLabels } from '@/lib/system-setting-audit';
import { normalizeSalesPriceHintFields } from '@/lib/sales-price-hint';
import { readJsonBody } from '@/lib/request-json';

export async function GET() {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const settings = await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
    select: SYSTEM_SETTINGS_PUBLIC_SELECT,
  });

  return NextResponse.json({ settings: serializeSystemSettingsForClient(settings) });
}

const ALLOWED_FIELDS = new Set([
  'orgAccount',
  'orgEmail',
  'shopName',
  'shopAddress',
  'shopPhone',
  'shopLogoUrl',
  'shopStampUrl',
  'defaultUnit',
  'barcodePrefix',
  'enableMultiUnit',
  'enableMultiSpec',
  'defaultLowStockAlert',
  'productFieldConfig',
  'defaultCustomerName',
  'defaultWholesaleCustomerName',
  'showUnpaidSalesOrders',
  'enableCreditLimitWarn',
  'defaultPaymentTerms',
  'priceRefMode',
  'autoFillCustomerPrice',
  'allowNegativeStock',
  'enableLineDiscount',
  'warnBelowPurchasePrice',
  'mergeSameProductOnScan',
  'defaultFullPayment',
  'showProfitOnSalesOrder',
  'salesPriceHintFields',
  'enableMultiSpecBatch',
  'roundingRule',
  'autoCreateProduct',
  'priceIncludesTax',
  'priceDecimals',
  'qtyDecimals',
]);

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (!ALLOWED_FIELDS.has(k)) continue;
    if (k === 'showUnpaidSalesOrders') {
      if (typeof v !== 'boolean') return NextResponse.json({ error: 'showUnpaidSalesOrders 必须是布尔值' }, { status: 400 });
      data[k] = v;
    } else if (k === 'salesPriceHintFields') {
      const fields = normalizeSalesPriceHintFields(v);
      if (!fields) return NextResponse.json({ error: '开单价格提示字段配置无效' }, { status: 400 });
      data[k] = fields;
    } else {
      data[k] = v;
    }
  }

  const retailName = typeof data.defaultCustomerName === 'string' && data.defaultCustomerName.trim()
    ? data.defaultCustomerName.trim()
    : null;
  const wholesaleName = typeof data.defaultWholesaleCustomerName === 'string' && data.defaultWholesaleCustomerName.trim()
    ? data.defaultWholesaleCustomerName.trim()
    : null;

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
        if (previousName && normalizeUniqueName(previousName) !== normalizeUniqueName(retailName)) {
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
        if (previousName && normalizeUniqueName(previousName) !== normalizeUniqueName(wholesaleName)) {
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
    if (err instanceof Error && err.message === 'CUSTOMER_NAME_DUPLICATE') {
      return NextResponse.json({ error: '默认客户名称与现有客户名称重复，不能保存' }, { status: 409 });
    }
    throw err;
  }

  // 同步更新全局主账号注册表中的主账号标识、绑定邮箱与店铺名称
  if (data.orgAccount !== undefined || data.orgEmail !== undefined || data.shopName !== undefined) {
    const schemaName = getCurrentTenantSchema();
    const tenantPatch: Record<string, unknown> = {};
    if (typeof data.orgAccount === 'string' && data.orgAccount.trim()) {
      tenantPatch.accountCode = data.orgAccount.trim().toLowerCase();
    }
    if (typeof data.orgEmail === 'string') {
      tenantPatch.email = data.orgEmail.trim().toLowerCase() || null;
    }
    if (typeof data.shopName === 'string' && data.shopName.trim()) {
      tenantPatch.shopName = data.shopName.trim();
    }
    if (Object.keys(tenantPatch).length > 0) {
      await publicPrisma.tenant
        .updateMany({ where: { schemaName }, data: tenantPatch })
        .catch(() => {});
    }
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'settings_changed', {
    detail: `更新配置项：${formatSystemSettingLabels(Object.keys(data))}`, operator: auth.user.name,
  });
  return NextResponse.json({ settings: serializeSystemSettingsForClient(updated) });
}
