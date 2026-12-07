export const DEVELOPMENT_JWT_SECRET = 'dev-only-insecure-secret-change-me';

/**
 * v2.1.25（N5）：生产 JWT_SECRET 规则。与 scripts/check-jwt-secret.mjs（容器入口启动前校验，纯 JS）保持同一套规则，
 * tests/jwt-secret-config.test.ts 会用同一组样例同时校验两处实现。
 *
 * 拒绝：
 *  - 少于 32 个字符；
 *  - 已知示例值；含 change / replace / example / placeholder / default / sample / dummy / secret / password /
 *    please / fixme / insecure / token / qwerty 等占位词（任意位置、不区分大小写，只看字母、忽略数字与分隔符）；
 *  - 低熵：不同字符少于 8 个；或任一字符占比超过 40%；或只由同一段短片段（≤8 字符）重复组成；
 *    或长串顺序字符（如 abcdefgh…、0123456789…）占一半以上。
 * `openssl rand -hex 32`（64 位十六进制）与 `openssl rand -base64 32` 生成的值都能通过。
 */
export const JWT_SECRET_MIN_LENGTH = 32;

// 只收 ≥5 个字母的占位词：随机 base64 值偶然包含它们的概率可忽略（约百万分之一量级）
const PLACEHOLDER_WORDS = [
  'change', 'replace', 'example', 'placeholder', 'yoursecret', 'default', 'sample', 'dummy',
  'secret', 'password', 'passwd', 'please', 'fixme', 'insecure', 'token', 'qwerty',
];

export type JwtSecretProblem =
  | 'missing'
  | 'too_short'
  | 'placeholder'
  | 'low_entropy';

function longestSequentialRun(value: string): number {
  let longest = 1;
  let ascending = 1;
  let descending = 1;
  for (let index = 1; index < value.length; index += 1) {
    const delta = value.charCodeAt(index) - value.charCodeAt(index - 1);
    ascending = delta === 1 ? ascending + 1 : 1;
    descending = delta === -1 ? descending + 1 : 1;
    longest = Math.max(longest, ascending, descending);
  }
  return longest;
}

function isShortPatternRepeat(value: string): boolean {
  // 周期 ≤ 8 的重复串（aaaa…、abab…、12345678 12345678…）
  for (let size = 1; size <= 8; size += 1) {
    let periodic = true;
    for (let index = size; index < value.length; index += 1) {
      if (value[index] !== value[index - size]) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }
  return false;
}

/** 返回第一个不合规原因；合规返回 null。 */
export function jwtSecretProblem(secret: string | undefined | null): JwtSecretProblem | null {
  if (typeof secret !== 'string' || secret.trim() === '') return 'missing';
  const value = secret.trim();
  if (value.length < JWT_SECRET_MIN_LENGTH) return 'too_short';
  const letters = value.toLowerCase().replace(/[^a-z]/g, '');
  if (value === DEVELOPMENT_JWT_SECRET || PLACEHOLDER_WORDS.some((word) => letters.includes(word))) return 'placeholder';
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  const maxShare = Math.max(...counts.values()) / value.length;
  if (counts.size < 8 || maxShare > 0.4) return 'low_entropy';
  if (isShortPatternRepeat(value)) return 'low_entropy';
  if (longestSequentialRun(value) * 2 >= value.length) return 'low_entropy';
  return null;
}

/** A configured production secret must be a non-placeholder, high-entropy value of at least 32 characters. */
export function isConfiguredJwtSecret(secret: string | undefined | null): secret is string {
  return jwtSecretProblem(secret) === null;
}

export function describeJwtSecretProblem(problem: JwtSecretProblem): string {
  switch (problem) {
    case 'missing':
      return 'JWT_SECRET 未设置';
    case 'too_short':
      return `JWT_SECRET 少于 ${JWT_SECRET_MIN_LENGTH} 个字符`;
    case 'placeholder':
      return 'JWT_SECRET 含示例 / 占位词（如 change、replace、example、secret、please 等）';
    case 'low_entropy':
      return 'JWT_SECRET 熵太低（不同字符太少、单一字符占比过高、短片段重复或长串顺序字符）';
    default:
      return 'JWT_SECRET 不合规';
  }
}

export function assertProductionJwtSecret(secret: string | undefined | null): asserts secret is string {
  const problem = jwtSecretProblem(secret);
  if (problem) {
    throw new Error(
      `JWT_SECRET must be a unique random secret of at least 32 characters; example placeholders and low-entropy values are not accepted (${describeJwtSecretProblem(problem)}). 请用 openssl rand -hex 32 生成。`,
    );
  }
}
