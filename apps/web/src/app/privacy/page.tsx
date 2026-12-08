import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader, SiteFooter } from '@/components/SiteChrome';
import { CALL_ONLY_LINE } from '@/lib/app-facts';
import { BUSINESS } from '@/lib/business';
import { orderLine, orderWhatsappUrl } from '@/lib/shop-facts';
import { getShopFacts, requireStoredFacts } from '@/lib/site-facts';

/**
 * The privacy policy (26 Oct 2026, the user: "Add a short privacy policy page to cheeseoclock.net"): what an order
 * collects and why, the Meta Pixel and Google Analytics (Vercel Analytics until 27 Oct 2026), and how to have it deleted (#delete, also the data deletion
 * instructions for the shop's Meta app). Built once like /_not-found: the header and footer read the shop's details.
 * Not in the sitemap, so the routes golden is unchanged.
 *
 * 6 Dec 2026 (launch decision D10): #app covers the shop's Android app — the WhatsApp sign-in message, what it
 * keeps and where, and deleting the account (/delete-account has the steps). The operator named above is unchanged.
 *
 * 8 Dec 2026 (onboarding spec 5.2): #app says what "About you" keeps (the name in English letters, and if given the
 * birthday's day and month and the kind of work), why, who sees it and how to change or remove it; the app is for
 * people 18 and over, matching its Google Play target age.
 *
 * 8 Dec 2026 (owner decision, rewards app D10): deleting the account keeps scrambled codes of the phone number and of
 * the app on the phone (the keyed hashes the welcome check reads, never the number or the install id), so the welcome
 * gift can't be claimed twice, kept while the app's rewards run.
 */
export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: 'Privacy policy',
  description: 'What we collect when you order, why, who sees it, and how to have it deleted.',
  alternates: { canonical: '/privacy' },
};

// The 8 Dec lines (About you, 18 and over, what Delete account keeps). Moves with lib/app-pages.test.ts.
const UPDATED = '9 December 2026';

