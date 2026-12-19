// v2.1.93：打印金额的「未知 / 脱敏」判定与求和（纯 JS，无依赖）。
//
// 单独放在 .mjs 里，是为了让 print-template.ts（Node 单测直接 import 的模块）
// 与 print-geometry.ts（打印排版几何，依赖 ./types 与 ./print-template，Node 侧解析不了扩展名）
// 共用同一份实现：两种打印引擎（HTML 与 Windows 原生 GDI）与本页小计/合计口径只有一处。

/** 金额缺失（被权限剔除为 NaN/undefined）时打印出来的占位文字。 */
export const MASKED_MONEY_TEXT = '***';

/**
 * 金额是否真实下发：undefined / null / '' / NaN 都是「被权限剔除或缺失」，与真的 0 严格区分。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isKnownAmount(value) {
  if (value === undefined || value === null || value === '') return false;
  return Number.isFinite(Number(value));
}

/**
 * 小计 / 合计求和。任何一行金额是「被权限剔除或缺失」时结果整项未知 → NaN，由调用方渲染成 `***`。
 * 旧的 `reduce((s, i) => s + Number(i.amount || 0), 0)` 把看不见的金额当成 0，
 * 把「不知道」印成「¥0.00 本页小计」，对账时会被当成真的零元。
 * @param {ReadonlyArray<unknown>} values
 * @returns {number}
 */
export function sumKnownAmounts(values) {
  let cents = 0;
  for (const value of values) {
    if (!isKnownAmount(value)) return Number.NaN;
    const n = Number(value);
    if (n === 0) continue;
    const sign = n < 0 ? -1 : 1;
    cents += sign * Math.round(Math.abs(n) * 100 * (1 + Number.EPSILON));
  }
  return cents === 0 ? 0 : cents / 100;
}

/**
 * 按整数分（×100 四舍五入）累加数量/金额后再除 100，消除普通二进制浮点累加尾差（纯 JS，无依赖）。
 * @param {ReadonlyArray<unknown>} values
 * @returns {number}
 */
export function sumRounded2(values) {
  let cents = 0;
  for (const raw of values) {
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n === 0) continue;
    const sign = n < 0 ? -1 : 1;
    cents += sign * Math.round(Math.abs(n) * 100 * (1 + Number.EPSILON));
  }
  return cents === 0 ? 0 : cents / 100;
}
