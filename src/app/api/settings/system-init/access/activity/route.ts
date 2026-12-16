import { renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

export async function POST() {
  const auth = await requireSystemInitAccess();
  // v2.1.94：续期失败的分支（401/403 与敏感凭据锁定）同样带着初始化会话状态，
  // 旧代码只给成功响应写了 no-store，错误响应可能被浏览器/中间代理缓存给下一个使用者。
  if (auth.error) return withNoStore(auth.error);

  const response = noStoreJson({ ok: true });
  return renewSystemInitAccessCookie(response, auth.user);
}
