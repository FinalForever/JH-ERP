/**
 * v2.1.19 App 内置界面构建标识（由 mobile/app/vite.config.ts 在构建时注入，同时写入 www/erp/build-info.json）。
 * 设置 → 关于 显示，并与原生 App 版本比对：不一致说明 App 打包的是旧界面（本地构建前未执行
 * `npm run build:mobile-ui` + `npx cap sync`）。
 */
declare const __JH_UI_BUILD__: { version: string; commit: string; builtAt: string; builtAtMs?: number } | undefined;

export interface UiBuildInfo { version: string; commit: string; builtAt: string; builtAtMs?: number }

export const UI_BUILD: UiBuildInfo = typeof __JH_UI_BUILD__ !== 'undefined' && __JH_UI_BUILD__
  ? __JH_UI_BUILD__
  : { version: 'dev', commit: 'dev', builtAt: '' };

/** 原生 App 版本与内置界面版本是否一致（任一未知时视为一致，不误报） */
export function uiBuildMatchesApp(appVersion: string | null | undefined, ui: UiBuildInfo = UI_BUILD): boolean {
  if (!appVersion || !ui.version || ui.version === 'dev') return true;
  return appVersion.trim() === ui.version.trim();
}

export function describeUiBuild(ui: UiBuildInfo = UI_BUILD): string {
  let at = '';
  if (ui.builtAtMs || ui.builtAt) {
    const date = new Date(ui.builtAtMs || ui.builtAt);
    at = Number.isNaN(date.getTime()) ? ui.builtAt : date.toLocaleString('zh-CN', { hour12: false });
  }
  return [ui.version, ui.commit.slice(0, 7), at].filter(Boolean).join(' · ');
}
