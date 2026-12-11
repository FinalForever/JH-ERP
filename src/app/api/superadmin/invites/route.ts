import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { generateInviteCode, getInviteStatus, isValidInviteCodeFormat, maskInviteCode } from '@/lib/registration-invite';
import { readJsonBody } from '@/lib/request-json';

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
  const parsed = createSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数有误' }, { status: 400 });
  }
  const code = parsed.data.code || generateInviteCode();
  if (!isValidInviteCodeFormat(code)) {
    return NextResponse.json({ error: '邀请码只能用 4~40 位字母、数字、- 或 _' }, { status: 400 });
  }
  let expiresAt: Date | null = null;
  if (parsed.data.expiresAt) {
    expiresAt = new Date(parsed.data.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) return NextResponse.json({ error: '有效期格式不正确' }, { status: 400 });
    if (expiresAt.getTime() <= Date.now()) return NextResponse.json({ error: '有效期必须晚于当前时间' }, { status: 400 });
  }
  const exists = await publicPrisma.registrationInvite.findUnique({ where: { code } });
  if (exists) return NextResponse.json({ error: '该邀请码已存在' }, { status: 409 });

  const invite = await publicPrisma.registrationInvite.create({
    data: { code, note: parsed.data.note, maxUses: parsed.data.maxUses ?? null, expiresAt, createdBy: auth.user.username },
  });
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_CREATE',
    entityType: 'RegistrationInvite',
    entityId: invite.id,
    ipAddress: getClientIp(req),
    summary: `超级管理员新建注册邀请码 ${maskInviteCode(code)}（记录 ${invite.id}，${invite.maxUses ? `可用 ${invite.maxUses} 次` : '不限次数'}，${expiresAt ? `有效期至 ${expiresAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}` : '永久有效'}）`,
  });
  return NextResponse.json({ invite: serialize(invite) }, { status: 201 });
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
  const parsed = patchSchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数有误' }, { status: 400 });
  const { id, ...rest } = parsed.data;
  const data: { isActive?: boolean; maxUses?: number | null; expiresAt?: Date | null; note?: string } = {};
  if (rest.isActive !== undefined) data.isActive = rest.isActive;
  if (rest.maxUses !== undefined) data.maxUses = rest.maxUses;
  if (rest.note !== undefined) data.note = rest.note;
  if (rest.expiresAt !== undefined) {
    if (rest.expiresAt === null || rest.expiresAt === '') data.expiresAt = null;
    else {
      const d = new Date(rest.expiresAt);
      if (Number.isNaN(d.getTime())) return NextResponse.json({ error: '有效期格式不正确' }, { status: 400 });
      data.expiresAt = d;
    }
  }
  const existing = await publicPrisma.registrationInvite.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: '邀请码不存在' }, { status: 404 });
  const invite = await publicPrisma.registrationInvite.update({ where: { id }, data });
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_UPDATE',
    entityType: 'RegistrationInvite',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `超级管理员修改注册邀请码 ${maskInviteCode(invite.code)}（记录 ${invite.id}）${rest.isActive !== undefined ? (rest.isActive ? '：启用' : '：停用') : ''}`,
  });
  return NextResponse.json({ invite: serialize(invite) });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  const existing = id ? await publicPrisma.registrationInvite.findUnique({ where: { id } }) : null;
  if (!existing) return NextResponse.json({ error: '邀请码不存在' }, { status: 404 });
  await publicPrisma.registrationInvite.delete({ where: { id } });
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'INVITE_DELETE',
    entityType: 'RegistrationInvite',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `超级管理员删除注册邀请码 ${maskInviteCode(existing.code)}（记录 ${existing.id}，已使用 ${existing.usedCount} 次）`,
  });
  return NextResponse.json({ ok: true });
}
