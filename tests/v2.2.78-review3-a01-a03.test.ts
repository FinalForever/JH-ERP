// v2.2.78 第三轮全面审查 A-01 / A-02 / A-03 回归单测（版本号仍 2.2.78）
// A-01 同步/异步导入统一并发槽位；A-02 合并单元格累计面积预算；A-03 上传配额原子预占 + fail-closed
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { strToU8, zipSync } from 'fflate';
import {
  IMPORT_JOB_MAX_CONCURRENT_GLOBAL,
  IMPORT_JOB_MAX_CONCURRENT_PER_TENANT,
  acquireImportReservation,
  checkImportJobConcurrency,
  resetImportJobsForTests,
} from '../src/lib/import-jobs';
import {
  XLSX_MAX_MERGE_CELLS,
  XLSX_MAX_MERGE_COUNT,
  XLSX_MAX_TOTAL_MERGE_CELLS,
  XlsxLimitError,
  assertSafeXlsxArchive,
  loadGuardedXlsxWorkbook,
  parseCellRange,
} from '../src/lib/xlsx-guard';
import fsp from 'fs/promises';
import {
  UploadQuotaExceededError,
  UploadStorageReadError,
  acquireTenantUploadQuotaLease,
  assertTenantUploadQuota,
  getTenantUploadQuotaBytes,
  getTenantUploadUsageBytes,
  saveValidatedUploadBatch,
} from '../src/lib/upload';

const read = (p: string) => readFileSync(p, 'utf8');
const TEST_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c636001000000050001' +
  '0d0a2db40000000049454e44ae426082',
  'hex',
);

// ------------------------------------------------------------------ A-01

function budgetError(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as { allowed?: boolean; error?: string };
  return r.allowed === false ? String(r.error || '') : null;
}

test('A-01 导入并发槽位：单租户 2 / 全局 6，超限拒绝，release 幂等并归还槽位', () => {
  resetImportJobsForTests();
  assert.equal(IMPORT_JOB_MAX_CONCURRENT_PER_TENANT, 2);
  assert.equal(IMPORT_JOB_MAX_CONCURRENT_GLOBAL, 6);

  const a1 = acquireImportReservation('jh_t_a01a');
  const a2 = acquireImportReservation('jh_t_a01a');
  assert.equal(a1.allowed, true);
  assert.equal(a2.allowed, true);
  const a3 = acquireImportReservation('jh_t_a01a');
  assert.equal(a3.allowed, false);
  assert.equal((a3 as { scope: string }).scope, 'tenant');
  assert.match(budgetError(a3) || '', /已有 2 个导入任务/);

  // 其他租户不受影响；全局填满 6 后第 7 个被全局上限拒绝
  const others = ['jh_t_a01b', 'jh_t_a01c', 'jh_t_a01d', 'jh_t_a01e'].map((schema) => acquireImportReservation(schema));
  assert.ok(others.every((r) => r.allowed), '其余租户应可各自占 1 个槽位直到全局上限 6');
  const overGlobal = acquireImportReservation('jh_t_a01f');
  assert.equal(overGlobal.allowed, false);
  assert.equal((overGlobal as { scope: string }).scope, 'global');

  // release 幂等：重复调用只归还一次
  a1.release();
  a1.release();
  const a4 = acquireImportReservation('jh_t_a01a');
  assert.equal(a4.allowed, true, 'release 后应归还 1 个租户槽位');
  const a5 = acquireImportReservation('jh_t_a01a');
  assert.equal(a5.allowed, false, '重复 release 不得多归还槽位');

  // 全部释放后可以重新占满
  a2.release();
  a4.release();
  for (const r of others) if (r.allowed) r.release();
  assert.equal(checkImportJobConcurrency('jh_t_a01a').allowed, true);
  const again = acquireImportReservation('jh_t_a01a');
  assert.equal(again.allowed, true);
  if (again.allowed) again.release();
  resetImportJobsForTests();
});

