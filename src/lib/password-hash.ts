import bcrypt from 'bcryptjs';
import { isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR } from './password-policy';

/**
 * v2.1.54：全系统唯一的密码哈希 / 校验入口。
 *
 * bcrypt 会静默截断 72 字节以后的输入：两个只在 72 字节之后不同的密码会被视为同一个密码。
 * - hashPassword：拒绝超过 72 字节的新密码，保证存进去的哈希覆盖密码全文；
 * - verifyPassword：超过 72 字节的输入一律判为错误（不会与任何合规密码等价），
 *   但仍做一次等成本的 bcrypt 运算，避免用响应时间区分“过长”与“错误”。
 *
 * 旧哈希无法得知原密码是否超过 72 字节，所以不在登录时自动重哈希；
 * 若有旧账号曾设置超过 72 字节的密码，需由管理员重置密码（项目仍在测试阶段，不保留旧数据兼容）。
 */
export const BCRYPT_ROUNDS = 12;

// 随机输入的一次性 bcrypt 哈希，仅用于账号不存在时提供与真实密码校验相同的工作因子。
const DUMMY_PASSWORD_HASH = '$2b$12$kQwr/wt1Psy1ecHRw1kb6e5.a2in3wWgxEr.voY/vM0yuZ04vZyGK';

export class PasswordTooLongError extends Error {
  constructor() {
    super(PASSWORD_TOO_MANY_BYTES_ERROR);
    this.name = 'PasswordTooLongError';
  }
}

export async function hashPassword(password: string): Promise<string> {
  if (!isPasswordWithinBcryptLimit(password)) throw new PasswordTooLongError();
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPasswordForUnknownAccount(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_PASSWORD_HASH);
}

export async function verifyPassword(password: string, passwordHash: string | null | undefined): Promise<boolean> {
  if (typeof password !== 'string' || !passwordHash) return false;
  if (!isPasswordWithinBcryptLimit(password)) {
    await bcrypt.compare('jh-erp-password-too-long', passwordHash).catch(() => false);
    return false;
  }
  return bcrypt.compare(password, passwordHash);
}
