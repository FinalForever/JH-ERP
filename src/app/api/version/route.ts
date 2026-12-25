import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { SERVER_VERSION } from '../../../lib/server-version';

export const dynamic = 'force-dynamic';

function readServerBuildId(): string {
  const envBuildId = process.env.NEXT_BUILD_ID?.trim();
  if (envBuildId) return envBuildId;
  try {
    const fileBuildId = readFileSync(join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim();
    if (fileBuildId) return fileBuildId;
  } catch {
    // 开发态或单测未构建 .next/BUILD_ID 时回退到版本号
  }
  return SERVER_VERSION;
}

const SERVER_BUILD_ID = readServerBuildId();

export async function GET() {
  return NextResponse.json(
    { version: SERVER_VERSION },
    {
      headers: {
        'Cache-Control': 'no-store',
        'X-App-Build-Id': SERVER_BUILD_ID,
      },
    },
  );
}
