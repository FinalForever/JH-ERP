import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { enterTenantSchema, getPrismaForSchema } from '@/lib/prisma';
import { ErpWorkspace } from '@/components/ErpWorkspace';
import { SuperAdminWorkspace } from '@/components/SuperAdminWorkspace';
import { SystemSettings } from '@/lib/types';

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

  const tenantSchema = session.tenantSchema || 'public';
  enterTenantSchema(tenantSchema);
  const tenantDb = getPrismaForSchema(tenantSchema);
  const dbSettings = await tenantDb.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });

  const initialSettings: SystemSettings = {
    orgAccount: dbSettings.orgAccount,
    orgEmail: dbSettings.orgEmail,
    shopName: dbSettings.shopName,
    shopAddress: dbSettings.shopAddress,
    shopPhone: dbSettings.shopPhone,
    shopLogoUrl: dbSettings.shopLogoUrl,
    shopStampUrl: dbSettings.shopStampUrl,
    defaultUnit: dbSettings.defaultUnit,
    barcodePrefix: dbSettings.barcodePrefix,
    enableMultiUnit: dbSettings.enableMultiUnit,
    enableMultiSpec: dbSettings.enableMultiSpec,
    defaultLowStockAlert: dbSettings.defaultLowStockAlert,
    productFieldConfig: (dbSettings.productFieldConfig as SystemSettings["productFieldConfig"]) ?? null,
    defaultCustomerName: dbSettings.defaultCustomerName,
    defaultWholesaleCustomerName: dbSettings.defaultWholesaleCustomerName,
    showUnpaidSalesOrders: dbSettings.showUnpaidSalesOrders,
    enableCreditLimitWarn: dbSettings.enableCreditLimitWarn,
    defaultPaymentTerms: dbSettings.defaultPaymentTerms,
    priceRefMode: dbSettings.priceRefMode,
    autoFillCustomerPrice: dbSettings.autoFillCustomerPrice,
    allowNegativeStock: dbSettings.allowNegativeStock,
    enableLineDiscount: dbSettings.enableLineDiscount,
    warnBelowPurchasePrice: dbSettings.warnBelowPurchasePrice,
    mergeSameProductOnScan: dbSettings.mergeSameProductOnScan,
    defaultFullPayment: dbSettings.defaultFullPayment,
    showProfitOnSalesOrder: dbSettings.showProfitOnSalesOrder,
    enableMultiSpecBatch: dbSettings.enableMultiSpecBatch,
    roundingRule: dbSettings.roundingRule,
    autoCreateProduct: dbSettings.autoCreateProduct,
    priceIncludesTax: dbSettings.priceIncludesTax,
    priceDecimals: dbSettings.priceDecimals,
    qtyDecimals: dbSettings.qtyDecimals,
  };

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
