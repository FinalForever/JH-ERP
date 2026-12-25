import { NextRequest, NextResponse } from 'next/server';
import { noStoreJson } from '@/lib/api-cache';
import { hashPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireAuth, requireElevatedAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { dispatchTenantNotification } from '@/lib/notifications';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';
import { Prisma } from '@/generated/prisma/client';
import { safeErrorMessage } from '@/lib/api-error';
import { decryptResultDeep } from '@/lib/crypto-field';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  // v2.2.07：超级管理员的会话在 public，本路由两条分支都会读账套 users 表（员工姓名/账号/手机号），
  // 先拦掉，不要让它落到 public schema 或被中间层缓存。
  if (auth.user.isSuperAdmin) {
    return noStoreJson({ error: '平台超级管理员不能访问账套员工列表' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  enterTenantSchema(auth.user.tenantSchema);

  const onlyOptions = req.nextUrl.searchParams.get('options') === '1';
  if (onlyOptions) {
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true, role: true },
      orderBy: { createdAt: 'asc' },
    });
    // v2.1.91：员工名单（姓名/角色）也不能被中间层缓存，离职/改名后要立刻生效
    return noStoreJson({ items: users }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const elevated = await requireElevatedAdmin();
  if (elevated.error) return elevated.error;
  enterTenantSchema(elevated.user.tenantSchema);

  const users = await prisma.user.findMany({
    select: {
      id: true,
      username: true,
      name: true,
      phone: true,
      email: true,
      role: true,
      roleLabel: true,
      customRoleId: true,
      isActive: true,
      totpEnabled: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  // v2.1.91：完整员工列表含电话/邮箱/2FA 状态，必须禁止缓存（与 GET 选项模式同口径）
  return noStoreJson({ items: users }, { headers: { 'Cache-Control': 'no-store' } });
}

const createUserSchema = z.object({
  username: z.string().trim().min(2, '登录用户名至少 2 个字符').max(32).regex(/^[a-zA-Z0-9_.-]+$/, '登录用户名仅支持字母、数字及 _.-'),
  name: z.string().trim().min(1, '请输入员工姓名').max(32),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().max(80).optional().nullable(),
  password: z.string().min(8, '密码至少 8 位').max(64).refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR),
  role: z.enum(['ADMIN', 'STAFF']).default('STAFF'),
  customRoleId: z.string().optional().nullable(),
});

class UserRouteError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'UserRouteError';
  }
}

/** 业务错误按状态码返回；唯一键/外键冲突不再是 500 */
function userRouteErrorResponse(err: unknown): NextResponse {
  if (err instanceof UserRouteError) {
    return noStoreJson({ error: err.message }, { status: err.status });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    return noStoreJson({ error: '该登录用户名已存在' }, { status: 409 });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
    return noStoreJson({ error: '指定的角色不存在' }, { status: 400 });
  }
  console.error('Users route error:', err);
  return noStoreJson({ error: safeErrorMessage(err, '操作失败') }, { status: 500 });
}

export async function POST(req: NextRequest) {
  // 用户创建及管理员角色分配都必须先通过管理员二次验证。
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createUserSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
  }

  const passwordHash = await hashPassword(parsed.data.password);

  try {
    const created = await prisma.$transaction(async (tx) => {
      // v2.1.90：角色查询与建号放进同一事务，按「roles FOR UPDATE → users FOR UPDATE」取锁。
      // 旧代码在事务外读 roleDefinition，角色在「读」与「建号」之间被改 baseRole 或删除时，
      // 账号会带着过期的角色落库（或把外键失败报成 500）。现在以锁后读到的 baseRole/name 为准。
      let resolvedRole: UserRole = parsed.data.role;
      let resolvedRoleLabel: string | null = null;
      let resolvedCustomRoleId: string | null = null;

      if (parsed.data.customRoleId) {
        await tx.$queryRaw`SELECT id FROM roles WHERE id = ${parsed.data.customRoleId} FOR UPDATE`;
        const roleDef = await tx.roleDefinition.findUnique({ where: { id: parsed.data.customRoleId } });
        if (!roleDef) throw new UserRouteError(400, '指定的角色不存在');
        resolvedRole = roleDef.baseRole;
        resolvedRoleLabel = roleDef.name;
        resolvedCustomRoleId = roleDef.id;
      }

      // 锁住同名账号（不存在时锁不到行），把「查重 → 建号」放进同一把锁，避免并发建出同名账号
      await tx.$queryRaw`SELECT id FROM users WHERE username = ${parsed.data.username} FOR UPDATE`;
      const existing = await tx.user.findUnique({ where: { username: parsed.data.username }, select: { id: true } });
      if (existing) throw new UserRouteError(409, '该登录用户名已存在');

      return tx.user.create({
        data: {
          username: parsed.data.username,
          name: parsed.data.name,
          phone: parsed.data.phone || null,
          email: parsed.data.email || null,
          passwordHash,
          role: resolvedRole,
          roleLabel: resolvedRoleLabel,
          customRoleId: resolvedCustomRoleId,
        },
        select: { id: true, username: true, name: true, phone: true, email: true, role: true, roleLabel: true, customRoleId: true, isActive: true, createdAt: true },
      });
    });

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'User',
      entityId: created.id,
      ipAddress: getClientIp(req),
      summary: `新增子用户 ${created.username} (${created.name})，角色: ${created.roleLabel || created.role}`,
    });

    void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
      detail: `新增子用户 ${created.username}`, operator: auth.user.name,
    });
    return noStoreJson({ user: created }, { status: 201 });
  } catch (err) {
    return userRouteErrorResponse(err);
  }
}

const updateUserSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean().optional(),
  role: z.enum(['ADMIN', 'STAFF']).optional(),
  name: z.string().trim().min(1).max(32).optional(),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().max(80).optional().nullable(),
  roleLabel: z.string().trim().max(20).optional().nullable(),
  customRoleId: z.string().optional().nullable(),
  newPassword: z.string().min(8).max(64).refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR).optional(),
});

export async function PATCH(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'password')) {
    return noStoreJson({ error: '不支持 password 字段；管理员重设员工密码请使用 newPassword。' }, { status: 400 });
  }
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateUserSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
  }

  const { id, isActive, role, name, phone, email, roleLabel, customRoleId, newPassword } = parsed.data;
  const passwordHash = newPassword ? await hashPassword(newPassword) : undefined;

  try {
    const updated = await prisma.$transaction(async (tx) => {
      // v2.1.90：角色与目标用户都在事务内按「roles FOR UPDATE → users FOR UPDATE」加锁后重读，
      // 判定用的是锁后的 baseRole / name / role，而不是事务外的快照（改角色与改用户并发时不再 TOCTOU）。
      let customRoleDefinition: { id: string; baseRole: UserRole; name: string } | null = null;
      if (customRoleId) {
        await tx.$queryRaw`SELECT id FROM roles WHERE id = ${customRoleId} FOR UPDATE`;
        customRoleDefinition = await tx.roleDefinition.findUnique({
          where: { id: customRoleId },
          select: { id: true, baseRole: true, name: true },
        });
        if (!customRoleDefinition) throw new UserRouteError(400, '指定的角色不存在');
      }
      const lockedTarget = (await tx.$queryRaw<Array<{ id: string; username: string; role: UserRole }>>`
        SELECT id, username, role FROM users WHERE id = ${id} FOR UPDATE
      `)[0];
      if (!lockedTarget) throw new UserRouteError(404, '用户不存在');
      const targetUser = lockedTarget;

      const resultingRole = customRoleDefinition?.baseRole || role || targetUser.role;
      // v2.1.85：管理员不能把自己降级。直接改 `role: 'STAFF'`、或通过 `customRoleId` 绑到一个 baseRole 为 STAFF 的
      // 自定义角色，最终生效的都是 `resultingRole`；只要它不再是 ADMIN 就拦下。否则改完的瞬间这个账号就失去管理员权限，
      // 而「管理员不能管理其他管理员」的规则又让其他管理员无法把它改回来，账套可能永久没有管理员。
      if (id === auth.user.userId && resultingRole !== 'ADMIN') {
        throw new UserRouteError(400, '不能降级当前正在使用的管理员账号');
      }
      if (id !== auth.user.userId && targetUser.role === 'ADMIN') {
        throw new UserRouteError(403, '账套管理员不能管理其他管理员账号');
      }
      if (newPassword && (id === auth.user.userId || targetUser.role !== 'STAFF' || resultingRole !== 'STAFF')) {
        throw new UserRouteError(403, '强制重设密码仅适用于当前账套内的员工账号；本人请使用「密码与安全」');
      }
      if (isActive !== undefined && id !== auth.user.userId && (targetUser.role !== 'STAFF' || resultingRole !== 'STAFF')) {
        throw new UserRouteError(403, '停用或启用操作仅适用于当前账套内的员工账号');
      }
      if (id === auth.user.userId && isActive === false) {
        throw new UserRouteError(400, '不能停用当前正在使用的管理员账号');
      }

      const data: Record<string, unknown> = {};
      const accessChanged = isActive !== undefined || role !== undefined || customRoleId !== undefined;
      if (isActive !== undefined) data.isActive = isActive;
      if (role !== undefined) {
        data.role = role;
        // v2.2.63 (L6): 仅切换基础角色而未传 customRoleId 时，解绑旧自定义角色与角色标签
        if (customRoleId === undefined && role !== targetUser.role) {
          data.customRoleId = null;
          if (roleLabel === undefined) data.roleLabel = null;
        }
      }
      if (name !== undefined) data.name = name;
      if (phone !== undefined) data.phone = phone || null;
      if (email !== undefined) data.email = email || null;
      if (roleLabel !== undefined) data.roleLabel = roleLabel || null;
      if (customRoleId !== undefined) {
        if (customRoleId) {
          data.customRoleId = customRoleDefinition!.id;
          data.role = customRoleDefinition!.baseRole;
          data.roleLabel = customRoleDefinition!.name;
        } else {
          data.customRoleId = null;
        }
      }
      if (passwordHash) data.passwordHash = passwordHash;
      if (passwordHash || accessChanged) data.sessionVersion = { increment: 1 };

      // 改名前先把受影响的「历史主单据」按全库锁序锁齐：sales_orders → purchase_orders → purchase_returns → fund_flows，
      // 每张表都按 id 升序（`ORDER BY id FOR UPDATE`）。旧代码先改 users 再 `Promise.all` 无序扫 7 张表，
      // 与开单/改单/作废的「先锁单据、后写」正好相反，同一账号一边改名一边开单会 AB/BA 死锁。
      // v2.1.91：改名同时 `updateMany` 改 `purchase_returns.operator_name`，但这里从未锁 `purchase_returns`——
      // 采购退货建单/作废是「先锁 purchase_returns 行、后写」，改名事务持 fund_flows 锁再回头抢 purchase_returns，
      // 与它形成反向等待。补在 purchase_orders 之后、fund_flows 之前，严格按锁序。
      const renameTarget = typeof name === 'string' && name.trim() ? name.trim() : null;
      if (renameTarget) {
        await tx.$queryRaw`
          SELECT id FROM sales_orders WHERE salesperson_id = ${id} OR creator_id = ${id} ORDER BY id FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM purchase_orders WHERE creator_id = ${id} ORDER BY id FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM purchase_returns WHERE operator_id = ${id} ORDER BY id FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM fund_flows WHERE salesperson_id = ${id} OR operator_id = ${id} ORDER BY id FOR UPDATE
        `;
      }

      const saved = await tx.user.update({
        where: { id },
        data,
        select: { id: true, username: true, name: true, phone: true, email: true, role: true, roleLabel: true, customRoleId: true, isActive: true, totpEnabled: true },
      });

      if (renameTarget) {
        const cleanName = renameTarget;
        await tx.salesOrder.updateMany({ where: { salespersonId: id }, data: { salespersonName: cleanName } });
        await tx.salesOrder.updateMany({ where: { creatorId: id }, data: { creatorName: cleanName } });
        await tx.purchaseOrder.updateMany({ where: { creatorId: id }, data: { creatorName: cleanName } });
        await tx.purchaseReturn.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } });
        await tx.fundFlow.updateMany({ where: { salespersonId: id }, data: { salespersonName: cleanName } });
        await tx.fundFlow.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } });
        await tx.inventoryLog.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } });
        await tx.stocktakeOrder.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } });
        await tx.customerOpeningDebt.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } });
      }

      if (passwordHash || accessChanged) {
        await tx.deviceSession.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return saved;
    });

    if (newPassword && auth.user.tenantId && updated.username) {
      try {
        const tenant = await publicPrisma.tenant.findUnique({
          where: { id: auth.user.tenantId },
          select: { accountCode: true, email: true },
        });
        if (tenant) {
          const lockKeys = [
            `user:${tenant.accountCode.toLowerCase()}:${updated.username.toLowerCase()}`,
            ...(tenant.email ? [`user:${tenant.email.toLowerCase()}:${updated.username.toLowerCase()}`] : []),
          ];
          await publicPrisma.loginAttempt.deleteMany({ where: { key: { in: lockKeys } } }).catch(() => {});
        }
      } catch {
        // Password/session changes have already committed; a public lockout cleanup failure must not undo them.
      }
    }

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'User',
      entityId: updated.id,
      ipAddress: getClientIp(req),
      summary: `修改用户 ${updated.username} (启用=${updated.isActive}, 角色=${updated.roleLabel || updated.role}${newPassword ? ', 已重置密码' : ''})`,
    });

    void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
      detail: `修改用户 ${updated.username}${newPassword ? '并重置密码' : ''}`, operator: auth.user.name,
    });
    return noStoreJson({ user: updated });
  } catch (err) {
    return userRouteErrorResponse(err);
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) {
    return noStoreJson({ error: '缺少用户 ID' }, { status: 400 });
  }
  if (id === auth.user.userId) {
    return noStoreJson({ error: '不能删除当前正在登录的管理员账号' }, { status: 400 });
  }

  /**
   * v2.1.91：角色校验与删除放进同一事务并对目标行 `FOR UPDATE` 锁后重读——
   * 旧代码在事务外用快照判角色再 delete：并发下这个账号可能刚被改成管理员，
   * 判定还是「STAFF」就把管理员删掉了；两人同时删同一账号时后一笔抛 P2025 变成 500。
   * 统一走 `userRouteErrorResponse`（不存在 / 并发已删 → 404）。
   */
  let deleted: { id: string; username: string; name: string };
  try {
    const result = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; username: string; name: string; role: string }>>`
        SELECT id, username, name, role FROM users WHERE id = ${id} FOR UPDATE
      `;
      // 原生 SQL 读回的 name 是密文，写审计前走与 Prisma 读路径一致的容错解密，
      // 避免极端情况下单行损坏密文或历史明文阻断管理员删除员工账号。
      const row = locked[0]
        ? { ...locked[0], name: decryptResultDeep(locked[0].name, { model: 'User', field: 'name', recordId: locked[0].id }) ?? '' }
        : await tx.user.findUnique({ where: { id }, select: { id: true, username: true, name: true, role: true } });
      if (!row) throw new UserRouteError(404, '用户不存在');
      if (row.role !== 'STAFF') throw new UserRouteError(403, '账套管理员只能删除本账套员工账号，不能管理其他管理员账号');
      await tx.user.delete({ where: { id } });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PERMISSION_CHANGE',
        entityType: 'User',
        entityId: id,
        ipAddress: getClientIp(req),
        summary: `删除用户账号 ${row.username} (${row.name})`,
      }, tx);
      return row;
    });
    deleted = result;
  } catch (err) {
    // 并发删除：目标行已不存在时 Prisma 抛 P2025 → 统一映射为 404
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return noStoreJson({ error: '用户不存在或已被其他操作删除，请刷新后重试' }, { status: 404 });
    }
    return userRouteErrorResponse(err);
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `删除用户账号 ${deleted.username}`, operator: auth.user.name,
  });
  return noStoreJson({ ok: true });
}
