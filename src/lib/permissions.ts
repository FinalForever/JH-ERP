export interface PermissionAction {
  key: string;
  label: string;
  adminOnly?: boolean;
}

export interface PermissionSubModule {
  key: string;
  label: string;
  actions: PermissionAction[];
}

export interface PermissionModuleGroup {
  key: string;
  label: string;
  subModules: PermissionSubModule[];
}

export interface SensitivePermissionGroup {
  key: string;
  label: string;
  actions: PermissionAction[];
}

/**
 * 嘉恒进销存（JH-ERP）完整功能权限矩阵（严格按系统实际模块分类）
 */
export const PERMISSION_MODULES: PermissionModuleGroup[] = [
  {
    key: 'products',
    label: '商品',
    subModules: [
      {
        key: 'products.manage',
        label: '商品档案',
        actions: [
          { key: 'products.view', label: '查看' },
          { key: 'products.create', label: '新增' },
          { key: 'products.edit', label: '修改' },
          { key: 'products.delete', label: '删除' },
          { key: 'products.import', label: '导入' },
          { key: 'products.export', label: '导出' },
        ],
      },
      {
        key: 'products.settings',
        label: '商品属性设置',
        actions: [
          { key: 'products.settings.edit', label: '自定义属性/字段显示' },
        ],
      },
    ],
  },
  {
    key: 'sales',
    label: '销售',
    subModules: [
      {
        key: 'sales.order',
        label: '销售单',
        actions: [
          { key: 'sales.view', label: '查看' },
          { key: 'sales.create', label: '开单' },
          { key: 'sales.edit', label: '修改' },
          { key: 'sales.void', label: '作废' },
          { key: 'sales.invoice', label: '标记开票' },
          { key: 'sales.print', label: '打印' },
          { key: 'sales.pdf', label: '导出PDF/图片' },
          { key: 'sales.import', label: '导入' },
          { key: 'sales.export', label: '导出Excel' },
        ],
      },
      {
        key: 'sales.quote',
        label: '退货单 / 报价单',
        actions: [
          { key: 'sales.return.create', label: '开退货单' },
          { key: 'sales.quote.create', label: '开报价单' },
        ],
      },
      {
        key: 'sales.quickPrice',
        label: '快速查价',
        actions: [
          { key: 'sales.quickPrice.view', label: '查看历史报价' },
        ],
      },
    ],
  },
  {
    key: 'customers',
    label: '客户',
    subModules: [
      {
        key: 'customers.manage',
        label: '客户管理',
        actions: [
          { key: 'customers.view', label: '查看' },
          { key: 'customers.create', label: '新增' },
          { key: 'customers.edit', label: '修改' },
          { key: 'customers.delete', label: '删除' },
          { key: 'customers.import', label: '导入' },
          { key: 'customers.export', label: '导出' },
          { key: 'customers.statement', label: '欠款对账单' },
          { key: 'customers.recalcDebt', label: '校准欠款' },
        ],
      },
    ],
  },
  {
    key: 'purchases',
    label: '进货',
    subModules: [
      {
        key: 'purchases.order',
        label: '进货单',
        actions: [
          { key: 'purchases.view', label: '查看' },
          { key: 'purchases.create', label: '新增' },
          { key: 'purchases.edit', label: '修改' },
          { key: 'purchases.void', label: '作废' },
        ],
      },
      {
        key: 'purchases.supplier',
        label: '供应商',
        actions: [
          { key: 'suppliers.view', label: '查看' },
          { key: 'suppliers.manage', label: '新增/修改' },
        ],
      },
    ],
  },
  {
    key: 'inventory',
    label: '库存',
    subModules: [
      {
        key: 'inventory.manage',
        label: '库存查询与盘点',
        actions: [
          { key: 'inventory.view', label: '查看库存与流水' },
          { key: 'inventory.stocktake', label: '库存盘点调账' },
        ],
      },
    ],
  },
  {
    key: 'finance',
    label: '资金',
    subModules: [
      {
        key: 'finance.collect',
        label: '收款核销与收支',
        actions: [
          { key: 'finance.view', label: '查看资金流水' },
          { key: 'finance.export', label: '导出财务数据' },
          { key: 'finance.collect', label: '客户收款核销' },
          { key: 'finance.pay', label: '供应商付款核销' },
          { key: 'finance.record', label: '记一笔其他收支' },
        ],
      },
      {
        key: 'finance.account',
        label: '结算账户',
        actions: [
          { key: 'finance.account.manage', label: '管理结算账户' },
        ],
      },
    ],
  },
  {
    key: 'analytics',
    label: '分析',
    subModules: [
      {
        key: 'analytics.report',
        label: '经营分析',
        actions: [
          { key: 'analytics.view', label: '查看经营报表' },
        ],
      },
    ],
  },
  {
    key: 'settings',
    label: '设置',
    subModules: [
      {
        key: 'settings.basic',
        label: '基础与业务设置',
        actions: [
          { key: 'settings.view', label: '查看设置' },
          { key: 'settings.edit', label: '修改系统参数' },
        ],
      },
      {
        key: 'settings.print',
        label: '打印设置',
        actions: [
          { key: 'settings.print.manage', label: '管理打印模板与印章' },
        ],
      },
      {
        key: 'settings.users',
        label: '员工与角色权限',
        actions: [
          { key: 'settings.users.manage', label: '管理员工账号与角色权限', adminOnly: true },
        ],
      },
      {
        key: 'settings.auditLogs',
        label: '操作日志',
        actions: [
          { key: 'settings.auditLogs.view', label: '查看全员操作日志' },
        ],
      },
      {
        key: 'settings.init',
        label: '备份与系统初始化',
        actions: [
          { key: 'settings.init.manage', label: '全量备份与系统初始化', adminOnly: true },
        ],
      },
    ],
  },
];

