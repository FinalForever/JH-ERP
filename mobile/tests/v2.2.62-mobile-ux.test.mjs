// v2.2.62 移动端体验（4 项）：左边缘右滑返回、销售统计跟随顶部日期、深色模式、销售单筛选条件补全
// 另含 iOS 16/17 兼容：App 目标弱链接 SwiftUICore，避免启动时因强链接 SwiftUICore.framework 闪退
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  SWIPE_BACK_EDGE_PX,
  SWIPE_BACK_TRIGGER_PX,
  decideEdgeSwipe,
  isEditableTarget,
  isHorizontalScrollableTarget,
  isOverlayTarget,
  isSwipeBackAllowedPath,
  swipeProgress,
} from '../app/src/lib/swipe-back.ts';
import {
  THEME_MODE_DEFAULT,
  THEME_MODE_KEY,
  THEME_MODE_OPTIONS,
  getThemeModePersistence,
  normalizeThemeMode,
  readThemeMode,
  resolveEffectiveTheme,
  writeThemeMode,
} from '../app/src/lib/app-prefs.ts';
import { statusBarStyleForTheme } from '../app/src/lib/status-bar.ts';
import {
  TREND_DAILY_MAX_DAYS,
  TREND_MAX_DAYS,
  buildSalesTrendPlan,
  clearSalesTrendCache,
  dateRangeDays,
  loadSalesTrendWith,
} from '../app/src/lib/sales-trend.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

// ================================================================ 1. 左边缘右滑返回

test('边缘右滑返回：仅左侧边缘起手 + 水平右滑足够距离才触发，纵向/反向/长按取消', () => {
  assert.equal(SWIPE_BACK_EDGE_PX, 28);
  assert.equal(decideEdgeSwipe({ clientX: 29, clientY: 300 }, { clientX: 200, clientY: 300 }), 'ignore', '非边缘起手忽略');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300 }, { clientX: 10 + SWIPE_BACK_TRIGGER_PX, clientY: 300 }), 'trigger');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300 }, { clientX: 10 + SWIPE_BACK_TRIGGER_PX - 1, clientY: 300 }), 'pending');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300 }, { clientX: 9, clientY: 300 }), 'cancel', '向左滑动取消');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300 }, { clientX: 90, clientY: 390 }), 'cancel', '纵向为主取消（避免与上下滚动冲突）');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300 }, { clientX: 90, clientY: 345 }), 'pending', '斜向且横向不占明显优势不触发');
  assert.equal(decideEdgeSwipe({ clientX: 10, clientY: 300, at: 0 }, { clientX: 110, clientY: 300, at: 2000 }), 'cancel', '长按后拖动不算返回');
  assert.equal(swipeProgress({ clientX: 0, clientY: 0 }, { clientX: SWIPE_BACK_TRIGGER_PX * 2, clientY: 0 }), 1);
  assert.equal(swipeProgress({ clientX: 0, clientY: 0 }, { clientX: 36, clientY: 0 }), 0.5);
});

test('边缘右滑返回：仅非一级 Tab / 非登录页生效；输入框、弹层、横向滚动容器内不误触', () => {
  for (const path of ['/', '/analytics', '/mine', '/login', '/analytics?x=1', '#/mine']) {
    assert.equal(isSwipeBackAllowedPath(path), false, `${path} 不启用`);
  }
  for (const path of ['/sales', '/sales/123', '/settings', '/products?mode=x']) {
    assert.equal(isSwipeBackAllowedPath(path), true, `${path} 启用`);
  }
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isOverlayTarget({ closest: (sel) => sel.includes('.sheet-mask') ? {} : null }), true);
  assert.equal(isOverlayTarget({ closest: () => null }), false);
  const scrollable = { scrollWidth: 600, clientWidth: 300, overflowX: 'auto', parentElement: null };
  const child = { scrollWidth: 100, clientWidth: 100, overflowX: 'visible', parentElement: scrollable };
  assert.equal(isHorizontalScrollableTarget(child), true, '祖先横向滚动容器内跳过');
  assert.equal(isHorizontalScrollableTarget({ scrollWidth: 100, clientWidth: 100, overflowX: 'visible', parentElement: null }), false);

  const app = codeOnly(read('../app/src/App.tsx'));
  assert.match(app, /useSwipeBack\(/);
  assert.match(app, /isSwipeBackAllowedPath\(route\.path\)/);
  assert.match(app, /swipe-back-indicator/);
  const swipe = read('../app/src/lib/swipe-back.ts');
  assert.match(swipe, /if \(isOverlayTarget\(target\) \|\| isEditableTarget\(target\) \|\| isHorizontalScrollableTarget\(target, 6, computedOverflowX\)\) return;/);
  assert.match(swipe, /if \(hasOpenOverlay\(\)\) \{\s*\n\s*closeTopOverlay\(\);\s*\n\s*return;\s*\n\s*\}/, '有弹层/页面 onBack 时优先走顶层关闭（未保存确认等保护），不直接跳路由');
  assert.match(swipe, /addEventListener\('touchmove', onTouchMove, \{ passive: false \}\)/);
});

