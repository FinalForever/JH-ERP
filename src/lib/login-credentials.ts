export const SAVED_TENANT_LOGIN_KEY = 'jh_erp_saved_tenant_login';

/**
 * v2.1.94：这里**不再保存密码**。
 *
 * 旧实现把明文密码写进 localStorage（`rememberLogin` 勾选后），同机任何脚本、扩展、或下一位使用者
 * 打开 devtools 就能读到；登录页面的价值只是「记住上次的账套账号与用户名」，密码必须每次自己输或交给
 * 浏览器/原生密码管理器。字段删掉后，读到旧记录时顺手把里面的 `password` 从存储里抹掉。
 */
export interface TenantLoginCredentials {
  account: string;
  username: string;
}

export interface LoginCredentialStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Read explicitly saved tenant credentials from this browser's local storage. */
export function loadSavedTenantLogin(storage: LoginCredentialStorage): TenantLoginCredentials | null {
  const raw = storage.getItem(SAVED_TENANT_LOGIN_KEY);
  if (!raw) return null;

  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const saved = value as Partial<TenantLoginCredentials> & { password?: unknown };
    if (typeof saved.account !== 'string' || !saved.account || typeof saved.username !== 'string' || !saved.username) {
      return null;
    }
    // 旧版本写下的记录带明文 password：原样返回会继续留在存储里，这里就地改写成只剩账号与用户名。
    if ('password' in saved) {
      try {
        storage.setItem(SAVED_TENANT_LOGIN_KEY, JSON.stringify({ account: saved.account, username: saved.username }));
      } catch {
        // 存储不可写时至少不再把旧密码往调用方传
      }
    }
    return { account: saved.account, username: saved.username };
  } catch {
    return null;
  }
}

/** Persist only when the user has explicitly opted in; null removes saved credentials. */
export function saveTenantLogin(storage: LoginCredentialStorage, credentials: TenantLoginCredentials | null): void {
  if (!credentials) {
    storage.removeItem(SAVED_TENANT_LOGIN_KEY);
    return;
  }
  // 只写这两个字段：即便调用方多传了 password 之类的属性，也不会被序列化进 localStorage。
  storage.setItem(SAVED_TENANT_LOGIN_KEY, JSON.stringify({ account: credentials.account, username: credentials.username }));
}