test('A-01 pin() 取消读体 5 分钟占位超时：长同步导入期间槽位不被回收，未 pin 的占位仍会超时', () => {
  resetImportJobsForTests();
  const base = 1_800_000_000_000;
  const pinned1 = acquireImportReservation('jh_t_pin1', base);
  const pinned2 = acquireImportReservation('jh_t_pin1', base);
  assert.equal(pinned1.allowed, true);
  assert.equal(pinned2.allowed, true);
  if (pinned1.allowed) pinned1.pin();
  if (pinned2.allowed) pinned2.pin();
  // 2 小时后仍占着槽位（同步长导入不应中途丢槽）
  assert.equal(acquireImportReservation('jh_t_pin1', base + 2 * 60 * 60 * 1000).allowed, false);
  if (pinned1.allowed) pinned1.release();
  const next = acquireImportReservation('jh_t_pin1', base + 2 * 60 * 60 * 1000);
  assert.equal(next.allowed, true, 'release 后立即恢复');
  if (next.allowed) next.release();
  if (pinned2.allowed) pinned2.release();

  // 未 pin 的读体占位 5 分钟后自动过期（慢速上传不会永久占槽）
  const slow = acquireImportReservation('jh_t_pin2', base);
  assert.equal(slow.allowed, true);
  assert.equal(acquireImportReservation('jh_t_pin2', base + 5 * 60 * 1000).allowed, true, '未 pin 的占位 5 分钟后应可回收');
  resetImportJobsForTests();
});

test('A-01 同步模式超并发返回 429，正常完成/报错均释放槽位（按路由生命周期模拟）', async () => {
  resetImportJobsForTests();
  const schema = 'jh_t_a01flow';
  const events: string[] = [];
  const syncImport = async (label: string, options: { fail?: boolean; holdMs: number }) => {
    const busy = acquireImportReservation(schema);
    if (!busy.allowed) {
      events.push(`${label}:429`);
      return 429;
    }
    try {
      busy.pin();
      await new Promise((resolve) => setTimeout(resolve, options.holdMs));
      if (options.fail) throw new Error('boom');
      events.push(`${label}:200`);
      return 200;
    } catch {
      events.push(`${label}:400`);
      return 400;
    } finally {
      busy.release();
    }
  };

  // 两个同步导入占满单租户上限，第三个立刻 429
  const first = syncImport('sync1', { holdMs: 60 });
  const second = syncImport('sync2', { fail: true, holdMs: 60 });
  const third = syncImport('sync3', { holdMs: 0 });
  assert.equal(await third, 429, '同步模式第 3 个并发导入必须被 429 拒绝');
  assert.deepEqual(await Promise.all([first, second]), [200, 400]);
  // 正常完成与报错两条路径都已释放槽位，后续导入可继续
  assert.equal(checkImportJobConcurrency(schema).allowed, true);
  assert.equal(await syncImport('sync4', { holdMs: 0 }), 200);
  assert.equal(await syncImport('sync5', { holdMs: 0 }), 200);
  assert.deepEqual(events, ['sync3:429', 'sync1:200', 'sync2:400', 'sync4:200', 'sync5:200']);
  resetImportJobsForTests();
});

