import { getPrismaForSchema } from '../../src/lib/prisma';
import { ensureOrderUpdatedAtIndexes } from '../../prisma/order-search-indexes.mjs';

const prisma = getPrismaForSchema('public');
const result = await ensureOrderUpdatedAtIndexes({ query: (sql: string) => prisma.$executeRawUnsafe(sql) }, 'public');
console.log('updated_at indexes:', result);
await prisma.$disconnect();
