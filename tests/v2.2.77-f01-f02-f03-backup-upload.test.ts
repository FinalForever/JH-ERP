// v2.2.77 F-01 / F-02 / F-03 回归单测：账套备份附件一致性、恢复校验与上传批次回滚。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

const NAME_A = '11111111-1111-4111-8111-111111111111.pdf';
const NAME_B = '22222222-2222-4222-8222-222222222222.png';
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

async function makeDirs() {
  const base = await mkdtemp(path.join(tmpdir(), 'jh-erp-f01-'));
  const sourceDir = path.join(base, 'source');
  const uploadDir = path.join(base, 'upload');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });
  return { base, sourceDir, uploadDir };
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(full)));
    else out.push(full);
  }
  return out;
}

test('F-01 恢复暂存：目标同名文件哈希一致才复用，损坏的同名文件被暂存文件覆盖', async () => {
  const { prepareRestoreAttachments, switchRestoreAttachments, sha256FileHex } = await import('../src/lib/tenant-backup');
  const { base, sourceDir, uploadDir } = await makeDirs();
  try {
    const bytesA = Buffer.from('GOOD-PDF-CONTENT-A');
    const bytesB = Buffer.from('GOOD-PNG-CONTENT-B');
    await writeFile(path.join(sourceDir, NAME_A), bytesA);
    await writeFile(path.join(sourceDir, NAME_B), bytesB);
    // 目标目录：A 同名但内容已损坏；B 同名且内容一致
    await writeFile(path.join(uploadDir, NAME_A), Buffer.from('CORRUPTED'));
    await writeFile(path.join(uploadDir, NAME_B), bytesB);
    const hashes = { [NAME_A]: sha(bytesA), [NAME_B]: sha(bytesB) };
    assert.equal(await sha256FileHex(path.join(sourceDir, NAME_A)), hashes[NAME_A]);

    const plan = await prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A, NAME_B], attachmentHashes: hashes });
    assert.equal(plan.total, 2);
    assert.equal(plan.reused, 1, '内容一致的同名文件应复用');
    assert.deepEqual(plan.entries.map((e) => e.name), [NAME_A], '内容不一致的同名文件必须进入暂存覆盖清单');
    assert.equal(existsSync(plan.stagingDir), true, '准备阶段应建立暂存目录');
    assert.equal((await stat(path.join(plan.stagingDir, NAME_A))).size, bytesA.length);

    const switched = await switchRestoreAttachments(plan);
    assert.equal(switched.restored, 1);
    assert.equal(switched.failed.length, 0);
    assert.deepEqual(await readFile(path.join(uploadDir, NAME_A)), bytesA, '损坏的同名文件必须被覆盖为备份内容');
    assert.deepEqual(await readFile(path.join(uploadDir, NAME_B)), bytesB);
    assert.equal(existsSync(plan.stagingDir), false, '成功后暂存目录应清理');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('F-01 恢复前校验：缺失源附件、非法文件名、哈希不符都直接抛错且不留暂存目录/不改目标', async () => {
  const { prepareRestoreAttachments, sha256FileHex } = await import('../src/lib/tenant-backup');
  const { base, sourceDir, uploadDir } = await makeDirs();
  try {
    const bytesA = Buffer.from('VALID-A');
    await writeFile(path.join(sourceDir, NAME_A), bytesA);
    const hashA = await sha256FileHex(path.join(sourceDir, NAME_A));

    // A 存在、B 缺失：A 已复制到暂存后 B 失败 → 整个暂存目录清理、目标目录不留任何文件
    await assert.rejects(
      prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A, NAME_B], attachmentHashes: { [NAME_A]: hashA } }),
      /备份缺少附件/,
    );
    assert.deepEqual(await readdir(uploadDir), [], '失败后目标目录必须零改动，不留暂存目录或半成品');

    // 非法文件名不能静默跳过
    await assert.rejects(
      prepareRestoreAttachments({ sourceDir, uploadDir, names: ['../evil.pdf'] }),
      /非法文件名/,
    );
    await assert.rejects(
      prepareRestoreAttachments({ sourceDir, uploadDir, names: ['not-a-uuid.pdf'] }),
      /非法文件名/,
    );
    assert.deepEqual(await readdir(uploadDir), []);

    // 备份元数据哈希与源文件不一致 → 终止
    await assert.rejects(
      prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A], attachmentHashes: { [NAME_A]: '0'.repeat(64) } }),
      /校验失败/,
    );
    assert.deepEqual(await readdir(uploadDir), []);

    // 哈希格式非法 → 终止
    await assert.rejects(
      prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A], attachmentHashes: { [NAME_A]: 'zz' } }),
      /哈希格式非法/,
    );

    // 旧备份包没有 attachmentHashes：按源文件实际哈希校验暂存副本并正常完成
    const legacy = await prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A] });
    assert.equal(legacy.entries.length, 1);
    assert.equal(legacy.entries[0].sha256, hashA);
    const { switchRestoreAttachments } = await import('../src/lib/tenant-backup');
    const result = await switchRestoreAttachments(legacy);
    assert.equal(result.failed.length, 0);
    assert.equal(result.restored, 1);
    assert.deepEqual(await readFile(path.join(uploadDir, NAME_A)), bytesA);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('F-01 提交后切换失败必须如实报告，不静默成功且保留暂存目录', async () => {
  const { prepareRestoreAttachments, switchRestoreAttachments, RestoreAttachmentCommitError } = await import('../src/lib/tenant-backup');
  const { base, sourceDir, uploadDir } = await makeDirs();
  try {
    await writeFile(path.join(sourceDir, NAME_A), Buffer.from('A-CONTENT'));
    await writeFile(path.join(sourceDir, NAME_B), Buffer.from('B-CONTENT'));
    const plan = await prepareRestoreAttachments({ sourceDir, uploadDir, names: [NAME_A, NAME_B] });
    // 制造 B 目标路径无法被文件 rename 覆盖的情况（被同名目录占用）
    await mkdir(path.join(uploadDir, NAME_B));

    const switched = await switchRestoreAttachments(plan);
    assert.equal(switched.restored, 1);
    assert.equal(switched.failed.length, 1);
    assert.equal(switched.failed[0].name, NAME_B);
    assert.equal(existsSync(plan.stagingDir), true, '存在失败项时暂存目录应保留以便排查');
    assert.deepEqual(await readFile(path.join(uploadDir, NAME_A)), Buffer.from('A-CONTENT'));

    const err = new RestoreAttachmentCommitError({
      rowCount: 12,
      preRestoreBackupId: 'pre-1',
      attachmentsRestored: 1,
      attachmentsReused: 0,
      failedAttachments: switched.failed,
      stagingDir: plan.stagingDir,
    });
    assert.equal(err instanceof Error, true);
    assert.match(err.message, /数据库已恢复（写回 12 行）/);
    assert.match(err.message, new RegExp(NAME_B.replace(/\./g, '\\.')));
    assert.deepEqual(err.failedAttachments, [NAME_B]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('F-02 从备份数据行 JSON 提取 /api/uploads/ 引用（含变体参数，忽略非法名字）', async () => {
  const { extractUploadReferencesFromRowJson } = await import('../src/lib/tenant-backup');
  const rowJson = JSON.stringify({
    attachments: [`/api/uploads/${NAME_A}`, `/api/uploads/${NAME_B}?w=320`],
    html: '<img src="/api/uploads/not-a-uuid.png"><a href="https://example.test/api/uploads/x.pdf">x</a>',
  });
  const refs = extractUploadReferencesFromRowJson(rowJson);
  assert.deepEqual([...new Set(refs)].sort(), [NAME_A, NAME_B].sort());
});

test('F-02 备份守卫：同进程按账套计数，生效时孤儿清理与清理扫描直接跳过', async () => {
  const { beginUploadBackupGuard, isUploadBackupActive } = await import('../src/lib/upload');
  const { removeUploadIfUnreferenced } = await import('../src/lib/product-image-orphan-cleanup');
  const { sweepSchemaUploads } = await import('../src/lib/upload-orphan-sweeper');
  const schema = 'jh_t_guardtest_abcdef';
  assert.equal(isUploadBackupActive(schema), false);
  const release1 = beginUploadBackupGuard(schema);
  const release2 = beginUploadBackupGuard(schema);
  assert.equal(isUploadBackupActive(schema), true);
  assert.equal(await removeUploadIfUnreferenced(schema, NAME_A, 'delete'), 'skipped');
  const sweep = await sweepSchemaUploads(schema);
  assert.deepEqual(sweep, { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 });
  release1();
  assert.equal(isUploadBackupActive(schema), true, '嵌套守卫未全部释放前仍生效');
  release2();
  assert.equal(isUploadBackupActive(schema), false);
  release2();
});

test('F-02/F-01 源码顺序：事务快照后扫描、缺失引用中止备份、恢复先暂存后提交再切换', () => {
  const tenantBackup = read('src/lib/tenant-backup.ts');
  const backupFn = tenantBackup.slice(
    tenantBackup.indexOf('async function createTenantBackupUnlocked('),
    tenantBackup.indexOf('/** 业务侧危险操作前调用（已持锁版本）'),
  );
  assert.ok(backupFn.indexOf('await getPrismaForSchema(schema).$transaction(') < backupFn.indexOf('attachmentsMap = await listTenantAttachments(schema);'), '附件目录扫描必须在 RepeatableRead 事务开始之后');
  assert.ok(backupFn.indexOf('const tables = (await listTables(tx, schema))') < backupFn.indexOf('attachmentsMap = await listTenantAttachments(schema);'), '扫描必须在快照第一条查询取定之后');
  assert.match(backupFn, /attachments,\s*\n\s*attachmentHashes,/, 'meta 必须写入 attachmentHashes');
  assert.match(backupFn, /const missing = \[\.\.\.referencedUploads\]\.filter\(\(name\) => !attachmentsMap\.has\(name\)\)\.sort\(\);/);
  assert.match(backupFn, /throw new Error\(`备份失败：数据库快照引用了 \$\{missing\.length\} 个磁盘缺失的附件/);
  assert.match(backupFn, /beginUploadBackupGuard\(schema\)/);
  assert.match(backupFn, /finally \{\s*\n\s*releaseUploadGuard\(\);/, '守卫必须在 finally 释放');
  assert.match(backupFn, /storeBackupAttachment\(/, '共享附件库写入需先校验哈希');
  assert.match(backupFn, /sha256FileHex\(/);

  const restoreFn = tenantBackup.slice(
    tenantBackup.indexOf('export async function restoreTenantBackup('),
    tenantBackup.indexOf('// ---------- 定时任务 ----------'),
  );
  const prepareAt = restoreFn.indexOf('const attachmentPlan = await prepareRestoreAttachments({');
  const preAt = restoreFn.indexOf('const pre = await createTenantBackupUnlocked(');
  const txAt = restoreFn.indexOf('await getPrismaForSchema(targetSchema).$transaction(');
  const switchAt = restoreFn.indexOf('const switched = await switchRestoreAttachments(attachmentPlan);');
  assert.ok(prepareAt > 0 && prepareAt < preAt && prepareAt < txAt, '附件校验与暂存必须在恢复事务开始前');
  assert.ok(switchAt > txAt, '暂存附件切换必须在数据库事务提交后');
  assert.doesNotMatch(restoreFn, /fs\.access\(dst\)/, '不得仅凭文件存在就跳过恢复');
  assert.match(restoreFn, /if \(switched\.failed\.length > 0\) \{[\s\S]*?throw new RestoreAttachmentCommitError\(/, '切换失败不得静默成功');
  assert.match(restoreFn, /attachmentHashes: meta\.attachmentHashes/);
  assert.match(tenantBackup, /export async function prepareRestoreAttachments\(/);
  assert.match(tenantBackup, /export async function switchRestoreAttachments\(/);
  assert.match(tenantBackup, /export class RestoreAttachmentCommitError extends Error/);

  const cleanup = read('src/lib/product-image-orphan-cleanup.ts');
  assert.match(cleanup, /if \(isUploadBackupActive\(tenantSchema\)\) return 'skipped';/);
  assert.match(cleanup, /pg_try_advisory_xact_lock\(hashtext\(\$1\)\)/);
  assert.match(cleanup, /`jh-erp:tenant-backup:\$\{tenantSchema\}`/);
  const sweeper = read('src/lib/upload-orphan-sweeper.ts');
  assert.match(sweeper, /if \(isUploadBackupActive\(schema\)\) \{/);

  const route = read('src/app/api/superadmin/backups/route.ts');
  assert.match(route, /err instanceof RestoreAttachmentCommitError/);
  assert.match(route, /partial: true/);
});

test('F-03 多文件上传批次：后续文件校验失败时回滚前序文件及 .upload-auth 元数据', async () => {
  const uploadMod = await import('../src/lib/upload');
  const previousUploadDir = process.env.UPLOAD_DIR;
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'jh-erp-f03-'));
  process.env.UPLOAD_DIR = uploadDir;
  const schema = 'jh_t_uploadbatch_abc';
  const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  try {
    // 第 2 个文件魔数非法：第 1 个已落盘的文件 + 元数据都要被清理
    await assert.rejects(
      uploadMod.saveValidatedUploadBatch([jpegHeader, Buffer.from('this is not an image payload')], schema, 'uploader-1'),
      /不支持的文件格式/,
    );
    assert.deepEqual(await listFilesRecursive(path.join(uploadDir, schema)), [], '失败批次不得留下任何文件或元数据');

    // 第 3 个失败：前两个都清理
    await assert.rejects(
      uploadMod.saveValidatedUploadBatch([jpegHeader, jpegHeader, Buffer.alloc(0)], schema, 'uploader-1'),
      /上传文件不能为空/,
    );
    assert.deepEqual(await listFilesRecursive(path.join(uploadDir, schema)), []);

    // 全部成功：文件与元数据都落盘
    const saved = await uploadMod.saveValidatedUploadBatch([jpegHeader, jpegHeader], schema, 'uploader-1');
    assert.equal(saved.length, 2);
    const files = await listFilesRecursive(path.join(uploadDir, schema));
    assert.equal(files.length, 4, '2 个附件 + 2 个 .upload-auth 元数据');
    assert.equal(files.filter((f) => f.includes(`${path.sep}.upload-auth${path.sep}`)).length, 2);
    for (const item of saved) {
      assert.equal(existsSync(path.join(uploadDir, schema, item.filename)), true);
      assert.equal(existsSync(path.join(uploadDir, schema, '.upload-auth', `${item.filename}.json`)), true);
      assert.equal(await uploadMod.isRecentUploadOwner(item.filename, schema, 'uploader-1'), true);
    }

    // 主动删除也同时清掉文件与元数据
    for (const item of saved) await uploadMod.removeSavedUpload(schema, item.filename);
    assert.deepEqual(await listFilesRecursive(path.join(uploadDir, schema)), []);

    // 路由层走批次入口，不再逐个裸调 saveValidatedUpload
    const route = read('src/app/api/uploads/route.ts');
    assert.match(route, /saveValidatedUploadBatch\(buffers, auth\.user\.tenantSchema, auth\.user\.userId\)/);
    assert.doesNotMatch(route, /await saveValidatedUpload\(/);
  } finally {
    if (previousUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = previousUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
});
