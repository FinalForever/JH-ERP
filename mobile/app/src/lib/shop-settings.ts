/** 店铺信息表单 → PATCH /api/settings 请求体：只提交有变化的字段（服务器 ALLOWED_FIELDS 内）。 */
export interface ShopForm {
  shopName: string;
  shopPhone: string;
  shopAddress: string;
  shopLogoUrl: string | null;
  shopStampUrl: string | null;
}

export const SHOP_FIELDS = ['shopName', 'shopPhone', 'shopAddress', 'shopLogoUrl', 'shopStampUrl'] as const;

export function shopSettingsPatch(initial: ShopForm, form: ShopForm): Partial<ShopForm> {
  const patch: Record<string, string | null> = {};
  for (const key of SHOP_FIELDS) {
    const before = key === 'shopLogoUrl' || key === 'shopStampUrl' ? initial[key] || null : String(initial[key] || '').trim();
    const after = key === 'shopLogoUrl' || key === 'shopStampUrl' ? form[key] || null : String(form[key] || '').trim();
    if (before !== after) patch[key] = after;
  }
  return patch as Partial<ShopForm>;
}
