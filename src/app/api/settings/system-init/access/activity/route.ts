import { NextResponse } from 'next/server';
import { renewSystemInitAccessCookie, requireSystemInitAccess } from '@/lib/auth';

export async function POST() {
  const auth = await requireSystemInitAccess();
  if (auth.error) return auth.error;

  const response = NextResponse.json(
    { ok: true },
    { headers: { 'Cache-Control': 'no-store' } },
  );
  return renewSystemInitAccessCookie(response, auth.user);
}
