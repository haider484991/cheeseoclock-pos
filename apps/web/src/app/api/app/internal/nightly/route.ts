import { inCronScope, runRewardsNightly } from '@/lib/rewards/nightly';

/**
 * The rewards app's nightly job, for the Worker's own cron only (cloudflare/worker.mjs `scheduled`, 21:00 UTC). That
 * handler runs this route in a request scope marked `cron: true`; a request from the internet never carries the mark
 * (the Worker's fetch makes its scope without it), so from outside this path does not exist: 404 for every method.
 */

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

const HEADERS: Record<string, string> = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };

function notFound(): Response {
  return new Response('Not Found', { status: 404, headers: { ...HEADERS, 'content-type': 'text/plain' } });
}

export async function POST(): Promise<Response> {
  if (!inCronScope()) return notFound();
  const summary = await runRewardsNightly();
  const ok = summary.nightly.ok || summary.export.ok;
  return Response.json(summary, { status: ok ? 200 : 500, headers: HEADERS });
}

export function GET(): Response {
  return notFound();
}
export function PUT(): Response {
  return notFound();
}
export function PATCH(): Response {
  return notFound();
}
export function DELETE(): Response {
  return notFound();
}
