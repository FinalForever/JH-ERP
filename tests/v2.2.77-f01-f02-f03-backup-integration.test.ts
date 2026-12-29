/// v2.2.77 F-01 / F-02 真库集成：备份哈希、快照引用缺失中止、恢复附件暂存/覆盖/复用与清理协调。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const publicTarget = { id: null, schemaName: 'public', accountCode: 'public', shopName: 'v2277-itest' };

async function listDirNames(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

test('v2.2.77 F-01/F-02 真库集成：备份记录附件哈希、缺失引用中止、恢复校验/覆盖/复用、清理协调', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'jh-erp-v2277-upload-'));
  const backupDir = await mkdtemp(path.join(tmpdir(), 'jh-erp-v2277-backup-'));
  process.env.UPLOAD_DIR = uploadDir;
  process.env.TENANT_BACKUP_DIR = backupDir;

  const { getPrismaForSchema, publicPrisma } = await import('../src/lib/prisma');
  const tenantBackup = await import('../src/lib/tenant-backup');
  const { Client } = await import('pg');
  const { removeUploadIfUnreferenced } = await import('../src/lib/product-image-orphan-cleanup');
  const { beginUploadBackupGuard } = await import('../src/lib/upload');
  const db = getPrismaForSchema('public');
  const suffix = `v2277f${Date.now().toString(36)}`;
  const createdBy = `itest-${suffix}`;
  const attachedName = `${randomUUID()}.pdf`;
  const missingName = `${randomUUID()}.pdf`;
  const orphanName = `${randomUUID()}.png`;
  const bytesA = Buffer.from('%PDF-1.4\nv2.2.77 attachment integrity test payload\n%%EOF\n');
  const publicUploadDir = path.join(uploadDir, 'public');
  let customerId = '';
  let productId = '';
  let orderId = '';
  let order2Id = '';
  const backupIds: string[] = [];

  try {
    await mkdir(publicUploadDir, { recursive: true });
    await writeFile(path.join(publicUploadDir, attachedName), bytesA);

    const customer = await db.customer.create({ data: { name: `F验收客户-${suffix}`, pinyin: '' } });
    customerId = customer.id;
    const product = await db.product.create({ data: { name: `F验收商品-${suffix}`, pinyin: '', primaryUnit: '件' } });
    productId = product.id;
    const order = await db.salesOrder.create({
      data: {
        orderNo: `XSF-${suffix}`,
        orderType: 'SALE',
        status: 'COMPLETED',
        orderDate: new Date('2026-12-29T04:00:00.000Z'),
        customerId,
        customerName: customer.name,
        creatorId: 'v2277-itest',
        creatorName: '验收脚本',
        totalQty: 1,
        receivableAmount: 1,
        receivedAmount: 0,
        unpaidAmount: 1,
        attachments: [`/api/uploads/${attachedName}`],
      },
    });
    orderId = order.id;

    // ================================================================ 1. 备份写入 attachmentHashes 并包含附件
    const b1 = await tenantBackup.createTenantBackup(publicTarget, { kind: 'MANUAL', createdBy });
    backupIds.push(b1.id);
    assert.equal(b1.attachmentCount, 1);
    const content1 = await tenantBackup.readBackupContent('public', b1.fileName);
    assert.ok(content1.meta.attachments.includes(attachedName), '备份元数据应包含附件');
    assert.equal(content1.meta.attachmentHashes?.[attachedName], sha(bytesA), '备份元数据应记录附件 SHA-256');
    assert.ok((content1.chunks.get('sales_orders') || []).join('').includes(attachedName), '备份数据快照含单据附件引用');
    assert.equal(existsSync(path.join(backupDir, 'public', 'files', attachedName)), true, '共享附件库应存在该附件');

    // ================================================================ 2. F-02 快照引用了磁盘缺失的附件 → 备份失败且不生成残缺备份
    const order2 = await db.salesOrder.create({
      data: {
        orderNo: `XSF-MISS-${suffix}`,
        orderType: 'SALE',
        status: 'COMPLETED',
        orderDate: new Date('2026-12-29T04:05:00.000Z'),
        customerId,
        customerName: customer.name,
        creatorId: 'v2277-itest',
        creatorName: '验收脚本',
        totalQty: 1,
        receivableAmount: 1,
        receivedAmount: 0,
        unpaidAmount: 1,
        attachments: [`/api/uploads/${missingName}`],
      },
    });
    order2Id = order2.id;
    const beforeCount = await publicPrisma.tenantBackup.count({ where: { schemaName: 'public' } });
    const beforeFiles = (await listDirNames(path.join(backupDir, 'public'))).sort();
    await assert.rejects(
      tenantBackup.createTenantBackup(publicTarget, { kind: 'MANUAL', createdBy }),
      /磁盘缺失的附件/,
    );
    assert.equal(await publicPrisma.tenantBackup.count({ where: { schemaName: 'public' } }), beforeCount, '备份失败不得写入备份记录');
    assert.deepEqual((await listDirNames(path.join(backupDir, 'public'))).sort(), beforeFiles, '备份失败不得遗留半成品文件');

    // ================================================================ 3. F-02 清理协调：跨进程咨询锁与进程内守卫都让孤儿清理跳过
    await writeFile(path.join(publicUploadDir, orphanName), Buffer.from('orphan-old-file'));
    const lockClient = new Client({ connectionString: databaseUrl });
    await lockClient.connect();
    try {
      await lockClient.query('SELECT pg_advisory_lock(hashtext($1))', ['jh-erp:tenant-backup:public']);
      assert.equal(await removeUploadIfUnreferenced('public', orphanName, 'delete'), 'skipped', '备份咨询锁被持有时不得清理');
      assert.equal(existsSync(path.join(publicUploadDir, orphanName)), true);
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', ['jh-erp:tenant-backup:public']).catch(() => undefined);
      await lockClient.end();
    }
    const releaseGuard = beginUploadBackupGuard('public');
    try {
      assert.equal(await removeUploadIfUnreferenced('public', orphanName, 'delete'), 'skipped', '进程内备份守卫生效时不得清理');
    } finally {
      releaseGuard();
    }
    assert.equal(await removeUploadIfUnreferenced('public', orphanName, 'delete'), 'removed');
    assert.equal(existsSync(path.join(publicUploadDir, orphanName)), false);

    // ================================================================ 4. F-01 备份库源附件缺失 → 恢复终止，数据库零改动
    const storeFile = path.join(backupDir, 'public', 'files', attachedName);
    const originalStore = await readFile(storeFile);
    await unlink(storeFile);
    await assert.rejects(
      tenantBackup.restoreTenantBackup({ backupId: b1.id, target: publicTarget, createdBy }),
      /备份缺少附件/,
    );
    assert.ok(await db.product.findUnique({ where: { id: productId } }), '恢复失败后数据库应保持原样');
    assert.ok(await db.salesOrder.findUnique({ where: { id: order2Id } }), '恢复失败后数据库应保持原样');
    assert.deepEqual((await listDirNames(publicUploadDir)).filter((n) => n.startsWith('.restore-staging-')), [], '失败后不得遗留暂存目录');
    assert.equal((await publicPrisma.tenantBackup.count({ where: { createdBy } })), 1, '恢复前校验失败不应新增 PRE_RESTORE 备份');

    // ================================================================ 5. F-01 备份库源文件哈希不符 → 恢复终止，数据库零改动
    await writeFile(storeFile, Buffer.from('TAMPERED-BACKUP-STORE'));
    await assert.rejects(
      tenantBackup.restoreTenantBackup({ backupId: b1.id, target: publicTarget, createdBy }),
      /校验失败/,
    );
    assert.ok(await db.product.findUnique({ where: { id: productId } }), '哈希不符不得改动数据库');
    await unlink(storeFile);
    await writeFile(storeFile, originalStore);

    // ================================================================ 6. F-01 损坏同名文件覆盖 + 恢复（目标账套当前还有缺失附件的挂起引用）
    await unlink(path.join(publicUploadDir, attachedName));
    await writeFile(path.join(publicUploadDir, attachedName), Buffer.from('CORRUPTED-TARGET-FILE'));
    await db.product.delete({ where: { id: productId } });
    const restored = await tenantBackup.restoreTenantBackup({ backupId: b1.id, target: publicTarget, createdBy });
    backupIds.push(restored.preRestoreBackupId);
    assert.equal(restored.attachmentsRestored, 1, '损坏的同名文件应被暂存文件覆盖并计入补回');
    assert.equal(restored.attachmentsReused, 0);
    assert.deepEqual(await readFile(path.join(publicUploadDir, attachedName)), bytesA, '恢复后附件内容应与备份一致');
    assert.ok(await db.product.findUnique({ where: { id: productId } }), '备份后删除的商品应被恢复');
    assert.equal(await db.salesOrder.findUnique({ where: { id: order2Id } }), null, '备份快照之后新增的挂起引用单据应被整表恢复移除');
    assert.deepEqual((await listDirNames(publicUploadDir)).filter((n) => n.startsWith('.restore-staging-')), [], '恢复成功后暂存目录应清理');

    // ================================================================ 7. 目标同名文件哈希一致 → 复用，不重复计数为补回
    // （上一步恢复后共享附件库已被同步回正常内容，再次恢复同一份备份 b1 应命中复用分支）
    const restoredAgain = await tenantBackup.restoreTenantBackup({ backupId: b1.id, target: publicTarget, createdBy });
    backupIds.push(restoredAgain.preRestoreBackupId);
    assert.equal(restoredAgain.attachmentsRestored, 0, '内容一致的同名文件应复用而非再次写入');
    assert.equal(restoredAgain.attachmentsReused, 1);
    assert.deepEqual(await readFile(path.join(publicUploadDir, attachedName)), bytesA);
  } finally {
    // 清理本次测试产生的备份记录/共享附件与业务行
    try {
      const leftovers = await publicPrisma.tenantBackup.findMany({ where: { createdBy }, select: { id: true } });
      for (const item of leftovers) await tenantBackup.deleteTenantBackup(item.id).catch(() => undefined);
      for (const id of backupIds) await tenantBackup.deleteTenantBackup(id).catch(() => undefined);
    } catch { /* ignore */ }
    try { if (orderId) await db.salesOrder.deleteMany({ where: { id: orderId } }); } catch { /* ignore */ }
    try { if (order2Id) await db.salesOrder.deleteMany({ where: { id: order2Id } }); } catch { /* ignore */ }
    try { if (productId) await db.product.deleteMany({ where: { id: productId } }); } catch { /* ignore */ }
    try { if (customerId) await db.customer.deleteMany({ where: { id: customerId } }); } catch { /* ignore */ }
    await rm(uploadDir, { recursive: true, force: true });
    await rm(backupDir, { recursive: true, force: true });
  }
});