test('A-01 三条导入路由：同步/异步统一在 readFormDataWithLimit 之前占槽，读体后 pin，finally 释放', () => {
  for (const rel of [
    'src/app/api/products/import/route.ts',
    'src/app/api/customers/import/route.ts',
    'src/app/api/sales/import/route.ts',
  ]) {
    const src = read(rel);
    assert.doesNotMatch(src, /releaseAsyncSlot/, `${rel} 不应再保留仅异步占槽的旧变量`);
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const acquireIdx = code.indexOf('const busy = acquireImportReservation(auth.user.tenantSchema);');
    const readBodyIdx = code.indexOf('readFormDataWithLimit(req, XLSX_IMPORT_ROUTE_MAX_BODY_BYTES)');
    const pinIdx = code.indexOf('importSlot.pin();');
    const loadIdx = code.indexOf('await loadGuardedXlsxWorkbook(wb, buffer);');
    assert.ok(acquireIdx > 0 && readBodyIdx > 0 && pinIdx > 0, `${rel} 缺少占槽/读体/pin 调用`);
    assert.ok(acquireIdx < readBodyIdx, `${rel} 必须在读取上传体之前占槽`);
    // 占槽不再被 async=1 条件包住（同步模式同样受限流）
    const beforeReadBody = code.slice(Math.max(0, acquireIdx - 400), acquireIdx);
    assert.doesNotMatch(beforeReadBody, /if\s*\(req\.nextUrl\.searchParams\.get\('async'\)\s*===\s*'1'\)\s*\{/, `${rel} 占槽不应只在 async 分支执行`);
    assert.ok(readBodyIdx < pinIdx && pinIdx < loadIdx, `${rel} 应在读体完成后、ExcelJS 解析前 pin 槽位`);
    assert.match(code, /if\s*\(!busy\.allowed\)\s*return NextResponse\.json\(\{\s*error:\s*busy\.error\s*\},\s*\{\s*status:\s*429\s*\}\)/, `${rel} 超限必须返回 429`);
    // 异步模式：原子交接（先同步 release 占位，再无 await 间隙地复核并发并建任务）
    const handoffStart = code.indexOf("if (req.nextUrl.searchParams.get('async') === '1')");
    assert.ok(handoffStart > readBodyIdx, `${rel} 缺少异步交接分支`);
    const handoff = code.slice(handoffStart);
    assert.match(handoff, /importSlot\.release\(\);\s*\n\s*importSlot = null;\s*\n\s*const concurrency = checkImportJobConcurrency\(auth\.user\.tenantSchema\);/, `${rel} 异步交接不得引入 await 竞态`);
    assert.ok(handoff.indexOf('checkImportJobConcurrency') < handoff.indexOf('createImportJob'), `${rel} 异步交接必须先复核并发再建任务`);
    // 同步正常返回、400/409/413 提前返回与异常分支统一由 finally 释放
    assert.match(code, /finally\s*\{\s*\n\s*importSlot\?\.release\(\);\s*\n\s*\}/, `${rel} 必须在 finally 释放槽位`);
    // 关键：同步执行体必须在 try 内 await；直接 `return runXImport(...)` 会让 finally 在导入开始前就释放槽位（finally 不等未 await 的 Promise）
    assert.match(code, /return await run(?:Products|Customers|Sales)Import\(\(\) => \{\}\);/, `${rel} 同步导入必须 await 后再返回，否则 finally 提前释放槽位`);
    assert.doesNotMatch(code, /return run(?:Products|Customers|Sales)Import\(\(\) => \{\}\);/, `${rel} 不得直接 return 未 await 的同步执行体`);
    assert.doesNotMatch(code, /setImmediate\([\s\S]{0,200}importSlot/, `${rel} 后台任务不得继续持有请求槽位`);
  }
});

// ------------------------------------------------------------------ A-02

function columnLetters(index: number): string {
  let n = index;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sheetXml(merges: string[]): string {
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    : '';
  return '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c></row></sheetData>' +
    mergeXml + '</worksheet>';
}

function buildMergeXlsx(sheets: string[][]): Buffer {
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets>' +
        sheets.map((_, i) => `<sheet name="Sheet${i + 1}" sheetId="${i + 1}"/>`).join('') +
        '</sheets></workbook>',
    ),
  };
  sheets.forEach((merges, i) => {
    entries[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(merges));
  });
  return Buffer.from(zipSync(entries));
}

const asLimitError = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof XlsxLimitError, `应抛 XlsxLimitError，实际：${String(error)}`);
  assert.match((error as Error).message, pattern);
  return true;
};

test('A-02 256 个互不重叠的 A1:A100000…IV1:IV100000 合法单区域合并，在 ExcelJS load 之前被累计面积预算拒绝', async () => {
  assert.equal(XLSX_MAX_TOTAL_MERGE_CELLS, 200_000);
  assert.ok(XLSX_MAX_TOTAL_MERGE_CELLS > 10_000 && XLSX_MAX_TOTAL_MERGE_CELLS < 25_600_000);
  const merges = Array.from({ length: 256 }, (_, i) => `${columnLetters(i + 1)}1:${columnLetters(i + 1)}100000`);
  assert.equal(merges[0], 'A1:A100000');
  assert.equal(merges[255], 'IV1:IV100000');
  // 证明每个单区域都恰好合法（正好等于单区域上限，数量 256 也远低于区域数量上限）
  for (const ref of [merges[0], merges[255]]) {
    const range = parseCellRange(ref);
    assert.ok(range);
    assert.equal((range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1), XLSX_MAX_MERGE_CELLS);
  }
  assert.ok(merges.length <= XLSX_MAX_MERGE_COUNT);
  const buf = buildMergeXlsx([merges]);

  let loadCalled = false;
  const fakeWorkbook = {
    xlsx: {
      load: async () => {
        loadCalled = true;
      },
    },
  } as unknown as ExcelJS.Workbook;
  await assert.rejects(
    loadGuardedXlsxWorkbook(fakeWorkbook, buf),
    asLimitError(/合并单元格累计面积超过 200000 格/),
  );
  assert.equal(loadCalled, false, '必须在交给 ExcelJS load 之前就拒绝');

  // 直接走压缩包预检同样拒绝
  await assert.rejects(assertSafeXlsxArchive(buf), asLimitError(/合并单元格累计面积/));
});

