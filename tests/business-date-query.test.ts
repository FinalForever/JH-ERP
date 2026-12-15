import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { firstInvalidBusinessDateQueryParam } from '../src/lib/input-bounds';

const read = (path: string) => readFileSync(path, 'utf8');

test('业务日期查询校验接受空值与规范有效日期，拒绝格式、日历日期和超前日期错误', () => {
  const keys = ['startDate', 'endDate'] as const;
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams(), keys), null);
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams('startDate=%202024-02-29%20'), keys), null);
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams('startDate=2024-02-29'), keys), null);
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams('startDate=2024-02-30'), keys), 'startDate');
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams('endDate=2024-13-01'), keys), 'endDate');
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams('startDate=20240229'), keys), 'startDate');
  const beyondLimit = `${new Date().getFullYear() + 6}-01-01`;
  assert.equal(firstInvalidBusinessDateQueryParam(new URLSearchParams(`endDate=${beyondLimit}`), keys), 'endDate');
});

test('日期过滤列表与导出路由使用统一查询校验并在非法输入时返回 400', () => {
  const routes = [
    'src/app/api/purchases/route.ts',
    'src/app/api/sales/route.ts',
    'src/app/api/audit-logs/route.ts',
    'src/app/api/export/excel/route.ts',
    'src/app/api/finance/unpaid-orders/route.ts',
    'src/app/api/finance/orders/route.ts',
    'src/app/api/finance/orders/export/route.ts',
    'src/app/api/customers/[id]/statement/route.ts',
  ];
  for (const path of routes) {
    const source = read(path);
    assert.match(source, /firstInvalidBusinessDateQueryParam\(sp, \['(?:startDate|dateFrom)'/i, path);
    assert.match(source, /return (?:NextResponse\.json|noStoreJson)\(\{ error: '日期无效' \}, \{ status: 400 \}\)/, path);
  }
});
