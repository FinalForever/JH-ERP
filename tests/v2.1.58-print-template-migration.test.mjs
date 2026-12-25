// v2.1.58：旧格式打印模板一次性迁移 + 无效模板不再让列表 500。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { currentPrintTemplateLayoutError, migrateStoredPrintTemplate } from '../src/lib/print-template-layout.mjs';
import { migrateAllPrintTemplates, migrateSchemaPrintTemplates } from '../scripts/migrate-print-templates.mjs';

const text = (id) => ({ id, type: 'text', x: 1, y: 1, w: 10, h: 5, content: 'x' });
const legacyTable = (extra = {}) => ({ id: 't1', type: 'table', x: 5, y: 30, w: 230, h: 60, rowHeightMm: 6.5, fixedRowsEnabled: true, fixedRows: 8, ...extra });
const currentTable = (extra = {}) => ({ ...legacyTable(), fixedRowHeight: true, headerRowHeightMm: 6.5, subtotalRowHeightMm: 6.5, totalRowHeightMm: 6.5, ...extra });

test('v2.1.58 当前格式模板：不改写', () => {
  const layout = { elements: [text('a'), currentTable()] };
  const r = migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'HALF', heightMm: 139.7 });
  assert.equal(r.status, 'current');
  assert.equal(r.heightMm, null);
  assert.equal(currentPrintTemplateLayoutError(layout), null);
});

test('v2.1.58 v2.1.15 前旧表格：补齐 fixedRowHeight 与表头/小计/合计行高（min(明细, 8)）', () => {
  const layout = { elements: [text('a'), legacyTable({ rowHeightMm: 20 })] };
  assert.match(currentPrintTemplateLayoutError(layout), /headerRowHeightMm/);
  const r = migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'CUSTOM', heightMm: 140 });
  assert.equal(r.status, 'migrated');
  const t = r.layoutJson.elements[1];
  assert.equal(t.fixedRowHeight, true, 'fixedRowHeight 取旧合并选项 fixedRowsEnabled');
  assert.equal(t.rowHeightMm, 20);
  assert.equal(t.headerRowHeightMm, 8);
  assert.equal(t.subtotalRowHeightMm, 8);
  assert.equal(t.totalRowHeightMm, 8);
  assert.equal(currentPrintTemplateLayoutError(r.layoutJson), null);
  assert.equal(layout.elements[1].headerRowHeightMm, undefined, '不修改输入对象');
});

test('v2.1.58 缺明细行高时默认 6.5mm；fixedRowsEnabled 为假时 fixedRowHeight=false', () => {
  const t = { id: 't', type: 'table', x: 0, y: 0, w: 100, h: 50 };
  const r = migrateStoredPrintTemplate({ layoutJson: { elements: [t] }, paperType: 'A4', heightMm: 297 });
  assert.equal(r.status, 'migrated');
  assert.deepEqual(
    [r.layoutJson.elements[0].fixedRowHeight, r.layoutJson.elements[0].rowHeightMm, r.layoutJson.elements[0].headerRowHeightMm],
    [false, 6.5, 6.5]
  );
});

test('v2.1.58 只缺 fixedRowHeight 的模板也迁移（否则固定行高语义会从 fixedRowsEnabled 变成 false）', () => {
  const t = currentTable();
  delete t.fixedRowHeight;
  const r = migrateStoredPrintTemplate({ layoutJson: { elements: [t] }, paperType: 'HALF', heightMm: 139.7 });
  assert.equal(r.status, 'migrated');
  assert.equal(r.layoutJson.elements[0].fixedRowHeight, true);
});

test('v2.1.58 针式纸近似页高校正为精确值，自定义纸不改', () => {
  const layout = { elements: [currentTable()] };
  assert.equal(migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'HALF', heightMm: 140 }).heightMm, 139.7);
  assert.equal(migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'THIRD', heightMm: 93 }).heightMm, 93.1);
  assert.equal(migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'FULL', heightMm: 280 }).heightMm, 279.4);
  assert.equal(migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'CUSTOM', heightMm: 140 }).status, 'current');
  assert.equal(migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'HALF', heightMm: 150 }).heightMm, null, '差距大于 1mm 视为用户有意设置');
});

test('v2.1.58 无法转换的模板返回 invalid，保留原数据', () => {
  for (const layout of [null, 'not json', { elements: 'x' }, { elements: [{ id: '', type: 'text', x: 0, y: 0, w: 1, h: 1 }] }, { elements: [legacyTable({ rowHeightMm: 'abc', headerRowHeightMm: -1 })] }, { elements: [currentTable({ columns: [{ key: 'a' }] })] }]) {
    const r = migrateStoredPrintTemplate({ layoutJson: layout, paperType: 'HALF', heightMm: 139.7 });
    assert.equal(r.status, 'invalid', JSON.stringify(layout));
    assert.equal(r.layoutJson, layout);
    assert.ok(r.error);
  }
});

