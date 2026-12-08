// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import type { ServerConfig } from './config';
import type { Db } from './db';
import type { QuizBank } from './quiz/engine';
import type { ShopPolicy } from './shop-policy';
import type { SmsProvider } from './sms';

/** What the HTTP layer knows about the caller. Raw values: the server hashes them before anything is stored. */
export interface RequestAuth {
  /** The `Authorization: Bearer` token, if any. */
  token: string | null;
  /**
   * The client's address: Cloudflare's `cf-connecting-ip` header (set by Cloudflare, the client cannot forge it), or
   * null when it is missing. Never `x-forwarded-for`: behind Cloudflare the client can send its own, and the per-network
   * sign-in limits would be bypassed by changing it.
   */
  ip: string | null;
}

/**
 * Who is acting as the owner (launch decision D8).
 * - `dashboard`: a login of the shop website's /dashboard with the owner role. The site checks that role (requireUser,
 *   role === 'owner') before it builds this actor; the server trusts it as such and records `dash:<dashLoginId>`.
 * - `app`: an owner session in the app (a phone on ServerConfig.ownerPhones; that list is empty in production).
 */
export type OwnerActor = { kind: 'dashboard'; dashLoginId: string; name: string } | { kind: 'app'; customerId: string };
export type DashboardOwner = Extract<OwnerActor, { kind: 'dashboard' }>;

/** A sanitized error for logs: no phone numbers, tokens or codes (see `safeError`). */
export interface SafeError {
  name: string;
  /** The Postgres SQLSTATE or another short code, when the error has one. */
  code: string | null;
  message: string;
  stack: string | null;
}

/** What the server reports to the site's log (console.error in the Worker). Never a phone, token or code. */
export type ServerLogEvent =
  /** A handler threw something that is not a planned refusal: the caller got 500 'internal'. */
  | { kind: 'unexpected_error'; endpoint: string; error: SafeError }
  /** A handler's answer failed the contract's response schema: the caller got 500 'internal'. */
  | { kind: 'response_invalid'; endpoint: string; issues: string[] }
  /** The rewards tables are missing or older than the code: the caller got 503 'unavailable'. */
  | { kind: 'schema_unavailable'; endpoint: string; found: number | null; required: number }
  /** A nightly step failed for one order or customer; the job went on with the rest. */
  | { kind: 'job_error'; job: 'reconcile' | 'nightly'; ref: string; error: SafeError };

/** Everything a handler may use. `now` is passed in: handlers never read the clock. */
export interface HandlerContext {
  db: Db;
  now: Date;
  /** The shop's own ordering rules: its menu, heartbeat, zones and pricing (the site implements it). */
  shop: ShopPolicy;
  auth: RequestAuth;
  config: ServerConfig;
  sms: SmsProvider;
  /** Spin draws; a number in [0, 1). Defaults to crypto randomness. */
  random?: () => number;
  /** The daily quiz's questions. Defaults to rw_quiz_questions (repo/quiz-bank.ts); tests pass a small one. */
  quizBank?: QuizBank;
  /**
   * Set only by the website's dashboard, after it checked the owner role (D8): owner endpoints then act as this
   * dashboard login. Only the `dashboard` kind is honoured here; an app owner is always proven by its session.
   */
  owner?: OwnerActor;
  /** Where unexpected failures are reported (the Worker's console.error with a request id). Never gets a phone, token or code. */
  log?: (event: ServerLogEvent) => void;
}

/** A handler's input: path parameters, the JSON body, and the Idempotency-Key header. */
export interface EndpointInput {
  params?: Readonly<Record<string, string>>;
  body?: unknown;
  idempotencyKey?: string | null;
}
