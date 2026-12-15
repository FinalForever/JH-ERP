import { NextResponse } from 'next/server';

/**
 * 敏感接口的统一禁缓存响应头 —— v2.1.91
 *
 * `Cache-Control: no-store` 只写在「部分分支」是这类问题的常见形态：登录、设备解锁、超管初始化、
 * 设备会话列表、账套用户列表这些响应里有会话令牌、设备指纹、一次性凭据或人员信息，
 * 任何一个漏写的分支都可能被浏览器/中间代理缓存下来（同一台机器上的下一个人直接读到）。
 * 这里给一个统一的构造器，路由里所有返回都走它，就不会再漏。
 */
export const NO_STORE_HEADERS: Record<string, string> = { 'Cache-Control': 'private, no-store, max-age=0' };

export function noStoreJson(body: unknown, init: ResponseInit = {}): NextResponse {
  const headers = { ...(init.headers as Record<string, string> | undefined), ...NO_STORE_HEADERS };
  return NextResponse.json(body, { ...init, headers });
}

/** 给已有响应补上禁缓存头（例如需要 `response.cookies.set(...)` 之后再返回的分支） */
export function withNoStore<T extends NextResponse>(response: T): T {
  response.headers.set('Cache-Control', NO_STORE_HEADERS['Cache-Control']);
  return response;
}