test('A-02 三限同时生效：单区域面积 / 区域数量 / 累计面积；合法小合并与正常业务模板通过', async () => {
  // 1) 单区域面积上限（26 × 10,000 = 260,000 > 100,000）
  await assert.rejects(
    assertSafeXlsxArchive(buildMergeXlsx([['A1:Z10000']])),
    asLimitError(/过大的合并单元格区域/),
  );

  // 2) 区域数量上限（10,001 个单格合并，累计仅 10,001 格）
  const tooMany = Array.from({ length: XLSX_MAX_MERGE_COUNT + 1 }, () => 'A1');
  await assert.rejects(
    assertSafeXlsxArchive(buildMergeXlsx([tooMany])),
    asLimitError(/合并单元格区域过多/),
  );

  // 3) 累计面积预算：每区域 256 × 390 = 99,840 格（单区域合法）
  //    2 个 = 199,680 ≤ 200,000 通过；3 个 = 299,520 > 200,000 拒绝
  const okTwo = buildMergeXlsx([['A1:IV390', 'A391:IV780']]);
  await assertSafeXlsxArchive(okTwo);
  const overCumulative = buildMergeXlsx([['A1:IV390', 'A391:IV780', 'A781:IV1170']]);
  await assert.rejects(assertSafeXlsxArchive(overCumulative), asLimitError(/合并单元格累计面积/));

  // 4) 跨工作表累计：两张表各自 99,840 格合计超限同样拒绝（预算按工作簿累计）
  const crossSheet = buildMergeXlsx([['A1:IV390'], ['A1:IV390', 'A391:IV780']]);
  await assert.rejects(assertSafeXlsxArchive(crossSheet), asLimitError(/合并单元格累计面积/));

  // 5) 正常业务模板（表头几处合并）经真实 ExcelJS 写出→受保护加载仍可用，合并单元格从属格仍读到主格值
  const real = new ExcelJS.Workbook();
  const ws = real.addWorksheet('商品导入模板');
  ws.getCell('A1').value = '嘉恒进销存商品导入';
  ws.mergeCells('A1:E1');
  ws.getCell('A2').value = '商品名称';
  ws.getCell('B2').value = '规格';
  ws.mergeCells('C2:E2');
  ws.getCell('C2').value = '价格';
  ws.getRow(3).values = ['测试商品', '30CM', 10, 12, 15];
  const realBuf = Buffer.from(await real.xlsx.writeBuffer());
  const guarded = new ExcelJS.Workbook();
  await loadGuardedXlsxWorkbook(guarded, realBuf);
  const loaded = guarded.getWorksheet('商品导入模板');
  assert.ok(loaded);
  assert.equal(loaded.getCell('E1').value, '嘉恒进销存商品导入');
  assert.equal(loaded.getCell('E2').value, '价格');
});

// ------------------------------------------------------------------ A-03

const A03_SCHEMA_PREFIX = 'jh_t_a03';

function makeUploadEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'jh-upload-a03-'));
  return { dir };
}

