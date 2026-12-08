import { NextResponse } from 'next/server';
import { publicPrisma } from '@/lib/prisma';
import roleSchemaVersion from '@/lib/role-schema-version.json';

export async function GET() {
  try {
    const rows = await publicPrisma.$queryRaw<Array<{ schema_version: number }>>`
      SELECT schema_version
      FROM public.jh_erp_role_schema_metadata
      WHERE id = 1
    `;
    if (Number(rows[0]?.schema_version) !== roleSchemaVersion.expectedVersion) {
      return NextResponse.json({ status: 'error', reason: 'database_role_schema_mismatch' }, { status: 503 });
    }
    return NextResponse.json({ status: 'ok', time: new Date().toISOString() });
  } catch {
    return NextResponse.json({ status: 'error' }, { status: 500 });
  }
}
