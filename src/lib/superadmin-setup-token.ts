import crypto from 'crypto';
import { decryptField, encryptField } from '@/lib/crypto-field';
import { JWT_SECRET_MIN_LENGTH, jwtSecretProblem, type JwtSecretProblem } from '@/lib/jwt-secret-config';

/**
 * v2.2.78（H1）：超级管理员首次初始化的一次性 bootstrap token 与待绑定 TOTP 密钥。
 *
 * - 优先读取环境变量 SUPERADMIN_SETUP_TOKEN（v2.2.78 P5：必须 ≥32 位、非占位词、非低熵，
 *   与 JWT_SECRET 同一套 jwtSecretProblem 口径；不合规时忽略并在服务端日志告警一次）。
 * - 未设置（或环境变量不合规）时在平台尚未初始化（platform_admins 为空）且首次访问初始化接口时
 *   安全随机生成（256-bit hex）并打印到服务端日志一次。
 * - v2.2.78（P2）：随机令牌的 sha256 摘要（非明文）与待绑定 TOTP 密钥（AES-256-GCM 密文 + 过期时间）
 *   持久化到 public.platform_settings.superadmin_setup_state（JSON 文本），通过 PostgreSQL 事务级
 *   advisory lock 串行化；多实例或中途重启后 init-totp → 提交链路仍可继续。初始化成功后立即清空。
 * - 校验统一用 sha256 摘要后 `crypto.timingSafeEqual`，不会因长度不等提前返回。
 */
export const SUPERADMIN_SETUP_TOKEN_ENV = 'SUPERADMIN_SETUP_TOKEN';
export const PENDING_TOTP_TTL_MS = 10 * 60 * 1000;
/** 与 setup 初始化事务的 BOOTSTRAP lock（7812345601）错开的 advisory lock key。 */
const SETUP_STATE_LOCK_KEY = 7812345602;

interface SuperAdminSetupState {
  generatedToken: string | null;
  tokenHash: string | null;
  loggedGenerated: boolean;
  loggedEnv: boolean;
  loggedInvalidEnv: boolean;
  pendingTotp: { secret: string; expiresAt: number } | null;
}

interface PersistedSetupState {
  tokenHash: string | null;
  pendingTotp: { secretEnc: string; expiresAt: number } | null;
}

const setupStateGlobal = globalThis as unknown as {
  __jhErpSuperAdminSetupState?: SuperAdminSetupState;
};

function state(): SuperAdminSetupState {
  return (setupStateGlobal.__jhErpSuperAdminSetupState ??= {
    generatedToken: null,
    tokenHash: null,
    loggedGenerated: false,
    loggedEnv: false,
    loggedInvalidEnv: false,
    pendingTotp: null,
  });
}

function rawEnvToken(): string {
  return (process.env[SUPERADMIN_SETUP_TOKEN_ENV] || '').trim();
}

/** 环境变量令牌的强度问题；未设置返回 null，不合规返回具体原因。 */
export function setupTokenEnvProblem(raw: string | undefined | null): JwtSecretProblem | null {
  const problem = jwtSecretProblem(raw);
  if (problem === 'missing') return null;
  return problem;
}

export function describeSetupTokenEnvProblem(problem: JwtSecretProblem): string {
  switch (problem) {
    case 'missing':
      return `${SUPERADMIN_SETUP_TOKEN_ENV} 未设置`;
    case 'too_short':
      return `${SUPERADMIN_SETUP_TOKEN_ENV} 少于 ${JWT_SECRET_MIN_LENGTH} 个字符`;
    case 'placeholder':
      return `${SUPERADMIN_SETUP_TOKEN_ENV} 含示例 / 占位词（如 CHANGE_ME、REPLACE_WITH、example、token、secret 等）`;
    case 'low_entropy':
      return `${SUPERADMIN_SETUP_TOKEN_ENV} 熵太低（不同字符太少、单一字符占比过高、短片段重复或长串顺序字符）`;
    default:
      return `${SUPERADMIN_SETUP_TOKEN_ENV} 不合规`;
  }
}

