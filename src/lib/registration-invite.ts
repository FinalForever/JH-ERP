import crypto from 'crypto';
import { publicPrisma } from '@/lib/prisma';
import { recordLoginAttemptFailure } from '@/lib/login-attempts';

/**
 * v1.52：注册邀请码——有效期 + 次数限制。
 * 次数扣减用单条带条件的 UPDATE 完成，并发注册不会超用；注册失败时退还一次。
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateInviteCode(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

export function normalizeInviteCode(code: string): string {
  return code.trim();
}

export function isValidInviteCodeFormat(code: string): boolean {
  return /^[A-Za-z0-9_-]{4,40}$/.test(code);
}

export type InviteStatus = 'ACTIVE' | 'EXPIRED' | 'USED_UP' | 'DISABLED';

export function getInviteStatus(
  invite: { isActive: boolean; expiresAt: Date | null; maxUses: number | null; usedCount: number },
  now = new Date(),
): InviteStatus {
  if (!invite.isActive) return 'DISABLED';
  if (invite.expiresAt && invite.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) return 'USED_UP';
  return 'ACTIVE';
}

const STATUS_ERROR: Record<Exclude<InviteStatus, 'ACTIVE'>, string> = {
  DISABLED: '注册邀请码已停用',
  EXPIRED: '注册邀请码已过期',
  USED_UP: '注册邀请码的使用次数已用完',
};

/** 原子地占用一次邀请码；成功返回邀请码 id，失败返回可展示的原因 */
export async function consumeInviteCode(code: string): Promise<{ ok: true; id: string } | { ok: false; error: string; unknownCode?: boolean }> {
  const normalized = normalizeInviteCode(code);
  if (!normalized) return { ok: false, error: '请输入注册邀请码' };
  const rows = await publicPrisma.$queryRaw<Array<{ id: string }>>`
    UPDATE "public"."registration_invites"
       SET "used_count" = "used_count" + 1, "updated_at" = now()
     WHERE "code" = ${normalized}
       AND "is_active" = true
       AND ("expires_at" IS NULL OR "expires_at" > (now() AT TIME ZONE 'UTC'))
       AND ("max_uses" IS NULL OR "used_count" < "max_uses")
    RETURNING "id"`;
  if (rows.length === 1) return { ok: true, id: rows[0].id };
  const invite = await publicPrisma.registrationInvite.findUnique({ where: { code: normalized } });
  if (!invite) return { ok: false, error: '注册邀请码不正确', unknownCode: true };
  const status = getInviteStatus(invite);
  return { ok: false, error: status === 'ACTIVE' ? '注册邀请码暂时不可用，请重试' : STATUS_ERROR[status] };
}

/** 注册未成功时退还占用的次数 */
export async function releaseInviteCode(id: string): Promise<void> {
  await publicPrisma.$executeRaw`
    UPDATE "public"."registration_invites"
       SET "used_count" = GREATEST("used_count" - 1, 0), "updated_at" = now()
     WHERE "id" = ${id}`;
}

/** 邀请码猜测防护：按来源 IP 单独计数（不与登录锁定共用计数，避免互相影响），10 次错误锁 15 分钟 */
const INVITE_FAIL_LIMIT = 10;
const INVITE_LOCK_MINUTES = 15;

/**
 * v2.2.06：拿不到可信客户端 IP 时不落库锁定，返回 null。
 * `''` / `unknown` / `untrusted-peer` 都是「无法区分来源」的占位值，所有访客共用同一行计数：
 * 任何人在公网连续错 10 次，就能把全部注册访客锁 15 分钟（与 v1.36 登录侧 `lockoutKeys` 同一取舍）。
 * 这种请求仍受 `enforceAuthRateLimit` 的分钟级限流约束，只是不再写 IP 级持久锁定。
 */
function inviteLockKey(ip: string): string | null {
  const peer = (ip || '').trim();
  if (!peer || peer === 'unknown' || peer === 'untrusted-peer') return null;
  return `invite-ip:${peer}`;
}

export async function checkInviteLockout(ip: string): Promise<{ locked: boolean; remainingMin: number }> {
  const key = inviteLockKey(ip);
  if (!key) return { locked: false, remainingMin: 0 };
  const att = await publicPrisma.loginAttempt.findUnique({ where: { key } });
  const now = Date.now();
  if (att?.lockedUntil && att.lockedUntil.getTime() > now) {
    return { locked: true, remainingMin: Math.ceil((att.lockedUntil.getTime() - now) / 60000) };
  }
  return { locked: false, remainingMin: 0 };
}

export async function recordInviteFailure(ip: string): Promise<void> {
  const key = inviteLockKey(ip);
  if (!key) return;
  await recordLoginAttemptFailure(key, INVITE_FAIL_LIMIT, INVITE_LOCK_MINUTES, INVITE_LOCK_MINUTES);
}

/** v2.1.54：审计日志里展示的邀请码掩码（只保留首尾各 2 位），不记录可再次使用的明文 */
export function maskInviteCode(code: string): string {
  const normalized = normalizeInviteCode(code);
  if (!normalized) return '****';
  if (normalized.length <= 4) return '****';
  return `${normalized.slice(0, 2)}****${normalized.slice(-2)}`;
}
