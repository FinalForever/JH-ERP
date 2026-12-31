import { safeErrorMessage } from '@/lib/api-error';
import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';
import {
  POLICY_LIMITS,
  TENANT_BACKUP_KIND_LABELS,
  TenantBackupKind,
  RestoreAttachmentCommitError,
  createTenantBackup,
  formatBackupTime,
  deleteTenantBackup,
  getTenantBackupRoot,
  restoreTenantBackup,
} from '@/lib/tenant-backup';
import { readJsonBody } from '@/lib/request-json';

/**
 * v1.52：账套定时全量备份管理（仅平台超级管理员；账套管理员无任何入口）。
 * GET 策略与备份列表；PATCH 修改某账套的备份策略；POST action=run|restore|delete。
 * 恢复与删除备份需要验证超级管理员密码（已开启 2FA 时还需动态口令）。
 */
export const maxDuration = 1800;

function serializeBackup(b: {
  id: string;
  tenantId: string | null;
  schemaName: string;
  accountCode: string;
  shopName: string;
  kind: string;
  sizeBytes: bigint;
  rowCount: number;
  attachmentCount: number;
  summary: unknown;
  note: string;
  createdBy: string;
  createdAt: Date;
}) {
  return {
    ...b,
    sizeBytes: Number(b.sizeBytes),
    kindLabel: TENANT_BACKUP_KIND_LABELS[b.kind as TenantBackupKind] || b.kind,
    rotates: b.kind === 'AUTO',
  };
}