test('A-03 fail-closed：附件目录不可读（非 ENOENT）必须拒传抛 UploadStorageReadError，只有目录不存在才按 0 计', async () => {
  const prevUpload = process.env.UPLOAD_DIR;
  const { dir } = makeUploadEnv();
  try {
    process.env.UPLOAD_DIR = dir;
    // 目录不存在（ENOENT）→ 0
    assert.equal(await getTenantUploadUsageBytes(`${A03_SCHEMA_PREFIX}missing`), 0);

    // 真文件系统错误：同名路径是普通文件而非目录 → readdir 抛 ENOTDIR（非 ENOENT），不得返回 0
    const notDirSchema = `${A03_SCHEMA_PREFIX}notdir`;
    writeFileSync(join(dir, notDirSchema), 'not a directory');
    await assert.rejects(getTenantUploadUsageBytes(notDirSchema), (error: unknown) => {
      assert.ok(error instanceof UploadStorageReadError, `应抛 UploadStorageReadError，实际：${String(error)}`);
      assert.match((error as Error).message, /无法读取/);
      return true;
    });

    // 子目录不可读：递归扫描中的非 ENOENT 异常同样 fail-closed
    const subSchema = `${A03_SCHEMA_PREFIX}sub`;
    mkdirSync(join(dir, subSchema, 'locked'), { recursive: true });
    writeFileSync(join(dir, subSchema, 'ok.png'), TEST_PNG);
    const originalReaddir = fsp.readdir;
    let injected = false;
    const patchedReaddir = (async (target: Parameters<typeof fsp.readdir>[0], options?: Parameters<typeof fsp.readdir>[1]) => {
      if (!injected && String(target).endsWith('locked')) {
        injected = true;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalReaddir(target, options as never);
    }) as typeof fsp.readdir;
    (fsp as { readdir: typeof fsp.readdir }).readdir = patchedReaddir;
    try {
      await assert.rejects(getTenantUploadUsageBytes(subSchema), (error: unknown) => {
        assert.ok(error instanceof UploadStorageReadError, `子目录 EACCES 应抛 UploadStorageReadError，实际：${String(error)}`);
        assert.match((error as Error).message, /EACCES/);
        return true;
      });
      assert.equal(injected, true, '应实际触发注入的 EACCES');
      // 目录结构（含不可读子目录）下：有效文件仍应参与统计
      (fsp as { readdir: typeof fsp.readdir }).readdir = originalReaddir;
      assert.equal(await getTenantUploadUsageBytes(subSchema), TEST_PNG.length);
    } finally {
      (fsp as { readdir: typeof fsp.readdir }).readdir = originalReaddir;
    }

    // stat 异常仅 ENOENT（并发删除）忽略，其余 fail-closed
    const statSchema = `${A03_SCHEMA_PREFIX}stat`;
    mkdirSync(join(dir, statSchema), { recursive: true });
    writeFileSync(join(dir, statSchema, 'vanished.png'), TEST_PNG);
    const originalStat = fsp.stat;
    let statMode: 'eio' | 'enoent' = 'eio';
    (fsp as { stat: typeof fsp.stat }).stat = (async (target: Parameters<typeof fsp.stat>[0]) => {
      if (String(target).endsWith('vanished.png')) {
        throw Object.assign(new Error(statMode === 'eio' ? 'i/o error' : 'gone'), { code: statMode === 'eio' ? 'EIO' : 'ENOENT' });
      }
      return originalStat(target);
    }) as typeof fsp.stat;
    try {
      await assert.rejects(getTenantUploadUsageBytes(statSchema), (error: unknown) => {
        assert.ok(error instanceof UploadStorageReadError);
        assert.match((error as Error).message, /EIO/);
        return true;
      });
      statMode = 'enoent';
      assert.equal(await getTenantUploadUsageBytes(statSchema), 0, '并发删除的 ENOENT 应忽略');
    } finally {
      (fsp as { stat: typeof fsp.stat }).stat = originalStat;
    }

    // 真实权限位（非 root 运行时）：chmod 000 目录触发 EACCES
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noPermSchema = `${A03_SCHEMA_PREFIX}chmod`;
      const lockedDir = join(dir, noPermSchema);
      mkdirSync(lockedDir, { recursive: true });
      chmodSync(lockedDir, 0o000);
      try {
        await assert.rejects(getTenantUploadUsageBytes(noPermSchema), UploadStorageReadError);
      } finally {
        chmodSync(lockedDir, 0o755);
      }
    }

    const uploadSource = read('src/lib/upload.ts');
    assert.match(uploadSource, /if \(\(err as NodeJS\.ErrnoException\)\?\.code === 'ENOENT'\) return 0;/);
    assert.match(uploadSource, /throw storageReadError\(err, dir, '读取附件目录'\);/);
    assert.match(uploadSource, /if \(\(err as NodeJS\.ErrnoException\)\?\.code === 'ENOENT'\) continue;\s*\n\s*throw storageReadError\(err, full, '读取附件文件状态'\);/);
    const route = read('src/app/api/uploads/route.ts');
    assert.match(route, /if \(err instanceof UploadStorageReadError \|\| err instanceof UploadQuotaLockError\)/);
    assert.match(route, /status: 503/);
  } finally {
    if (prevUpload === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUpload;
    rmSync(dir, { recursive: true, force: true });
  }
});

function countBytesOnDisk(dir: string, schema: string): number {
  const walk = (target: string): number => {
    if (!existsSync(target)) return 0;
    let total = 0;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.name === '.upload-auth') continue;
      const full = join(target, entry.name);
      if (entry.isDirectory()) total += walk(full);
      else if (entry.isFile()) total += Buffer.byteLength(readFileSync(full));
    }
    return total;
  };
  return walk(join(dir, schema));
}

