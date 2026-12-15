import { round2 } from '@/lib/money';

/**
 * 单据改单/作废的资金与库存终态校验（v2.1.81）。
 *
 * 这两组不变量以前是写死在 `src/app/api/sales/[id]/route.ts` 里的内联判断，导致：
 *  - 资金账户只校验了「新流水」，旧流水回滚把余额扣成负数也照过；
 *  - 库存按「回滚旧单」和「应用新单」两个中间态分别判负，退货单从 10 件改成 8 件、
 *    当前库存 5 件时，回滚后的 -5 会被误判成负库存而拒绝改单。
 *
 * 现在抽成纯函数，路由只负责取锁、读余额/库存，判定集中在这里，单测直接覆盖算例。
 */

export type FundFlowDirection = 'IN' | 'OUT';

/** 一条流水对账户余额的影响：收入(IN) 增加、支出(OUT) 减少 */
export function signedAccountDelta(direction: FundFlowDirection, amount: number): number {
  return direction === 'IN' ? Number(amount) : -Number(amount);
}

/** 回滚一条已入账流水对余额的影响（IN 回滚 = 减少，OUT 回滚 = 增加） */
export function rollbackAccountDelta(direction: FundFlowDirection, amount: number): number {
  return -signedAccountDelta(direction, amount);
}

/**
 * 按账户汇总净变动：同一账户的多笔流水（旧流水回滚 + 新流水入账/出账）累加成一个数，
 * 这样「先 +80 再 -80」不会被逐条判成中间态不够用。
 */
export function accumulateAccountDeltas(
  entries: ReadonlyArray<{ accountId: string | null | undefined; delta: number }>,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.accountId || !Number.isFinite(entry.delta) || entry.delta === 0) continue;
    totals.set(entry.accountId, round2((totals.get(entry.accountId) ?? 0) + entry.delta));
  }
  return totals;
}

/**
 * 校验每个受影响账户「当前锁定余额 + 净变动 >= 0」，返回第一处不足的账户（无问题时返回 null）。
 * 余额表里没有的账户（已被删除等）跳过，交由调用方其它校验处理。
 */
export function findInsufficientFundAccount(
  balances: ReadonlyMap<string, number>,
  deltas: ReadonlyMap<string, number>,
): { accountId: string; finalBalance: number } | null {
  for (const [accountId, delta] of deltas) {
    const balance = balances.get(accountId);
    if (balance === undefined) continue;
    const finalBalance = round2(balance + delta);
    if (finalBalance < 0) return { accountId, finalBalance };
  }
  return null;
}

/** 校验一组最终库存（商品合计 / 逐个规格）都不为负，返回第一处为负的条目（无问题时返回 null） */
export function findNegativeFinalStock(
  entries: ReadonlyArray<{ label: string; qty: number }>,
): { label: string; qty: number } | null {
  for (const entry of entries) {
    const qty = round2(Number(entry.qty));
    if (qty < 0) return { label: entry.label, qty };
  }
  return null;
}