/**
 * 敏感数据权限（对标图 35/36 底部敏感数据区块）
 */
export const SENSITIVE_PERMISSIONS: SensitivePermissionGroup[] = [
  {
    key: 'sensitive.price',
    label: '价格与利润',
    actions: [
      { key: 'sensitive.purchasePrice', label: '查看进货价' },
      { key: 'sensitive.costPrice', label: '查看成本价' },
      { key: 'sensitive.grossProfit', label: '查看单据毛利' },
      { key: 'sensitive.belowPurchase', label: '允许低于进货价开单' },
    ],
  },
  {
    key: 'sensitive.customer',
    label: '客户数据',
    actions: [
      { key: 'sensitive.customerDebt', label: '查看客户欠款' },
      { key: 'sensitive.customerPhone', label: '查看客户电话' },
      { key: 'sensitive.customerAddress', label: '查看客户地址' },
    ],
  },
  {
    key: 'sensitive.supplier',
    label: '供应商数据',
    actions: [
      { key: 'sensitive.supplierDebt', label: '查看供应商应付' },
    ],
  },
  {
    key: 'sensitive.documents',
    label: '单据敏感数据',
    actions: [
      { key: 'sensitive.unpaidAmount', label: '查看单据未结金额' },
    ],
  },
  {
    key: 'sensitive.account',
    label: '账户数据',
    actions: [
      { key: 'sensitive.accountBalance', label: '查看资金账户余额' },
    ],
  },
];

export function getAllPermissionKeys(): string[] {
  const keys: string[] = [];
  for (const mod of PERMISSION_MODULES) {
    for (const sub of mod.subModules) {
      for (const act of sub.actions) {
        keys.push(act.key);
      }
    }
  }
  for (const sg of SENSITIVE_PERMISSIONS) {
    for (const act of sg.actions) {
      keys.push(act.key);
    }
  }
  return keys;
}

export const ADMIN_ONLY_PERMISSION_KEYS: ReadonlySet<string> = new Set(
  PERMISSION_MODULES.flatMap((mod) =>
    mod.subModules.flatMap((sub) =>
      sub.actions.filter((act) => act.adminOnly).map((act) => act.key)
    )
  )
);

export function buildPermissionMap(fill: boolean): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const k of getAllPermissionKeys()) {
    map[k] = fill;
  }
  return map;
}

/**
 * 规范化角色权限映射：
 * 1) 仅保留已定义的合法权限键（白名单，剔除未知/伪造键）；
 * 2) 非 ADMIN 角色强制将 adminOnly 权限位置为 false，
 *    覆盖前端全选/联动勾选、直调接口写入与 ADMIN→STAFF 降级残留路径。
 */
export function sanitizeRolePermissions(
  raw: Record<string, boolean> | null | undefined,
  baseRole: 'ADMIN' | 'STAFF',
): Record<string, boolean> {
  const map = buildPermissionMap(false);
  if (!raw) return map;
  for (const key of Object.keys(map)) {
    if (raw[key] === true) {
      map[key] = baseRole === 'ADMIN' || !ADMIN_ONLY_PERMISSION_KEYS.has(key);
    }
  }
  return map;
}