export default async function PrivacyPage() {
  await requireStoredFacts();
  const shop = await getShopFacts();
  const line = orderLine(shop);
  const name = shop.profile.name;
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-2xl px-4 py-12 text-cream/80 [&_h2]:mt-8 [&_h2]:font-cond [&_h2]:text-xl [&_h2]:font-bold [&_h2]:uppercase [&_h2]:tracking-wide [&_h2]:text-cream [&_li]:mt-1.5 [&_p]:mt-3 [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:pl-5">
        <p className="font-cond text-sm font-bold uppercase tracking-[0.24em] text-cheese">Last updated {UPDATED}</p>
        <h1 className="mt-2 font-display text-5xl uppercase leading-none tracking-wide text-cream">Privacy policy</h1>
        <p>
          {name} makes and delivers food in DHA and Clifton, Karachi, and is run by {BUSINESS.legalName}. This page says
          what we collect when you use{' '}
          <Link href="/" className="text-cheese underline underline-offset-4">cheeseoclock.net</Link> or{' '}
          <a href="#app" className="text-cheese underline underline-offset-4">our app</a>, or order from us, why, and how to
          have it deleted. We don’t sell your details to anyone.
        </p>

        <h2>What we collect</h2>
        <ul>
          <li>
            <strong className="text-cream">Your order:</strong> what you ordered, your name, mobile number, and for a
            delivery your address, area, any directions and, if you choose to share it, a map pin.
          </li>
          <li>
            <strong className="text-cream">Your Instagram or Facebook name</strong>, only if you give it (for example for
            the Buy 1 Get 1 tag-us offer).
          </li>
          <li>
            <strong className="text-cream">If you message us on WhatsApp:</strong> your WhatsApp number and name, when
            you wrote, and which of our ads brought you, if one did. Not what you wrote: your messages stay in WhatsApp.
            We may reply once a day with your own order link, which fills in your name and number at checkout. If you
            order in the chat, the details you give there (address, name, a note) are kept with your order, as on the
            website, and we message you there as it is confirmed and sent out.
          </li>
          <li>
            <strong className="text-cream">On your phone only:</strong> if you tick “Remember my details”, your name,
            number and address are kept in your browser for next time. Your area choice and cart are kept there too. We
            never see these until you order.
          </li>
          <li>
            <strong className="text-cream">How the site is used:</strong> pages visited and steps like “added to cart”,
            through Google Analytics and the Meta Pixel (both below).
          </li>
        </ul>

        <h2>Why we use it</h2>
        <ul>
          <li>To make your order, deliver it, and call you about it (for example to confirm a new number or an address).</li>
          <li>To show you the order’s progress on its tracking page.</li>
          <li>To keep the shop’s sales and tax records.</li>
          <li>To see which of our ads lead to orders, so we spend less on ads that don’t work.</li>
        </ul>

        <h2>Google Analytics</h2>
        <p>
          The site uses Google Analytics to count visits, the pages seen and the steps of an order (added to cart,
          checkout opened, order placed). It never receives your name, number or address, and nothing is sent from an
          order’s tracking page. Google Analytics sets its own cookies (named _ga) to tell one visit from the next; you
          can block them in your browser or with{' '}
          <a
            href="https://tools.google.com/dlpage/gaoptout"
            className="text-cheese underline underline-offset-4"
            rel="noopener noreferrer"
            target="_blank"
          >
            Google’s opt-out add-on
          </a>
          .
        </p>

        <h2>Meta (Facebook, Instagram and WhatsApp)</h2>
        <p>
          The site uses the Meta Pixel and Meta’s Conversions API. They tell Meta when someone visits, adds to the cart,
          starts checkout or orders, so Meta can measure our ads. With an order we send your phone number and name only
          in a scrambled (hashed) form that cannot be read back, plus the order’s value. We do the same for an order you
          place at the shop, by phone or on WhatsApp when you give us your number. Meta may set its own cookies;
          you can limit this in your Facebook and Instagram ad settings or by blocking cookies in your browser.
        </p>

        <h2>Who sees it</h2>
        <ul>
          <li>Our staff and riders, to make and deliver your order.</li>
          <li>The companies that host the website and its database, only to run it for us.</li>
          <li>Google and Meta, as described above.</li>
        </ul>

        <h2>How long we keep it</h2>
        <p>
          Orders stay in our records for as long as the law needs them for sales and tax. Your saved details stay on your
          phone until you tap “Forget saved details” at checkout or clear your browser.
        </p>

        <h2 id="delete">Deleting your data</h2>
        <p>
          To see or delete what we hold about you, email{' '}
          <a href={`mailto:${BUSINESS.email}`} className="text-cheese underline underline-offset-4">{BUSINESS.email}</a>{' '}
          or send us a WhatsApp on{' '}
          <a href={orderWhatsappUrl(shop)} target="_blank" rel="noopener noreferrer" className="text-cheese underline underline-offset-4">
            {line.display}
          </a>{' '}
          with the number you ordered from. We’ll delete it within 30 days, except what the law makes us keep for tax.
          Details saved on your phone you can delete yourself with “Forget saved details” at checkout. For the app, see{' '}
          <Link href="/delete-account" className="text-cheese underline underline-offset-4">Delete your app account</Link>.
        </p>

        <h2 id="app">The {name} app</h2>
        <p>This part is about our Android app.</p>
        <ul>
          <li>
            <strong className="text-cream">Signing in:</strong> you send a WhatsApp message like “CHEESE 1234” from your own
            WhatsApp to {line.display}. WhatsApp (Meta) delivers it to us, and we read your number and WhatsApp name from it.
            We keep only a scrambled (hashed) copy of the code, not the message, and we send no reply. A code works for 5
            minutes. Once you are signed in, the app stays signed in for 90 days.
          </li>
          <li>
            <strong className="text-cream">What we keep:</strong> your number and name, the addresses you save, your app
            orders, your Cheese Cash history, and the friends you invite or who invited you. We also keep a scrambled
            (hashed) id of the app on your phone and of your internet address, to limit sign-in tries and to give each
            welcome gift only once.
          </li>
          {/* OWNER-CHECK: new 2026-12-08. Changed 2026-12-09 (the quiz): what a student studies, and the quiz rounds. */}
          <li>
            <strong className="text-cream">About you:</strong> your name, in English letters, as we print it on your
            orders. If you choose to add them, your birthday (day and month only, never the year) for the birthday gift,
            the kind of work you do, and, if you are a student, what you study (your level and group, such as Inter
            Pre-Medical), which picks the subjects of your quiz in the app. We only count how many customers do each kind of
            work, so we can plan deals: nobody is shown offers based on their answer. If you play the quiz, we keep
            your rounds (the questions asked, your answers and your score) to count your tries and give the extra spin.
            Only {name} sees these; they are not shared with Meta, Google or anyone else. You can change your name,
            birthday, work or what you study, or remove the birthday, work or what you study, any time in Account. They
            stay until you remove them or delete your account.
          </li>
          <li>
            <strong className="text-cream">On your phone:</strong> the app keeps its sign-in key in Android’s secure storage,
            its own install id, and your language and light or dark choice.
          </li>
          <li>
            <strong className="text-cream">Your app orders</strong> go to the shop’s till like a website order: our staff and
            riders see your name, number and address.
          </li>
          <li>
            <strong className="text-cream">Where it is kept:</strong> with Cloudflare, which runs the website and the app’s
            server, and Supabase in Singapore, which holds the database.
          </li>
          <li>
            <strong className="text-cream">No ads, analytics or location:</strong> the app shows no ads, has no analytics or
            tracking, and never asks where you are.
          </li>
        </ul>
        {/* OWNER-CHECK: new 2026-12-08 (birthday and work go; the date of a birthday gift stays in the ledger with the
            scrambled number, because the one-gift-in-365-days rule reads it, so the policy has to say so). Changed
            2026-12-08 (owner decision): the scrambled codes of the phone number and of the app on the phone, so the
            welcome gift can't be claimed twice, kept while the app's rewards run. No "can't be turned back into your
            number": the number's code stays on the deleted account's row, which still links to the order records kept
            above. The number's code also serves the birthday, invite and Spin & Win limits, hence "the rules of our app
            rewards". */}
        <p>
          To delete your account, open the app and go to Account, then Delete account. Your number, name, birthday, work,
          what you study, quiz rounds, invite code, saved addresses and sign-ins are deleted straight away, and any Cheese Cash left is lost. We keep
          your order records, with the name, number and address on them, for the shop’s sales and tax records, and your
          Cheese Cash history, with no number or name on it. We also keep scrambled codes of your phone number and of the
          app on your phone, so the welcome gift can’t be claimed twice, and the dates of any welcome or birthday gift, so
          a birthday gift comes at most once a year. We use these codes only for the rules of our app rewards. We keep
          them while our app rewards run. Copies in our nightly backups are deleted within 30 days. No app? Call us on{' '}
          <a href={CALL_ONLY_LINE.tel} className="text-cheese underline underline-offset-4">{CALL_ONLY_LINE.display}</a> or
          email{' '}
          <a href={`mailto:${BUSINESS.email}`} className="text-cheese underline underline-offset-4">{BUSINESS.email}</a>. The
          steps are on{' '}
          <Link href="/delete-account" className="text-cheese underline underline-offset-4">Delete your app account</Link>.
        </p>

        <h2>Children</h2>
        {/* OWNER-CHECK: new 2026-12-08 (owner decision 6: the app's Google Play target age is 18+) */}
        <p>The app is for people 18 and over. The site isn’t meant for children under 13, and we don’t knowingly collect their details.</p>

        <h2>Changes</h2>
        <p>If this policy changes, this page will say so and show the new date at the top.</p>
      </main>
      <SiteFooter />
    </>
  );
}