export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);
  const [tenants, policies, backups] = await Promise.all([
    publicPrisma.tenant.findMany({ orderBy: [{ isOwner: 'desc' }, { createdAt: 'asc' }] }),
    publicPrisma.tenantBackupPolicy.findMany(),
    publicPrisma.tenantBackup.findMany({
      orderBy: { createdAt: 'desc' },
      take: 2000,
      select: {
        id: true, tenantId: true, schemaName: true, accountCode: true, shopName: true, kind: true, sizeBytes: true,
        rowCount: true, attachmentCount: true, summary: true, note: true, createdBy: true, createdAt: true,
      },
    }),
  ]);
  const policyMap = new Map(policies.map((p) => [p.tenantId, p]));
  const liveSchemas = new Set(tenants.map((t) => t.schemaName));
  return noStoreJson(
    {
      backupDir: getTenantBackupRoot(),
      limits: POLICY_LIMITS,
      tenants: tenants.map((t) => {
        const p = policyMap.get(t.id);
        const own = backups.filter((b) => b.schemaName === t.schemaName);
        const lastAuto = own.find((b) => b.kind === 'AUTO');
        return {
          id: t.id,
          accountCode: t.accountCode,
          shopName: t.shopName,
          remark: t.remark,
          schemaName: t.schemaName,
          isActive: t.isActive,
          policy: {
            enabled: p?.enabled ?? false,
            intervalHours: p?.intervalHours ?? 24,
            keepCount: p?.keepCount ?? 7,
            lastRunAt: p?.lastRunAt ?? null,
            lastError: p?.lastError ?? null,
          },
          backupCount: own.length,
          lastAutoBackupAt: lastAuto?.createdAt ?? null,
          totalBytes: own.reduce((s, b) => s + Number(b.sizeBytes), 0),
        };
      }),
      backups: backups.map((b) => ({ ...serializeBackup(b), tenantDeleted: !liveSchemas.has(b.schemaName) })),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const tenant = await publicPrisma.tenant.findUnique({ where: { id: String(body.tenantId || '') } });
  if (!tenant) return noStoreJson({ error: '账套不存在' }, { status: 404 });
  // v2.2.78（N4）：修改（含关闭）定时备份策略与恢复/删除同属超管高危写操作，必须二次验证
  const reauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: body.password,
    totpCode: body.totpCode,
    actionLabel: '修改账套定时备份策略',
  });
  if (reauthError) return reauthError;
  const intervalHours = Math.round(Number(body.intervalHours));
  const keepCount = Math.round(Number(body.keepCount));
  if (!Number.isFinite(intervalHours) || intervalHours < POLICY_LIMITS.minIntervalHours || intervalHours > POLICY_LIMITS.maxIntervalHours) {
    return noStoreJson({ error: `备份间隔须为 ${POLICY_LIMITS.minIntervalHours}~${POLICY_LIMITS.maxIntervalHours} 小时` }, { status: 400 });
  }
  if (!Number.isFinite(keepCount) || keepCount < POLICY_LIMITS.minKeep || keepCount > POLICY_LIMITS.maxKeep) {
    return noStoreJson({ error: `保留份数须为 ${POLICY_LIMITS.minKeep}~${POLICY_LIMITS.maxKeep} 份` }, { status: 400 });
  }
  const enabled = Boolean(body.enabled);
  const policy = await publicPrisma.tenantBackupPolicy.upsert({
    where: { tenantId: tenant.id },
    update: { enabled, intervalHours, keepCount },
    create: { tenantId: tenant.id, enabled, intervalHours, keepCount },
  });
  // v2.2.35：调小保留份数不再未经二次验证立即物理删除历史备份，留待下次定时备份轮换或经二次验证手动删除
  const removed = 0;
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'TENANT_BACKUP_POLICY',
    entityType: 'Tenant',
    entityId: tenant.id,
    ipAddress: getClientIp(req),
    summary: `超级管理员设置账套 ${tenant.accountCode} 定时备份：${enabled ? `每 ${intervalHours} 小时一次，保留 ${keepCount} 份` : '已关闭'}${removed ? `，按新份数清理了 ${removed} 份最早的定时备份` : ''}`,
  });
  return noStoreJson({ policy, removed });
}

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);
  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const action = String(body.action || '');
  const ip = getClientIp(req);

  if (action === 'run') {
    const tenant = await publicPrisma.tenant.findUnique({ where: { id: String(body.tenantId || '') } });
    if (!tenant) return noStoreJson({ error: '账套不存在' }, { status: 404 });
    // v2.2.78（N4）：手动创建账套备份需二次验证（与恢复/删除一致）
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip,
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: '手动创建账套备份',
    });
    if (reauthError) return reauthError;
    try {
      const b = await createTenantBackup(
        { id: tenant.id, schemaName: tenant.schemaName, accountCode: tenant.accountCode, shopName: tenant.shopName },
        { kind: 'MANUAL', createdBy: auth.user.username, note: String(body.note || '').slice(0, 200) },
      );
      enterTenantSchema('public');
      await writeAuditLog({
        username: auth.user.username,
        action: 'TENANT_BACKUP_CREATE',
        entityType: 'TenantBackup',
        entityId: b.id,
        ipAddress: ip,
        summary: `超级管理员手动备份账套 ${tenant.accountCode}（${b.rowCount} 行数据、${b.attachmentCount} 个附件）`,
      });
      return noStoreJson({ backup: serializeBackup(b) }, { status: 201 });
    } catch (err) {
      console.error('[ERP][TENANT-BACKUP] 手动备份失败：', err);
      // v2.1.93：原始 err.message 可能带数据库/文件系统细节（连接串、绝对路径、SQL），
      // 统一经 safeErrorMessage 过滤，内部异常只留在服务端日志里。
      return noStoreJson({ error: `备份失败：${safeErrorMessage(err, '服务端内部错误，请查看服务端日志')}` }, { status: 500 });
    }
  }

  if (action === 'restore' || action === 'delete') {
    const backup = await publicPrisma.tenantBackup.findUnique({ where: { id: String(body.backupId || '') } });
    if (!backup) return noStoreJson({ error: '备份不存在' }, { status: 404 });
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip,
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: action === 'restore' ? '恢复账套备份' : '删除账套备份',
    });
    if (reauthError) return reauthError;

    if (action === 'delete') {
      try {
        const removed = await deleteTenantBackup(backup.id);
        if (!removed) return noStoreJson({ error: '备份不存在或已被删除' }, { status: 404 });
        enterTenantSchema('public');
        await writeAuditLog({
          username: auth.user.username,
          action: 'TENANT_BACKUP_DELETE',
          entityType: 'TenantBackup',
          entityId: backup.id,
          ipAddress: ip,
          summary: `超级管理员删除账套 ${backup.accountCode} 的备份（${TENANT_BACKUP_KIND_LABELS[backup.kind as TenantBackupKind] || backup.kind}，${formatBackupTime(backup.createdAt)}）`,
        });
        return noStoreJson({ ok: true });
      } catch (error) {
        console.error('[SUPERADMIN_BACKUP_DELETE_ERROR]', error);
        return noStoreJson({ error: safeErrorMessage(error, '删除备份失败') }, { status: 500 });
      }
    }

    const targetId = String(body.targetTenantId || backup.tenantId || '');
    const target = await publicPrisma.tenant.findUnique({ where: { id: targetId } });
    if (!target) {
      return noStoreJson({ error: '请选择要恢复到的账套（原账套已删除时，可先新建一个账套再恢复到它）' }, { status: 400 });
    }
    if ((target.schemaName === 'public') !== (backup.schemaName === 'public')) {
      return noStoreJson({ error: '初始主账套与普通账套的备份不能互相恢复' }, { status: 400 });
    }
    try {
      const result = await restoreTenantBackup({
        backupId: backup.id,
        target: { id: target.id, schemaName: target.schemaName, accountCode: target.accountCode, shopName: target.shopName },
        createdBy: auth.user.username,
      });
      enterTenantSchema('public');
      await writeAuditLog({
        username: auth.user.username,
        action: 'TENANT_BACKUP_RESTORE',
        entityType: 'Tenant',
        entityId: target.id,
        ipAddress: ip,
        summary: `超级管理员把账套 ${backup.accountCode} 在 ${formatBackupTime(backup.createdAt)} 的备份恢复到账套 ${target.accountCode}（写回 ${result.rowCount} 行、补回 ${result.attachmentsRestored} 个附件；恢复前数据已另存备份）`,
      });
      return noStoreJson({ ok: true, ...result });
    } catch (err) {
      if (err instanceof RestoreAttachmentCommitError) {
        console.error('[ERP][TENANT-BACKUP] 恢复后附件切换失败：', err);
        return noStoreJson(
          {
            error: err.message,
            partial: true,
            rowCount: err.rowCount,
            attachmentsRestored: err.attachmentsRestored,
            attachmentsReused: err.attachmentsReused,
            failedAttachments: err.failedAttachments,
            preRestoreBackupId: err.preRestoreBackupId,
          },
          { status: 500 },
        );
      }
      console.error('[ERP][TENANT-BACKUP] 恢复失败：', err);
      return noStoreJson({ error: `恢复失败，账套数据未改动：${safeErrorMessage(err, '服务端内部错误，请查看服务端日志')}` }, { status: 500 });
    }
  }

  return noStoreJson({ error: '无效的操作' }, { status: 400 });
}
