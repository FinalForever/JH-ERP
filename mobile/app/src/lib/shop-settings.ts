/** 店铺信息表单 → PATCH /api/settings 请求体：只提交有变化的字段（服务器 ALLOWED_FIELDS 内）。 */
export interface ShopForm {
  shopName: string;
  shopPhone: string;
  shopAddress: string;
  shopLogoUrl: string | null;
}

export const SHOP_FIELDS = ['shopName', 'shopPhone', 'shopAddress', 'shopLogoUrl'] as const;
// 印章已从店铺信息移除（电脑版同样没有）；数据库字段 shopStampUrl 保留，App 不再读写。

export function shopSettingsPatch(initial: ShopForm, form: ShopForm): Partial<ShopForm> {
  const patch: Record<string, string | null> = {};
  for (const key of SHOP_FIELDS) {
    const before = key === 'shopLogoUrl' ? initial[key] || null : String(initial[key] || '').trim();
    const after = key === 'shopLogoUrl' ? form[key] || null : String(form[key] || '').trim();
    if (before !== after) patch[key] = after;
  }
  return patch as Partial<ShopForm>;
}
