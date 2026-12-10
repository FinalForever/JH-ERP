/**
 * v2.1.54：bcrypt 只使用密码的前 72 个 UTF-8 字节，超出部分不参与校验。
 * 因此新密码在“8–64 个字符”之外再要求 UTF-8 总长不超过 72 字节（英文/数字 1 字节，常见中文 3 字节）。
 */
export const PASSWORD_MAX_BYTES = 72;
export const USER_PASSWORD_POLICY_ERROR = '密码须为 8–64 位且不超过 72 字节（中文等字符按 3 字节计），并至少包含一个字母和一个数字';
export const PASSWORD_TOO_MANY_BYTES_ERROR = '密码过长：总长不能超过 72 字节（英文、数字各 1 字节，中文等字符一般为 3 字节）';

export function passwordByteLength(password: string): number {
  return new TextEncoder().encode(password).length;
}

/** 是否在 bcrypt 能完整校验的范围内（≤ 72 个 UTF-8 字节）。 */
export function isPasswordWithinBcryptLimit(password: string): boolean {
  return passwordByteLength(password) <= PASSWORD_MAX_BYTES;
}

export function isValidAccountPassword(password: string): boolean {
  return password.length >= 8
    && password.length <= 64
    && isPasswordWithinBcryptLimit(password)
    && /[A-Za-z]/.test(password)
    && /\d/.test(password);
}
