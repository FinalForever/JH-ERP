export const SAVED_TENANT_LOGIN_KEY = 'jh_erp_saved_tenant_login';

export interface TenantLoginCredentials {
  account: string;
  username: string;
  password: string;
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
    const saved = value as Partial<TenantLoginCredentials>;
    if (
      typeof saved.account !== 'string' || !saved.account ||
      typeof saved.username !== 'string' || !saved.username ||
      typeof saved.password !== 'string' || !saved.password
    ) {
      return null;
    }
    return { account: saved.account, username: saved.username, password: saved.password };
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
  storage.setItem(SAVED_TENANT_LOGIN_KEY, JSON.stringify(credentials));
}
