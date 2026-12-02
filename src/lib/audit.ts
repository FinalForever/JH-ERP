import { Prisma } from '@/generated/prisma/client';
import { prisma } from './prisma';

export interface AuditInput {
  userId?: string | null;
  username: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress: string;
  summary: string;
}

export async function writeAuditLog(
  input: AuditInput,
  tx?: Prisma.TransactionClient
): Promise<void> {
  const client = tx ?? prisma;
  await client.auditLog.create({
    data: {
      userId: input.userId ?? null,
      username: input.username,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      ipAddress: input.ipAddress,
      summary: input.summary,
    },
  });
}
