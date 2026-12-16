import { NextResponse } from 'next/server';
import { noStoreJson } from './api-cache';

/**
 * v2.1.58：API 统一 JSON 请求体解析。
 * - 正文不是合法 JSON、为 null / 数组 / 数字 / 字符串等非对象时返回 400，不再因 req.json() 抛错或 null 解构落入 500；
 * - allowEmpty：空正文（含仅空白）视为 {}，用于以往 `.catch(() => ({}))` 允许不带正文调用的接口；
 * - 请求体大小已由 Node 层 request-body-guard 限制，这里不再重复。
 * 禁止在 API 中直接调用 req.json()（eslint no-restricted-syntax + tests/v2.1.58-read-json-body.test.ts 防回归）。
 */
// 与 req.json() 的返回类型保持一致（any），调用方仍各自用 zod 或显式类型守卫校验字段。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JsonObjectBody = Record<string, any>;

export type ReadJsonBodyResult =
  | { ok: true; body: JsonObjectBody }
  | { ok: false; response: NextResponse };

export interface ReadJsonBodyOptions {
  /** 空正文视为 {}（默认 false：空正文也是 400） */
  allowEmpty?: boolean;
  /** 允许顶层为数组（仅打印模板导入兼容旧导出文件） */
  allowArray?: boolean;
  /** 400 响应的错误文案 */
  errorMessage?: string;
}

export const INVALID_JSON_BODY_MESSAGE = '请求格式错误：请求体必须是 JSON 对象';

export function invalidJsonBodyResponse(message = INVALID_JSON_BODY_MESSAGE): NextResponse {
  return noStoreJson({ error: message, code: 'INVALID_JSON_BODY' }, { status: 400 });
}

export async function readJsonBody(req: Request, options: ReadJsonBodyOptions = {}): Promise<ReadJsonBodyResult> {
  const fail = (): ReadJsonBodyResult => ({ ok: false, response: invalidJsonBodyResponse(options.errorMessage) });
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return fail();
  }
  if (!raw.trim()) return options.allowEmpty ? { ok: true, body: {} } : fail();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail();
  }
  if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed) && !options.allowArray)) return fail();
  return { ok: true, body: parsed as JsonObjectBody };
}