/** 仅当环境变量令牌通过强度校验时返回其值，否则返回 null（视为未配置）。 */
function validEnvToken(): string | null {
  const raw = rawEnvToken();
  if (!raw) return null;
  return jwtSecretProblem(raw) === null ? raw : null;
}

function logInvalidEnvTokenOnce(): void {
  const raw = rawEnvToken();
  if (!raw) return;
  const problem = setupTokenEnvProblem(raw);
  if (!problem) return;
  const s = state();
  if (s.loggedInvalidEnv) return;
  s.loggedInvalidEnv = true;
  console.warn(
    `[ERP][SUPERADMIN-SETUP] 环境变量 ${describeSetupTokenEnvProblem(problem)}，已忽略并改用随机生成的初始化令牌；` +
    `请使用至少 ${JWT_SECRET_MIN_LENGTH} 位高熵随机串（如 openssl rand -hex 32）。`,
  );
}

/** 令牌摘要：只持久化 sha256 摘要，不保存明文。 */
export function hashSetupToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function parsePersistedSetupState(raw: string | null | undefined): PersistedSetupState {
  const empty: PersistedSetupState = { tokenHash: null, pendingTotp: null };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const tokenHash = typeof parsed.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(parsed.tokenHash)
      ? parsed.tokenHash
      : null;
    const pendingRaw = parsed.pendingTotp;
    let pendingTotp: PersistedSetupState['pendingTotp'] = null;
    if (pendingRaw && typeof pendingRaw === 'object' && !Array.isArray(pendingRaw)) {
      const p = pendingRaw as Record<string, unknown>;
      if (typeof p.secretEnc === 'string' && p.secretEnc.length > 0
        && typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt)) {
        pendingTotp = { secretEnc: p.secretEnc, expiresAt: p.expiresAt };
      }
    }
    return { tokenHash, pendingTotp };
  } catch {
    return empty;
  }
}

function serializePersistedSetupState(persisted: PersistedSetupState): string | null {
  if (!persisted.tokenHash && !persisted.pendingTotp) return null;
  return JSON.stringify(persisted);
}

export function setupTokenSource(): 'env' | 'log' {
  return validEnvToken() ? 'env' : 'log';
}

/**
 * 返回当前进程内存中的 bootstrap token（环境变量优先，否则内存随机生成），不负责打印日志。
 * 仅用于单测与不依赖数据库的同步路径；路由请求请先调用 ensureSetupTokenLogged() 从数据库载入状态。
 */
export function resolveSetupToken(): { token: string; source: 'env' | 'log' } {
  const fromEnv = validEnvToken();
  if (fromEnv) return { token: fromEnv, source: 'env' };
  const s = state();
  if (!s.generatedToken) {
    s.generatedToken = crypto.randomBytes(32).toString('hex');
    s.tokenHash = hashSetupToken(s.generatedToken);
  }
  return { token: s.generatedToken, source: 'log' };
}

function applyPersistedSetupStateToMemory(
  persisted: PersistedSetupState,
  envToken: string | null,
  generatedToken: string | null,
): void {
  const s = state();
  s.tokenHash = envToken ? (persisted.tokenHash ?? s.tokenHash) : persisted.tokenHash;
  if (generatedToken) s.generatedToken = generatedToken;
  else if (s.generatedToken && (!s.tokenHash || hashSetupToken(s.generatedToken) !== s.tokenHash)) {
    s.generatedToken = null;
  }
  if (persisted.pendingTotp) {
    try {
      const secret = decryptField(persisted.pendingTotp.secretEnc);
      s.pendingTotp = typeof secret === 'string' && secret
        ? { secret, expiresAt: persisted.pendingTotp.expiresAt }
        : null;
    } catch {
      s.pendingTotp = null;
    }
  } else {
    s.pendingTotp = null;
  }
}

