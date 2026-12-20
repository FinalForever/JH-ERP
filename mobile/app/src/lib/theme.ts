/**
 * v2.2.62 外观主题（浅色 / 深色 / 跟随系统）：
 * 把 app-prefs 里的外观偏好解析成生效主题，写入 `<html data-theme="light|dark">` 与 color-scheme，
 * 同步状态栏样式与浏览器 theme-color，并监听系统深浅色变化（仅 mode=system 时跟随）。
 */
import { readThemeMode, subscribeThemeMode, resolveEffectiveTheme, type EffectiveTheme, type ThemeMode } from './app-prefs.ts';
import { applyStatusBarStyle, statusBarStyleForTheme } from './status-bar.ts';

const THEME_COLORS: Record<EffectiveTheme, string> = {
  light: '#d8ecff',
  dark: '#0f141c',
};

export function getSystemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  } catch {
    return false;
  }
}

/** 写入 DOM 与状态栏；不读写偏好。 */
export function applyEffectiveTheme(theme: EffectiveTheme): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    const meta = document.querySelector?.('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[theme]);
  }
  applyStatusBarStyle(statusBarStyleForTheme(theme));
}

/** 按当前偏好 + 系统深浅色同步一次生效主题。 */
export function syncTheme(mode: ThemeMode = readThemeMode(), systemPrefersDark: boolean = getSystemPrefersDark()): EffectiveTheme {
  const theme = resolveEffectiveTheme(mode, systemPrefersDark);
  applyEffectiveTheme(theme);
  return theme;
}

let installed = false;

/** App 启动时调用一次：立即应用主题，监听偏好变化与系统深浅色切换。 */
export function installTheme(): void {
  syncTheme();
  if (installed || typeof window === 'undefined') return;
  installed = true;
  subscribeThemeMode(() => { syncTheme(); });
  if (typeof window.matchMedia === 'function') {
    try {
      const query = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => { if (readThemeMode() === 'system') syncTheme(); };
      if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
      else if (typeof (query as unknown as { addListener?: (listener: () => void) => void }).addListener === 'function') {
        (query as unknown as { addListener: (listener: () => void) => void }).addListener(onChange);
      }
    } catch { /* 旧 WebView 不支持 matchMedia 时仅使用当前偏好 */ }
  }
}