test('v2.2.77 F-02 真库并发：备份与“先落盘再建单”并行时，快照含引用的行必含附件与哈希', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;
  const uploadDir = await mkdtemp(path.join(tmpdir(), 'jh-erp-v2277-race-upload-'));
  const backupDir = await mkdtemp(path.join(tmpdir(), 'jh-erp-v2277-race-backup-'));
  process.env.UPLOAD_DIR = uploadDir;
  process.env.TENANT_BACKUP_DIR = backupDir;

  const { getPrismaForSchema, publicPrisma } = await import('../src/lib/prisma');
  const tenantBackup = await import('../src/lib/tenant-backup');
  const { Client } = await import('pg');
  const db = getPrismaForSchema('public');
  const writer = new Client({ connectionString: databaseUrl });
  await writer.connect();
  const suffix = `v2277r${Date.now().toString(36)}`;
  const createdBy = `itest-race-${suffix}`;
  const publicUploadDir = path.join(uploadDir, 'public');
  await mkdir(publicUploadDir, { recursive: true });
  let customerId = '';
  const orderIds: string[] = [];
  const raceFileNames: string[] = [];

  try {
    const customer = await db.customer.create({ data: { name: `F并发客户-${suffix}`, pinyin: '' } });
    customerId = customer.id;
    const delays = [0, 10, 25, 50, 90];
    for (let i = 0; i < delays.length; i += 1) {
      const name = `${randomUUID()}.pdf`;
      const payload = Buffer.from(`%PDF-1.4 race payload ${i} ${name} %%EOF`);
      const orderId = `race-${suffix}-${i}`;
      const orderNo = `XSR-${suffix}-${i}`;
      const backupPromise = tenantBackup.createTenantBackup(publicTarget, { kind: 'MANUAL', createdBy });
      const writerPromise = (async () => {
        await new Promise((resolve) => setTimeout(resolve, delays[i]));
        await writeFile(path.join(publicUploadDir, name), payload);
        await writer.query(
          `INSERT INTO public.sales_orders
             (id, order_no, order_type, status, order_date, customer_id, customer_name, creator_id, creator_name, attachments, updated_at)
           VALUES ($1, $2, 'SALE', 'COMPLETED', NOW(), $3, $4, 'race-tester', '并发测试', $5::text[], NOW())`,
          [orderId, orderNo, customerId, `F并发客户-${suffix}`, [`/api/uploads/${name}`]],
        );
      })();
      const [backup] = await Promise.all([backupPromise, writerPromise]);
      orderIds.push(orderId);
      raceFileNames.push(name);

      const content = await tenantBackup.readBackupContent('public', backup.fileName);
      const snapshotOrders = (content.chunks.get('sales_orders') || []).join('');
      if (snapshotOrders.includes(orderNo)) {
        assert.ok(content.meta.attachments.includes(name), `快照含引用 ${orderNo} 时 meta.attachments 必含 ${name}`);
        assert.equal(content.meta.attachmentHashes?.[name], sha(payload), '快照内引用附件的元数据哈希必须正确');
      }
      await tenantBackup.deleteTenantBackup(backup.id).catch(() => undefined);
    }
    // 至少验证本次并发期间备份可正常完成
    assert.ok(orderIds.length === delays.length);
  } finally {
    try {
      const leftovers = await publicPrisma.tenantBackup.findMany({ where: { createdBy }, select: { id: true } });
      for (const item of leftovers) await tenantBackup.deleteTenantBackup(item.id).catch(() => undefined);
    } catch { /* ignore */ }
    for (const id of orderIds) await writer.query('DELETE FROM public.sales_orders WHERE id = $1', [id]).catch(() => undefined);
    await writer.end().catch(() => undefined);
    try { if (customerId) await db.customer.deleteMany({ where: { id: customerId } }); } catch { /* ignore */ }
    await rm(uploadDir, { recursive: true, force: true });
    await rm(backupDir, { recursive: true, force: true });
  }
});
