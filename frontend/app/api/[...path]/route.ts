/**
 * Server-side proxy for the Express API (replaces the old vercel.json rewrite).
 * Adds the shared secret header nginx requires, so the backend is not callable directly from the internet.
 * The token never reaches the browser. Env (Vercel, server-only):
 *   API_UPSTREAM     e.g. http://132.226.2.93 (switch to https://api.<domain> once TLS is set up)
 *   API_PROXY_TOKEN  long random string, must match the nginx map in /etc/nginx/conf.d/api-proxy-token.conf
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PASS_REQUEST_HEADERS = ['content-type', 'accept'];
const PASS_RESPONSE_HEADERS = ['content-type', 'cache-control'];

async function proxy(req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const isDev = process.env.NODE_ENV === 'development';
  // Local dev: talk to the backend directly (BACKEND_URL or :3000), no nginx token needed.
  const upstream = (process.env.API_UPSTREAM || (isDev ? process.env.BACKEND_URL || 'http://127.0.0.1:3000' : ''))
    .replace(/\/$/, '');
  const token = process.env.API_PROXY_TOKEN || (isDev ? 'dev' : '');
  if (!upstream || !token) {
    return Response.json({ success: false, error: 'API proxy not configured (API_UPSTREAM / API_PROXY_TOKEN)' }, { status: 503 });
  }

  const { path } = await ctx.params;
  const search = new URL(req.url).search;
  const target = `${upstream}/api/${path.map(encodeURIComponent).join('/')}${search}`;

  const headers = new Headers({ 'x-proxy-token': token });
  for (const name of PASS_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }

  try {
    const res = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text(),
      cache: 'no-store',
      signal: AbortSignal.timeout(55_000),
    });
    const outHeaders = new Headers();
    for (const name of PASS_RESPONSE_HEADERS) {
      const value = res.headers.get(name);
      if (value) outHeaders.set(name, value);
    }
    return new Response(res.body, { status: res.status, headers: outHeaders });
  } catch (err) {
    return Response.json(
      { success: false, error: `Upstream API unreachable: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 }
    );
  }
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
