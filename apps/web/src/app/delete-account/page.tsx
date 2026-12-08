import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader, SiteFooter } from '@/components/SiteChrome';
import { CALL_ONLY_LINE } from '@/lib/app-facts';
import { BUSINESS } from '@/lib/business';
import { shopNameProse } from '@/lib/shop-facts';
import { getShopFacts, requireStoredFacts } from '@/lib/site-facts';

/**
 * How to delete an account in the shop's Android app (launch decision D10; Google Play's account-deletion page):
 * the in-app steps, a way without the app (the call-only number, or email; no web form), what is deleted and what
 * the shop keeps. Built once like /privacy. In the sitemap.
 *
 * 8 Dec 2026 (owner decision, rewards app D10): what is kept names the scrambled codes of the phone number and of the
 * app on the phone (keyed hashes only), kept so the welcome gift can't be claimed twice, while the app's rewards run.
 */
export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: 'Delete your app account',
  description: 'How to delete your account in our Android app, what is deleted and what we keep.',
  alternates: { canonical: '/delete-account' },
};

export default async function DeleteAccountPage() {
  await requireStoredFacts();
  const name = shopNameProse(await getShopFacts());
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-2xl px-4 py-12 text-cream/80 [&_h2]:mt-8 [&_h2]:font-cond [&_h2]:text-xl [&_h2]:font-bold [&_h2]:uppercase [&_h2]:tracking-wide [&_h2]:text-cream [&_li]:mt-1.5 [&_ol]:mt-3 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mt-3 [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:pl-5">
        <p className="font-cond text-sm font-bold uppercase tracking-[0.24em] text-cheese">The {name} app</p>
        <h1 className="mt-2 font-display text-5xl uppercase leading-none tracking-wide text-cream">Delete your account</h1>

        <h2>In the app</h2>
        <ol>
          <li>Open the app.</li>
          <li>Go to Account.</li>
          <li>Tap Delete account.</li>
        </ol>
        <p>It is deleted straight away, and the app signs you out.</p>

        <h2>Without the app</h2>
        <p>
          Call us on{' '}
          <a href={CALL_ONLY_LINE.tel} className="text-cheese underline underline-offset-4">{CALL_ONLY_LINE.display}</a> from
          the number you signed in with, or email{' '}
          <a href={`mailto:${BUSINESS.email}`} className="text-cheese underline underline-offset-4">{BUSINESS.email}</a>. We’ll
          delete it within 30 days.
        </p>

        <h2>What is deleted</h2>
        <ul>
          <li>Your number and name.</li>
          <li>Your invite code.</li>
          <li>Your saved addresses.</li>
          {/* OWNER-CHECK: new line 2026-12-08 (profile: birthday and work). Changed 2026-12-09 (the quiz). */}
          <li>Your birthday, your type of work and what you study, if you saved them.</li>
          <li>Your quiz rounds.</li>
          {/* OWNER-CHECK: changed 2026-12-08 (owner decision, rewards app D10): a phone's scrambled code can stay (What
              we keep), so this line no longer says every phone record goes. Was: "The phones you signed in on, and
              your sign-in codes. You are signed out everywhere." */}
          <li>
            Your sign-ins and sign-in codes, and the phones you signed in on (except the scrambled code we keep, below). You
            are signed out everywhere.
          </li>
          <li>Any Cheese Cash you had left.</li>
        </ul>

        <h2>What we keep</h2>
        <ul>
          <li>
            Your order records, with the name, number and address on them, for the shop’s sales and tax records, for as long
            as the law needs them.
          </li>
          <li>Your Cheese Cash history, with no number or name on it.</li>
          {/* OWNER-CHECK: changed 2026-12-08, matches the privacy policy: the one-gift-a-year rule reads the gift's date.
              Changed again 2026-12-08 (owner decision): the app on the phone too, so the welcome gift can't be claimed
              twice. No "can't be turned back into your number": the number's code stays on the deleted account's row,
              which still links to the order records kept above. The number's code also serves the birthday, invite and
              Spin & Win limits, hence "the rules of our app rewards". */}
          <li>
            Scrambled codes of your phone number and of the app on your phone, so the welcome gift can’t be claimed twice,
            and the dates of any welcome or birthday gift, so a birthday gift comes at most once a year. We use these codes
            only for the rules of our app rewards. We keep them while our app rewards run.
          </li>
          <li>Copies in our nightly backups, which are deleted within 30 days.</li>
        </ul>

        <p>
          More in our{' '}
          <Link href="/privacy#app" className="text-cheese underline underline-offset-4">privacy policy</Link>.
        </p>
      </main>
      <SiteFooter />
    </>
  );
}
