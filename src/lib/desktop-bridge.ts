export interface DesktopIdleLockStatus {
  supported: boolean;
  platform: string;
  enabled: boolean;
  idleMinutes: number;
  hasPin: boolean;
  hasHello: boolean;
  helloSupported: boolean;
  locked: boolean;
  storageNeedsRepair: boolean;
}

export interface DesktopHelloOptions {
  challenge: string;
  origin: string;
  rpId: string;
  userId?: string;
  username?: string;
  credentialId?: string;
}

export interface DesktopActionResult {
  ok?: boolean;
  error?: string;
  status?: DesktopIdleLockStatus;
}

export interface DesktopBridge {
  isDesktop: true;
  hasCustomTitleBar?: boolean;
  openServerSetup?: () => Promise<boolean>;
  reloadWindow?: () => Promise<boolean>;
  adjustZoom?: (action: 'in' | 'out' | 'reset') => Promise<{ ok: boolean; zoomLevel?: number }>;
  getIdleLockStatus: () => Promise<DesktopIdleLockStatus>;
  onIdleLockState: (callback: (payload: { locked: boolean }) => void) => () => void;
  notifyIdleLockUiReady: () => void;
  updateIdleLockAuthContext: (context: { account: string; username: string }) => Promise<{ ok: boolean }>;
  saveIdleLockSettings: (settings: { enabled: boolean; idleMinutes: number }) => Promise<DesktopIdleLockStatus>;
  verifyIdleLockAccountPassword: (password: string) => Promise<DesktopActionResult>;
  setIdleLockPin: (input: { password: string; pin: string }) => Promise<DesktopActionResult>;
  clearWindowsHello: (password: string) => Promise<DesktopActionResult>;
  getWindowsHelloRegistrationOptions: () => Promise<DesktopHelloOptions>;
  registerWindowsHello: (input: { password: string; response: Record<string, string> }) => Promise<DesktopIdleLockStatus>;
  getWindowsHelloAssertionOptions: () => Promise<DesktopHelloOptions>;
  unlockWithPin: (pin: string) => Promise<DesktopActionResult>;
  unlockWithPassword: (password: string) => Promise<DesktopActionResult>;
  unlockWithWindowsHello: (response: Record<string, string>) => Promise<DesktopActionResult>;
}

declare global {
  interface Window {
    erpDesktop?: DesktopBridge;
  }
}
