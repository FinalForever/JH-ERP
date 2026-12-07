// v2.1.25（N6）
/** 并发初始化的竞争失败：未拿到 try-lock，或 Prisma 交互式事务因排队超时（P2028）未能开始 / 完成。 */
export function isBootstrapContention(error: unknown): boolean {
  if (error instanceof Error && error.message === 'BOOTSTRAP_IN_PROGRESS') return true;
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'P2028');
}