async function withUploadEnv<T>(quotaMb: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const prevQuota = process.env.TENANT_UPLOAD_QUOTA_MB;
  const prevUpload = process.env.UPLOAD_DIR;
  const { dir } = makeUploadEnv();
  process.env.TENANT_UPLOAD_QUOTA_MB = quotaMb;
  process.env.UPLOAD_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (prevQuota === undefined) delete process.env.TENANT_UPLOAD_QUOTA_MB;
    else process.env.TENANT_UPLOAD_QUOTA_MB = prevQuota;
    if (prevUpload === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUpload;
    rmSync(dir, { recursive: true, force: true });
  }
}

// 与 src/app/api/uploads/route.ts 的加锁顺序一致：租约内 扫用量 → 校验 → 写盘
async function simulatedUploadRoute(schema: string, files: Buffer[]) {
  const lease = await acquireTenantUploadQuotaLease(schema);
  try {
    const usedBytes = await getTenantUploadUsageBytes(schema);
    await assertTenantUploadQuota(schema, files.reduce((sum, f) => sum + f.length, 0), usedBytes);
    const buffers = files.map((f) => Buffer.from(f));
    return await saveValidatedUploadBatch(buffers, schema, 'u1', { precomputedUsageBytes: usedBytes });
  } finally {
    await lease.release();
  }
}

test('A-03 并发上传原子预占：小配额下 4 路并发只成功 1 批，总落盘字节 ≤ quota，失败方收到 UploadQuotaExceededError', async () => {
  const quotaBytes = Math.floor(TEST_PNG.length * 1.5); // 只够 1 张 PNG
  const quotaMb = String(quotaBytes / (1024 * 1024));
  await withUploadEnv(quotaMb, async (dir) => {
    assert.equal(getTenantUploadQuotaBytes(), quotaBytes);
    const schema = `${A03_SCHEMA_PREFIX}race1`;
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => simulatedUploadRoute(schema, [TEST_PNG])));
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, '最多只能有 1 批成功');
    assert.equal(rejected.length, 3);
    for (const failure of rejected) {
      assert.ok(failure.reason instanceof UploadQuotaExceededError, `失败应为配额超限，实际：${String(failure.reason)}`);
    }
    const diskBytes = countBytesOnDisk(dir, schema);
    assert.equal(diskBytes, TEST_PNG.length);
    assert.ok(diskBytes <= quotaBytes, `落盘 ${diskBytes} 不得超过配额 ${quotaBytes}`);

    // 连续多轮（每轮清空）都稳定：不会出现 2 批同时通过
    for (let round = 0; round < 5; round++) {
      const roundSchema = `${A03_SCHEMA_PREFIX}race1r${round}`;
      const roundResults = await Promise.allSettled(Array.from({ length: 4 }, () => simulatedUploadRoute(roundSchema, [TEST_PNG])));
      const okCount = roundResults.filter((r) => r.status === 'fulfilled').length;
      assert.equal(okCount, 1, `第 ${round + 1} 轮并发应只成功 1 批`);
      assert.ok(countBytesOnDisk(dir, roundSchema) <= quotaBytes);
    }
  });
});

