import { NextRequest, NextResponse } from 'next/server';
import { clearElevatedCookie, clearSessionCookie, clearSystemInitCookie, getClientIp, getCurrentUser, revokePlatformAdminSession, SESSION_COOKIE_NAME } from '@/lib/auth';
import { getPrismaForSchema } from '@/lib/prisma';

async function responseWithClearedCookies(body: { ok: boolean; error?: string }, status = 200) {
  const response = NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  await clearSessionCookie(response);
  // v2.1.91：退出登录只清会话 Cookie 时，提权 Cookie（改密/关闭 2FA 用）和系统初始化授权
  // 会跟着浏览器一起活到过期——下一个人在同一个 Windows 客户端/浏览器上可能直接继承提权态。
  await clearElevatedCookie(response);
  await clearSystemInitCookie(response);
  return response;
}

export async function POST(req: NextRequest) {
  const authHeader = req.headers.get('authorization');
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  const token = req.cookies.get(SESSION_COOKIE_NAME)?.value || bearerToken;
  let user;
  try {
    user = await getCurrentUser();
  } catch (error) {
    console.error('[AUTH][LOGOUT] 无法读取当前会话：', error);
    return responseWithClearedCookies({ ok: false, error: '无法确认当前会话状态，请重试退出' }, 503);
  }

  if (user) {
    try {
      if (user.isSuperAdmin) {
        await revokePlatformAdminSession(user, token);
      } else if (user.deviceSessionId) {
        await getPrismaForSchema(user.tenantSchema).deviceSession.updateMany({
          where: { id: user.deviceSessionId, userId: user.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    } catch (error) {
      console.error('[AUTH][LOGOUT] 服务端撤销会话失败：', error);
      return responseWithClearedCookies({ ok: false, error: '服务端无法确认会话已撤销，请重新登录后再试' }, 503);
    }

    try {
      await getPrismaForSchema(user.tenantSchema).auditLog.create({
        data: {
        // 平台超管 ID 不属于账套 users 表；保留用户名与摘要，但不写入账套 User 外键。
          userId: user.isSuperAdmin ? null : user.userId,
          username: user.username,
          action: 'LOGOUT',
          entityType: 'User',
          entityId: user.userId,
          ipAddress: getClientIp(req),
          summary: `${user.name} 主动退出登录`,
        },
      });
    } catch (error) {
      // 审计存储故障不能阻止已经完成的会话撤销与 Cookie 清理。
      console.error('[AUTH][LOGOUT] 已退出，但审计记录写入失败：', error);
    }
  }

  return responseWithClearedCookies({ ok: true });
}
