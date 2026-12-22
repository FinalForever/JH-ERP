import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('v2.2.65 #1: desktop completeIdleUnlock resets activity timestamp, notifies renderer, restores window, and unlock-hello writes once', () => {
  const src = read('desktop/main.js');
  const fnStart = src.indexOf('function completeIdleUnlock(');
  assert.ok(fnStart >= 0, 'completeIdleUnlock should exist');
  const fnEnd = src.indexOf('function currentHelloChallenge(', fnStart);
  const fnBody = src.slice(fnStart, fnEnd);
  assert.match(fnBody, /lastIdleActivityAt\s*=\s*Date\.now\(\)/, 'completeIdleUnlock must reset lastIdleActivityAt');
  assert.match(fnBody, /webContents\.send\('desktop-idle-lock-state',\s*\{\s*locked:\s*false\s*\}\)/, 'completeIdleUnlock must emit unlock state to renderer');
  assert.match(fnBody, /mainWindow\.show\(\)/, 'completeIdleUnlock must show mainWindow');
  assert.match(fnBody, /mainWindow\.focus\(\)/, 'completeIdleUnlock must focus mainWindow');
  assert.equal((fnBody.match(/persistIdleLockConfig\(/g) || []).length, 1, 'completeIdleUnlock should persist config exactly once');

  const helloStart = src.indexOf("ipcMain.handle('desktop-idle-lock-unlock-hello'");
  assert.ok(helloStart >= 0, 'unlock-hello handler should exist');
  const helloEnd = src.indexOf("ipcMain.handle('quit-app'", helloStart);
  const helloBody = src.slice(helloStart, helloEnd);
  assert.doesNotMatch(helloBody, /persistIdleLockConfig\(/, 'unlock-hello should delegate persistence to completeIdleUnlock');
  assert.match(helloBody, /completeIdleUnlock\(\{\s*helloCredential:\s*credential\s*\}\)/, 'unlock-hello should pass helloCredential into completeIdleUnlock');
});

test('v2.2.65 #2: Web and mobile AuditLogs UI display truncation warning banner from API response', () => {
  const webSrc = read('src/components/modules/AuditLogsView.tsx');
  assert.match(webSrc, /setTruncated\(Boolean\(d\.truncated\)\)/);
  assert.match(webSrc, /setScanLimit\(d\.scanLimit\)/);
  assert.match(webSrc, /关键词检索仅扫描最近/);

  const mobileSrc = read('mobile/app/src/pages/AuditLogs.tsx');
  assert.match(mobileSrc, /setTruncated\(Boolean\(data\.truncated\)\)/);
  assert.match(mobileSrc, /setScanLimit\(data\.scanLimit\)/);
  assert.match(mobileSrc, /关键词检索仅扫描最近/);
});

test('v2.2.65 #3: products lowStockOnly intersects in SQL when cachedIds exist and excel export chunks sequentially', () => {
  const prodSrc = read('src/app/api/products/route.ts');
  assert.match(prodSrc, /AND id = ANY\(\$\{finalIdFilter\}::text\[\]\)/);
  assert.match(prodSrc, /ORDER BY updated_at DESC, id ASC[\s\S]*?LIMIT 30000/);

  const excelSrc = read('src/app/api/export/excel/route.ts');
  const chunkStart = excelSrc.indexOf('if (targetExportIds && targetExportIds.length > 5000)');
  assert.ok(chunkStart >= 0);
  const chunkSlice = excelSrc.slice(chunkStart, chunkStart + 700);
  assert.doesNotMatch(chunkSlice, /Promise\.all\(/, 'excel product chunking should run sequentially instead of Promise.all');
  assert.match(chunkSlice, /for\s*\(let i = 0; i < targetExportIds\.length; i \+= 5000\)/);
});

test('v2.2.65 #4: mobile imageBlobCache refreshes LRU order on hit and guards revokeObjectURL against active DOM img', () => {
  const bridgeSrc = read('mobile/www/erp-mobile-bridge.js');
  assert.match(bridgeSrc, /function isBlobUrlReferencedInDom\(url\)/);
  assert.match(bridgeSrc, /if \(blobPromise\)[\s\S]{0,160}imageBlobCache\.delete\(key\);[\s\S]{0,80}imageBlobCache\.set\(key, blobPromise\);/);
  assert.match(bridgeSrc, /if \(!isBlobUrlReferencedInDom\(oldUrl\)\)/);
});

test('v2.2.65 #5: async import endpoints check concurrency limit before reading multipart body', () => {
  for (const rel of [
    'src/app/api/sales/import/route.ts',
    'src/app/api/customers/import/route.ts',
    'src/app/api/products/import/route.ts',
  ]) {
    const src = read(rel);
    const earlyCheckIdx = src.indexOf('checkImportJobConcurrency(auth.user.tenantSchema)');
    const readFormIdx = src.indexOf('readFormDataWithLimit(req, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES)');
    assert.ok(earlyCheckIdx > 0, `${rel} should call checkImportJobConcurrency`);
    assert.ok(readFormIdx > 0, `${rel} should call readFormDataWithLimit`);
    assert.ok(earlyCheckIdx < readFormIdx, `${rel} must check async concurrency before readFormDataWithLimit`);
    assert.match(src.slice(earlyCheckIdx, readFormIdx), /if\s*\(!busy\.allowed\)\s*return NextResponse\.json\(\{\s*error:\s*busy\.error\s*\},\s*\{\s*status:\s*429\s*\}\)/, `${rel} must check !busy.allowed and return busy.error`);
  }
});