export const PRESET_ROLES: Array<{
  name: string;
  description: string;
  isSystem: boolean;
  baseRole: 'ADMIN' | 'STAFF';
  permissions: Record<string, boolean>;
}> = [
  {
    name: '管理员',
    description: '拥有系统全部功能权限与敏感数据查看权限（不可删除）',
    isSystem: true,
    baseRole: 'ADMIN',
    permissions: buildPermissionMap(true),
  },
  {
    name: '销售',
    description: '负责日常销售开单、报价、客户维护与快速查价，隐藏进货价与成本毛利',
    isSystem: true,
    baseRole: 'STAFF',
    permissions: {
      ...buildPermissionMap(false),
      'products.view': true,
      'sales.view': true,
      'sales.create': true,
      'sales.edit': true,
      'sales.print': true,
      'sales.pdf': true,
      'sales.export': true,
      'sales.return.create': true,
      'sales.quote.create': true,
      'sales.quickPrice.view': true,
      'customers.view': true,
      'customers.create': true,
      'customers.edit': true,
      'customers.statement': true,
      'inventory.view': true,
      'settings.view': true,
      'sensitive.customerDebt': true,
      'sensitive.customerPhone': true,
      'sensitive.customerAddress': true,
      'sensitive.unpaidAmount': true,
    },
  },
  {
    name: '仓管',
    description: '负责商品建档、进货入库、库存查询与盘点调账',
    isSystem: true,
    baseRole: 'STAFF',
    permissions: {
      ...buildPermissionMap(false),
      'products.view': true,
      'products.create': true,
      'products.edit': true,
      'products.import': true,
      'products.export': true,
      'purchases.view': true,
      'purchases.create': true,
      'purchases.edit': true,
      'suppliers.view': true,
      'suppliers.manage': true,
      'inventory.view': true,
      'inventory.stocktake': true,
      'sales.view': true,
      'sales.print': true,
      'settings.view': true,
    },
  },
  {
    name: '财务',
    description: '负责客户收款核销、资金流水对账、开票标记与经营分析',
    isSystem: true,
    baseRole: 'STAFF',
    permissions: {
      ...buildPermissionMap(false),
      'products.view': true,
      'sales.view': true,
      'sales.invoice': true,
      'sales.export': true,
      'sales.pdf': true,
      'customers.view': true,
      'customers.statement': true,
      'customers.export': true,
      'purchases.view': true,
      'suppliers.view': true,
      'finance.view': true,
      'finance.export': true,
      'finance.collect': true,
      'finance.record': true,
      'analytics.view': true,
      'settings.view': true,
      'sensitive.customerDebt': true,
      'sensitive.customerPhone': true,
      'sensitive.supplierDebt': true,
      'sensitive.accountBalance': true,
      'sensitive.unpaidAmount': true,
    },
  },
];

export function hasModuleAccess(
  navKey: string,
  role: 'ADMIN' | 'STAFF',
  permissions?: Record<string, boolean> | null
): boolean {
  if (role === 'ADMIN') return true;
  if (!permissions || Object.keys(permissions).length === 0) return false;
  if (navKey === 'home') return true;
  if (navKey === 'products') return Boolean(permissions['products.view']);
  // v2.1.91：列表入口与开单入口分开聚合——只有退货/报价开单权的用户也要能进对应列表与开单页；
  // sales-list 保留 sales.create，避免只有开单权的用户升级后突然看不到销售单列表。
  if (navKey === 'sales-list') {
    return Boolean(
      permissions['sales.view'] || permissions['sales.create'] ||
      permissions['sales.return.create'] || permissions['sales.quote.create'] ||
      permissions['sales.import']
    );
  }
  if (navKey === 'sales-new') {
    return Boolean(
      permissions['sales.create'] || permissions['sales.return.create'] || permissions['sales.quote.create']
    );
  }
  if (navKey === 'customers') return Boolean(permissions['customers.view']);
  if (navKey === 'purchases') return Boolean(permissions['purchases.view'] || permissions['purchases.create'] || permissions['suppliers.view']);
  if (navKey === 'inventory') return Boolean(permissions['inventory.view']);
  if (navKey === 'finance') {
    return Boolean(
      permissions['finance.view'] || permissions['finance.collect'] || permissions['finance.pay'] ||
      permissions['finance.record'] || permissions['finance.account.manage']
    );
  }
  if (navKey === 'analytics') return Boolean(permissions['analytics.view']);
  if (navKey === 'settings') {
    // 员工/角色管理与系统初始化严格限定为管理员（ADMIN）专属，不作为员工进入设置页的门控条件
    return Boolean(
      permissions['settings.view'] || permissions['settings.edit'] || permissions['settings.auditLogs.view'] ||
      permissions['products.settings.edit'] || permissions['settings.print.manage']
    );
  }
  return true;
}

import { NextResponse } from 'next/server';
import { noStoreJson } from '@/lib/api-cache';
import type { SessionUser } from '@/lib/auth';

/** Server-side authorization. Staff are deny-by-default; ADMIN bypasses business permissions. */
export function hasPermission(user: SessionUser, key: string): boolean {
  if (user.isSuperAdmin) return false;
  if (user.role === 'ADMIN') return true;
  if (ADMIN_ONLY_PERMISSION_KEYS.has(key)) return false;
  return user.role === 'STAFF' && user.permissions?.[key] === true;
}
export function hasAnyPermission(user: SessionUser, keys: string[]): boolean {
  return keys.some((key) => hasPermission(user, key));
}
export function requirePermission(user: SessionUser, key: string): NextResponse | null {
  // v2.2.09：鉴权失败的响应也要禁缓存。只给正常响应加 no-store 时，403 仍可能被浏览器/中间代理缓存，
  // 同一路径先后以两个账号访问时，后一个人会拿到前一个人的拒绝结果（或缓存住的 403 让人怎么重试都不行）。
  return hasPermission(user, key) ? null : noStoreJson({ error: '权限不足' }, { status: 403 });
}
export function requireAnyPermission(user: SessionUser, keys: string[]): NextResponse | null {
  return hasAnyPermission(user, keys) ? null : noStoreJson({ error: '权限不足' }, { status: 403 });
}