/**
 * v2.2.78（P2）：在事务级 advisory lock 保护下，从 public.platform_settings 载入超管初始化状态；
 * 未配置有效环境变量令牌且库中还没有随机令牌摘要时生成一个 256-bit 随机令牌并持久化其摘要。
 * 返回本次新生成时的明文令牌（仅用于调用方打印一次日志；其他实例/重启只看到摘要）。
 * v2.2.78（L-5）：先做一次只读查询——状态行已存在、令牌已就绪且无需清理过期 pendingTotp 时
 * 直接返回，不再为每次 GET /api/superadmin/setup 开启写事务与 advisory lock；
 * 仅缺失/过期/需要生成或清理时才进入原事务并在锁内 double-check。
 */
export async function ensureSetupTokenState(): Promise<{ source: 'env' | 'log'; generatedToken: string | null }> {
  logInvalidEnvTokenOnce();
  const envToken = validEnvToken();
  const { publicPrisma } = await import('@/lib/prisma');

  const currentRow = await publicPrisma.platformSetting.findUnique({
    where: { id: 1 },
    select: { superadminSetupState: true },
  });
  const current = parsePersistedSetupState(currentRow?.superadminSetupState);
  const needsWrite = currentRow === null
    || (!envToken && !current.tokenHash)
    || (current.pendingTotp !== null && current.pendingTotp.expiresAt <= Date.now());
  if (!needsWrite) {
    applyPersistedSetupStateToMemory(current, envToken, null);
    return { source: envToken ? 'env' : 'log', generatedToken: null };
  }

  const result = await publicPrisma.$transaction(async (tx) => {
    // pg_advisory_xact_lock 返回 void，Prisma 无法反序列化 void 列；转成 boolean 再读（写法同销售导入路由）
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(${SETUP_STATE_LOCK_KEY}) IS NULL AS locked`;
    await tx.platformSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1, allowPublicRegistration: false, registrationInviteCode: '' },
    });
    const row = await tx.platformSetting.findUnique({
      where: { id: 1 },
      select: { superadminSetupState: true },
    });
    const persisted = parsePersistedSetupState(row?.superadminSetupState);
    let generatedToken: string | null = null;
    let dirty = false;
    if (!envToken && !persisted.tokenHash) {
      generatedToken = crypto.randomBytes(32).toString('hex');
      persisted.tokenHash = hashSetupToken(generatedToken);
      dirty = true;
    }
    if (persisted.pendingTotp && persisted.pendingTotp.expiresAt <= Date.now()) {
      persisted.pendingTotp = null;
      dirty = true;
    }
    if (dirty) {
      await tx.platformSetting.update({
        where: { id: 1 },
        data: { superadminSetupState: serializePersistedSetupState(persisted) },
      });
    }
    return { persisted, generatedToken };
  });
  const { persisted, generatedToken } = result;
  applyPersistedSetupStateToMemory(persisted, envToken, generatedToken);
  return { source: envToken ? 'env' : 'log', generatedToken };
}

/**
 * 首次在未初始化状态下访问时调用：从数据库载入（必要时生成）并只打印一次初始化令牌提示。
 * 不会在已初始化后调用（由路由先检查 platform_admins 数量）。
 */
export async function ensureSetupTokenLogged(): Promise<{ source: 'env' | 'log' }> {
  const { source, generatedToken } = await ensureSetupTokenState();
  const s = state();
  if (source === 'env') {
    if (!s.loggedEnv) {
      s.loggedEnv = true;
      console.log(`[ERP][SUPERADMIN-SETUP] 平台超级管理员尚未初始化：使用环境变量 ${SUPERADMIN_SETUP_TOKEN_ENV} 作为首次初始化令牌。`);
    }
    return { source };
  }
  if (generatedToken) {
    if (!s.loggedGenerated) {
      s.loggedGenerated = true;
      console.log(`[ERP][SUPERADMIN-SETUP] 平台超级管理员尚未初始化：本次首次初始化令牌（仅显示一次，初始化完成后失效）：${generatedToken}`);
    }
    return { source };
  }
  if (!s.loggedGenerated) {
    s.loggedGenerated = true;
    console.log(
      `[ERP][SUPERADMIN-SETUP] 平台超级管理员尚未初始化：初始化令牌已在首次启动时生成并打印到服务端日志（摘要已持久化，重启/多实例仍沿用同一令牌）；` +
      `如已遗失，请在 .env 设置至少 ${JWT_SECRET_MIN_LENGTH} 位随机串的 ${SUPERADMIN_SETUP_TOKEN_ENV} 后重启，或清空 public.platform_settings.superadmin_setup_state 后重启。`,
    );
  }
  return { source };
}

/** 用 sha256 摘要 + timingSafeEqual 校验提交的初始化令牌（环境变量合规时优先环境变量，否则比对已持久化摘要）。 */
export function verifySetupToken(candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const provided = candidate.trim();
  if (!provided || provided.length > 512) return false;
  const env = validEnvToken();
  const expectedHash = env ? hashSetupToken(env) : state().tokenHash;
  if (!expectedHash) return false;
  const a = Buffer.from(hashSetupToken(provided), 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 保存本次 init-totp 生成的待绑定 2FA 密钥（10 分钟有效，重复生成会覆盖旧密钥）。仅写进程内存，需调用 persistSetupState() 落库。 */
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

/**
 * v2.2.78（P2）：把内存中的待绑定 TOTP 密钥加密后连同令牌摘要写入 public.platform_settings，
 * 让其他实例或重启后的实例能继续完成 init-totp → 提交。
 */
export async function persistSetupState(): Promise<void> {
  const s = state();
  const pending = s.pendingTotp;
  let secretEnc: string | null = null;
  if (pending) {
    const encrypted = encryptField(pending.secret);
    if (typeof encrypted !== 'string' || !encrypted) throw new Error('待绑定 2FA 密钥加密失败');
    secretEnc = encrypted;
  }
  const envToken = validEnvToken();
  const { publicPrisma } = await import('@/lib/prisma');
  await publicPrisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(${SETUP_STATE_LOCK_KEY}) IS NULL AS locked`;
    await tx.platformSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1, allowPublicRegistration: false, registrationInviteCode: '' },
    });
    const row = await tx.platformSetting.findUnique({
      where: { id: 1 },
      select: { superadminSetupState: true },
    });
    const persisted = parsePersistedSetupState(row?.superadminSetupState);
    if (!envToken && s.tokenHash) persisted.tokenHash = s.tokenHash;
    persisted.pendingTotp = pending && secretEnc ? { secretEnc, expiresAt: pending.expiresAt } : null;
    await tx.platformSetting.update({
      where: { id: 1 },
      data: { superadminSetupState: serializePersistedSetupState(persisted) },
    });
  });
}

/** 初始化成功后清空内存中的一次性令牌与待绑定 2FA 密钥。数据库清理在 setup 事务内完成。 */
export function clearSetupState(): void {
  const s = state();
  s.generatedToken = null;
  s.tokenHash = null;
  s.pendingTotp = null;
  s.loggedGenerated = false;
  s.loggedEnv = false;
  s.loggedInvalidEnv = false;
}

/** 仅测试用：重置模块内存状态。 */
export function resetSetupStateForTests(overrides: Partial<SuperAdminSetupState> = {}): void {
  setupStateGlobal.__jhErpSuperAdminSetupState = {
    generatedToken: overrides.generatedToken ?? null,
    tokenHash: overrides.tokenHash ?? null,
    loggedGenerated: overrides.loggedGenerated ?? false,
    loggedEnv: overrides.loggedEnv ?? false,
    loggedInvalidEnv: overrides.loggedInvalidEnv ?? false,
    pendingTotp: overrides.pendingTotp ?? null,
  };
}
