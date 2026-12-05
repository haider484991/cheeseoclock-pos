import { HandlerError, handle, toErrorResponse } from '@cheeseoclock/rewards-server';
import { ENDPOINTS, type EndpointName, type HttpMethod } from '@cheeseoclock/rewards-shared';
import { appContext } from '@/lib/rewards/context';

/**
 * The rewards app's API (base /api/app/v1, the contract in packages/rewards-shared contract.ts ENDPOINTS): one route
 * for every endpoint, matched on method and path, answered by the framework-free handlers of packages/rewards-server.
 *
 * - Never cached, never indexed (no-store, noindex): every answer is per caller.
 * - The owner's endpoints (owner/*) are not served here: the owner works in the website's dashboard (launch decision
 *   D8), so they answer 404 like any unknown path.
 * - A body only where the endpoint takes one, at most 32 KB, JSON. Only plain data crosses into the rewards packages
 *   (they validate with their own Zod 4; the website keeps Zod 3).
 * - A missing or malformed rewards secret answers 503 'unavailable' (lib/rewards/context.ts); the website is unaffected.
 * - No CORS: the app is native and sends no Origin.
 */

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

const MAX_BODY_BYTES = 32 * 1024;
const HEADERS: Record<string, string> = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
/** The contract's own words for a request it cannot take (packages/rewards-server errors.ts). */
const NOT_VALID = 'The request is not valid';

interface AppRoute {
  name: EndpointName;
  method: HttpMethod;
  /** The path's segments; ":id" is a parameter. */
  segments: readonly string[];
  takesBody: boolean;
}

const ROUTES: readonly AppRoute[] = (Object.keys(ENDPOINTS) as EndpointName[])
  .filter((name) => ENDPOINTS[name].auth !== 'owner' && !ENDPOINTS[name].path.startsWith('owner/'))
  .map((name) => {
    const def = ENDPOINTS[name];
    return { name, method: def.method, segments: def.path.split('/'), takesBody: def.body !== null };
  });

/** The route for these path segments: its params when one matches, and the methods the path takes. */
function match(method: string, path: readonly string[]): { route: AppRoute; params: Record<string, string> } | { allowed: HttpMethod[] } {
  const allowed: HttpMethod[] = [];
  for (const route of ROUTES) {
    if (route.segments.length !== path.length) continue;
    const params: Record<string, string> = {};
    const fits = route.segments.every((seg, i) => {
      const value = path[i] ?? '';
      if (seg.startsWith(':')) {
        params[seg.slice(1)] = value;
        return value.length > 0;
      }
      return seg === value;
    });
    if (!fits) continue;
    if (route.method === method) return { route, params };
    allowed.push(route.method);
  }
  return { allowed };
}

function reply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...HEADERS, ...extra } });
}

function refusal(status: number, code: 'bad_request' | 'not_found'): Response {
  return reply(status, { ok: false, error: { code, message: NOT_VALID } });
}

/** The body as text, or null when it is over the cap (read no further than that). */
async function cappedText(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function serve(req: Request, path: readonly string[] | undefined): Promise<Response> {
  const found = match(req.method, path ?? []);
  if (!('route' in found)) {
    return found.allowed.length > 0
      ? reply(405, { ok: false, error: { code: 'bad_request', message: NOT_VALID } }, { Allow: found.allowed.join(', ') })
      : refusal(404, 'not_found');
  }
  const { route, params } = found;

  let body: unknown;
  if (route.takesBody) {
    const text = await cappedText(req);
    if (text === null) return refusal(413, 'bad_request');
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return refusal(400, 'bad_request');
    }
  }

  try {
    const ctx = appContext(req);
    const result = await handle(route.name, ctx, { params, body, idempotencyKey: req.headers.get('idempotency-key') });
    if (result.status >= 500 && result.status !== 503) {
      // The handler has logged the cause (sanitized); this line ties the status to the endpoint.
      console.error(`rewards app API ${route.name} answered ${result.status}`);
    }
    return reply(result.status, result.body);
  } catch (e) {
    // appContext refused (503 'unavailable'), or something outside a handler failed.
    if (!(e instanceof HandlerError)) console.error(`rewards app API ${route.name} failed:`, e instanceof Error ? e.name : 'error');
    const { status, body: errorBody } = toErrorResponse(e);
    return reply(status, errorBody);
  }
}

type Params = { params: { path?: string[] } };

export function GET(req: Request, { params }: Params): Promise<Response> {
  return serve(req, params.path);
}
export function POST(req: Request, { params }: Params): Promise<Response> {
  return serve(req, params.path);
}
export function PATCH(req: Request, { params }: Params): Promise<Response> {
  return serve(req, params.path);
}
export function DELETE(req: Request, { params }: Params): Promise<Response> {
  return serve(req, params.path);
}
