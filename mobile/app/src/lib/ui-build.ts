/**
 * v2.1.19 App 内置界面构建标识（由 mobile/app/vite.config.ts 在构建时注入，同时写入 www/erp/build-info.json）。
 * 设置 → 关于 显示。`version` 是内嵌 UI/服务器代码版本，`appVersion` 是构建时匹配的原生 App 版本；
 * 原生版本应比对 appVersion，不能因为服务端 UI 单独更新就误报 App 打包了旧界面。
 */
declare const __JH_UI_BUILD__: { version: string; appVersion?: string; commit: string; builtAt: string; builtAtMs?: number } | undefined;

export interface UiBuildInfo { version: string; appVersion?: string; commit: string; builtAt: string; builtAtMs?: number }

export const UI_BUILD: UiBuildInfo = typeof __JH_UI_BUILD__ !== 'undefined' && __JH_UI_BUILD__
  ? __JH_UI_BUILD__
  : { version: 'dev', commit: 'dev', builtAt: '' };

/** 原生 App 版本与构建目标 App 版本是否一致（任一未知时视为一致，不误报）；兼容旧 build-info。 */
export function uiBuildMatchesApp(appVersion: string | null | undefined, ui: UiBuildInfo = UI_BUILD): boolean {
  if (!appVersion || !ui.version || ui.version === 'dev') return true;
  const expectedAppVersion = ui.appVersion || ui.version;
  return appVersion.trim() === expectedAppVersion.trim();
}

export function describeUiBuild(ui: UiBuildInfo = UI_BUILD): string {
  let at = '';
  if (ui.builtAtMs || ui.builtAt) {
    const date = new Date(ui.builtAtMs || ui.builtAt);
    at = Number.isNaN(date.getTime()) ? ui.builtAt : date.toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  }
  return [ui.commit.slice(0, 7), at].filter(Boolean).join(' · ');
}
