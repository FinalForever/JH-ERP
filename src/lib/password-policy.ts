export const USER_PASSWORD_POLICY_ERROR = '密码须为 8–64 位，且至少包含一个字母和一个数字';

export function isValidAccountPassword(password: string): boolean {
  return password.length >= 8
    && password.length <= 64
    && /[A-Za-z]/.test(password)
    && /\d/.test(password);
}