// ================================================================ 2. 销售统计跟随顶部日期

test('销售趋势桶：1–90 天按日；>90 天按周；>365 天截到最近 365 天并按周', () => {
  assert.equal(TREND_DAILY_MAX_DAYS, 90);
  assert.equal(TREND_MAX_DAYS, 365);
  assert.equal(dateRangeDays('2026-11-01', '2026-11-30'), 30);
  assert.equal(dateRangeDays('2026-11-30', '2026-11-01'), 0);

  const today = buildSalesTrendPlan('2026-12-20', '2026-12-20');
  assert.equal(today.aggregate, 'day');
  assert.deepEqual(today.buckets, [{ label: '12/20', startDate: '2026-12-20', endDate: '2026-12-20' }]);

  const lastMonth = buildSalesTrendPlan('2026-11-01', '2026-11-30');
  assert.equal(lastMonth.aggregate, 'day');
  assert.equal(lastMonth.buckets.length, 30);
  assert.equal(lastMonth.buckets[0].startDate, '2026-11-01');
  assert.equal(lastMonth.buckets[29].endDate, '2026-11-30');

  const ninety = buildSalesTrendPlan('2026-01-01', '2026-03-31'); // 2026 非闰年：31+28+31=90
  assert.equal(ninety.totalDays, 90);
  assert.equal(ninety.aggregate, 'day');
  assert.equal(ninety.buckets.length, 90);

  const ninetyOne = buildSalesTrendPlan('2026-01-01', '2026-04-01');
  assert.equal(ninetyOne.totalDays, 91);
  assert.equal(ninetyOne.aggregate, 'week');
  assert.equal(ninetyOne.buckets.length, 13, '91 天 = 13 个自然周桶（最后 1 天）');
  assert.equal(ninetyOne.buckets[0].endDate, '2026-01-07');
  assert.equal(ninetyOne.buckets[12].startDate, '2026-03-26');
  assert.equal(ninetyOne.buckets[12].endDate, '2026-04-01');

  const huge = buildSalesTrendPlan('2024-01-01', '2026-12-20');
  assert.equal(huge.truncated, true);
  assert.equal(huge.aggregate, 'week');
  assert.equal(huge.totalDays, 365);
  assert.equal(huge.endDate, '2026-12-20');
  assert.equal(huge.buckets.length, 53, '365 天最多 53 个周桶');
  assert.ok(huge.buckets.every((b) => b.endDate >= b.startDate));

  const inverted = buildSalesTrendPlan('2026-12-20', '2026-12-01');
  assert.deepEqual(inverted.buckets, []);
});

