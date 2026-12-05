import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader, SiteFooter } from '@/components/SiteChrome';
import { playStoreUrl, referralCodeOf } from '@/lib/app-facts';
import { shopNameProse } from '@/lib/shop-facts';
import { getShopFacts } from '@/lib/site-facts';

/**
 * A friend's invite link, https://www.cheeseoclock.net/r/<code> (launch decision D9). With the app installed,
 * Android opens the app instead (App Links, /.well-known/assetlinks.json); without it, this page sends people to
 * the Play listing with the code for the app's install referrer, or to the website's menu.
 *
 * The code is checked by its format alone and NEVER looked up, so nobody can test which codes (and so which
 * customers) exist; a link with no valid code still offers the app, without one. No offer words: Refer & Earn stays
 * off until the owner approves it. Rendered per request (the code is the address), never indexed, not in the sitemap.
 */
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Get the app',
  robots: { index: false, follow: false, googleBot: { index: false, follow: false } },
  alternates: { canonical: null },
};

export default async function ReferralPage({ params }: { params: { code: string } }) {
  const code = referralCodeOf(params.code);
  // The shop's own name, from the page's one read of the owner's settings (shared with the header).
  const name = shopNameProse(await getShopFacts());
  return (
    <>
      <SiteHeader />
      <main className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center px-4 py-16 text-center">
        <p className="font-cond text-sm font-bold uppercase tracking-[0.24em] text-cheese">The {name} app</p>
        <h1 className="mt-2 font-display text-5xl uppercase leading-none tracking-wide text-cream md:text-6xl">Get the app</h1>
        {code ? (
          <p className="mt-4 text-cream/70">
            Your friend’s invite code: <strong className="font-mono text-lg tracking-wider text-cream">{code}</strong>
          </p>
        ) : null}
        <a
          href={playStoreUrl(code)}
          rel="noopener noreferrer"
          className="mt-8 rounded-full bg-cheese px-8 py-3.5 font-display text-xl uppercase tracking-wide text-night shadow-glow transition-all hover:bg-cheese-hot active:scale-95"
        >
          Get it on Google Play
        </a>
        <Link href="/menu" className="mt-6 text-sm font-semibold text-smoke underline underline-offset-4 hover:text-cheese">
          Or order on the website
        </Link>
      </main>
      <SiteFooter />
    </>
  );
}
