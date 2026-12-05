// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * Hashing and randomness through Web Crypto (Node 20+ and Cloudflare Workers alike). Nothing secret is stored in
 * the clear: session tokens as SHA-256, codes, phones, devices, networks and addresses as HMACs under the server's
 * secret.
 */

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes: ArrayBuffer): string {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keys.set(secret, key);
  }
  return key;
}

async function hmac(secret: string, purpose: string, value: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(`${purpose}\u0000${value}`));
}

/** A keyed, purpose-bound hash (64 hex chars): what is stored for codes, phones, device ids, IPs and addresses. */
export async function keyedHash(secret: string, purpose: string, value: string): Promise<string> {
  return hex(await hmac(secret, purpose, value));
}

/** A bearer token derived from a server secret: 43 url-safe characters. */
export async function derivedToken(secret: string, purpose: string, value: string): Promise<string> {
  return base64url(await hmac(secret, purpose, value));
}

export function randomToken(bytes = 24): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}

/** `count` random decimal digits, without modulo bias. */
export function randomDigits(count: number): string {
  let out = '';
  while (out.length < count) {
    for (const b of crypto.getRandomValues(new Uint8Array(count * 2))) {
      if (b < 250 && out.length < count) out += String(b % 10);
    }
  }
  return out;
}

/** Equal-length strings compared in constant time. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * A UUID v7 (RFC 9562) for `at`: 48 bits of Unix milliseconds, then random bits. The shop's web_orders ids are v7
 * (its orders route uses uuidv7), so app orders sort with website orders by time.
 */
export function uuidV7(at: Date): string {
  const ms = at.getTime();
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('Bad time for a UUID');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let t = ms;
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
