// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/** The SMS backup's sender. Launch ships none that sends (D7: WhatsApp sign-in only; free only, no gateway chosen). */
export interface SmsProvider {
  /** Sends one text. Resolves false when the provider refused it. */
  send(toE164: string, text: string): Promise<boolean>;
  /** False when this provider can never send (NullSmsProvider): SMS sign-in is then off whatever the config says. */
  readonly available?: boolean;
}

/** The production provider while there is no SMS gateway: sends nothing, and says so. */
export class NullSmsProvider implements SmsProvider {
  readonly available = false;

  send(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/** True under a test runner (Vitest sets VITEST; test runs set NODE_ENV=test). Never true in the Worker. */
function underTest(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env !== undefined && (env.VITEST === 'true' || env.NODE_ENV === 'test');
}

/**
 * Keeps what would have been sent, for tests and local runs. It reports every text as sent, so outside a test run it
 * would tell customers a code was sent when nothing was: constructing it there throws (at start-up, where the site
 * wires its provider).
 */
export class StubSmsProvider implements SmsProvider {
  readonly sent: { to: string; text: string }[] = [];

  constructor() {
    if (!underTest()) throw new Error('StubSmsProvider is for tests only: wire NullSmsProvider (or a real gateway) instead');
  }

  send(toE164: string, text: string): Promise<boolean> {
    this.sent.push({ to: toE164, text });
    return Promise.resolve(true);
  }
}
