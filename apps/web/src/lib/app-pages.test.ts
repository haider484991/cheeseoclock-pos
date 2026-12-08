/**
 * The website's public pages for the shop's Android app (launch decisions D9 and D10), rendered as Next serves them
 * with no database (a build): the privacy policy's #app section, /delete-account (Google Play's account deletion
 * page), a friend's invite link /r/<code> (format check only, never looked up, never indexed), Android's
 * /.well-known/assetlinks.json from the Worker setting, and the sitemap (the deletion page in, invite links out).
 *
 * The certificate fingerprints here are made at run time.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderServer } from './__fixtures__/render-pages';

vi.mock('@/lib/db', () => ({
  sql: () => {
    throw new Error('DATABASE_URL is not configured');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

// The pages are JSX compiled for React in scope (as Next does it): give the test the same.
const React = await import('react');
(globalThis as { React?: unknown }).React = React;

const privacy = await import('@/app/privacy/page');
const deletion = await import('@/app/delete-account/page');
const invite = await import('@/app/r/[code]/page');
const assetlinksRoute = await import('@/app/.well-known/assetlinks.json/route');
const sitemap = await import('@/app/sitemap');
const { APP_PACKAGE, CALL_ONLY_LINE, assetLinks, certFingerprints, playStoreUrl, referralCodeOf } = await import('./app-facts');

const PLAY = 'https://play.google.com/store/apps/details?id=net.cheeseoclock.app';

/** What a reader sees: tags out, the entities React writes decoded. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, '’')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');
}

const invitePage = (code: string) => renderServer(React.createElement(invite.default, { params: { code } }));

const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));

function fingerprint(): string {
  return randomBytes(32).toString('hex').toUpperCase().match(/.{2}/g)!.join(':');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the privacy policy covers the app (#app)', () => {
  it('says what the app keeps and why, the WhatsApp sign-in, where it is kept, and how to delete it', async () => {
    const html = await renderServer(React.createElement(privacy.default));
    const seen = text(html);
    expect(seen).toContain('Last updated 8 December 2026');
    expect(html).toContain('id="app"');
    for (const words of [
      'This part is about our Android app.',
      '“CHEESE 1234”',
      'we send no reply',
      'A code works for 5 minutes',
      'the app stays signed in for 90 days',
      'Cloudflare',
      'Supabase in Singapore',
      'no ads, has no analytics or tracking, and never asks where you are',
      'Account, then Delete account',
      'for the shop’s sales and tax records',
      // What Delete account keeps (owner decision, 8 Dec 2026): the keyed hashes the welcome check reads.
      'scrambled codes of your phone number and of the app on your phone, so the welcome gift can’t be claimed twice',
      'We use these codes only for the rules of our app rewards.',
      'We keep them while our app rewards run.',
    ]) {
      expect(seen, words).toContain(words);
    }
    // Never again: the number's code stays on the deleted account's row, which still links to the kept order records.
    expect(seen).not.toContain('turned back into your number');
    expect(hrefs(html)).toContain('/delete-account');
    // The operator named at the top is unchanged.
    expect(seen).toContain('Saaz Global');
  });

  it('the call-only line is a tel: link and never a WhatsApp link', async () => {
    for (const page of [privacy.default, deletion.default]) {
      const html = await renderServer(React.createElement(page));
      const links = hrefs(html);
      expect(links).toContain(CALL_ONLY_LINE.tel);
      expect(links.filter((h) => /923312188295|03312188295/.test(h) && !h.startsWith('tel:'))).toEqual([]);
      expect(CALL_ONLY_LINE).toEqual({ display: '0331 2188295', tel: 'tel:+923312188295' });
    }
  });
});

describe('/delete-account (Google Play’s account deletion page)', () => {
  it('gives the in-app steps, a way without the app, what is deleted and what is kept', async () => {
    const html = await renderServer(React.createElement(deletion.default));
    const seen = text(html);
    for (const words of [
      'Delete your account',
      'Open the app',
      'Go to Account',
      'Tap Delete account',
      'Without the app',
      CALL_ONLY_LINE.display,
      'What is deleted',
      'What we keep',
      // A phone's scrambled code can stay, so "the phones you signed in on" are deleted with that exception.
      'Your sign-ins and sign-in codes, and the phones you signed in on (except the scrambled code we keep, below). You are signed out everywhere.',
      'Scrambled codes of your phone number and of the app on your phone, so the welcome gift can’t be claimed twice',
      'We use these codes only for the rules of our app rewards.',
      'We keep them while our app rewards run.',
    ]) {
      expect(seen, words).toContain(words);
    }
    expect(seen).not.toContain('turned back into your number');
    expect(hrefs(html)).toContain('/privacy#app');
    expect(deletion.metadata.alternates?.canonical).toBe('/delete-account');
    expect(deletion.dynamic).toBe('force-static');
  });
});

describe('/r/<code>: a friend’s invite link', () => {
  it('shows a valid code and sends it to Play for the app’s install referrer', async () => {
    const html = await invitePage('ali250');
    const seen = text(html);
    expect(seen).toContain('Get the app');
    expect(seen).toContain('Your friend’s invite code: ALI250');
    expect(hrefs(html)).toContain(`${PLAY}&referrer=coc_ref%3DALI250`);
    expect(hrefs(html)).toContain('/menu');
  });

  it('a link with no valid code still offers the app, without a code (never a 404, never looked up)', async () => {
    for (const code of ['x', 'ALI-250', '%E0%A4%A', 'A'.repeat(17), "ALI250'--", '']) {
      const html = await invitePage(code);
      expect(text(html), code).not.toContain('invite code');
      expect(hrefs(html), code).toContain(PLAY);
      expect(html, code).not.toContain('referrer=');
    }
  });

  it('is never indexed, rendered per request, and says no offer', async () => {
    expect(invite.dynamic).toBe('force-dynamic');
    expect(invite.metadata.robots).toMatchObject({ index: false, follow: false, googleBot: { index: false, follow: false } });
    const src = readFileSync(new URL('../app/r/[code]/page.tsx', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from '@\/lib\/(db|rewards)/);
    // The page's own words (the site's header and footer are the same on every page).
    const main = /<main[\s\S]*<\/main>/.exec(await invitePage('ALI250'))?.[0] ?? '';
    expect(text(main)).toContain('Get the app');
    expect(text(main)).not.toMatch(/Rs\s?\d|%|free|off\b|cash|earn|reward/i);
  });

  it('reads codes as the rewards tables and the app do: 4-16 letters and digits, upper case', () => {
    expect(referralCodeOf('ali250')).toBe('ALI250');
    expect(referralCodeOf(' SARA1 ')).toBe('SARA1');
    expect(referralCodeOf('ABCD')).toBe('ABCD');
    expect(referralCodeOf('A'.repeat(16))).toBe('A'.repeat(16));
    for (const bad of ['ABC', 'A'.repeat(17), 'ALI_250', 'ALI 250', '%E0%A4%A', null, undefined]) expect(referralCodeOf(bad), String(bad)).toBeNull();
    expect(playStoreUrl(null)).toBe(PLAY);
    expect(playStoreUrl('ALI250')).toBe(`${PLAY}&referrer=coc_ref%3DALI250`);
  });
});

describe('/.well-known/assetlinks.json (Android App Links)', () => {
  it('lists the app with every fingerprint from ANDROID_APP_CERT_SHA256', async () => {
    const a = fingerprint();
    const b = fingerprint().replace(/:/g, '').toLowerCase();
    vi.stubEnv('ANDROID_APP_CERT_SHA256', ` ${a} , ${b},not-a-fingerprint, ${a}`);
    const res = assetlinksRoute.GET();
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const body = (await res.json()) as unknown;
    expect(body).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: APP_PACKAGE,
          sha256_cert_fingerprints: [a, b.toUpperCase().match(/.{2}/g)!.join(':')],
        },
      },
    ]);
    expect(APP_PACKAGE).toBe('net.cheeseoclock.app');
  });

  it('is an empty list while the setting is unset or holds no fingerprint', async () => {
    vi.stubEnv('ANDROID_APP_CERT_SHA256', '');
    expect(await assetlinksRoute.GET().json()).toEqual([]);
    vi.stubEnv('ANDROID_APP_CERT_SHA256', 'nonsense, 12:34');
    expect(await assetlinksRoute.GET().json()).toEqual([]);
    expect(assetLinks(undefined)).toEqual([]);
    expect(certFingerprints(undefined)).toEqual([]);
  });
});

describe('the sitemap', () => {
  it('lists /delete-account once and never an invite link', () => {
    const urls = sitemap.default().map((e) => e.url);
    expect(urls.filter((u) => u.endsWith('/delete-account'))).toEqual(['https://www.cheeseoclock.net/delete-account']);
    expect(urls.filter((u) => u.includes('/r/') || u.includes('.well-known'))).toEqual([]);
  });

  it('no page route ends in "app" (OpenNext would render the home page for it)', () => {
    for (const route of ['/delete-account', '/r/ALI250', '/privacy', '/.well-known/assetlinks.json']) expect(route).not.toMatch(/app\/?$/i);
  });
});
