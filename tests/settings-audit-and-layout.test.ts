import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  formatAuditLogSummary,
  formatSystemSettingAuditSummary,
  formatSystemSettingLabels,
  SYSTEM_SETTING_LABELS,
} from '../src/lib/system-setting-audit';

const settingsRoute = readFileSync('src/app/api/settings/route.ts', 'utf8');
const settingsView = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
const auditView = readFileSync('src/components/modules/AuditLogsView.tsx', 'utf8');
const summaryPrefix = '管理员更新了系统配置项：';

test('every allowed system-setting API field has a unique Chinese audit label', () => {
  const allowedFields = settingsRoute.match(/const ALLOWED_FIELDS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(allowedFields, 'settings API allowlist must be found');
  const apiKeys = Array.from(allowedFields[1].matchAll(/'([A-Za-z][A-Za-z0-9]*)'/g), (match) => match[1]).sort();
  const mappedKeys = Object.keys(SYSTEM_SETTING_LABELS).sort();
  const labels = Object.values(SYSTEM_SETTING_LABELS);

  assert.equal(mappedKeys.length, 33);
  assert.deepEqual(mappedKeys, apiKeys);
  assert.equal(new Set(labels).size, labels.length);
  assert.ok(labels.every((label) => /[\u4e00-\u9fff]/.test(label)));
});

test('new configuration audit and notification summaries use Chinese labels only', () => {
  assert.equal(
    formatSystemSettingAuditSummary(['orgAccount', 'shopName', 'priceDecimals']),
    `${summaryPrefix}主账号标识、店铺名称、价格小数位数`,
  );
  assert.equal(
    formatSystemSettingLabels(['defaultUnit', 'enableMultiUnit']),
    '默认主单位、启用多单位',
  );
  assert.match(settingsRoute, /formatSystemSettingAuditSummary\(Object\.keys\(data\)\)/);
  assert.match(settingsRoute, /detail: `更新配置项：\$\{formatSystemSettingLabels\(Object\.keys\(data\)\)\}`/);
  assert.doesNotMatch(settingsRoute, /Object\.keys\(data\)\.join\(', '\)/);
});

test('legacy English-key settings summaries are translated without changing unrelated audit summaries', () => {
  assert.equal(
    formatAuditLogSummary('SETTINGS_UPDATE', `${summaryPrefix}orgAccount, shopName, priceDecimals`),
    `${summaryPrefix}主账号标识、店铺名称、价格小数位数`,
  );
  assert.equal(
    formatAuditLogSummary('SETTINGS_UPDATE', `${summaryPrefix}主账号标识、店铺名称`),
    `${summaryPrefix}主账号标识、店铺名称`,
  );
  assert.equal(
    formatAuditLogSummary('SETTINGS_UPDATE', `${summaryPrefix}futureSetting`),
    `${summaryPrefix}未识别配置项`,
  );
  assert.equal(
    formatAuditLogSummary('SETTINGS_UPDATE', '管理员更新了平台设置：注册开关'),
    '管理员更新了平台设置：注册开关',
  );
  assert.equal(
    formatAuditLogSummary('LOGIN', `${summaryPrefix}orgAccount`),
    `${summaryPrefix}orgAccount`,
  );
  assert.match(auditView, /formatAuditLogSummary\(l\.action, l\.summary\)/);
});

test('settings scroll container fills the available workspace width and can shrink in the flex layout', () => {
  assert.match(
    settingsView,
    /className="flex-1 min-w-0 min-h-0 w-full overflow-auto p-3 sm:p-6 space-y-5 sm:space-y-6 text-xs"/,
  );
  assert.doesNotMatch(settingsView, /flex-1 overflow-auto p-6 space-y-6 max-w-5xl/);
});
