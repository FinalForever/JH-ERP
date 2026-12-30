import crypto from 'crypto';

/**
 * v2.2.78（H1）：超级管理员首次初始化的一次性 bootstrap token 与待绑定 TOTP 密钥。
 *
 * - 优先读取环境变量 SUPERADMIN_SETUP_TOKEN；未设置时在平台尚未初始化（platform_admins 为空）
 *   且首次访问初始化接口时安全随机生成（256-bit hex）并打印到服务端日志一次（仅存进程内存，
 *   重启后重新生成；已设置环境变量时不会打印令牌值）。
 * - 校验统一用 sha256 摘要后 `crypto.timingSafeEqual`，不会因长度不等提前返回。
 * - 2FA 绑定密钥由服务端在 POST action=init-totp 时一次性生成并保存在内存（10 分钟有效），
 *   绑定提交必须消费该密钥并验证 totpCode；初始化成功后清空所有内存状态。
 */
export const SUPERADMIN_SETUP_TOKEN_ENV = 'SUPERADMIN_SETUP_TOKEN';
export const PENDING_TOTP_TTL_MS = 10 * 60 * 1000;

interface SuperAdminSetupState {
  generatedToken: string | null;
  loggedGenerated: boolean;
  loggedEnv: boolean;
  pendingTotp: { secret: string; expiresAt: number } | null;
}

const setupStateGlobal = globalThis as unknown as {
  __jhErpSuperAdminSetupState?: SuperAdminSetupState;
};

function state(): SuperAdminSetupState {
  return (setupStateGlobal.__jhErpSuperAdminSetupState ??= {
    generatedToken: null,
    loggedGenerated: false,
    loggedEnv: false,
    pendingTotp: null,
  });
}

function envToken(): string {
  return (process.env[SUPERADMIN_SETUP_TOKEN_ENV] || '').trim();
}

export function setupTokenSource(): 'env' | 'log' {
  return envToken() ? 'env' : 'log';
}

/**
 * 返回当前生效的 bootstrap token（环境变量优先，否则内存随机生成），不负责打印日志。
 */
export function resolveSetupToken(): { token: string; source: 'env' | 'log' } {
  const fromEnv = envToken();
  if (fromEnv) return { token: fromEnv, source: 'env' };
  const s = state();
  if (!s.generatedToken) {
    s.generatedToken = crypto.randomBytes(32).toString('hex');
  }
  return { token: s.generatedToken, source: 'log' };
}

/**
 * 首次在未初始化状态下访问时调用：生成（如有需要）并只打印一次初始化令牌提示。
 * 不会在已初始化后调用（由路由先检查 platform_admins 数量）。
 */
export function ensureSetupTokenLogged(): { source: 'env' | 'log' } {
  const { token, source } = resolveSetupToken();
  const s = state();
  if (source === 'env') {
    if (!s.loggedEnv) {
      s.loggedEnv = true;
      console.log(`[ERP][SUPERADMIN-SETUP] 平台超级管理员尚未初始化：使用环境变量 ${SUPERADMIN_SETUP_TOKEN_ENV} 作为首次初始化令牌。`);
    }
    return { source };
  }
  if (!s.loggedGenerated) {
    s.loggedGenerated = true;
    console.log(`[ERP][SUPERADMIN-SETUP] 平台超级管理员尚未初始化：本次首次初始化令牌（仅显示一次，初始化完成后失效）：${token}`);
  }
  return { source };
}

/** 用 sha256 摘要 + timingSafeEqual 校验提交的初始化令牌。 */
export function verifySetupToken(candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const provided = candidate.trim();
  if (!provided || provided.length > 512) return false;
  const { token } = resolveSetupToken();
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(token, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/** 保存本次 init-totp 生成的待绑定 2FA 密钥（10 分钟有效，重复生成会覆盖旧密钥）。 */
export function setPendingTotpSecret(secret: string): void {
  state().pendingTotp = { secret, expiresAt: Date.now() + PENDING_TOTP_TTL_MS };
}

/** 读取未过期的待绑定 TOTP 密钥；没有或已过期时返回 null。 */
export function getPendingTotpSecret(): { secret: string } | null {
  const pending = state().pendingTotp;
  if (!pending) return null;
  if (pending.expiresAt <= Date.now()) {
    state().pendingTotp = null;
    return null;
  }
  return { secret: pending.secret };
}

/** 初始化成功后清空内存中的一次性令牌与待绑定 2FA 密钥。 */
export function clearSetupState(): void {
  const s = state();
  s.generatedToken = null;
  s.pendingTotp = null;
  s.loggedGenerated = false;
  s.loggedEnv = false;
}

/** 仅测试用：重置模块内存状态。 */
export function resetSetupStateForTests(overrides: Partial<SuperAdminSetupState> = {}): void {
  setupStateGlobal.__jhErpSuperAdminSetupState = {
    generatedToken: overrides.generatedToken ?? null,
    loggedGenerated: overrides.loggedGenerated ?? false,
    loggedEnv: overrides.loggedEnv ?? false,
    pendingTotp: overrides.pendingTotp ?? null,
  };
}
