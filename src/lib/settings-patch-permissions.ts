/**
 * `PATCH /api/settings` 的字段级权限 —— v2.1.91
 *
 * 旧代码整条路由都是 `requireAdmin()`：被授了「修改系统参数」的员工仍然改不了任何设置，
 * 而管理员又必须能改全部字段。这里把字段分成两组，按 `settings.edit` / `products.settings.edit` 校验：
 *   · 商品字段显示与自定义属性（商品主档展示口径）→ `products.settings.edit`；
 *   · 系统级开关（负库存/小数位/扫码合并/自动建品，见 SETTINGS_EDITABLE_PRODUCT_FIELDS）
 *     虽在商品设置里维护，口径属系统参数 → `settings.edit` 或 `products.settings.edit` 任一即可；
 *   · 其余系统参数、门店信息、默认值等 → `settings.edit`；
 *   · 主账号身份与管理员安全类字段始终只有管理员能改。
 */
export const PRODUCT_SETTINGS_FIELDS = [
  'productFieldConfig',
  'customAttributes',
  'salesPriceHintFields',
  'defaultUnit',
  'barcodePrefix',
  'enableMultiUnit',
  'enableMultiSpec',
  'defaultLowStockAlert',
  'mergeSameProductOnScan',
  'autoCreateProduct',
  'allowNegativeStock',
  'priceDecimals',
  'qtyDecimals',
] as const;

/**
 * 系统级开关：仍保留在 PRODUCT_SETTINGS_FIELDS 中（导出接口兼容），
 * 但 `settings.edit` 与 `products.settings.edit` 任一授权即可修改。
 */
export const SETTINGS_EDITABLE_PRODUCT_FIELDS = [
  'allowNegativeStock',
  'priceDecimals',
  'qtyDecimals',
  'mergeSameProductOnScan',
  'autoCreateProduct',
] as const;

/** 只有管理员能改的字段（主账号身份、安全与仅老板可见开关） */
export const ADMIN_ONLY_SETTINGS_FIELDS = ['orgAccount', 'orgEmail', 'showPurchasePriceInQuickPrice'] as const;

export type SettingsPatchPermissionGap =
  | { required: 'admin'; field: string }
  | { required: 'settings.edit'; field: string }
  | { required: 'products.settings.edit'; field: string };

export function settingsPatchPermissionGap(
  keys: readonly string[],
  grants: { isAdmin: boolean; settingsEdit: boolean; productsSettingsEdit: boolean },
): SettingsPatchPermissionGap | null {
  for (const field of keys) {
    if ((ADMIN_ONLY_SETTINGS_FIELDS as readonly string[]).includes(field)) {
      if (!grants.isAdmin) return { required: 'admin', field };
      continue;
    }
    if ((SETTINGS_EDITABLE_PRODUCT_FIELDS as readonly string[]).includes(field)) {
      if (!grants.isAdmin && !grants.settingsEdit && !grants.productsSettingsEdit) return { required: 'settings.edit', field };
      continue;
    }
    if ((PRODUCT_SETTINGS_FIELDS as readonly string[]).includes(field)) {
      if (!grants.isAdmin && !grants.productsSettingsEdit) return { required: 'products.settings.edit', field };
      continue;
    }
    if (!grants.isAdmin && !grants.settingsEdit) return { required: 'settings.edit', field };
  }
  return null;
}

export function settingsPatchPermissionMessage(gap: SettingsPatchPermissionGap): string {
  if (gap.required === 'admin') return '主账号标识、邮箱与快速查价显示进货价开关只能由管理员修改';
  if (gap.required === 'products.settings.edit') return '修改商品字段显示与自定义属性需要「自定义属性/字段显示」权限';
  return '修改系统参数需要「修改系统参数」权限';
}
