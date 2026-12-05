// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import {
  addDays,
  balances,
  claimEndsAt,
  ClaimReferralRequestSchema,
  isClaimOpen,
  lotStates,
  monthKey,
  referralEarnedInMonth,
  shareEndsAt,
  type Friend,
  type FriendStatus,
  type LedgerEntry,
  type LotState,
  type ClaimReferralResponse,
  type ReferralResponse,
  type RewardSettings,
} from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import { fail } from '../errors';
import { customerByCode, lockCustomer } from '../repo/customers';
import { invitesSince, referralOfFriend, referralsOfInviter, type Referral } from '../repo/referrals';
import { requireSession } from '../repo/sessions';
import { loadWallet } from '../repo/wallet';
import { branchSettings, referralLink, requireCode } from './common';
import { parseInput } from './util';

/** What a referral lot paid: its amount less any reversal or correction taking it back (spending does not count). */
function earnedOf(lot: LotState, entries: readonly LedgerEntry[]): number {
  const takenBack = entries
    .filter((e) => e.lotId === lot.lotId && (e.kind === 'correction' || (e.kind === 'reversal' && e.amountCents < 0)))
    .reduce((sum, e) => sum + e.amountCents, 0);
  return Math.max(0, lot.originalCents + takenBack);
}

function friendView(
  r: Referral & { friendName: string | null },
  wallet: { lots: readonly LotState[]; entries: readonly LedgerEntry[] },
  now: Date,
  settings: RewardSettings,
): Friend {
  const mine = wallet.lots.filter((l) => l.bucket === 'referral' && l.refs.friendId === r.friendId);
  const award = mine.find((l) => l.refs.reason === 'friend_first_order');
  const earningUntil = r.firstDeliveredAt === null ? null : shareEndsAt(r.firstDeliveredAt, settings);
  let status: FriendStatus;
  if (r.status === 'blocked') status = 'blocked';
  else if (r.status === 'held') status = 'held';
  else if (r.firstDeliveredAt === null) status = 'no_order';
  else if (award !== undefined && award.status === 'pending') status = 'pending';
  else status = earningUntil !== null && now.getTime() < earningUntil.getTime() ? 'earning' : 'ended';
  return {
    id: r.id,
    name: r.friendName ?? 'A friend',
    status,
    earnedCents: mine.reduce((sum, lot) => sum + earnedOf(lot, wallet.entries), 0),
    availableOn: status === 'pending' && award !== undefined ? award.availableAt.toISOString() : null,
    earningUntil: status === 'earning' || status === 'pending' ? (earningUntil?.toISOString() ?? null) : null,
    shareBps: settings.referralShareBps.regular,
    claimEndsAt: r.firstDeliveredAt === null && r.status === 'active' ? claimEndsAt(r.claimedAt, settings).toISOString() : null,
  };
}

/** GET referral: the customer's link, the friends who joined through it, and the month's cap. */
export async function referral(ctx: HandlerContext): Promise<ReferralResponse> {
  const { customer } = await requireSession(ctx);
  const settings = await branchSettings(ctx);
  const code = requireCode(customer);
  const wallet = await loadWallet(ctx.db, customer.id, ctx.now, settings);
  const lots = lotStates(wallet.entries, ctx.now, wallet.activity.expiresAt);
  const friends = (await referralsOfInviter(ctx.db, customer.id)).map((r) =>
    friendView(r, { lots, entries: wallet.entries }, ctx.now, settings),
  );
  const bal = balances(wallet.entries, ctx.now, wallet.activity.expiresAt);
  return {
    code,
    link: referralLink(ctx.config, code),
    friends,
    totals: {
      earnedCents: friends.reduce((sum, f) => sum + f.earnedCents, 0),
      pendingCents: bal.buckets.referral.pendingCents,
      monthEarnedCents: referralEarnedInMonth(wallet.entries, monthKey(ctx.now)),
      monthCapCents: settings.referralMonthlyCapCents,
    },
  };
}

/**
 * POST referral/claim: a new customer joins through a friend's link. One inviter per friend, one level only, never
 * one's own link, never the link of someone who joined through yours (two new customers cannot pay each other), only
 * before the phone's first delivered app order on any account it had (a deleted and re-made account is not new), and
 * never a phone that already has an order of any kind on the shop's website (web_orders). The claim holds 30 days;
 * once it lapses unused, another link can be claimed. Whether it pays is decided at the first delivered order (same
 * phone, device or address: blocked; same network or a burst of invites: held for the owner).
 */
export async function referralClaim(ctx: HandlerContext, input: EndpointInput): Promise<ClaimReferralResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(ClaimReferralRequestSchema, input.body);
  const { now } = ctx;
  return ctx.db.tx(async (db) => {
    const settings = await branchSettings({ ...ctx, db });
    if (!settings.rewardsEnabled || !settings.referEnabled) fail('conflict', 'Invites are switched off right now.');
    const friend = await lockCustomer(db, session.customer.id);
    const inviter = await customerByCode(db, body.code.toUpperCase());
    if (inviter === null) fail('not_found', 'That invite link is not valid.');
    if (inviter.id === friend.id) fail('bad_request', 'That is your own link. Share it with a friend.');
    const current = await referralOfFriend(db, friend.id, true);
    // The same link again while its claim is open: the same answer (a retry, or the app reading the referrer twice).
    if (current !== null && current.inviterId === inviter.id && current.firstOrderId === null && isClaimOpen(current.claimedAt, now, settings)) {
      return { inviterName: inviter.name, claimEndsAt: claimEndsAt(current.claimedAt, settings).toISOString() };
    }
    // Anyone who ever ordered from the shop's website (any status, on this phone) is not a new customer.
    const shopOrders = await db.query('SELECT 1 FROM web_orders WHERE customer_phone = $1 LIMIT 1', [friend.phone]);
    if (shopOrders.length > 0) fail('conflict', 'Invites are for new customers.');
    const delivered = await db.query(
      `SELECT 1 FROM rw_app_orders o JOIN rw_customers c ON c.id = o.customer_id
        WHERE c.phone_hash = $1 AND o.delivered_at IS NOT NULL LIMIT 1`,
      [friend.phoneHash],
    );
    if (delivered.length > 0) fail('conflict', 'Invites are for new customers.');
    const reverse = await db.query('SELECT 1 FROM rw_referrals WHERE friend_id = $1 AND inviter_id = $2 LIMIT 1', [inviter.id, friend.id]);
    if (reverse.length > 0) fail('conflict', 'Your friend joined through your link, so you cannot join through theirs.');
    if (current !== null && (current.firstOrderId !== null || isClaimOpen(current.claimedAt, now, settings))) {
      fail('conflict', 'You already joined through a link.');
    }
    const invites = await invitesSince(db, inviter.id, addDays(now, -1), now);
    await db.query(
      `INSERT INTO rw_referrals (code, inviter_id, friend_id, claimed_at, status, hold_reasons, invites_last_day)
       VALUES ($1, $2, $3, $4, 'active', '[]'::jsonb, $5)
       ON CONFLICT (friend_id) DO UPDATE SET code = EXCLUDED.code, inviter_id = EXCLUDED.inviter_id,
         claimed_at = EXCLUDED.claimed_at, status = 'active', hold_reasons = '[]'::jsonb, invites_last_day = EXCLUDED.invites_last_day`,
      [body.code.toUpperCase(), inviter.id, friend.id, now, invites],
    );
    return { inviterName: inviter.name, claimEndsAt: claimEndsAt(now, settings).toISOString() };
  });
}
