import { NextResponse } from 'next/server';

/**
 * v2.1.30：列表/导出接口的枚举型查询参数（status、orderType、paymentStatus 等）先做白名单校验。
 * 以前直接 `as Enum` 传给 Prisma，非法值（例如 `?status=' OR 1=1`）会被 Prisma 拒绝并抛出 500。
 * 这不是 SQL 注入（Prisma 全部参数化），但 500 会暴露内部错误并干扰监控，统一改为 400。
 */
export function invalidEnumQuery(
  sp: URLSearchParams,
  rules: Record<string, readonly string[] | Record<string, string>>,
): NextResponse | null {
  for (const [key, allowed] of Object.entries(rules)) {
    const raw = sp.get(key);
    if (raw === null || raw === '') continue;
    const values: readonly string[] = Array.isArray(allowed) ? allowed : Object.values(allowed as Record<string, string>);
    if (!values.includes(raw)) {
      return NextResponse.json({ error: `查询参数 ${key} 无效` }, { status: 400 });
    }
  }
  return null;
}
