import { ensureAppEncryptionKeyBinding } from './lib/encryption-key-binding';
import { getPrismaForSchema, publicPrisma } from './lib/prisma';
import { startTenantBackupScheduler } from './lib/tenant-backup';

export async function registerNodeInstrumentation(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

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
}
