/**
 * v2.1.21：状态栏文字颜色。
 * Capacitor 的 Style.Light 表示「浅色背景用的深色文字」，Style.Dark 表示「深色背景用的浅色文字」。
 * 浅色界面（白色 / 浅蓝渐变顶栏）用 LIGHT（深色文字），v2.2.62 深色模式界面用 DARK（浅色文字）。
 * 启动、主题切换和回到前台时都显式设置一次，防止旧配置 / 原生默认值残留。
 */
type StatusBarPlugin = { setStyle?: (options: { style: 'LIGHT' | 'DARK' | 'DEFAULT' }) => Promise<void> };

export type StatusBarStyle = 'LIGHT' | 'DARK';

/** 默认浅色界面状态栏样式（深色文字），保留旧导出名兼容既有引用。 */
export const APP_STATUS_BAR_STYLE = 'LIGHT' as const;

/** 生效主题 → 状态栏样式：浅色界面深色文字（Light），深色界面浅色文字（Dark）。 */
export function statusBarStyleForTheme(theme: 'light' | 'dark'): StatusBarStyle {
  return theme === 'dark' ? 'DARK' : 'LIGHT';
}

function statusBarPlugin(): StatusBarPlugin | null {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return (cap.Plugins?.StatusBar as StatusBarPlugin | undefined) ?? null;
}

/** 读取当前页面已生效的主题（由 lib/theme.ts 写入 documentElement.dataset.theme）。 */
export function currentStatusBarStyle(): StatusBarStyle {
  const theme = typeof document !== 'undefined' ? document.documentElement?.dataset?.theme : undefined;
  return statusBarStyleForTheme(theme === 'dark' ? 'dark' : 'light');
}

export function applyStatusBarStyle(style?: StatusBarStyle): void {
  const plugin = statusBarPlugin();
  if (!plugin?.setStyle) return;
  plugin.setStyle({ style: style || currentStatusBarStyle() }).catch(() => { /* 插件不可用时保持原生配置 */ });
}

export function installStatusBarStyle(): void {
  applyStatusBarStyle();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') applyStatusBarStyle(); });
}
