import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { z } from 'zod';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { generateInviteCode, getInviteStatus, isValidInviteCodeFormat, maskInviteCode } from '@/lib/registration-invite';
import { readJsonBody } from '@/lib/request-json';

/**
 * v2.1.91：邀请码接口的所有响应（含 400/404/409）都禁止缓存——旧版只有 GET 加了 no-store，
 * 代理/浏览器可能缓存住「邀请码不存在」或 409 这类错误响应，重试时一直拿到旧结果。
 */
function noStoreJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * v1.52：注册邀请码管理（仅超级管理员）。每个邀请码可设有效期（截止时间）与可用次数。
 */
function serialize(invite: {
  id: string;
  code: string;
  note: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: Date | null;
  isActive: boolean;
  createdBy: string;
  createdAt: Date;
}) {
  return { ...invite, status: getInviteStatus(invite) };
}

export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const invites = await publicPrisma.registrationInvite.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
  return NextResponse.json({ invites: invites.map(serialize) }, { headers: { 'Cache-Control': 'no-store' } });
}

const createSchema = z.object({
  code: z.string().trim().max(40).optional().default(''),
  note: z.string().trim().max(60).optional().default(''),
  maxUses: z.number().int().min(1, '可用次数至少 1 次').max(100000).nullable().optional(),
  expiresAt: z.string().trim().nullable().optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  // v2.2.78（M2）：邀请码增删改属于超管高危写操作，统一要求二次验证（GET 列表保持只验超管身份）
  const reauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: (jsonBody.body as Record<string, unknown>).password,
    totpCode: (jsonBody.body as Record<string, unknown>).totpCode,
    actionLabel: '新建注册邀请码',
  });
  if (reauthError) return reauthError;
  const parsed = createSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数有误' }, 400);
  }
  const code = parsed.data.code || generateInviteCode();
  if (!isValidInviteCodeFormat(code)) {
    return noStoreJson({ error: '邀请码只能用 4~40 位字母、数字、- 或 _' }, 400);
  }
  let expiresAt: Date | null = null;
  if (parsed.data.expiresAt) {
    expiresAt = new Date(parsed.data.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) return noStoreJson({ error: '有效期格式不正确' }, 400);
    if (expiresAt.getTime() <= Date.now()) return noStoreJson({ error: '有效期必须晚于当前时间' }, 400);
  }
  const exists = await publicPrisma.registrationInvite.findUnique({ where: { code } });
  if (exists) return noStoreJson({ error: '该邀请码已存在' }, 409);

  let invite: Awaited<ReturnType<typeof publicPrisma.registrationInvite.create>>;
  try {
    invite = await publicPrisma.registrationInvite.create({
      data: { code, note: parsed.data.note, maxUses: parsed.data.maxUses ?? null, expiresAt, createdBy: auth.user.username },
    });
  } catch (error) {
    // 并发下「先查后建」之间被别的超管抢先建了同一条码：P2002 归一成 409，而不是 500。
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return noStoreJson({ error: '该邀请码已存在' }, 409);
    }
    throw error;
  }
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_CREATE',
    entityType: 'RegistrationInvite',
    entityId: invite.id,
    ipAddress: getClientIp(req),
    summary: `超级管理员新建注册邀请码 ${maskInviteCode(code)}（记录 ${invite.id}，${invite.maxUses ? `可用 ${invite.maxUses} 次` : '不限次数'}，${expiresAt ? `有效期至 ${expiresAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}` : '永久有效'}）`,
  });
  return noStoreJson({ invite: serialize(invite) }, 201);
}

const patchSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100000).nullable().optional(),
  expiresAt: z.string().trim().nullable().optional(),
  note: z.string().trim().max(60).optional(),
});

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const patchReauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: (jsonBody.body as Record<string, unknown>).password,
    totpCode: (jsonBody.body as Record<string, unknown>).totpCode,
    actionLabel: '修改注册邀请码',
  });
  if (patchReauthError) return patchReauthError;
  const parsed = patchSchema.safeParse(jsonBody.body);
  if (!parsed.success) return noStoreJson({ error: parsed.error.issues[0]?.message || '参数有误' }, 400);
  const { id, ...rest } = parsed.data;
  const data: { isActive?: boolean; maxUses?: number | null; expiresAt?: Date | null; note?: string } = {};
  if (rest.isActive !== undefined) data.isActive = rest.isActive;
  if (rest.maxUses !== undefined) data.maxUses = rest.maxUses;
  if (rest.note !== undefined) data.note = rest.note;
  if (rest.expiresAt !== undefined) {
    if (rest.expiresAt === null || rest.expiresAt === '') data.expiresAt = null;
    else {
      const d = new Date(rest.expiresAt);
      if (Number.isNaN(d.getTime())) return noStoreJson({ error: '有效期格式不正确' }, 400);
      data.expiresAt = d;
    }
  }
  const existing = await publicPrisma.registrationInvite.findUnique({ where: { id } });
  if (!existing) return noStoreJson({ error: '邀请码不存在' }, 404);
  let invite;
  try {
    invite = await publicPrisma.registrationInvite.update({ where: { id }, data });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return noStoreJson({ error: '邀请码不存在' }, 404);
    }
    throw error;
  }
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_UPDATE',
    entityType: 'RegistrationInvite',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `超级管理员修改注册邀请码 ${maskInviteCode(invite.code)}（记录 ${invite.id}）${rest.isActive !== undefined ? (rest.isActive ? '：启用' : '：停用') : ''}`,
  });
  return noStoreJson({ invite: serialize(invite) });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const deleteReauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: (jsonBody.body as Record<string, unknown>).password,
    totpCode: (jsonBody.body as Record<string, unknown>).totpCode,
    actionLabel: '删除注册邀请码',
  });
  if (deleteReauthError) return deleteReauthError;
  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  const existing = id ? await publicPrisma.registrationInvite.findUnique({ where: { id } }) : null;
  if (!existing) return noStoreJson({ error: '邀请码不存在' }, 404);
  try {
    await publicPrisma.registrationInvite.delete({ where: { id } });
  } catch (error) {
    // 查到之后被别的请求删掉了：P2025 归一成 404。
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return noStoreJson({ error: '邀请码不存在' }, 404);
    }
    throw error;
  }
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_DELETE',
    entityType: 'RegistrationInvite',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `超级管理员删除注册邀请码 ${maskInviteCode(existing.code)}（记录 ${existing.id}，已使用 ${existing.usedCount} 次）`,
  });
  return noStoreJson({ ok: true });
}
