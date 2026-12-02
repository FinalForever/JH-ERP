/**
 * v1.37：接口错误信息出口。业务代码抛出的中文提示原样返回；Prisma/数据库/子进程等内部异常只记服务端日志，前端只看到通用文案。
 */
const INTERNAL_PATTERNS = [
  /prisma/i,
  /Command failed/i,
  /\bat .+\(.+:\d+:\d+\)/,
  /\b(SELECT|INSERT|UPDATE|DELETE)\b.+\b(FROM|INTO|SET)\b/i,
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EACCES|ENOENT/,
  /relation ".+" does not exist|column ".+" does not exist|violates .+ constraint|duplicate key value/i,
  /DATABASE_URL|postgres(ql)?:\/\//i,
];

export function isInternalError(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  if (/^PrismaClient/.test(err.constructor?.name || '') || /^Prisma/.test(err.name || '')) return true;
  return INTERNAL_PATTERNS.some((pattern) => pattern.test(err.message));
}

export function safeErrorMessage(err: unknown, fallback: string): string {
  if (!isInternalError(err)) return (err as Error).message;
  console.error('[ERP][API] 内部错误：', err instanceof Error ? err.stack || err.message : err);
  return fallback;
}
