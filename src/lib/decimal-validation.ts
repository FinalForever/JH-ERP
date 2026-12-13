/** Validate a JSON number against a Prisma Decimal(p,s) column without rounding. */
export function isDecimalValue(value: unknown, precision: number, scale: number): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(precision) || !Number.isInteger(scale) || precision <= 0 || scale < 0 || scale >= precision) return false;
  const text = String(value).toLowerCase();
  const [coefficient, exponentText] = text.split('e');
  const exponent = Number(exponentText || 0);
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = `${whole.replace('-', '')}${fraction}`.replace(/^0+/, '') || '0';
  const decimalPlaces = fraction.length - exponent;
  const integerDigits = Math.max(0, digits.length - decimalPlaces);
  return decimalPlaces <= scale && integerDigits <= precision - scale;
}

export function isNonNegativeDecimal(value: unknown, precision: number, scale: number): value is number {
  return isDecimalValue(value, precision, scale) && value >= 0;
}

export function isDecimalInRange(value: unknown, min: number, max: number, precision: number, scale: number): value is number {
  return isDecimalValue(value, precision, scale) && value >= min && value <= max;
}
