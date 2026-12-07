/**
 * APP CREDIT (phase 2): the contract between the till and the site (shared-types web-bridge.ts). The till takes an app
 * order's Cheese Cash as any whole number of paisa above 0 (the rewards app can draw Rs 99.50); anything else reads as 0
 * (billed as today, flagged as a total that differs).
 */
import { describe, expect, it } from 'vitest';
import { readAppCreditCents, type BridgeHeartbeatBody, type TillFeature, type WebOrder } from '@cheeseoclock/shared-types';

describe('readAppCreditCents', () => {
  it('any whole number of paisa above 0, exactly: what the wallet was charged', () => {
    expect(readAppCreditCents({ appCreditCents: 20_000 })).toBe(20_000);
    expect(readAppCreditCents({ appCreditCents: 100 })).toBe(100);
    expect(readAppCreditCents({ appCreditCents: 9_950 })).toBe(9_950);
    expect(readAppCreditCents({ appCreditCents: 1 })).toBe(1);
  });

  it('absent, 0, negative, a fraction of a paisa or not a number: 0', () => {
    for (const appCreditCents of [undefined, null, 0, -100, 150.5, '20000', Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(readAppCreditCents({ appCreditCents }), String(appCreditCents)).toBe(0);
    }
    expect(readAppCreditCents({})).toBe(0);
  });

  it('a website order (no key) and the heartbeat word type-check as the till sends them', () => {
    const word: TillFeature = 'app_credit';
    const beat: BridgeHeartbeatBody = { acceptingOrders: true, deviceId: 'till-1', features: ['pickup', word] };
    expect(beat.features).toContain('app_credit');
    const order = { appCreditCents: 30_000 } satisfies Partial<WebOrder>;
    expect(readAppCreditCents(order)).toBe(30_000);
  });
});