function fakeClient(schemas) {
  const updates = [];
  const statements = [];
  return {
    updates,
    statements,
    async query(sql, params = []) {
      statements.push(sql.trim().split(/\s+/)[0]);
      if (sql.includes("to_regclass('public.tenants')")) return { rows: [{ ok: true }] };
      if (sql.includes('to_regclass($1)')) {
        const schema = params[0].split('.')[0].replace(/"/g, '');
        return { rows: [{ ok: Boolean(schemas[schema]) }] };
      }
      if (sql.includes('FROM public.tenants')) return { rows: Object.keys(schemas).filter((s) => s !== 'public').map((schema_name) => ({ schema_name })) };
      if (sql.startsWith('SELECT id, paper_type')) {
        const schema = sql.match(/FROM "([^"]+)"\.print_templates/)[1];
        if (schemas[schema] === 'boom') throw new Error('permission denied');
        return { rows: schemas[schema] };
      }
      if (sql.startsWith('UPDATE')) {
        const schema = sql.match(/UPDATE "([^"]+)"/)[1];
        updates.push({ schema, id: params[0], layout: JSON.parse(params[1]), height: params[2] });
      }
      return { rows: [] };
    },
  };
}

test('v2.1.58 迁移脚本：覆盖 public 与全部登记账套，转换旧模板、跳过无效模板、单个账套出错不影响其他账套', async () => {
  const logs = { warn: [], error: [] };
  const log = { warn: (m) => logs.warn.push(m), error: (m) => logs.error.push(m) };
  const client = fakeClient({
    public: [{ id: 'p1', paper_type: 'HALF', height_mm: 140, layout_json: { elements: [legacyTable()] } }],
    jh_t_alpha: [
      { id: 'a1', paper_type: 'A4', height_mm: 297, layout_json: { elements: [currentTable()] } },
      { id: 'a2', paper_type: 'A4', height_mm: 297, layout_json: { elements: [{ broken: true }] } },
    ],
    jh_t_beta: 'boom',
  });
  const results = await migrateAllPrintTemplates(client, log);
  assert.deepEqual(results.map((r) => r.schemaName), ['public', 'jh_t_alpha', 'jh_t_beta']);
  assert.deepEqual(client.updates.map((u) => [u.schema, u.id, u.height]), [['public', 'p1', 139.7]]);
  assert.equal(client.updates[0].layout.elements[0].headerRowHeightMm, 6.5);
  assert.equal(results[1].invalid, 1);
  assert.ok(logs.warn.some((m) => m.includes('a2')));
  assert.ok(logs.error.some((m) => m.includes('jh_t_beta')));
  assert.ok(client.statements.includes('ROLLBACK'));
});

test('v2.1.58 迁移脚本拒绝非法账套名，不拼接进 SQL', async () => {
  const logs = [];
  const client = fakeClient({ public: [] });
  client.query = ((orig) => async (sql, params) => (sql.includes('FROM public.tenants') ? { rows: [{ schema_name: 'x"; DROP TABLE y; --' }] } : orig(sql, params)))(client.query.bind(client));
  const results = await migrateAllPrintTemplates(client, { warn: (m) => logs.push(m), error: (m) => logs.push(m) });
  assert.deepEqual(results.map((r) => r.schemaName), ['public']);
  assert.ok(logs.some((m) => m.includes('不受支持')));
  assert.equal(typeof migrateSchemaPrintTemplates, 'function');
});

test('v2.1.58 打印模板接口：布局无效不再返回 500；列表跳过无效项，单条读取 422', () => {
  const list = readFileSync('src/app/api/print-templates/route.ts', 'utf8');
  const one = readFileSync('src/app/api/print-templates/[id]/route.ts', 'utf8');
  assert.doesNotMatch(list, /布局数据无效[^\n]*status: 500/);
  assert.match(list, /validItems = items\.filter/);
  assert.match(list, /invalidCount/);
  assert.match(one, /PRINT_TEMPLATE_INVALID[\s\S]{0,40}status: 422/);
  assert.doesNotMatch(one, /layoutError \}, \{ status: 500 \}/);
  const entry = readFileSync('docker-entrypoint.sh', 'utf8');
  const prov = entry.slice(entry.indexOf('if [ "$SERVICE_MODE" = "provisioner" ]; then\n  log_ts'));
  assert.ok(prov.indexOf('sync-tenant-columns.mjs') < prov.indexOf('migrate-print-templates.mjs'));
  assert.ok(prov.indexOf('migrate-print-templates.mjs') < prov.indexOf('schema-provisioner.mjs'));
});
