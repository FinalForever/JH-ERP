import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const read = (relativePath: string) => readFileSync(join(process.cwd(), relativePath), 'utf8');
const layout = read('src/app/layout.tsx');
const globalCss = read('src/app/globals.css');
const workspace = read('src/components/ErpWorkspace.tsx');
const salesEditor = read('src/components/modules/SalesOrderEditor.tsx');
const pagination = read('src/components/PaginationBar.tsx');
const superAdmin = read('src/components/SuperAdminWorkspace.tsx');

test('移动端 viewport 保留缩放能力并启用全面屏安全区', () => {
  assert.match(layout, /width: 'device-width'/);
  assert.match(layout, /initialScale: 1/);
  assert.match(layout, /viewportFit: 'cover'/);
  assert.doesNotMatch(layout, /maximumScale|userScalable/);
  assert.match(globalCss, /padding-top: max\(12px, env\(safe-area-inset-top\)\)/);
  assert.match(globalCss, /padding-bottom: max\(12px, env\(safe-area-inset-bottom\)\)/);
});

test('全局手机样式限制页面横向溢出并保留可触摸输入尺寸', () => {
  assert.match(globalCss, /@media screen and \(max-width: 767px\)/);
  assert.match(globalCss, /overflow-x: clip/);
  assert.match(globalCss, /min-height: 44px/);
  assert.match(globalCss, /font-size: 16px/);
});

test('宽表格在自身滚动容器内保持可读，不挤压整页', () => {
  assert.match(globalCss, /div:has\(> table\)/);
  assert.match(globalCss, /overscroll-behavior-x: contain/);
  assert.match(globalCss, /-webkit-overflow-scrolling: touch/);
  assert.match(globalCss, /table:has\(> thead > tr > th:nth-child\(5\)\)/);
});

test('业务工作台为手机保留全功能抽屉与安全区底部快捷导航', () => {
  assert.match(workspace, /aria-label="全部功能模块"/);
  assert.match(workspace, /pt-\[max\(0\.75rem,env\(safe-area-inset-top\)\)\]/);
  assert.match(workspace, /pb-\[max\(0\.75rem,env\(safe-area-inset-bottom\)\)\]/);
  assert.match(workspace, /md:hidden h-\[calc\(3\.5rem\+env\(safe-area-inset-bottom\)\)\]/);
});

test('销售开单在手机显示独立商品卡片并放大商品、数量及删除触控目标', () => {
  assert.match(salesEditor, /className="hidden md:block border border-slate-200 rounded-sm overflow-x-auto"/);
  assert.match(salesEditor, /className="md:hidden space-y-2\.5"/);
  assert.match(salesEditor, /className="flex-1 min-w-0 h-11 text-xs focus:outline-hidden"/);
  // v2.1.17：明细卡字段统一 h-11 触控高度（规格 / 单位 / 数量 / 单价 / 金额）
  assert.match(salesEditor, /const fieldCls = 'w-full min-w-0 h-11 px-2 border border-slate-300 rounded-sm bg-white text-sm'/);
  assert.match(salesEditor, /className=\{`\$\{fieldCls\} font-mono text-right`\}/);
  assert.match(salesEditor, /aria-label=\{`删除第 \$\{idx \+ 1\} 行商品`\}/);
  assert.match(salesEditor, /safe-area-inset-bottom/);
});

test('手机分页保留上一页、当前页、下一页和每页条数的大触控目标', () => {
  assert.match(pagination, /aria-label="上一页"/);
  assert.match(pagination, /aria-current=\{p === page \? 'page' : undefined\}/);
  assert.match(pagination, /aria-label="下一页"/);
  assert.match(pagination, /h-11 w-11/);
  assert.match(pagination, /h-11 w-24/);
});

test('超管页面继续使用可横向滚动的窄屏导航和表格容器', () => {
  assert.match(superAdmin, /overflow-x-auto/);
  assert.match(superAdmin, /overflow-x-auto md:overflow-hidden flex md:flex-col/);
});

test('v2.1.16 手机网页：工作区整体滚动、设置标签条横向滑动、开单单行吸底、详情标题不重叠、客户工具栏横排', () => {
  const panes = read('src/components/PersistentTabPanes.tsx');
  const settings = read('src/components/modules/SettingsView.tsx');
  const detail = read('src/components/modules/SalesOrderDetailView.tsx');
  const customers = read('src/components/modules/CustomersView.tsx');
  assert.match(panes, /erp-tab-panes/);
  assert.match(panes, /erp-tab-pane w-full h-full/);
  assert.match(globalCss, /\.erp-tab-panes \{\n\s+overflow-x: hidden !important;\n\s+overflow-y: auto !important;/);
  assert.match(globalCss, /\[data-mobile-tabs\] > \* \{/);
  assert.match(globalCss, /\.erp-mobile-actionbar \{\n\s+position: sticky;/);
  assert.match(settings, /data-mobile-tabs/);
  assert.match(salesEditor, /data-mobile-actionbar/);
  assert.match(salesEditor, /flex-row flex-nowrap/);
  assert.match(detail, /md:absolute md:right-0/);
  assert.doesNotMatch(detail, /"absolute right-0 top-1/);
  assert.match(customers, /data-mobile-toolbar/);
});
