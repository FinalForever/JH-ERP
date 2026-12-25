export interface SalesExportSummaryColumn {
  key: string;
}

export interface SalesExportSummaryTotals {
  itemAmount: number;
  receivableAmount: number;
  discountedAmount: number;
}

export interface SalesExportSummaryPlan {
  summaryRow: number;
  totalCols: number;
  amountCol: number;
  amountColLetter: string;
  amountCellRef: string;
  amountValue: number;
  amountFormula: string | null;
  upperFormula: string | null;
  chineseText: string;
  layout: 'standard' | 'two-col' | 'amount-second' | 'amount-first' | 'single-col' | 'merged-text';
}

export interface SalesExportSummaryOptions {
  allowSumFormula?: boolean;
}

export const SUMMARY_CURRENCY_NUM_FMT = '"¥"#,##0.00;"¥"\\-#,##0.00';

export function colIndexToExcelLetter(colIndex: number): string {
  let n = Math.floor(colIndex);
  if (n < 1) return 'A';
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function toAbsCentsBigInt(amount: number): bigint {
  const abs = Math.abs(amount);
  if (!Number.isFinite(abs) || abs === 0) return 0n;
  if (!Number.isFinite(abs * 100)) return 0n;
  const str = abs >= 1e12 && abs < 1e21 ? abs.toFixed(2) : abs.toString();
  const [mantissa, expPart] = str.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const digits = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const shift = exp - fracLen + 2;
  if (shift >= 0) {
    return BigInt(digits + '0'.repeat(shift));
  }
  const cut = digits.length + shift;
  if (cut < 0) return 0n;
  const intPart = cut === 0 ? 0n : BigInt(digits.slice(0, cut));
  const roundDigit = digits.charCodeAt(cut) - 48;
  return roundDigit >= 5 ? intPart + 1n : intPart;
}

function centsBigIntToNumber(cents: bigint): number {
  if (cents === 0n) return 0;
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  const yuan = abs / 100n;
  const rem = abs % 100n;
  if (rem === 0n) return Number(`${sign}${yuan}`);
  return Number(`${sign}${yuan}.${rem.toString().padStart(2, '0')}`);
}

export function roundSummaryAmount(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  if (Math.abs(value) >= 9007199254740992) return value;
  const cents = toAbsCentsBigInt(value);
  if (cents === 0n) return 0;
  return centsBigIntToNumber(value < 0 ? -cents : cents);
}

/**
 * 与 Excel / WPS 兼容的中文大写金额公式（参考财务标准模板），
 * 对负数自动补「负」，并以 ROUND(..., 2) 规避浮点尾差。
 */
export function buildChineseMoneyExcelFormula(cellRef: string): string {
  const absRef = `ABS(ROUND(${cellRef},2))`;
  const yuan = `INT(${absRef})`;
  const jiao = `INT(ROUND(${absRef}*10,2))-${yuan}*10`;
  const fen = `MOD(ROUND(${absRef}*100,0),10)`;
  return (
    `IF(ROUND(${cellRef},2)=0,"零元整",`
    + `IF(ROUND(${cellRef},2)<0,"负","")&`
    + `IF(${jiao}=0,`
    + `TEXT(${yuan},"[DBNum2]G/通用格式")&"元"&IF(${fen}=0,"整","零"&TEXT(${fen},"[DBNum2]G/通用格式")&"分"),`
    + `TEXT(${yuan},"[DBNum2]G/通用格式")&"元"&IF(${fen}=0,`
    + `TEXT(${jiao},"[DBNum2]G/通用格式")&"角整",`
    + `TEXT(${jiao},"[DBNum2]G/通用格式")&"角"&TEXT(${fen},"[DBNum2]G/通用格式")&"分")))`
  );
}

const CHINESE_DIGITS = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
const SECTION_UNITS = ['', '拾', '佰', '仟'];

function formatFourDigitSection(section: number): string {
  if (section <= 0) return '';
  let out = '';
  let zeroPending = false;
  for (let i = 3; i >= 0; i -= 1) {
    const divisor = 10 ** i;
    const digit = Math.floor(section / divisor) % 10;
    if (digit === 0) {
      if (out.length > 0) zeroPending = true;
    } else {
      if (zeroPending) {
        out += '零';
        zeroPending = false;
      }
      out += CHINESE_DIGITS[digit] + SECTION_UNITS[i];
    }
  }
  return out;
}

function formatBelowYi(n: number): string {
  if (n <= 0) return '';
  const wan = Math.floor(n / 10000);
  const rest = n % 10000;
  let out = '';
  if (wan > 0) {
    out += `${formatFourDigitSection(wan)}万`;
    if (rest > 0 && rest < 1000) out += '零';
  }
  if (rest > 0) {
    out += formatFourDigitSection(rest);
  }
  return out;
}

function formatIntegerYuan(n: bigint): string {
  if (n <= 0n) return '零';
  const YI = 100_000_000n;
  if (n < YI) return formatBelowYi(Number(n));
  const high = n / YI;
  const low = Number(n % YI);
  let out = `${formatIntegerYuan(high)}亿`;
  if (low > 0) {
    if (low < 10_000_000) out += '零';
    out += formatBelowYi(low);
  }
  return out;
}

export function formatChineseMoneyForSummary(amount: number): string {
  if (!Number.isFinite(amount)) return '零元整';
  const cents = toAbsCentsBigInt(amount);
  if (cents === 0n) return '零元整';
  const head = amount < 0 ? '负' : '';
  const jiao = Number((cents / 10n) % 10n);
  const fen = Number(cents % 10n);
  const integerPart = cents / 100n;
  const normalizedInt = `${formatIntegerYuan(integerPart)}元`;
  if (jiao === 0 && fen === 0) return `${head}${normalizedInt}整`;
  if (jiao === 0) return `${head}${normalizedInt}零${CHINESE_DIGITS[fen]}分`;
  if (fen === 0) return `${head}${normalizedInt}${CHINESE_DIGITS[jiao]}角整`;
  return `${head}${normalizedInt}${CHINESE_DIGITS[jiao]}角${CHINESE_DIGITS[fen]}分`;
}

export function resolveSalesExportSummaryPlan(
  cols: ReadonlyArray<SalesExportSummaryColumn>,
  lastDataRow: number,
  totals: SalesExportSummaryTotals,
  options: SalesExportSummaryOptions = {},
): SalesExportSummaryPlan {
  const totalCols = Math.max(1, cols.length);
  const summaryRow = Math.max(2, lastDataRow + 1);
  const hasDataRows = lastDataRow >= 2;
  const allowSumFormula = options.allowSumFormula !== false;

  const findCol = (key: string) => cols.findIndex((c) => c.key === key) + 1;
  const amountIdx = findCol('amount');
  const receivableIdx = findCol('receivableAmount');
  const discountedIdx = findCol('discountedAmount');

  const hasAmountCol = amountIdx > 0 || receivableIdx > 0 || discountedIdx > 0;
  let amountCol = totalCols;
  let amountValue = roundSummaryAmount(
    Number.isFinite(totals.receivableAmount) ? totals.receivableAmount : totals.itemAmount,
  );
  let useSumFormula = false;

  if (amountIdx > 0) {
    amountCol = amountIdx;
    amountValue = roundSummaryAmount(totals.itemAmount);
    useSumFormula = hasDataRows && allowSumFormula;
  } else if (receivableIdx > 0) {
    amountCol = receivableIdx;
    amountValue = roundSummaryAmount(totals.receivableAmount);
    useSumFormula = hasDataRows && allowSumFormula;
  } else if (discountedIdx > 0) {
    amountCol = discountedIdx;
    amountValue = roundSummaryAmount(totals.discountedAmount);
    useSumFormula = hasDataRows && allowSumFormula;
  }

  const amountColLetter = colIndexToExcelLetter(amountCol);
  const amountCellRef = `${amountColLetter}${summaryRow}`;
  const amountFormula = useSumFormula ? `SUM(${amountColLetter}2:${amountColLetter}${lastDataRow})` : null;
  const upperFormula = hasAmountCol && totalCols >= 3 && amountCol >= 2
    ? buildChineseMoneyExcelFormula(amountCellRef)
    : null;
  const chineseText = formatChineseMoneyForSummary(amountValue);

  let layout: SalesExportSummaryPlan['layout'] = 'standard';
  if (totalCols === 1) {
    layout = 'single-col';
  } else if (!hasAmountCol) {
    layout = 'merged-text';
  } else if (amountCol === 1) {
    layout = 'amount-first';
  } else if (amountCol === 2 && totalCols === 2) {
    layout = 'two-col';
  } else if (amountCol === 2) {
    layout = 'amount-second';
  }

  return {
    summaryRow,
    totalCols,
    amountCol,
    amountColLetter,
    amountCellRef,
    amountValue,
    amountFormula,
    upperFormula,
    chineseText,
    layout,
  };
}
