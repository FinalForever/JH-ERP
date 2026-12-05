/**
 * v2.1.21：状态栏文字颜色。
 * App 所有页面顶栏都是浅色（白色 / 浅蓝渐变），而 2.1.20 及以前 capacitor.config.json 的 StatusBar.style 为 "DARK"
 * ——Capacitor 的 Style.Dark 表示「深色背景用的浅色文字」，iPhone 上时间 / 电量变成白字，压在白色顶栏上完全看不见
 * （紧凑开单页顶栏纯白最明显）。配置已改为 "LIGHT"（浅色背景用的深色文字），这里启动和回到前台时再显式设置一次，
 * 防止旧配置 / 原生默认值残留。
 */
type StatusBarPlugin = { setStyle?: (options: { style: 'LIGHT' | 'DARK' | 'DEFAULT' }) => Promise<void> };

export const APP_STATUS_BAR_STYLE = 'LIGHT' as const;

function statusBarPlugin(): StatusBarPlugin | null {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return (cap.Plugins?.StatusBar as StatusBarPlugin | undefined) ?? null;
}

export function applyStatusBarStyle(): void {
  const plugin = statusBarPlugin();
  if (!plugin?.setStyle) return;
  plugin.setStyle({ style: APP_STATUS_BAR_STYLE }).catch(() => { /* 插件不可用时保持原生配置 */ });
}

export function installStatusBarStyle(): void {
  applyStatusBarStyle();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') applyStatusBarStyle(); });
}
