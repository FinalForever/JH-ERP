/**
 * v2.1.93：`print-amounts.mjs` 的类型声明。
 *
 * 实现放在 .mjs 里（纯 JS、无依赖），是为了让 print-template.ts 能被 Node 直接 import；
 * .ts 项目（root 的 allowJs 与 mobile/app 的严格配置）通过这份声明拿到同一组类型，
 * 不必为了运行时解析在 TypeScript 侧打开 allowJs。
 */
export declare const MASKED_MONEY_TEXT: string;
/** 金额是否真实下发：undefined / null / '' / NaN 都是「被权限剔除或缺失」，与真的 0 严格区分。 */
export declare function isKnownAmount(value: unknown): boolean;
/** 小计 / 合计求和；任一行缺失即整项未知（NaN），由调用方渲染成 `***`。 */
export declare function sumKnownAmounts(values: ReadonlyArray<unknown>): number;
export function sumRounded2(values: ReadonlyArray<unknown>): number;
