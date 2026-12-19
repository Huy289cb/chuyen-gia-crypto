import { NextResponse, type NextRequest } from 'next/server';

/**
 * Single-user Basic Auth for the whole dashboard, including the /api proxy.
 * Env (Vercel): DASHBOARD_USER, DASHBOARD_PASS. Fails closed when they are missing.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function middleware(req: NextRequest) {
  const user = process.env.DASHBOARD_USER;
  const pass = process.env.DASHBOARD_PASS;
  if (!user || !pass) {
    return new NextResponse('Dashboard auth is not configured (set DASHBOARD_USER / DASHBOARD_PASS).', { status: 503 });
  }
  const expected = `Basic ${btoa(`${user}:${pass}`)}`;
  const got = req.headers.get('authorization') ?? '';
  if (safeEqual(got, expected)) return NextResponse.next();
  return new NextResponse('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="dashboard", charset="UTF-8"' },
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|robots.txt).*)'],
};
