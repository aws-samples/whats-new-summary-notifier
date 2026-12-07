// The API uses your AWS credentials and has no authentication, so it listens on 127.0.0.1
// only and serves only the local UI. Kept free of Express imports so the root Jest suite can
// test it.

export const API_PORT = 3456;
export const UI_PORT = 5173;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1'].flatMap((h) => [`${h}:${API_PORT}`, `${h}:${UI_PORT}`]));
const LOCAL_ORIGINS = new Set([`http://localhost:${UI_PORT}`, `http://127.0.0.1:${UI_PORT}`]);

type Headers = Record<string, string | string[] | undefined>;
interface Req { headers: Headers }
interface Res { status(code: number): { json(body: unknown): unknown } }
type Next = () => void;

const header = (h: Headers, name: string) => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

// Rejects other Host headers (DNS rebinding), other origins, and requests a browser marks as
// sent by another site: a cross-site <img> or link sends no Origin header, but it does send
// Sec-Fetch-Site. The UI calls the API through the Vite proxy, so its requests are same-origin.
export function isLocalRequest(h: Headers): boolean {
  const origin = header(h, 'origin');
  const site = header(h, 'sec-fetch-site');
  return LOCAL_HOSTS.has(header(h, 'host') ?? '')
    && (!origin || LOCAL_ORIGINS.has(origin))
    && site !== 'cross-site' && site !== 'same-site';
}

export function localOnly(req: Req, res: Res, next: Next): void {
  if (isLocalRequest(req.headers)) next();
  else res.status(403).json({ error: 'Forbidden' });
}

// For routes that change something in the account: a page cannot send a JSON body to
// another origin without a CORS preflight, which localOnly refuses.
export function jsonOnly(req: Req, res: Res, next: Next) {
  const type = header(req.headers, 'content-type') ?? '';
  if (/^application\/json(\s*;|$)/i.test(type)) next();
  else res.status(415).json({ error: 'Content-Type must be application/json' });
}