test('loadSalesTrendWith：按顶部日期拉取；按周聚合时每桶只发 2 个请求，已结束区间命中缓存', async () => {
  clearSalesTrendCache();
  const dailyCalls = [];
  const dailyApi = { get: async () => { throw new Error('按日分支不应直接请求 api'); } };
  const daily = await loadSalesTrendWith(dailyApi, '2026-11-01', '2026-11-03', '2026-12-20', async (days) => {
    dailyCalls.push(days);
    return days.map((day) => ({ label: day.slice(5).replace('-', '/'), value: day === '2026-11-02' ? 900 : 500 }));
  });
  assert.equal(daily.aggregate, 'day');
  assert.deepEqual(dailyCalls, [['2026-11-01', '2026-11-02', '2026-11-03']], '按日直接把日期桶交给 loadDailySales 复用逐日缓存');
  assert.deepEqual(daily.points.map((p) => p.label), ['11/01', '11/02', '11/03']);
  assert.deepEqual(daily.points.map((p) => p.value), [500, 900, 500]);

  const calls = [];
  const api = {
    get: async (path, query) => {
      calls.push({ path, ...query });
      const start = query.startDate;
      if (query.orderType === 'RETURN') return { summary: { receivableAmount: start === '2026-01-01' ? 100 : 0 } };
      return { summary: { receivableAmount: start === '2026-01-01' ? 1000 : 500 } };
    },
  };
  // 按周聚合：91 天 → 13 桶 × 2 = 26 个请求，不再按天发 182 个请求
  const weekly = await loadSalesTrendWith(api, '2026-01-01', '2026-04-01', '2026-12-20');
  assert.equal(weekly.aggregate, 'week');
  assert.equal(weekly.points.length, 13);
  assert.equal(calls.length, 26);
  assert.ok(calls.every((c) => c.path === '/api/sales' && c.status === 'COMPLETED'));
  assert.equal(calls[0].startDate, '2026-01-01');
  assert.equal(calls[0].endDate, '2026-01-07');
  assert.equal(calls[calls.length - 1].endDate, '2026-04-01');
  assert.equal(weekly.points[0].value, 900, '首周 = SALE 1000 − RETURN 100');
  assert.equal(weekly.points[1].value, 500);

  // 已结束的周区间命中缓存（不重复发请求）
  calls.length = 0;
  await loadSalesTrendWith(api, '2026-01-01', '2026-04-01', '2026-12-20');
  assert.equal(calls.length, 0);
  clearSalesTrendCache();
});

test('经营分析页：销售统计跟随顶部 dates（移除近7天/近30天），并有竞态序号保护', () => {
  const page = codeOnly(read('../app/src/pages/Analytics.tsx'));
  assert.doesNotMatch(page, /trendDays/, '移除独立 trendDays 状态');
  assert.doesNotMatch(page, /近7天|近30天/, '移除近7天/近30天切换');
  assert.match(page, /loadSalesTrend\(api, dates\.startDate, dates\.endDate\)/);
  assert.match(page, /const trendSeq = useRef\(0\);/);
  assert.match(page, /const id = \+\+trendSeq\.current;/);
  assert.match(page, /if \(alive && id === trendSeq\.current\) setTrend\(result\.points\)/);
  assert.match(page, /buildSalesTrendPlan\(dates\.startDate, dates\.endDate\)/);
  assert.match(page, /export \{ clearAnalyticsDailyCache, loadDailySales \} from '\.\.\/lib\/daily-sales\.ts';/);
  assert.doesNotMatch(page, /background: '#f1f4f8'/);
});

// ================================================================ 3. 深色模式

test('外观偏好：system / light / dark，默认跟随系统，支持本机持久化与内存兜底', () => {
  assert.equal(THEME_MODE_DEFAULT, 'system');
  assert.equal(THEME_MODE_KEY, 'jh.mobile.pref.themeMode');
  assert.deepEqual(THEME_MODE_OPTIONS.map((o) => o.value), ['system', 'light', 'dark']);
  assert.deepEqual(THEME_MODE_OPTIONS.map((o) => o.label), ['跟随系统', '浅色', '深色']);
  assert.equal(normalizeThemeMode('dark'), 'dark');
  assert.equal(normalizeThemeMode('weird'), 'system');
  assert.equal(normalizeThemeMode(undefined), 'system');

  assert.equal(resolveEffectiveTheme('system', true), 'dark');
  assert.equal(resolveEffectiveTheme('system', false), 'light');
  assert.equal(resolveEffectiveTheme('dark', false), 'dark');
  assert.equal(resolveEffectiveTheme('light', true), 'light');

  const store = memStore();
  writeThemeMode('dark', store);
  assert.equal(store.m.get(THEME_MODE_KEY), 'dark');
  assert.equal(readThemeMode(store), 'dark');
  assert.equal(getThemeModePersistence(store), 'local');
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(writeThemeMode('light', throwing), false);
  assert.equal(readThemeMode(throwing), 'light', '存储不可用时本次运行仍生效');
  writeThemeMode('system', store);
  assert.equal(readThemeMode(store), 'system');
});

