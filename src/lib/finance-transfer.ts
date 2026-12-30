import { scaledBigIntToNumber, toScaledBigInt } from '@/lib/money';

export class TransferValidationError extends Error {}

/**
 * v2.2.78：账户转账余额校验与余额减法统一改用 money.ts 的 BigInt 十进制定点（分）。
 * 旧实现用 `Math.round(x * 100) / 100`，在 0.005 边界会出现 1 分偏差。
 */
export function assertTransferBalance(balance: number, amount: number): number {
  const currentNum = Number(balance);
  const valueNum = Number(amount);
  if (!Number.isFinite(currentNum) || !Number.isFinite(valueNum)) {
    throw new TransferValidationError('转出金额超过锁定后的账户可用余额');
  }
  const current = toScaledBigInt(currentNum, 2);
  const value = toScaledBigInt(valueNum, 2);
  if (value <= 0n || current < value) {
    throw new TransferValidationError('转出金额超过锁定后的账户可用余额');
  }
  return scaledBigIntToNumber(current - value, 2);
}
