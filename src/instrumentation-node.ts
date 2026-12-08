import { ensureAppEncryptionKeyBinding } from './lib/encryption-key-binding';
import { getPrismaForSchema, publicPrisma } from './lib/prisma';
import { startTenantBackupScheduler } from './lib/tenant-backup';
import { startUploadOrphanSweeper } from './lib/upload-orphan-sweeper';
import { assertProductionJwtSecret } from './lib/jwt-secret-config';

export async function registerNodeInstrumentation(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  try {
    await runNodeStartupChecks();
  } catch (error) {
    // v2.1.25（N4）：生产环境启动校验失败时立即退出，而不是让 Next 继续运行并对所有请求返回 500。
    // Docker 镜像的入口脚本已在更早阶段校验 JWT_SECRET；这里覆盖非 Docker 部署与密钥绑定不符等情况。
    if (process.env.NODE_ENV === 'production') {
      console.error('[ERP][FATAL] 启动校验失败，进程退出：', error instanceof Error ? error.message : error);
      process.exit(1);
    }
    throw error;
  }
}

async function runNodeStartupChecks(): Promise<void> {
  if (process.env.NODE_ENV === 'production') assertProductionJwtSecret(process.env.JWT_SECRET);

  await ensureAppEncryptionKeyBinding(publicPrisma, 'public');
  const tenants = await publicPrisma.tenant.findMany({
    where: { schemaName: { startsWith: 'jh_t_' } },
    select: { schemaName: true },
  });
  const tenantSchemas = [...new Set(tenants.map(({ schemaName }) => schemaName))].sort();
  for (const schemaName of tenantSchemas) {
    await ensureAppEncryptionKeyBinding(getPrismaForSchema(schemaName), schemaName);
  }

  console.info(`[ERP][CRYPTO] Encryption-key binding verified for public and ${tenantSchemas.length} tenant schema(s).`);

  // v1.52：账套定时全量备份
  startTenantBackupScheduler();
  // v2.1.30：后台孤儿上传文件清理（先移入 .trash，30 天后删除）
  startUploadOrphanSweeper();
}
