import { SITE_URL } from '../seo';

/**
 * The sitemap gained one entry after the golden copy was taken (2026-12-06, launch decision D10): the app's account
 * deletion page, /delete-account, after the area pages. The routes (manifest, robots.txt, the sitemap without
 * lastModified) are the golden's with exactly that entry added, and nothing else; /r/<code> is never listed.
 */
export const DELETE_ACCOUNT_SITEMAP_ENTRY = { url: `${SITE_URL}/delete-account`, changeFrequency: 'yearly', priority: 0.3 } as const;

export function withSitemapAdditions(routes: unknown): unknown {
  const r = routes as { sitemap?: unknown[] } | undefined;
  if (!r || !Array.isArray(r.sitemap)) return routes;
  return { ...r, sitemap: [...r.sitemap, DELETE_ACCOUNT_SITEMAP_ENTRY] };
}