test('深色模式：状态栏样式随主题切换，DOM 写入 data-theme 并监听系统深浅色变化', () => {
  // Capacitor：Style.Light = 深色文字（浅色背景用）；Style.Dark = 浅色文字（深色背景用）
  assert.equal(statusBarStyleForTheme('light'), 'LIGHT');
  assert.equal(statusBarStyleForTheme('dark'), 'DARK');
  const theme = codeOnly(read('../app/src/lib/theme.ts'));
  assert.match(theme, /root\.dataset\.theme = theme/);
  assert.match(theme, /applyStatusBarStyle\(statusBarStyleForTheme\(theme\)\)/);
  assert.match(theme, /matchMedia\('\(prefers-color-scheme: dark\)'\)/);
  assert.match(theme, /if \(readThemeMode\(\) === 'system'\) syncTheme\(\)/);
  const main = codeOnly(read('../app/src/main.tsx'));
  assert.match(main, /installTheme\(\)/);
  assert.match(main, /hydrateThemeModeFromNative\(\)/);
});

test('深色模式：设置页有外观模式三项；样式表定义完整深色变量并覆盖硬编码浅色', () => {
  const mine = codeOnly(read('../app/src/pages/Mine.tsx'));
  assert.match(mine, /外观模式/);
  assert.match(mine, /THEME_MODE_OPTIONS\.map/);
  assert.match(mine, /writeThemeMode\(value\)/);
  assert.match(mine, /role="radiogroup" aria-label="外观模式"/);
  assert.match(mine, /data-theme-mode-effective=\{themeMode\}/);

  const css = read('../app/src/styles.css');
  assert.match(css, /:root\[data-theme="dark"\]\s*\{/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*?color-scheme: dark;/);
  assert.match(css, /\.page-header\s*\{[^}]*linear-gradient\(180deg, var\(--header-1\) 0%, var\(--header-2\) 70%, var\(--header-3\) 100%\)/);
  assert.match(css, /\.we-card \{[^}]*background: var\(--surface-2\)/);
  const darkBlock = css.slice(css.indexOf(':root[data-theme="dark"]'), css.indexOf('@media (prefers-color-scheme: dark)'));
  for (const key of ['--bg', '--card', '--surface', '--text', '--text-2', '--line', '--accent', '--header-1', '--tabbar-bg']) {
    assert.ok(darkBlock.includes(`${key}:`), `深色变量 ${key}`);
  }

  const chart = codeOnly(read('../app/src/components/LineChart.tsx'));
  assert.doesNotMatch(chart, /#edf0f4|#98a2b3|#00b4c8/, '折线图颜色走主题变量');
  assert.match(chart, /var\(--line\)/);
  assert.match(chart, /var\(--text-3\)/);
});

// ================================================================ 4. 销售单筛选条件补全

test('销售单筛选：补全单据状态/商品名称/条形码/规格/货号/备注/快递单号，备注按权限门控', () => {
  const src = codeOnly(read('../app/src/pages/SalesList.tsx'));
  for (const field of ['status', 'productName', 'barcode', 'spec', 'skuCode', 'remark', 'itemRemark', 'trackingNo']) {
    assert.match(src, new RegExp(`${field}:`), `SalesFilters 字段 ${field}`);
  }
  // 查询参数透传与服务端 GET /api/sales 参数名一致
  assert.match(src, /status: filters\.status \|\| undefined/);
  assert.match(src, /productName: filters\.productName\.trim\(\)/);
  assert.match(src, /barcode: filters\.barcode\.trim\(\)/);
  assert.match(src, /spec: filters\.spec\.trim\(\)/);
  assert.match(src, /skuCode: filters\.skuCode\.trim\(\)/);
  assert.match(src, /trackingNo: filters\.trackingNo\.trim\(\)/);
  // 单据备注 / 明细备注：服务端按 sensitive.customerAddress 丢弃，前端无权限不下发
  assert.match(src, /export function salesQuery\(tab: OrderType, q: string, filters: SalesFilters, page: number, canViewRemark = false\)/);
  assert.match(src, /remark: canViewRemark \? filters\.remark\.trim\(\) : undefined/);
  assert.match(src, /itemRemark: canViewRemark \? filters\.itemRemark\.trim\(\) : undefined/);
  assert.match(src, /const canViewRemark = can\('sensitive\.customerAddress'\);/);
  assert.match(src, /sanitizeSalesFilters\(draft, \{ canViewCustomers, canViewRemark \}\)/);

  // 弹窗 UI：单据状态 chips、商品名称、条形码 + 扫码按钮、规格/货号并排、备注、快递单号
  assert.match(src, /\['', '全部'\], \['DRAFT', '草稿'\], \['COMPLETED', '已确认'\]/);
  assert.match(src, /商品名称/);
  assert.match(src, /条形码/);
  assert.match(src, /<ScanButton onScan=\{\(code\) => set\(\{ barcode: code \}\)\}/);
  assert.match(src, /filter-grid/);
  assert.match(src, /规格/);
  assert.match(src, /货号/);
  assert.match(src, /单据备注/);
  assert.match(src, /明细备注/);
  assert.match(src, /快递单号/);
  assert.match(src, /\{canViewRemark \? \(\s*\n\s*<div className="filter-grid">/, '无权限不渲染备注输入框');
  assert.match(src, /filters\.productName\.trim\(\), filters\.barcode\.trim\(\), filters\.spec\.trim\(\), filters\.skuCode\.trim\(\), filters\.trackingNo\.trim\(\)/);
  assert.match(src, /canViewRemark && filters\.remark\.trim\(\), canViewRemark && filters\.itemRemark\.trim\(\)/);

  // 不破坏既有源码断言：开单按钮权限、会话重置
  assert.match(src, /\{can\('sales\.create'\) && can\(tab === 'RETURN' \? 'sales\.return\.create' : tab === 'QUOTE' \? 'sales\.quote\.create' : 'sales\.create'\) && <Fab label="开单"/);
  assert.match(src, /memory\.tab = 'SALE';\s*memory\.q = '';\s*memory\.filters = EMPTY_SALES_FILTERS;/);
});

// ================================================================ 5. iOS 16/17 SwiftUICore 弱链接

test('iOS 构建配置：App 目标 Debug/Release 均以 -weak_framework 弱链接 SwiftUICore，避免 iOS 16/17 启动闪退', () => {
  const pbx = read('../ios/App/App.xcodeproj/project.pbxproj');
  for (const [id, name] of [['504EC3171FED79650016851F', 'Debug'], ['504EC3181FED79650016851F', 'Release']]) {
    const block = pbx.match(new RegExp(`\\t\\t${id} /\\* ${name} \\*/ = \\{[\\s\\S]*?\\n\\t\\t\\t\\};`));
    assert.ok(block, `找到 App 目标 ${name} 构建配置`);
    const ldflags = block[0].match(/OTHER_LDFLAGS = \(([\s\S]*?)\);/);
    assert.ok(ldflags, `${name} 配置存在 OTHER_LDFLAGS`);
    const tokens = [...ldflags[1].matchAll(/"([^"]+)"|([A-Za-z0-9_.\-]+)/g)].map((m) => m[1] ?? m[2]);
    assert.deepEqual(tokens, ['$(inherited)', '-weak_framework', 'SwiftUICore'], `${name} 仅弱链接 SwiftUICore 且保留继承参数`);
  }
  // 只改 App 目标的两段配置，不外溢到工程级或 Swift Package 依赖目标
  assert.equal((pbx.match(/OTHER_LDFLAGS = /g) || []).length, 2);
});