test('A-03 默认入口 saveValidatedUploadBatch 自身也原子：不传 precomputedUsageBytes 时并发只放行总配额内的批次', async () => {
  const quotaBytes = Math.floor(TEST_PNG.length * 1.5);
  const quotaMb = String(quotaBytes / (1024 * 1024));
  await withUploadEnv(quotaMb, async (dir) => {
    const schema = `${A03_SCHEMA_PREFIX}race2`;
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => saveValidatedUploadBatch([TEST_PNG], schema, 'u1')));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of results) {
      if (r.status === 'rejected') assert.ok(r.reason instanceof UploadQuotaExceededError);
    }
    assert.ok(countBytesOnDisk(dir, schema) <= quotaBytes);
  });
});

test('A-03 租约串行且异常分支必释放：持锁期间后到者等待，超限/非法文件/写盘异常后仍可继续上传', async () => {
  const quotaBytes = Math.floor(TEST_PNG.length * 1.5);
  const quotaMb = String(quotaBytes / (1024 * 1024));
  await withUploadEnv(quotaMb, async () => {
    // 1) 进程内按租户串行：第二个租约必须等第一个释放
    const schema = `${A03_SCHEMA_PREFIX}lease`;
    const order: string[] = [];
    const first = await acquireTenantUploadQuotaLease(schema);
    order.push('lease1');
    let secondResolved = false;
    const secondPromise = acquireTenantUploadQuotaLease(schema).then((lease) => {
      secondResolved = true;
      order.push('lease2');
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(secondResolved, false, '同一账套第二个租约必须等待第一个释放');
    await first.release();
    const second = await secondPromise;
    assert.equal(secondResolved, true);
    // 幂等释放
    await first.release();
    await second.release();

    // 2) 超限抛错不占锁：先写 1 张占满配额 → 第 2 张 413 语义报错 → 删掉后恢复可传
    const quotaSchema = `${A03_SCHEMA_PREFIX}recover`;
    assert.equal((await simulatedUploadRoute(quotaSchema, [TEST_PNG])).length, 1);
    await assert.rejects(simulatedUploadRoute(quotaSchema, [TEST_PNG]), UploadQuotaExceededError);
    // 非法文件（魔数不合法）在写盘阶段抛错，锁同样释放
    const badFile = Buffer.from('this is not an image payload');
    await assert.rejects(simulatedUploadRoute(`${A03_SCHEMA_PREFIX}bad`, [badFile]), /不支持的文件格式/);
    assert.equal(await simulatedUploadRoute(`${A03_SCHEMA_PREFIX}bad`, [TEST_PNG]).then((r) => r.length), 1, '非法文件报错后租约必须已释放');

    // 3) 配额边界：恰好等于配额允许，超出 1 字节拒绝
    const exactSchema = `${A03_SCHEMA_PREFIX}exact`;
    await assertTenantUploadQuota(exactSchema, TEST_PNG.length, 0);
    await assert.rejects(assertTenantUploadQuota(exactSchema, quotaBytes + 1, 0), UploadQuotaExceededError);

    const uploadSource = read('src/lib/upload.ts');
    assert.match(uploadSource, /export async function acquireTenantUploadQuotaLease/);
    assert.match(uploadSource, /export async function withTenantUploadQuotaLease/);
    assert.match(uploadSource, /pg_advisory_lock\(hashtext\(\$1\)\)/);
    assert.match(uploadSource, /SELECT pg_advisory_unlock\(hashtext\(\$1\)\)/);
    assert.match(uploadSource, /__jhErpUploadQuotaQueue/);
    assert.match(uploadSource, /return withTenantUploadQuotaLease\(schema, async \(\) => \{/);
    const route = read('src/app/api/uploads/route.ts');
    assert.match(route, /const quotaLease = await acquireTenantUploadQuotaLease\(auth\.user\.tenantSchema\);/);
    assert.match(route, /await quotaLease\.release\(\);/);
    assert.match(route, /saveValidatedUploadBatch\(buffers, auth\.user\.tenantSchema, auth\.user\.userId, \{ precomputedUsageBytes: usedBytes \}\)/);
  });
});
