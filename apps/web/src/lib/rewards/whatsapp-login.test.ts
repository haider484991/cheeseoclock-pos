/**
 * The rewards app's WhatsApp sign-in in the shop's webhook (map s08): a "CHEESE 4821" text to the shop's own number is
 * checked by the rewards server. Sign-in traffic (verified, a repeat, a wrong code, rate limited) is swallowed: it never
 * reaches the inbox (wa_events), the ordering bot or the day's auto-reply, nothing is sent, and only the outcome is
 * logged. A code from a number that started no sign-in, a code too old to be live, and every code while the rewards
 * server fails (before the migration) go on as before, like every other message and a code to another number. Test
 * secrets are made at run time.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SHOP_FACTS } from '@/lib/shop-facts';

const db = vi.hoisted(() => ({ pg: null as unknown as { query: (t: string, v: unknown[]) => Promise<{ rows: unknown[] }> } }));
const rewards = vi.hoisted(() => ({
  calls: [] as Array<{ from: string; text: string; profileName: string | null }>,
  fail: null as Error | null,
  status: 'verified' as string,
}));
vi.mock('@/lib/db', () => ({
  sql: () => (strings: TemplateStringsArray, ...values: unknown[]) =>
    db.pg.query(strings.reduce((acc, s, i) => acc + (i > 0 ? `$${i}` : '') + s, ''), values).then((r) => r.rows),
  pgClient: () => {
    throw new Error('no rewards database in these tests');
  },
}));
vi.mock('@/lib/site-facts', () => ({ getShopFacts: async () => DEFAULT_SHOP_FACTS }));
vi.mock('@/lib/store-status', () => ({ getStoreStatus: async () => ({ acceptingOrders: true }) }));
vi.mock('@cheeseoclock/rewards-server', async (actual) => ({
  ...(await actual<typeof import('@cheeseoclock/rewards-server')>()),
  handleInboundAppLogin: async (_deps: unknown, from: string, text: string, _now: Date, profileName: string | null) => {
    rewards.calls.push({ from, text, profileName });
    if (rewards.fail) throw rewards.fail;
    return rewards.status === 'verified' ? { status: 'verified', phone: `+${from}` } : { status: rewards.status };
  },
}));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { appLoginMessage, APP_LOGIN_MAX_AGE_MS } = await import('./whatsapp-login');
const webhook = await import('@/app/api/whatsapp/webhook/route');

const SHOP_NUMBER_ID = '1356740797521773';
const appSecret = randomBytes(24).toString('hex');
const sign = (raw: string) => `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;

/** A customer's text as Meta sends it, to the shop's number unless `to` says otherwise. */
function text(o: { waId: string; id: string; body: string; at?: Date; to?: string }) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '1881791873188347',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '923009367865', phone_number_id: o.to ?? SHOP_NUMBER_ID },
              contacts: [{ profile: { name: 'Sana' }, wa_id: o.waId }],
              messages: [
                {
                  from: o.waId,
                  id: o.id,
                  timestamp: String(Math.floor((o.at ?? new Date()).getTime() / 1000)),
                  type: 'text',
                  text: { body: o.body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

async function post(body: unknown) {
  const raw = JSON.stringify(body);
  const res = await webhook.POST(
    new Request('https://site.test/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw) },
      body: raw,
    }),
  );
  return res.status;
}

const graph = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
/** The customer's own messages kept for the inbox (the bot's replies are rows too, direction 'bot'). */
const kept = async (waId: string) =>
  (await db.pg.query(`SELECT id FROM wa_events WHERE wa_id = $1 AND direction = 'in'`, [waId])).rows.length;

beforeAll(async () => {
  db.pg = new PGlite() as unknown as typeof db.pg;
  await (db.pg as unknown as PGlite).exec(readFileSync(new URL('../../../db/schema.sql', import.meta.url), 'utf8'));
  vi.stubGlobal('fetch', graph);
});

beforeEach(() => {
  process.env['META_APP_SECRET'] = appSecret;
  process.env['WHATSAPP_PHONE_NUMBER_ID'] = SHOP_NUMBER_ID;
  process.env['WHATSAPP_AUTO_REPLY'] = 'on';
  process.env['WHATSAPP_ACCESS_TOKEN'] = randomBytes(16).toString('hex');
  // The rewards server's own configuration (lib/rewards/context.ts); its database is never reached here (verify is a stand-in).
  process.env['REWARDS_HASH_SECRET'] = randomBytes(32).toString('base64url');
  rewards.calls = [];
  rewards.fail = null;
  rewards.status = 'verified';
  graph.mockReset();
  graph.mockImplementation(async () => Response.json({ messages: [{ id: `wamid.bot.${Math.random()}` }] }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('appLoginMessage', () => {
  const message = (over: Partial<Parameters<typeof appLoginMessage>[0]> = {}) => ({
    phoneNumberId: SHOP_NUMBER_ID,
    waId: '923001112233',
    profileName: 'Sana',
    kind: 'text',
    at: new Date(),
    text: 'Cheese 4821',
    ...over,
  });

  it('checks a code sent to the shop’s number and logs only the outcome', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const verify = vi.fn(async () => ({ status: 'verified' as const, phone: '+923001112233' }));
    const inbound = () => ({ db: {} as never, config: {} as never });
    expect(await appLoginMessage(message(), { shopPhoneNumberId: SHOP_NUMBER_ID, verify, inbound })).toBe(true);
    expect(verify).toHaveBeenCalledWith(expect.anything(), '923001112233', 'Cheese 4821', expect.any(Date), 'Sana');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('verified');
    expect(logged).not.toContain('923001112233');
    expect(logged).not.toContain('4821');
  });

  it('leaves every other message alone: other words, other kinds, another number, no number set', async () => {
    const verify = vi.fn();
    const deps = { shopPhoneNumberId: SHOP_NUMBER_ID, verify };
    expect(await appLoginMessage(message({ text: 'Mega box chahiye' }), deps)).toBe(false);
    expect(await appLoginMessage(message({ text: 'cheese 48210' }), deps)).toBe(false);
    expect(await appLoginMessage(message({ kind: 'image', text: null }), deps)).toBe(false);
    expect(await appLoginMessage(message({ phoneNumberId: '999' }), deps)).toBe(false);
    expect(await appLoginMessage(message(), { shopPhoneNumberId: null, verify })).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('swallows every outcome of a sign-in that is going on: a repeat, a wrong code, rate limited', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const inbound = () => ({ db: {} as never, config: {} as never });
    for (const status of ['duplicate', 'no_match', 'rate_limited'] as const) {
      const verify = vi.fn(async () => ({ status }));
      expect(await appLoginMessage(message(), { shopPhoneNumberId: SHOP_NUMBER_ID, verify, inbound }), status).toBe(true);
    }
  });

  it('hands the message back to the shop: no sign-in started, not a code, too old, a failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const inbound = () => ({ db: {} as never, config: {} as never });
    for (const status of ['no_challenge', 'not_a_code'] as const) {
      const verify = vi.fn(async () => ({ status }));
      expect(await appLoginMessage(message(), { shopPhoneNumberId: SHOP_NUMBER_ID, verify, inbound }), status).toBe(false);
    }
    const failing = vi.fn(async () => {
      throw new Error('database down for +923001112233');
    });
    const old = new Date(Date.now() - APP_LOGIN_MAX_AGE_MS - 1_000);
    expect(await appLoginMessage(message({ at: old }), { shopPhoneNumberId: SHOP_NUMBER_ID, verify: failing, inbound })).toBe(false);
    expect(failing).not.toHaveBeenCalled();
    expect(await appLoginMessage(message(), { shopPhoneNumberId: SHOP_NUMBER_ID, verify: failing, inbound })).toBe(false);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('923001112233');
  });
});

describe('the webhook with the sign-in first', () => {
  it('a code to the shop is checked, never kept, never answered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await post(text({ waId: '923004440001', id: 'wamid.code1', body: '  CHEESE 4821 ' }))).toBe(200);
    expect(rewards.calls).toEqual([{ from: '923004440001', text: 'CHEESE 4821', profileName: 'Sana' }]); // the webhook trims the text
    expect(await kept('923004440001')).toBe(0);
    expect(graph).not.toHaveBeenCalled();
  });

  it('a wrong code during a sign-in is swallowed too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rewards.status = 'no_match';
    expect(await post(text({ waId: '923004440006', id: 'wamid.code6', body: 'CHEESE 1111' }))).toBe(200);
    expect(await kept('923004440006')).toBe(0);
    expect(graph).not.toHaveBeenCalled();
  });

  it('a code from a number that started no sign-in reaches the shop as before', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rewards.status = 'no_challenge';
    expect(await post(text({ waId: '923004440007', id: 'wamid.code7', body: 'cheese 1500' }))).toBe(200);
    expect(rewards.calls).toHaveLength(1);
    expect(await kept('923004440007')).toBe(1);
  });

  it('when the rewards server fails (before the migration), the shop still sees the message', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    rewards.fail = new Error('rw_schema_version does not exist');
    expect(await post(text({ waId: '923004440002', id: 'wamid.code2', body: 'cheese4821' }))).toBe(200);
    expect(await kept('923004440002')).toBe(1);
  });

  it('an old code (a retry) is not checked and reaches the shop as before', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const at = new Date(Date.now() - 16 * 60_000);
    expect(await post(text({ waId: '923004440003', id: 'wamid.code3', body: 'CHEESE 1234', at }))).toBe(200);
    expect(rewards.calls).toEqual([]);
    expect(await kept('923004440003')).toBe(1);
  });

  it('other messages, and a code to another number, go on as before (kept, and answered by the auto-reply)', async () => {
    expect(await post(text({ waId: '923004440004', id: 'wamid.plain', body: 'Mega box chahiye, kitne ka hai?' }))).toBe(200);
    expect(await kept('923004440004')).toBe(1);
    expect(graph).toHaveBeenCalledTimes(1);
    expect(await post(text({ waId: '923004440005', id: 'wamid.other', body: 'CHEESE 4821', to: '111222333' }))).toBe(200);
    expect(await kept('923004440005')).toBe(1);
    expect(rewards.calls).toEqual([]);
  });
});
