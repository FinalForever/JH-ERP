import { z } from 'zod';
import { formatBusinessDate } from '@/lib/business-date';

/** 历史回溯不设下限；仅限制最多提前五年，避免异常远未来单据。 */
export const MAX_FUTURE_BUSINESS_YEARS = 5;
/** Checks decimal precision without accepting floating-point representation noise. */
export function hasAtMostDecimalPlaces(value: number, places: number): boolean {
  if (!Number.isFinite(value) || !Number.isInteger(places) || places < 0 || places > 12) return false;
  const scale = 10 ** places;
  return Math.abs(value * scale - Math.round(value * scale)) <= 1e-7;
}
export function isValidBusinessDate(value: string, now = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  const [curYear, curMonth, curDay] = formatBusinessDate(now).split('-').map(Number);
  const limit = new Date(Date.UTC(curYear + MAX_FUTURE_BUSINESS_YEARS, curMonth - 1, curDay));
  return date.getTime() <= limit.getTime();
}
export const businessDateSchema = z.string().refine((value) => isValidBusinessDate(value), '单据日期无效，或超过允许的未来日期范围（最多提前五年）');
export const optionalBusinessDateSchema = businessDateSchema.optional();

/** Returns the first invalid non-empty business-date query parameter, or null when all are valid. */
export function firstInvalidBusinessDateQueryParam(
  searchParams: Pick<URLSearchParams, 'get'>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = searchParams.get(key)?.trim() ?? '';
    if (value && !businessDateSchema.safeParse(value).success) return key;
  }
  return null;
}
