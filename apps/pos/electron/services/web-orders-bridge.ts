import log from 'electron-log/main';
import { app, BrowserWindow } from 'electron';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AppDatabase } from '../db/connection.js';
import { getSyncConfig } from './sync-config.js';
import { nowIso } from '../db/repositories/base.js';
import { deleteSetting, getSettingRaw, setSetting } from '../db/repositories/settings-repo.js';
import {
  createBackupAsync,
  ensureBackupDir,
  removeDatabaseFiles,
  snapshotDatabaseAsync,
  stageRestoreFromPath,
} from './backup-service.js';
import { MenuPackageService, WebsiteNotReadyError, setMenuPackageService } from './menu-package-service.js';
import { DashboardPushService, setDashboardPushService } from './dashboard-push.js';
import { WebsiteCopyService, setWebsiteCopyService } from './website-copy-service.js';
import { readTillLink } from './till-link.js';
import { sealSecret } from './secret-seal.js';
import { SYNC_SNAPSHOT_KEYS } from '../db/repositories/sync-repo.js';
import { deliveryChargeItemForWebOrder } from '../db/repositories/delivery-zones-repo.js';
import { noDiscountOf } from '../db/repositories/category-repo.js';
import {
  createOrder,
  addOrderItem,
  applyDiscount,
  applyWebsiteDiscountParts,
  sendOrderToKitchen,
  findOrder,
  getOrderSnapshot,
  setOrderAppCredit,
} from '../db/repositories/order-repo.js';
import {
  createCustomer,
  createAddress,
  snapshotCustomerOntoOrder,
} from '../db/repositories/customer-repo.js';
import { printSpooler } from './print-spooler.js';
import {
  getWebBridgeConfig,
  isWebBridgeReady,
  CLOUD_BACKUP_INTERVALS_MS,
  describeShiftPause,
  getWebOrdersShiftPause,
  storeAcceptingOrders,
  storeHeartbeatBody,
  takingWebOrders,
  type WebBridgeConfig,
} from './web-bridge-config.js';
import { getReceiptBranding } from './printer-config.js';
import {
  ACK_RETRY_WINDOW_MS,
  WEBSITE_UNCONFIRMED_TTL_MS,
  deliveryPercentOf,
  isStaleWebOrder,
  pickupPercentOf,
} from './web-order-age.js';
import {
  listUnackedImports,
  markCancelledOnSite,
  markWebOrderAcked,
  recordPushedStatus,
  REFUND_TOLD,
} from '../db/repositories/web-order-imports-repo.js';
import { localSettingsStamp, settingsBlockFor } from './website-settings-block.js';
import { localShopStamp, shopBlockFor } from './website-shop-block.js';
import { onWebsiteSettingsChanged } from './website-settings-events.js';
import { readDeliveryFeeItemIds, readOnlineOptions } from '../db/business-settings-read.js';
import { websiteDiscountRule, websiteNeedsSettings, websiteNeedsShop } from '@cheeseoclock/pos-domain';
import { readAppCreditCents, readDiscountParts } from '@cheeseoclock/shared-types';
import { orderAlerts } from './order-alerts-hub.js';
import {
  CHUNKS_FORMAT,
  ChunksUnsupportedError,
  downloadChunkedCopy,
  uploadChunkedCopy,
  type BridgeApi,
} from './cloud-copy-chunks.js';
import { dumpDatabase, rebuildDatabase, type RowSink, type RowSource } from './cloud-copy-rows.js';
import {
  PUBLISHED_IMAGE_MAX_CHARS,
  categoryNeverDiscounted,
  compareSettingsStamp,
  compareShopStamp,
  feeItemsForBlock,
  isDeliveryChargeMenuItem,
  webAvailabilityOf,
} from '@cheeseoclock/shared-types';
import type {
  CloudBackupEntry,
  PhotoLeftOut,
  PublishMenuSummary,
  PublishMenuResult,
  PublishSettingsBody,
  PublishShopBody,
  PublishShopResult,
  PublishedMenu,
  PublishedMenuCategory,
  PublishedSettings,
  SettingsPublishStatus,
  SettingsStamp,
  ShopStamp,
  WebOrder,
  WebOrderStatus,
  WebsiteSettingsHeld,
  WebsiteShopAnswer,
  WebsiteShopHeld,
  WebOrdersShiftPause,
  OrderStatus,
} from '@cheeseoclock/shared-types';

/**
 * Web orders bridge — connects this POS to cheeseoclock.net.
 *
 * Inbound (every poll tick):
 *   1. GET {site}/api/bridge/orders → list of status='new' web orders
 *   2. For each: import locally (mode 'delivery', source 'web'), attach the
 *      customer (created/reused by phone), add items, send to kitchen so it
 *      lands on the Live Orders board, print a kitchen copy, then ACK.
 *      Idempotent via the web_order_imports table — a re-poll after a
 *      half-failed ack can't double-import.
 *   0. Before that GET: ask again for every imported order whose ack the
 *      website has not confirmed (acked_at, migration 0046). The ack's answer
 *      is checked, and recorded when it lands.
 *
 * Outbound (same tick):
 *   3. For every imported order whose POS status maps to a different
 *      web-facing status than we last pushed → POST .../status so the
 *      customer's tracking page moves. A website that answers it cancelled
 *      an order the till did not cancel raises the loud "website cancelled"
 *      card (reason 'cancelled_on_site').
 *
 * Also owns "Publish menu" — serializes the active menu (categories, items,
 * modifiers, tax rates, images) and PUTs it to the site — and the cloud
 * copies of the database (upload with a manifest, list from any PC, restore
 * with checksum verification).
 */

const MAX_IMPORT_ATTEMPTS = 5;
/**
 * How often the bridge checks the website for new orders + pushes status
 * updates. Fixed at 10s for a near-real-time feel regardless of the stored
 * pollIntervalMs (which has no UI and older installs left at 20s). Gentle
 * enough for the Neon/Vercel free tiers.
 */
const ORDER_POLL_MS = 10_000;
// The website closes itself 3 minutes after the last heartbeat, so once a
// minute is plenty. Every heartbeat is a database write on the site, and a
// write every 10 s kept the (free-tier) database awake around the clock.
const HEARTBEAT_MS = 60_000;
/**
 * A web order older than this when first seen is cancelled, not cooked. The
 * website expires unconfirmed orders on the same clock (UNCONFIRMED_ORDER_TTL_MS
 * in apps/web/src/lib/store-status.ts, mirrored in web-order-age.ts); this is
 * the till's own refusal in case a site deployed before that sweep hands one
 * over after a long outage.
 */
const MAX_IMPORT_AGE_MS = WEBSITE_UNCONFIRMED_TTL_MS;
/** At most this many unconfirmed orders are asked about per poll (the retry stops at the first failure anyway). */
const ACK_RETRY_BATCH = 25;
/**
 * Scheduled cloud backups: after any attempt (success or failure) wait at
 * least this long before trying again, so a failing upload does not retry on
 * every 10s tick. Manual uploads from Settings are not throttled.
 */
const CLOUD_BACKUP_RETRY_MS = 60 * 60_000;
/**
 * The one-blob upload cap of a website that predates chunked copies: its
 * schema allows 4,000,000 base64 characters, exactly 3,000,000 gzip bytes.
 * Only the fallback path needs it — chunked copies have no size limit.
 */
const CLOUD_BACKUP_MAX_GZ_BYTES = 3_000_000;
/** The bridge's writes are attributed to this synthetic actor in audit logs. */
const WEB_ACTOR_NAME = 'web-bridge';
/** A settings Save (here or synced from the other till): publish this long after, so a burst of Saves is one publish. */
const SETTINGS_PUBLISH_DELAY_MS = 3_000;
/** After start-up: see whether the website still needs this till's settings (an update, a restart offline). */
const SETTINGS_STARTUP_CHECK_MS = 15_000;
/** A failed settings publish (offline) is retried after this, doubling to SETTINGS_RETRY_MAX_MS. */
const SETTINGS_RETRY_MIN_MS = 60_000;
const SETTINGS_RETRY_MAX_MS = 15 * 60_000;
/** "Publish the menu to the website by itself": this long after the last menu change. */
const MENU_AUTO_PUBLISH_DELAY_MS = 5_000;
/** What the website last said it holds (its block's stamp, device, problem; when it said so): survives a restart. */
const SETTINGS_CONFIRMED_KEY = 'webBridge.settingsConfirmed';
/**
 * Why the block for a stamp did not reach the website (refused, the till's own check, an older
 * website): that stamp is not sent again by itself — only a new stamp (a Save, a synced change) or
 * the owner's Publish. Survives a restart, so a restart does not push the menu again either.
 */
const SETTINGS_NOTE_KEY = 'webBridge.settingsNote';
/**
 * The publish found the website older than v0.7.34 (OLDER_WEBSITE_KEEPS_DEALS): it dropped the
 * value-deals mark. Its own key, not tied to the settings block's stamp: a till that never saved the
 * website settings says it too, and it never hides a refusal of the block (both are said). Cleared by
 * a Publish whose website keeps the mark, or whose menu marks nothing.
 */
const DEALS_NOTE_KEY = 'webBridge.dealsNote';
/** Settings → Online orders, when the website is older than the settings block (no /api/bridge/settings, or it dropped the block). */
const UNSUPPORTED_WEBSITE =
  'The website doesn’t take the delivery areas yet — it needs its update; then save the delivery areas again (Publish also works, and sends the menu too).';
/** What the website last said it holds of the SHOP block (THE SHOP BLOCK), and its home page's missing items: survives a restart. */
const SHOP_CONFIRMED_KEY = 'webBridge.shopConfirmed';
/** Why the shop block for a stamp did not reach the website (refused, this till's own check, an older website). */
const SHOP_NOTE_KEY = 'webBridge.shopNote';
/** Settings → Online orders, when the website is older than the shop block (no /api/bridge/shop, or it dropped `shop`). */
export const UNSUPPORTED_WEBSITE_SHOP =
  'The website doesn’t take the shop details yet — it needs its update; then it gets them by itself (or press Publish, which sends the menu too).';

/**
 * Settings → Online orders (and the publish toast), when the website is older than v0.7.30: it
 * took the block and the menu but DROPPED what only v0.7.30 keeps (PublishMenuResult.websiteMessages).
 */
export const OLDER_WEBSITE_DROPS =
  'The website is older than this till: it left out the website messages and “Pick-up only” (a delivery with a pick-up-only item is not refused). It needs its update — then press “Publish menu to website” once.';

/**
 * Settings → Online orders, when the publish carried items no discount comes off (NO DISCOUNT ON
 * VALUE DEALS) and the website did not say it keeps them (PublishMenuResult.noDiscountItems): it
 * dropped the mark and still takes its pick-up % off value deals. Totals still agree — the till
 * follows what the customer was shown.
 */
export const OLDER_WEBSITE_KEEPS_DEALS =
  'The website is older than this till: it still takes the pick-up discount off value deals. It needs its update — then press “Publish menu to website” once.';

/**
 * Settings → Online orders, when the block asked for the website % on deliveries too (v0.7.37,
 * WEBSITE DELIVERY DISCOUNT) and the website did not say it takes it (PublishMenuResult.deliveryDiscount):
 * an older website dropped it and still charges deliveries full price. Totals still agree — the
 * till bills what the order carries.
 */
export const OLDER_WEBSITE_NO_DELIVERY_DISCOUNT =
  'The website is older than this till: it doesn’t take the discount off delivery orders yet. It needs its update — then save the website offer again (Publish also works).';

/** Did this block ask for the website % on deliveries too, and the website not say it takes it? */
export function websiteDroppedDeliveryDiscount(
  block: Pick<PublishedSettings, 'pickup'> | null,
  data: Partial<PublishMenuResult> | null,
): boolean {
  return block?.pickup.alsoDelivery === true && data?.deliveryDiscount !== true;
}

/** Does this menu carry an item the website must keep no discount off (`noDiscount: true`)? */
export function carriesNoDiscount(menu: Pick<PublishedMenu, 'categories'>): boolean {
  return menu.categories.some((c) => c.items.some((i) => i.noDiscount === true));
}

/**
 * Does this publish carry something only a website of v0.7.30 on keeps? A website message off its
 * default in the block (a closed notice with words, the announcement on, a smallest delivery order)
 * or an item set "Pick-up only". An older website drops them silently; what is at its default is
 * the older website's own behaviour, so nothing is lost then.
 */
export function carriesWebsiteMessages(
  block: Pick<PublishedSettings, 'closedNotice' | 'announcement' | 'minDeliveryOrderCents'> | null,
  menu: Pick<PublishedMenu, 'categories'> | null,
): boolean {
  if (
    block &&
    ((block.closedNotice?.text ?? '') !== '' ||
      block.announcement?.on === true ||
      (block.minDeliveryOrderCents ?? 0) > 0)
  ) {
    return true;
  }
  return !!menu && menu.categories.some((c) => c.items.some((i) => i.pickupOnly === true));
}

/** Audit history kept in the cloud copy. Local and USB copies are complete. */
const CLOUD_COPY_AUDIT_DAYS = 90;

export type CloudCopyReason = 'scheduled' | 'manual' | 'before-restore';

/** What a cloud copy says about itself. Stored by the server next to the copy. */
interface CloudCopyManifest {
  schema: 2;
  /**
   * 'chunks-v1': a row export (cloud-copy-rows.ts) in chunks, only new ones
   * sent; 'blob': the SQLite file in one gzip upload (sites before 0.6.6).
   */
  format: typeof CHUNKS_FORMAT | 'blob';
  deviceId: string;
  deviceName: string | null;
  appVersion: string;
  reason: CloudCopyReason;
  createdAtClient: string;
  orderCount: number;
  lastOrderAt: string | null;
  auditRows: number;
  auditHeadHash: string | null;
  trimmed: { syncRowsDropped: number; auditRowsDropped: number; auditDaysKept: number };
  rawBytes: number;
  /** Gzip bytes sent this time (for a chunked copy: only the new chunks). */
  gzBytes: number;
  chunkCount?: number;
  newChunkCount?: number;
}

interface BridgeStatus {
  enabled: boolean;
  ready: boolean;
  lastPollAt: string | null;
  lastError: string | null;
  importedTotal: number;
  consecutiveFails: number;
  lastCloudBackupAt: string | null;
  lastCloudBackupError: string | null;
  /** Last per-order import failure (caught inside the pull, not the tick). */
  lastImportError: string | null;
  /**
   * Website orders paused by the till because no shift is open on it (null:
   * not paused). The owner's switch (`enabled`) is untouched by it; orders
   * already placed are still pulled in while it lasts.
   */
  shiftPause: WebOrdersShiftPause | null;
  /** The owner's settings on the website (the settings block of the menu publish). */
  settingsPublish: SettingsPublishStatus;
  /** The shop's details, hours, website words and home lineup on the website (THE SHOP BLOCK). */
  shopPublish: SettingsPublishStatus;
  /** The home page's featured items the website last said it can't find on its menu (hidden); null = it has not said. */
  homeMissing: string[] | null;
}

/** What the website last said it holds (SETTINGS_CONFIRMED_KEY). */
interface WebsiteHeld {
  /** Its block's stamp, device and fit with its menu; null = it holds no block. */
  held: { stamp: SettingsStamp; deviceId: string | null; problem: string | null } | null;
  /** When it said so (this till's clock). */
  confirmedAt: string;
}

/** Why the block for a stamp did not reach the website (SETTINGS_NOTE_KEY). */
interface SettingsNote {
  stampKey: string;
  state: 'refused' | 'unsupported';
  message: string;
  /**
   * The website had no menu yet (409 menu_not_published): not the block's
   * fault — the next start tries again by itself (the menu may have come
   * from the other till since). Shop block only.
   */
  noMenu?: true;
}

/** What the website last said it holds of the shop block (SHOP_CONFIRMED_KEY). */
interface WebsiteShopHeldRecord {
  /** Its block's stamp and device; null = it holds no shop block. */
  held: { stamp: ShopStamp; deviceId: string | null } | null;
  /** Its home page's featured items not on its menu; null = it did not say. */
  homeMissing: string[] | null;
  /** When it said so (this till's clock). */
  confirmedAt: string;
}

/** Just enough to talk to the site: the saved config, or one typed into the onboarding wizard. */
export interface BridgeConnection {
  siteUrl?: string | undefined;
  bridgeSecret?: string | undefined;
}

/** An imported order to ack: the website's id and the till's order. */
interface AckTarget {
  webOrderId: string;
  posOrderId: string;
  orderNumber: string;
}

/**
 * How an ack (with its check) ended. 'failed': no answer or a refusal, so
 * acked_at stays NULL and the next poll asks again.
 */
type AckOutcome = 'acked' | 'cancelled_on_site' | 'failed';

/** The parts of an ack or status answer the bridge reads (apps/web .../orders/[id]/ack and /status). */
interface BridgeAnswer {
  ok?: unknown;
  data?: { acked?: unknown; updated?: unknown; finalStatus?: unknown } | null;
}

/** One call to the website, headers and all, gets this long (api()). */
const API_TIMEOUT_MS = 20_000;
/** An ack or status answer whose headers came gets at least this long for its body (readAnswer). */
const ANSWER_READ_MIN_MS = 1_000;
/**
 * The answers api() handed back: by when the body must have come (what is
 * left of the call's 20 s) and how to hang up on one that has not
 * (readAnswer).
 */
const answerLimits = new WeakMap<Response, { by: number; hangUp: () => void }>();

const LAST_CLOUD_BACKUP_KEY = 'webBridge.lastCloudBackupAt';
const LAST_CLOUD_META_KEY = 'webBridge.lastCloudBackupMeta';
/** When an upload was last tried, success or not — throttles scheduled retries. */
const LAST_CLOUD_ATTEMPT_KEY = 'webBridge.lastCloudBackupAttemptAt';
/** The last cloud-copy failure, kept until one succeeds (survives a restart). */
export const LAST_CLOUD_ERROR_KEY = 'webBridge.lastCloudBackupError';
/** When the copy was last refused for size — no scheduled retry until the next full interval. */
const LAST_CLOUD_TOO_LARGE_KEY = 'webBridge.lastCloudBackupTooLargeAt';

interface ServerBackupRow {
  id: string;
  deviceId: string;
  fileName: string;
  sizeBytes: number;
  createdAt: string;
  sha256: string | null;
  meta: Partial<CloudCopyManifest> | null;
}

class WebOrdersBridge {
  private db: AppDatabase | null = null;
  private deviceId = '';
  private systemUserId: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /**
   * stop() was called ("Close the till", a restore): no poll runs until
   * init() or reschedule(), so a late kick (the nudge after the computer
   * wakes) cannot tell the website "accepting" after the goodbye.
   */
  private stopped = false;
  private lastPollAt: string | null = null;
  private lastHeartbeatAt = 0;
  /**
   * Store-status pushes, one after another: a beat already on its way when a
   * shift closes must not land after the "paused" one and reopen the site.
   */
  private storePush: Promise<void> = Promise.resolve();
  private lastError: string | null = null;
  private importedTotal = 0;
  private consecutiveFails = 0;
  private lastCloudBackupError: string | null = null;
  private lastImportError: string | null = null;
  private cloudBackupRunning = false;
  /** Which throttled attempt we last logged a "waiting until" line for — once per wait, not per tick. */
  private cloudBackupWaitLoggedFor: number | null = null;
  /** `enabled` as of the last reschedule, so a switch OFF can be told from a plain restart. */
  private lastEnabled: boolean | null = null;
  /** Where a site URL really lives once a redirect has told us (apex → www). */
  private canonicalOrigin: { for: string | undefined; origin: string } | null = null;
  /** The next look at whether the website needs this till's settings (after a Save, a sync, a retry). */
  private settingsTimer: NodeJS.Timeout | null = null;
  private settingsPublishing = false;
  /** A Save (or a synced change) arrived while a publish was on its way: look again when it ends. */
  private settingsRecheck = false;
  /** Once per start: read what the website holds (GET /api/bridge/status) before deciding. */
  private settingsHeldRead = false;
  /** That read while it is on its way: a second caller (the shop block's check at start-up) waits for the same answer. */
  private heldReadInFlight: Promise<void> | null = null;
  /** Not before this (ms): a back-off after a failed (offline) settings publish. */
  private settingsNextTryAt = 0;
  private settingsRetryMs = 0;
  private stopSettingsListener: (() => void) | null = null;
  /** "Publish the menu to the website by itself" (Settings → Online orders): the debounce. */
  private menuTimer: NodeJS.Timeout | null = null;
  /** The next look at whether the website needs this till's SHOP block (its own timer and back-off: THE SHOP BLOCK). */
  private shopTimer: NodeJS.Timeout | null = null;
  /** A shop Save arrived while a publish was on its way: look again when it ends. */
  private shopRecheck = false;
  private shopNextTryAt = 0;
  private shopRetryMs = 0;
  /** Menu files from the costing PC (v0.7.32): looked for while this till has the website link. */
  private menuPackages: MenuPackageService | null = null;
  /** The owner's phone dashboard (v0.7.40): this till's figures, sent while it has the website link. */
  private dashboardPush: DashboardPushService | null = null;
  /** The website's own data copied to this till once a day, and put back from here (27 Oct 2026). */
  private websiteCopy: WebsiteCopyService | null = null;

  init(db: AppDatabase, deviceId: string): void {
    this.db = db;
    this.deviceId = deviceId;
    this.settingsHeldRead = false;
    this.heldReadInFlight = null;
    this.menuPackages?.stop();
    this.menuPackages = new MenuPackageService({
      db,
      deviceId,
      deviceName: deviceDisplayName(db),
      appVersion: app.getVersion(),
      callWebsite: (path, init) => this.callWebsite(path, init),
      linked: () => (this.db ? isWebBridgeReady(getWebBridgeConfig(this.db)).ok : false),
      ordersOn: () => (this.db ? getWebBridgeConfig(this.db).enabled : false),
      publishMenu: () => this.publishMenu(),
      backup: (kind, tag) => createBackupAsync({ kind, tag }),
      emit: (e) => notifyRenderer('menuDeploy:changed', e),
    });
    setMenuPackageService(this.menuPackages);
    this.dashboardPush?.stop();
    this.dashboardPush = new DashboardPushService({
      db,
      deviceId,
      deviceName: deviceDisplayName(db),
      appVersion: app.getVersion(),
      callWebsite: (path, init) => this.callWebsite(path, init),
      linked: () => (this.db ? isWebBridgeReady(getWebBridgeConfig(this.db)).ok : false),
      siteUrl: () => (this.db ? getWebBridgeConfig(this.db).siteUrl || null : null),
      web: () => this.dashboardWeb(),
      // Loaded when first asked, not with the bridge: tests that stand in for the order repository leave it out.
      notPrinted: async () => {
        if (!this.db) return 0;
        const { readAlertWatch } = await import('./alert-watch.js');
        return readAlertWatch(this.db, Date.now(), deviceId).ticketsNotPrinted.length;
      },
      shopWide: () => (this.db ? readTillLink(this.db).on : false),
      log,
    });
    setDashboardPushService(this.dashboardPush);
    this.websiteCopy?.stop();
    this.websiteCopy = new WebsiteCopyService({
      db,
      dir: path.join(app.getPath('userData'), 'website-copies'),
      api: async (p, init) => {
        const res = await this.callWebsite(p, init ? { method: init.method, body: init.body } : undefined);
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      linked: () => (this.db ? isWebBridgeReady(getWebBridgeConfig(this.db)).ok : false),
      siteUrl: () => (this.db ? getWebBridgeConfig(this.db).siteUrl || null : null),
      // The put-back brought the website's menu row (and the settings blocks in it) as it was: send this till's
      // blocks if the website now lacks or has older ones, read afresh.
      afterRestore: async () => {
        this.settingsHeldRead = false;
        this.settingsChanged();
      },
      log,
    });
    setWebsiteCopyService(this.websiteCopy);
    // The areas or the pick-up offer changed — saved here or arrived from the other till: the
    // website gets the newer block from ANY till with the link.
    this.stopSettingsListener?.();
    this.stopSettingsListener = onWebsiteSettingsChanged(() => this.settingsChanged());
    this.reschedule();
    this.scheduleSettingsCheck(SETTINGS_STARTUP_CHECK_MS);
    this.scheduleShopCheck(SETTINGS_STARTUP_CHECK_MS);
  }

  /**
   * A setting the website needs changed (the settings block's keys or the
   * shop block's, saved here or synced): look at both soon, whatever back-off
   * an older attempt left — each block goes only when its own stamp says the
   * website needs it.
   */
  settingsChanged(): void {
    this.settingsNextTryAt = 0;
    this.settingsRetryMs = 0;
    this.scheduleSettingsCheck(SETTINGS_PUBLISH_DELAY_MS);
    this.shopNextTryAt = 0;
    this.shopRetryMs = 0;
    this.scheduleShopCheck(SETTINGS_PUBLISH_DELAY_MS);
  }

  private scheduleShopCheck(ms: number): void {
    if (this.shopTimer) clearTimeout(this.shopTimer);
    this.shopTimer = setTimeout(() => {
      this.shopTimer = null;
      void this.maybePublishShop();
    }, ms);
    this.shopTimer.unref?.();
  }

  /** A publish (the menu, a block alone) has ended: look again at whatever a Save asked for meanwhile. */
  private publishingDone(): void {
    this.settingsPublishing = false;
    if (this.settingsRecheck) {
      this.settingsRecheck = false;
      this.scheduleSettingsCheck(SETTINGS_PUBLISH_DELAY_MS);
    }
    if (this.shopRecheck) {
      this.shopRecheck = false;
      this.scheduleShopCheck(SETTINGS_PUBLISH_DELAY_MS);
    }
  }

  private scheduleSettingsCheck(ms: number): void {
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(() => {
      this.settingsTimer = null;
      void this.maybePublishSettings();
    }, ms);
    this.settingsTimer.unref?.();
  }

  /** What the website last said it holds, or null when it has never said (a website older than the block, or no publish yet). */
  private websiteHeld(): WebsiteHeld | null {
    if (!this.db) return null;
    const v = getSettingRaw(this.db, SETTINGS_CONFIRMED_KEY) as Partial<WebsiteHeld> | null;
    if (!v || typeof v.confirmedAt !== 'string' || !('held' in v)) return null;
    const h = v.held;
    if (h === null) return { held: null, confirmedAt: v.confirmedAt };
    if (!h || typeof h.stamp?.settingsRev !== 'number' || typeof h.stamp.settingsAt !== 'string') return null;
    return {
      held: {
        stamp: {
          settingsRev: h.stamp.settingsRev,
          settingsAt: h.stamp.settingsAt,
          settingsTie: typeof h.stamp.settingsTie === 'number' ? h.stamp.settingsTie : null,
        },
        deviceId: typeof h.deviceId === 'string' ? h.deviceId : null,
        problem: typeof h.problem === 'string' ? h.problem : null,
      },
      confirmedAt: v.confirmedAt,
    };
  }

  /** Record what the website says it holds (a publish's 200, or its status read). */
  private recordWebsiteHeld(data: {
    settingsRev?: number | null;
    settingsAt?: string | null;
    settingsTie?: number | null;
    settingsDeviceId?: string | null;
    settingsProblem?: string | null;
  }): void {
    if (!this.db) return;
    const held: WebsiteHeld['held'] =
      typeof data.settingsRev === 'number' && typeof data.settingsAt === 'string'
        ? {
            stamp: {
              settingsRev: data.settingsRev,
              settingsAt: data.settingsAt,
              settingsTie: typeof data.settingsTie === 'number' ? data.settingsTie : null,
            },
            deviceId: typeof data.settingsDeviceId === 'string' ? data.settingsDeviceId : null,
            problem: typeof data.settingsProblem === 'string' && data.settingsProblem ? data.settingsProblem : null,
          }
        : null;
    const value: WebsiteHeld = { held, confirmedAt: nowIso() };
    setSetting(this.db, SETTINGS_CONFIRMED_KEY, value);
  }

  /** The note about this stamp (refused, the till's own check, an older website), or null. */
  private settingsNoteFor(stamp: SettingsStamp): SettingsNote | null {
    if (!this.db) return null;
    const v = getSettingRaw(this.db, SETTINGS_NOTE_KEY) as Partial<SettingsNote> | null;
    if (!v || v.stampKey !== stampKey(stamp) || typeof v.message !== 'string') return null;
    if (v.state !== 'refused' && v.state !== 'unsupported') return null;
    return { stampKey: v.stampKey, state: v.state, message: v.message };
  }

  /**
   * Once per start, read which block the website holds (GET /api/bridge/status): a website whose
   * database was rolled back, or a till restored from an older backup, would otherwise go on
   * believing the last answer. A website older than the block says nothing: left as it is.
   */
  private readWebsiteHeldOnce(cfg: WebBridgeConfig): Promise<void> {
    // Both blocks' checks ask at start-up: the second waits for the first one's answer.
    if (this.heldReadInFlight) return this.heldReadInFlight;
    if (this.settingsHeldRead) return Promise.resolve();
    // One try per start (offline now: the publish's own answer tells the till later).
    this.settingsHeldRead = true;
    const read = this.readWebsiteHeld(cfg).finally(() => {
      if (this.heldReadInFlight === read) this.heldReadInFlight = null;
    });
    this.heldReadInFlight = read;
    return read;
  }

  /** GET /api/bridge/status: record which blocks the website holds (never throws). */
  private async readWebsiteHeld(cfg: WebBridgeConfig): Promise<void> {
    try {
      const res = await this.api(cfg, '/api/bridge/status', { method: 'GET' });
      if (!res.ok) return;
      const body = (await res.json().catch(() => null)) as { data?: { settings?: unknown; shop?: unknown; homeMissing?: unknown } } | null;
      const data = body?.data;
      if (!data || typeof data !== 'object') return;
      // A website with the shop block says what it holds of it (null = none): an updated website
      // clears an "it needs its update" note, so the block goes by itself.
      if ('shop' in data) {
        const shop = data.shop as Partial<WebsiteShopHeld> | null;
        this.recordShopHeld({ ...(shop ?? {}), homeMissing: Array.isArray(data.homeMissing) ? (data.homeMissing as string[]) : undefined });
        // An updated website clears "it needs its update"; a website that had no menu may have one now
        // (the owner published on the other till): either way the block goes again by itself.
        const note = this.shopNoteRaw();
        if (note && (note.state === 'unsupported' || note.noMenu)) this.clearShopNote();
      }
      if (!('settings' in data)) return;
      const held = data.settings as Partial<WebsiteSettingsHeld> | null;
      this.recordWebsiteHeld(held ?? {});
    } catch (e) {
      log.warn('Could not read which settings the website holds', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Send this till's settings block ALONE (PUT /api/bridge/settings, with
   * only the fee items its areas charge — never this till's menu) when the
   * website NEEDS it (pos-domain websiteNeedsSettings: no block there, an
   * older one, one its menu lacks a fee item for, or this till's own older
   * one) — after a Save here, a change synced from the other till, or at
   * start-up. A Save never publishes menu changes the owner has not
   * published. Never throws; offline it retries with a back-off. A block
   * that did not go (refused by the website or by this till's own check, an
   * older website) is not sent again by itself until the stamp changes.
   */
  async maybePublishSettings(): Promise<void> {
    if (!this.db) return;
    if (this.settingsPublishing) {
      // A Save while a publish is on its way (images take a while): look again when it ends.
      this.settingsRecheck = true;
      return;
    }
    const cfg = getWebBridgeConfig(this.db);
    if (!isWebBridgeReady(cfg).ok) return;
    const local = localSettingsStamp(this.db);
    if (local.settingsRev === 0) return;
    if (Date.now() < this.settingsNextTryAt) return;
    await this.readWebsiteHeldOnce(cfg);
    const held = this.websiteHeld();
    if (held && !websiteNeedsSettings(local, held.held, this.deviceId)) return;
    if (this.settingsNoteFor(local)) return;
    try {
      await this.publishSettingsAlone(cfg);
      this.settingsRetryMs = 0;
    } catch (e) {
      this.settingsRetryMs = Math.min(SETTINGS_RETRY_MAX_MS, Math.max(SETTINGS_RETRY_MIN_MS, this.settingsRetryMs * 2));
      this.settingsNextTryAt = Date.now() + this.settingsRetryMs;
      this.scheduleSettingsCheck(this.settingsRetryMs);
      log.warn('Settings publish to the website failed (will retry)', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Send this till's SHOP block alone (PUT /api/bridge/shop — never the menu,
   * never the settings block) when the website needs it (pos-domain
   * websiteNeedsShop: none held, an older one, or this till's own older one)
   * — after a Save here, one synced from the other till, or at start-up.
   * Never throws; offline it retries with its own back-off. A block that did
   * not go (refused, this till's own check, an older website) is not sent
   * again by itself until the stamp changes. The same lock as the settings
   * block: one sending at a time.
   */
  async maybePublishShop(): Promise<void> {
    if (!this.db) return;
    if (this.settingsPublishing) {
      this.shopRecheck = true;
      return;
    }
    const cfg = getWebBridgeConfig(this.db);
    if (!isWebBridgeReady(cfg).ok) return;
    const local = localShopStamp(this.db);
    if (local.shopRev === 0) return;
    if (Date.now() < this.shopNextTryAt) return;
    await this.readWebsiteHeldOnce(cfg);
    const held = this.shopHeld();
    if (held && !websiteNeedsShop(local, held.held, this.deviceId)) return;
    if (this.shopNoteFor(local)) return;
    // Another sending started while the website's status was read: after it.
    if (this.settingsPublishing) {
      this.shopRecheck = true;
      return;
    }
    try {
      await this.publishShopAlone(cfg);
      this.shopRetryMs = 0;
    } catch (e) {
      this.shopRetryMs = Math.min(SETTINGS_RETRY_MAX_MS, Math.max(SETTINGS_RETRY_MIN_MS, this.shopRetryMs * 2));
      this.shopNextTryAt = Date.now() + this.shopRetryMs;
      this.scheduleShopCheck(this.shopRetryMs);
      log.warn('Shop details publish to the website failed (will retry)', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Where this till's shop details stand with the website, for Settings → Online orders. */
  private shopPublishStatus(ready: boolean): SettingsPublishStatus {
    if (!this.db) return { state: 'none', at: null, message: null };
    const local = localShopStamp(this.db);
    const known = this.shopHeld();
    const at = known?.confirmedAt ?? null;
    if (local.shopRev === 0) return { state: 'none', at, message: null };
    const note = this.shopNoteFor(local);
    if (note) return { state: note.state, at, message: note.message };
    const held = known?.held ?? null;
    if (held) {
      const c = compareShopStamp(local, held.stamp);
      if (c === 0) return { state: 'published', at, message: null };
      if (c < 0 && !websiteNeedsShop(local, held, this.deviceId)) {
        return {
          state: 'waiting',
          at,
          message:
            held.deviceId === this.deviceId
              ? 'The website holds newer shop details from this till (from before a backup was restored?) — save a shop card again here to replace them.'
              : 'The website holds newer shop details from the other till — this till matches them once the till link brings them.',
        };
      }
    }
    return {
      state: 'waiting',
      at,
      message: ready
        ? null
        : 'This till has no website link: the other till sends the shop details once it has this update (each till’s Settings → About shows its version), or connect this one.',
    };
  }

  /**
   * The menu changed on this till. With "Publish the menu to the website by
   * itself" on ('online.options', off by default) the menu goes a moment
   * after the last change; off, nothing happens (as before). Never throws.
   */
  menuChanged(): void {
    if (!this.db) return;
    try {
      if (!readOnlineOptions(this.db).autoPublishMenu) return;
      if (!isWebBridgeReady(getWebBridgeConfig(this.db)).ok) return;
    } catch {
      return;
    }
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = setTimeout(() => {
      this.menuTimer = null;
      void this.publishMenu().catch((e: unknown) =>
        log.warn('Automatic menu publish failed', { error: e instanceof Error ? e.message : String(e) }),
      );
    }, MENU_AUTO_PUBLISH_DELAY_MS);
    this.menuTimer.unref?.();
  }

  /**
   * Where this till's settings stand with the website, for Settings → Online orders: the settings
   * block's own status (settingsBlockStatus), and — whatever it is, a till that never saved the
   * website settings too — that the website still takes its pick-up % off value deals
   * (DEALS_NOTE_KEY). A refusal of the block stays said, with the deals sentence after it; any
   * other status gives way to the deals note, as before.
   */
  private settingsPublishStatus(ready: boolean): SettingsPublishStatus {
    const status = this.settingsBlockStatus(ready);
    if (!this.keepsDealsNoted()) return status;
    if (status.state === 'refused') {
      return { ...status, message: status.message ? `${status.message} ${OLDER_WEBSITE_KEEPS_DEALS}` : OLDER_WEBSITE_KEEPS_DEALS };
    }
    return { state: 'unsupported', at: status.at, message: OLDER_WEBSITE_KEEPS_DEALS };
  }

  /** Where this till's settings block stands with the website. */
  private settingsBlockStatus(ready: boolean): SettingsPublishStatus {
    if (!this.db) return { state: 'none', at: null, message: null };
    const local = localSettingsStamp(this.db);
    const known = this.websiteHeld();
    const at = known?.confirmedAt ?? null;
    if (local.settingsRev === 0) return { state: 'none', at, message: null };
    const note = this.settingsNoteFor(local);
    if (note) return { state: note.state, at, message: note.message };
    const held = known?.held ?? null;
    if (held) {
      const c = compareSettingsStamp(local, held.stamp);
      if (c === 0 && !held.problem) return { state: 'published', at, message: null };
      if (c === 0) return { state: 'waiting', at, message: `The website’s menu is missing a delivery charge item (${held.problem}) — this till sends the delivery charge items again (not the rest of the menu).` };
      if (c < 0 && !websiteNeedsSettings(local, held, this.deviceId)) {
        return {
          state: 'waiting',
          at,
          message:
            held.deviceId === this.deviceId
              ? 'The website holds newer website settings from this till (from before a backup was restored?) — save the delivery areas, the pick-up offer or the website messages again here to replace them.'
              : 'The website holds newer website settings from the other till — this till matches them once the till link brings them.',
        };
      }
    }
    return {
      state: 'waiting',
      at,
      message: ready
        ? null
        : 'This till has no website link: the other till sends the areas once it has this update (each till’s Settings → About shows its version), or connect this one.',
    };
  }

  /**
   * The website's API with this till's bridge secret, for the menu files
   * from the costing PC (menu-package-service.ts). Throws
   * WebsiteNotReadyError while the link is not set up.
   */
  async callWebsite(path: string, init?: RequestInit): Promise<Response> {
    if (!this.db) throw new WebsiteNotReadyError();
    const cfg = getWebBridgeConfig(this.db);
    if (!isWebBridgeReady(cfg).ok) throw new WebsiteNotReadyError();
    return this.api(cfg, path, init);
  }

  /** Re-read config and restart the polling loop (after settings change). */
  reschedule(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopped = false;
    if (!this.db) return;
    const cfg = getWebBridgeConfig(this.db);
    // Menu files from the costing PC: looked for whenever the link is set up — online orders and
    // cloud copies on or off.
    if (isWebBridgeReady(cfg).ok) this.menuPackages?.start();
    else this.menuPackages?.stop();
    // The phone dashboard too: this till's figures go whenever the link is set up (the owner's switch, the service's own).
    if (isWebBridgeReady(cfg).ok) this.dashboardPush?.start();
    else this.dashboardPush?.stop();
    // And the website's own data copied here, whenever the link is set up.
    if (isWebBridgeReady(cfg).ok) this.websiteCopy?.start();
    else this.websiteCopy?.stop();
    // Tell the website at once, above all when this is a switch OFF: the site
    // should stop taking orders the moment the cashier unticks the box, not
    // whenever the last heartbeat happens to go stale.
    // Orders placed in the seconds before the switch-off are still 'new' on
    // the site and would never be pulled again — cancel them once, after the
    // status push, so the customer's tracker says "couldn't confirm, call us".
    const turningOff = this.lastEnabled === true && !cfg.enabled;
    this.lastEnabled = cfg.enabled;
    if (isWebBridgeReady(cfg).ok) {
      void this.pushStoreStatus(cfg)
        .catch(() => undefined)
        .then(() => (turningOff ? this.cancelUnclaimedOrders(cfg) : undefined));
    }
    // The loop runs when EITHER feature needs it: online orders, or
    // scheduled cloud backups. Both require URL + secret.
    // …and while web orders already taken still have news for their customers.
    const anyFeatureOn =
      cfg.enabled || cfg.cloudBackupFrequency !== 'off' || this.hasUnfinishedWebOrders();
    if (!anyFeatureOn || !isWebBridgeReady(cfg).ok) return;
    this.timer = setInterval(() => void this.tick(), ORDER_POLL_MS);
    void this.tick();
  }

  /**
   * Web orders whose customer has not yet been told delivered or cancelled —
   * or one told delivered and since refunded in full (or deleted) here, not
   * yet told (pushStatusUpdates: its Cheese Cash goes back to the app).
   */
  private hasUnfinishedWebOrders(): boolean {
    if (!this.db) return false;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM web_order_imports wi
             JOIN orders o ON o.id = wi.pos_order_id
            WHERE wi.status = 'imported'
              AND (IFNULL(wi.last_pushed_status, '') NOT IN ('delivered', 'cancelled', '${REFUND_TOLD}')
                   OR (wi.last_pushed_status = 'delivered'
                       AND (o.status = 'refunded' OR o.deleted_at IS NOT NULL)))
            LIMIT 1`,
        )
        .get() !== undefined
    );
  }

  /**
   * Stop polling — called right before the app restarts for a restore, and
   * when the person at the till chose "Close the till" (sayTillClosing). The
   * ack retry rides the poll (tick), so it stops with it. A kick() after
   * this runs nothing until init() or reschedule().
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = null;
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = null;
    if (this.shopTimer) clearTimeout(this.shopTimer);
    this.shopTimer = null;
    this.stopSettingsListener?.();
    this.stopSettingsListener = null;
    this.menuPackages?.stop();
    this.dashboardPush?.stop();
    this.websiteCopy?.stop();
  }

  /** The website switch on this till, for the phone dashboard's live block. */
  private dashboardWeb(): { linked: boolean; ordersOn: boolean; accepting: boolean; pausedByShift: boolean } {
    if (!this.db) return { linked: false, ordersOn: false, accepting: false, pausedByShift: false };
    const cfg = getWebBridgeConfig(this.db);
    const pause = getWebOrdersShiftPause(this.db);
    const linked = isWebBridgeReady(cfg).ok;
    return { linked, ordersOn: cfg.enabled, accepting: linked && storeAcceptingOrders(cfg, pause), pausedByShift: pause !== null };
  }

  status(): BridgeStatus {
    const cfg = this.db ? getWebBridgeConfig(this.db) : null;
    const lastBackup = this.db
      ? (getSettingRaw(this.db, LAST_CLOUD_BACKUP_KEY) as string | null)
      : null;
    const pause = this.db ? getWebOrdersShiftPause(this.db) : null;
    return {
      enabled: cfg?.enabled ?? false,
      ready: cfg ? isWebBridgeReady(cfg).ok : false,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      importedTotal: this.importedTotal,
      consecutiveFails: this.consecutiveFails,
      lastCloudBackupAt: typeof lastBackup === 'string' ? lastBackup : null,
      lastCloudBackupError: this.lastCloudBackupError,
      lastImportError: this.lastImportError,
      shiftPause: pause ? describeShiftPause(pause) : null,
      settingsPublish: this.settingsPublishStatus(cfg ? isWebBridgeReady(cfg).ok : false),
      shopPublish: this.shopPublishStatus(cfg ? isWebBridgeReady(cfg).ok : false),
      homeMissing: this.shopHeld()?.homeMissing ?? null,
    };
  }

  /**
   * What closing the till window would stop (till-close.ts): is the website
   * taking orders through this till now — the same rule as keeping the
   * computer awake (takingWebOrders) — and how many website orders are still
   * on Live Orders. Only orders still live on the board count: one delivered,
   * cancelled, deleted or voided here is not "still on Live Orders", whatever
   * its last push to the website said. Never throws: a till that cannot tell
   * closes as before.
   */
  closeImpact(): { takingOrders: boolean; openWebOrders: number } {
    if (!this.db) return { takingOrders: false, openWebOrders: 0 };
    let taking = false;
    try {
      taking = takingWebOrders(getWebBridgeConfig(this.db), getWebOrdersShiftPause(this.db));
    } catch (e) {
      log.warn('Web bridge: could not tell whether website orders are on', {
        error: e instanceof Error ? e.message : String(e),
      });
      return { takingOrders: false, openWebOrders: 0 };
    }
    if (!taking) return { takingOrders: false, openWebOrders: 0 };
    try {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM web_order_imports wi
             JOIN orders o ON o.id = wi.pos_order_id
            WHERE wi.status = 'imported'
              AND IFNULL(wi.last_pushed_status, '') NOT IN ('delivered', 'cancelled', '${REFUND_TOLD}')
              AND o.deleted_at IS NULL
              AND o.status IN ('sent_to_kitchen', 'preparing', 'ready', 'out_for_delivery')`,
        )
        .get() as { n: number } | undefined;
      return { takingOrders: true, openWebOrders: Number(row?.n ?? 0) };
    } catch (e) {
      // Still ask: the question matters more than the count in it.
      log.warn('Web bridge: could not count the website orders on Live Orders', {
        error: e instanceof Error ? e.message : String(e),
      });
      return { takingOrders: true, openWebOrders: 0 };
    }
  }

  /**
   * The person at the till chose "Close the till" while it takes website
   * orders (till-close.ts): tell the website "not accepting" now, rather
   * than leaving it open until the last heartbeat goes stale 3 minutes later
   * with nobody to cook. The poll stops first, so no later heartbeat can
   * reopen it; the window closes right after, and the next start says
   * "accepting" again (init → reschedule, then the first tick's heartbeat).
   * With no link, or the owner's switch off, the website is closed already.
   *
   * Two tills: the website keeps one status, so if a second till ever holds
   * the link too, this closes the website until that till's next heartbeat
   * (HEARTBEAT_MS). Today only one till has the link.
   *
   * Never throws; a failed push is logged, and the website still closes by
   * itself once the last beat goes stale.
   */
  async sayTillClosing(): Promise<void> {
    if (!this.db) return;
    try {
      const cfg = getWebBridgeConfig(this.db);
      if (!cfg.enabled || !isWebBridgeReady(cfg).ok) return;
      this.stop();
      await this.pushStoreStatus(cfg, { closing: true });
    } catch (e) {
      log.warn('Store status push as the till closes failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  kick(): void {
    void this.tick();
  }

  /**
   * The shift pause was just set or lifted (web-orders-shift-pause.ts): tell
   * the website now rather than at the next beat. Only a till whose owner has
   * ordering switched on has anything to say — with it off the site is closed
   * already. Never throws; a failed push is logged, a failed "open again" is
   * retried by the next tick, and a failed "paused" is covered by the site
   * closing itself once the last beat goes stale.
   */
  refreshStoreStatus(): void {
    if (!this.db) return;
    const cfg = getWebBridgeConfig(this.db);
    if (!cfg.enabled || !isWebBridgeReady(cfg).ok) return;
    this.lastHeartbeatAt = Date.now();
    void this.pushStoreStatus(cfg).catch((e: unknown) => {
      this.lastHeartbeatAt = 0;
      log.warn('Store status push after a shift change failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    });
  }

  // -------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (this.stopped || this.running || !this.db) return;
    const cfg = getWebBridgeConfig(this.db);
    if (!isWebBridgeReady(cfg).ok) return;
    this.running = true;
    try {
      // Best-effort and first: keeps the website's "open for orders" flag
      // fresh. Never fatal — a website that rejects it must not stop orders
      // already placed from being pulled in.
      // With ordering off the site is already closed (the switch-off pushed
      // one final "not accepting", and the site fails closed when heartbeats
      // stop), so nothing needs to be said — and saying nothing overnight
      // lets the site's database go to sleep. The same while the till has
      // paused itself for want of an open shift (its "paused" went out when
      // the shift closed) — but orders already placed are still pulled below.
      const accepting = storeAcceptingOrders(cfg, getWebOrdersShiftPause(this.db));
      if (accepting && Date.now() - this.lastHeartbeatAt >= HEARTBEAT_MS) {
        this.lastHeartbeatAt = Date.now();
        await this.pushStoreStatus(cfg).catch((e: unknown) => {
          this.lastHeartbeatAt = 0; // try again next tick
          log.warn('Store status heartbeat failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        });
      }
      // Orders already on the board whose ack the website never confirmed are
      // asked about again: BEFORE the GET, which is what runs the website's
      // 45-minute cancel of unconfirmed orders, and whatever the owner's
      // switch says (orders already taken still need it). Never fatal.
      await this.retryAcks(cfg).catch((e: unknown) => {
        log.warn('Web order ack retry failed', {
          error: e instanceof Error ? e.message : String(e),
        });
      });
      if (cfg.enabled) await this.pullNewOrders(cfg);
      // Status pushes run whether or not new orders are being accepted:
      // unticking "Accept online orders" at closing time used to freeze the
      // tracking page of every web order still in the kitchen or on the road
      // until someone ticked it again (audit 2026-09-25). With nothing to
      // push this makes no network call.
      await this.pushStatusUpdates(cfg);
      this.lastPollAt = nowIso();
      this.lastError = null;
      this.consecutiveFails = 0;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.consecutiveFails += 1;
      // Quiet warn — network blips are normal on shop Wi-Fi.
      log.warn('Web bridge tick failed', { error: this.lastError });
    } finally {
      this.running = false;
    }
    // Scheduled cloud backup rides the same loop but never blocks order
    // import — and runs even when online ordering is off.
    void this.maybeCloudBackup(cfg);
    // A newer settings block (saved here or synced from the other till) the website hasn't confirmed.
    void this.maybePublishSettings();
    // …and the same for the shop block (its own stamp: THE SHOP BLOCK).
    void this.maybePublishShop();
  }

  /**
   * One final drain after "Accept online orders" is switched off: whatever is
   * still 'new' on the site was placed while the shop was closing and nobody
   * will pull it now. Anything already imported (ack lost) is re-acked
   * instead — it is on the kitchen board. Never throws; a failed drain is
   * logged and the site's own 45-minute sweep is the backstop.
   */
  private async cancelUnclaimedOrders(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db) return;
    // Don't race a tick that read `enabled: true` and may be mid-import.
    for (let waited = 0; this.running && waited < 20_000; waited += 250) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (this.running) {
      log.warn('Web bridge: skipped the switch-off drain — a poll is still running');
      return;
    }
    this.running = true;
    try {
      const db = this.db;
      // As in the poll: orders whose ack the website never confirmed are asked
      // about BEFORE the GET, which runs the website's 45-minute cancel.
      await this.retryAcks(cfg).catch((e: unknown) => {
        log.warn('Web order ack retry failed', {
          error: e instanceof Error ? e.message : String(e),
        });
      });
      const res = await this.api(cfg, this.ordersPath());
      if (!res.ok) throw new Error(`Pull failed: HTTP ${res.status}`);
      const json = (await res.json()) as { ok: boolean; data?: WebOrder[] };
      if (!json.ok || !json.data) throw new Error('Pull failed: bad response');
      let cancelled = 0;
      for (const order of json.data) {
        const existing = db
          .prepare(`SELECT pos_order_id FROM web_order_imports WHERE web_order_id = ?`)
          .get(order.id) as { pos_order_id: string | null } | undefined;
        if (existing?.pos_order_id) {
          await this.importOne(cfg, order); // already local → re-acks only
          continue;
        }
        const push = await this.api(cfg, `/api/bridge/orders/${order.id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'cancelled' }),
        });
        if (!push.ok) {
          log.warn('Web bridge: could not cancel an order on switch-off', {
            webOrderId: order.id,
            status: push.status,
          });
          continue;
        }
        const now = nowIso();
        db.prepare(
          `INSERT INTO web_order_imports (web_order_id, status, attempts, last_error, created_at, updated_at)
           VALUES (?, 'failed', 0, 'shop_closed', ?, ?)
           ON CONFLICT(web_order_id) DO UPDATE SET
             status = 'failed', last_error = 'shop_closed', updated_at = excluded.updated_at`,
        ).run(order.id, now, now);
        cancelled += 1;
      }
      if (cancelled > 0) {
        log.info('Web bridge: online orders switched off — cancelled unclaimed orders', {
          cancelled,
        });
      }
    } catch (e) {
      log.warn('Web bridge: switch-off drain failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      this.running = false;
    }
  }

  // ---- cloud backups ------------------------------------------------------

  private async maybeCloudBackup(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db || this.cloudBackupRunning) return;
    if (cfg.cloudBackupFrequency === 'off') return;
    const intervalMs = CLOUD_BACKUP_INTERVALS_MS[cfg.cloudBackupFrequency];
    const now = Date.now();
    const readAt = (key: string): number => {
      const raw = getSettingRaw(this.db!, key);
      const t = typeof raw === 'string' ? Date.parse(raw) : NaN;
      return Number.isFinite(t) ? t : 0;
    };
    if (now - readAt(LAST_CLOUD_BACKUP_KEY) < intervalMs) return;
    // A copy the server refused for size will not shrink by the next tick:
    // leave it until the next full interval rather than re-uploading 3 MB
    // every hour to be told no again.
    if (now - readAt(LAST_CLOUD_TOO_LARGE_KEY) < intervalMs) return;
    // Any other failure (offline, 5xx): back off, don't retry every 10s.
    const lastAttempt = readAt(LAST_CLOUD_ATTEMPT_KEY);
    if (now - lastAttempt < CLOUD_BACKUP_RETRY_MS) {
      if (this.cloudBackupWaitLoggedFor !== lastAttempt) {
        this.cloudBackupWaitLoggedFor = lastAttempt;
        log.info('Scheduled cloud backup waiting after a failed attempt', {
          nextTryAfter: new Date(lastAttempt + CLOUD_BACKUP_RETRY_MS).toISOString(),
          lastError: this.lastCloudBackupError,
        });
      }
      return;
    }
    await this.uploadBackupNow({ reason: 'scheduled' }).catch(() => undefined); // error already recorded
  }

  /**
   * Take a fresh snapshot (online backup, a slice at a time), slim it, and
   * upload it with a manifest:
   * as content-defined chunks, sending only those the website does not have
   * (cloud-copy-chunks.ts) — so a copy of any size fits, and a day's upload is
   * about a day's data. A website that predates chunks gets the old single
   * gzip upload (≤ 3 MB). The server checks every chunk's hash and records
   * the upload time from its own clock; nothing the POS sends can rewrite an
   * existing copy.
   */
  async uploadBackupNow(
    opts: { reason?: CloudCopyReason } = {},
  ): Promise<{ fileName: string; sizeBytes: number }> {
    if (!this.db) throw new Error('Bridge not initialized');
    const reason = opts.reason ?? 'manual';
    const cfg = getWebBridgeConfig(this.db);
    const ready = isWebBridgeReady(cfg);
    if (!ready.ok) throw new Error(`Configure first: ${ready.missing.join(', ')}`);
    if (this.cloudBackupRunning) throw new Error('A cloud backup is already running');
    this.cloudBackupRunning = true;
    // Recorded before the attempt so a crash mid-upload still counts as one.
    setSetting(this.db, LAST_CLOUD_ATTEMPT_KEY, nowIso());
    let tooLarge = false;
    // The snapshot exists only to be uploaded; local retention is the daily
    // auto-backup. It is named for the website like a manual backup, but kept
    // on disk under a name the local backup list ignores (no ".db" ending),
    // and removed at the end whatever happens: manual files are never
    // rotated, so leaving it behind put an extra copy of the whole database
    // on the shop PC every day.
    let snapshotPath: string | null = null;
    try {
      const backup = cloudSnapshotName();
      snapshotPath = backup.fullPath;
      // Every step here used to be one synchronous call on the main process
      // (VACUUM INTO, the trim, a second VACUUM, reading the file back, the
      // chunking): the daily cloud copy froze the till for seconds, usually
      // just after it was switched on. Each one now gives the event loop back.
      await snapshotDatabaseAsync(this.db, backup.fullPath);
      const trimmed = await slimCloudCopy(backup.fullPath, getSyncConfig(this.db).mode);
      // The row export the chunks are cut from (see cloud-copy-rows.ts).
      const snapshot = new Database(backup.fullPath, { readonly: true });
      let dump: Buffer;
      try {
        dump = await dumpDatabase(rowSource(snapshot));
      } finally {
        snapshot.close();
      }
      let sent: { id: string | null; sha256: string; gzBytes: number; meta: CloudCopyManifest };
      try {
        let meta: CloudCopyManifest | null = null;
        const up = await uploadChunkedCopy(this.bridgeApi(cfg), dump, {
          deviceId: this.deviceId,
          fileName: backup.fileName,
          meta: (s) => {
            meta = {
              ...this.manifest(reason, trimmed, trimmed.liveBytes, s.uploadedBytes, CHUNKS_FORMAT),
              chunkCount: s.chunkCount,
              newChunkCount: s.newChunkCount,
            };
            return { ...meta };
          },
        });
        sent = { id: up.id, sha256: up.sha256, gzBytes: up.uploadedBytes, meta: meta! };
      } catch (e) {
        if (!(e instanceof ChunksUnsupportedError)) throw e;
        // A website from before chunked copies takes the SQLite file itself,
        // compacted to fit under its size cap. Only this path needs the VACUUM.
        compactCopy(backup.fullPath);
        const raw = fs.readFileSync(backup.fullPath);
        const blob = await this.uploadBlob(cfg, raw, backup.fileName, reason, trimmed);
        if (!blob.ok) {
          tooLarge = blob.tooLarge;
          throw new Error(blob.message);
        }
        sent = blob;
      }
      const uploadedAt = nowIso();
      setSetting(this.db, LAST_CLOUD_BACKUP_KEY, uploadedAt);
      setSetting(this.db, LAST_CLOUD_META_KEY, {
        uploadedAt,
        id: sent.id,
        sha256: sent.sha256,
        reason,
        auditHeadHash: sent.meta.auditHeadHash,
        auditRows: sent.meta.auditRows,
      });
      this.lastCloudBackupError = null;
      deleteSetting(this.db, LAST_CLOUD_ERROR_KEY);
      log.info('Cloud backup uploaded', {
        fileName: backup.fileName,
        reason,
        format: sent.meta.format,
        rawBytes: sent.meta.rawBytes,
        sentGzBytes: sent.gzBytes,
        chunks: sent.meta.chunkCount,
        newChunks: sent.meta.newChunkCount,
        removedSyncRows: trimmed.removedSync,
        removedAuditRows: trimmed.removedAudit,
        auditHeadHash: sent.meta.auditHeadHash,
      });
      return { fileName: backup.fileName, sizeBytes: sent.gzBytes };
    } catch (e) {
      this.lastCloudBackupError = e instanceof Error ? e.message : String(e);
      setSetting(this.db, LAST_CLOUD_ERROR_KEY, { at: nowIso(), message: this.lastCloudBackupError });
      if (tooLarge) setSetting(this.db, LAST_CLOUD_TOO_LARGE_KEY, nowIso());
      log.warn('Cloud backup failed', { error: this.lastCloudBackupError, tooLarge });
      throw e;
    } finally {
      this.cloudBackupRunning = false;
      // Best effort — a stray file is harmless, and the next copy clears it.
      if (snapshotPath) removeDatabaseFiles(snapshotPath);
    }
  }

  /** This bridge's connection, in the shape the chunk transfer expects. */
  private bridgeApi(conn: BridgeConnection): BridgeApi {
    return async (p, init) => {
      const res = await this.api(conn, p, init ? { method: init.method, body: init.body } : undefined);
      return { status: res.status, json: await res.json().catch(() => null) };
    };
  }

  /** The whole copy as one gzip request — for a website that predates chunks. */
  private async uploadBlob(
    cfg: WebBridgeConfig,
    raw: Buffer,
    fileName: string,
    reason: CloudCopyReason,
    trimmed: { removedSync: number; removedAudit: number },
  ): Promise<
    | { ok: true; id: string | null; sha256: string; gzBytes: number; meta: CloudCopyManifest }
    | { ok: false; tooLarge: boolean; message: string }
  > {
    const gz = gzipSync(raw, { level: 9 });
    if (gz.length > CLOUD_BACKUP_MAX_GZ_BYTES) {
      return {
        ok: false,
        tooLarge: true,
        message: `Backup exceeds the website's 3MB limit (${(gz.length / 1_000_000).toFixed(1)} MB gzipped) — the website needs updating; local backups are unaffected.`,
      };
    }
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const meta = this.manifest(reason, trimmed, raw.length, gz.length, 'blob');
    const res = await this.api(cfg, '/api/bridge/backups', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: this.deviceId,
        fileName: `${fileName}.gz`,
        dataBase64: gz.toString('base64'),
        sha256,
        meta,
      }),
    });
    const json = (await res.json().catch(() => null)) as
      | { ok: boolean; error?: string; message?: string; data?: { id: string } }
      | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        tooLarge: json?.error === 'backup_too_large',
        message: json?.message ?? json?.error ?? `Upload failed: HTTP ${res.status}`,
      };
    }
    return { ok: true, id: json.data?.id ?? null, sha256, gzBytes: gz.length, meta };
  }

  private manifest(
    reason: CloudCopyReason,
    trimmed: { removedSync: number; removedAudit: number },
    rawBytes: number,
    gzBytes: number,
    format: CloudCopyManifest['format'],
  ): CloudCopyManifest {
    const db = this.db!;
    const device = db
      .prepare(`SELECT display_name FROM device_info WHERE id = 'singleton'`)
      .get() as { display_name: string | null } | undefined;
    const orders = db
      .prepare(`SELECT COUNT(*) AS n, MAX(created_at) AS last FROM orders WHERE deleted_at IS NULL`)
      .get() as { n: number; last: string | null };
    const audit = db.prepare(`SELECT COUNT(*) AS n FROM audit_log`).get() as { n: number };
    const head = db
      .prepare(`SELECT row_hash FROM audit_log WHERE row_hash IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
      .get() as { row_hash: string } | undefined;
    return {
      schema: 2,
      format,
      deviceId: this.deviceId,
      deviceName: device?.display_name ?? null,
      appVersion: app.getVersion(),
      reason,
      createdAtClient: nowIso(),
      orderCount: orders.n,
      lastOrderAt: orders.last,
      auditRows: audit.n,
      auditHeadHash: head?.row_hash ?? null,
      trimmed: {
        syncRowsDropped: trimmed.removedSync,
        auditRowsDropped: trimmed.removedAudit,
        auditDaysKept: CLOUD_COPY_AUDIT_DAYS,
      },
      rawBytes,
      gzBytes,
    };
  }

  /**
   * One-shot self-test for support: reports config, whether a staff user is
   * found, the raw pull result, and — per pending order — the local import
   * bookkeeping and whether the menu item still exists. Pinpoints exactly why
   * orders aren't importing without needing to read the database by hand.
   */
  async diagnose(): Promise<Record<string, unknown>> {
    if (!this.db) return { error: 'bridge not initialized' };
    const cfg = getWebBridgeConfig(this.db);
    const ready = isWebBridgeReady(cfg);
    const actor = this.resolveActor();
    const out: Record<string, unknown> = {
      enabled: cfg.enabled,
      // Paused because no shift is open (null: not paused) — the site hears "not accepting".
      shiftPause: getWebOrdersShiftPause(this.db),
      ready: ready.ok,
      missing: ready.missing,
      siteUrl: cfg.siteUrl ?? null,
      hasSecret: !!cfg.bridgeSecret,
      secretUnreadable: cfg.secretUnreadable,
      deviceId: this.deviceId,
      staffUser: actor ? `ok (${actor.userId})` : 'NONE — no active admin/manager/cashier user found',
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      lastImportError: this.lastImportError,
      running: this.running,
    };
    try {
      const res = await this.api(cfg, '/api/bridge/orders');
      const text = await res.text();
      type PullBody = { ok?: boolean; data?: WebOrder[] };
      let parsed: PullBody | null = null;
      try {
        parsed = JSON.parse(text) as PullBody;
      } catch {
        /* keep raw */
      }
      out['pullHttpStatus'] = res.status;
      out['pullOrderCount'] = parsed?.data?.length ?? null;
      if (!parsed) out['pullRawBody'] = text.slice(0, 300);
      if (parsed?.data) {
        out['orders'] = parsed.data.map((o) => {
          const existing = this.db!
            .prepare(
              `SELECT pos_order_id, status, attempts, last_error FROM web_order_imports WHERE web_order_id = ?`,
            )
            .get(o.id);
          const firstItemId = o.items?.[0]?.posItemId;
          const item = firstItemId
            ? this.db!
                .prepare(`SELECT id, is_active, deleted_at FROM menu_items WHERE id = ?`)
                .get(firstItemId)
            : null;
          return {
            name: o.customerName,
            webId: o.id,
            firstItemId,
            itemFoundLocally: item ?? 'NOT FOUND in local menu_items',
            priorImport: existing ?? 'none (fresh)',
          };
        });
      }
    } catch (e) {
      out['pullError'] = e instanceof Error ? e.message : String(e);
    }
    return out;
  }

  /**
   * Every copy the website holds, from every till — so a reinstalled PC (new
   * device id) can find the copies its predecessor made. `conn` overrides the
   * saved connection for the onboarding wizard.
   */
  async listCloudBackups(conn?: BridgeConnection): Promise<CloudBackupEntry[]> {
    if (!this.db) throw new Error('Bridge not initialized');
    const c = conn ?? getWebBridgeConfig(this.db);
    const ready = isWebBridgeReady(c as WebBridgeConfig);
    if (!ready.ok) throw new Error(`Configure first: ${ready.missing.join(', ')}`);
    const res = await this.api(c, '/api/bridge/backups');
    if (res.status === 401) throw new Error('The website rejected the bridge secret');
    if (!res.ok) throw new Error(`List failed: HTTP ${res.status}`);
    const json = (await res.json()) as { ok: boolean; data?: ServerBackupRow[] };
    if (!json.ok || !json.data) throw new Error('List failed: bad response');
    return json.data.map((r) => ({
      id: r.id,
      deviceId: r.deviceId,
      fileName: r.fileName,
      sizeBytes: r.sizeBytes,
      createdAt: r.createdAt,
      deviceName: r.meta?.deviceName ?? null,
      isThisDevice: r.deviceId === this.deviceId,
      orderCount: r.meta?.orderCount ?? null,
      lastOrderAt: r.meta?.lastOrderAt ?? null,
      reason: r.meta?.reason ?? null,
      appVersion: r.meta?.appVersion ?? null,
      sha256: r.sha256 ?? null,
      auditHeadHash: r.meta?.auditHeadHash ?? null,
    }));
  }

  /**
   * Download a cloud copy, verify it against the checksum the server recorded
   * at upload, gunzip, and stage it as the pending restore (applied on next
   * launch — same flow as local restore). The renderer then calls
   * backup:applyAndRelaunch to confirm.
   */
  async restoreCloudBackup(
    id: string,
    opts: { conn?: BridgeConnection; byUserId: string | null; captureConnection?: boolean },
  ): Promise<{ staged: boolean }> {
    if (!this.db) throw new Error('Bridge not initialized');
    const c = opts.conn ?? getWebBridgeConfig(this.db);
    const ready = isWebBridgeReady(c as WebBridgeConfig);
    if (!ready.ok) throw new Error(`Configure first: ${ready.missing.join(', ')}`);
    const res = await this.api(c, `/api/bridge/backups/${encodeURIComponent(id)}`);
    if (res.status === 401) throw new Error('The website rejected the bridge secret');
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const json = (await res.json()) as {
      ok: boolean;
      data?: {
        fileName: string;
        dataBase64: string | null;
        format?: string;
        chunks?: string[] | null;
        deviceId?: string;
        sha256?: string | null;
        meta?: Partial<CloudCopyManifest> | null;
      };
    };
    if (!json.ok || !json.data) throw new Error('Download failed: bad response');
    const fromPc = json.data.meta?.deviceName ?? (json.data.deviceId === this.deviceId ? 'this PC' : 'another PC');
    // Build a database file inside userData, then reuse the local staging flow
    // (which validates the SQLite header before accepting).
    const tmpPath = path.join(app.getPath('userData'), `cloud-restore-${Date.now()}.db`);
    try {
      if (json.data.format === CHUNKS_FORMAT) {
        // Every chunk is checked against its name and the whole against sha256…
        if (!json.data.chunks?.length || !json.data.sha256) throw new Error('Download failed: bad response');
        const dump = await downloadChunkedCopy(this.bridgeApi(c), { chunks: json.data.chunks, sha256: json.data.sha256 });
        const out = new Database(tmpPath);
        try {
          await rebuildDatabase(dump, rowSink(out));
          // …and the rebuilt database must export to exactly what was uploaded.
          if (!(await dumpDatabase(rowSource(out))).equals(dump)) {
            throw new Error('The rebuilt cloud copy does not match what was uploaded; refusing to restore it.');
          }
        } finally {
          out.close();
        }
      } else {
        if (!json.data.dataBase64) throw new Error('Download failed: bad response');
        const gz = Buffer.from(json.data.dataBase64, 'base64');
        if (json.data.sha256) {
          const digest = createHash('sha256').update(gz).digest('hex');
          if (digest !== json.data.sha256) {
            throw new Error(
              'The cloud copy does not match the checksum the server recorded when it was uploaded. It is damaged or was altered; refusing to restore it. Pick another copy.',
            );
          }
        }
        fs.writeFileSync(tmpPath, gunzipSync(gz));
      }
      return stageRestoreFromPath(tmpPath, {
        source: 'cloud',
        label: `cloud copy ${json.data.fileName} from ${fromPc}`,
        fromDeviceId: json.data.deviceId ?? null,
        byUserId: opts.byUserId,
        connection:
          opts.captureConnection && c.siteUrl && c.bridgeSecret
            ? { siteUrl: c.siteUrl, bridgeSecretSealed: sealSecret(c.bridgeSecret) }
            : null,
      });
    } finally {
      for (const suffix of ['', '-journal']) {
        try {
          fs.unlinkSync(tmpPath + suffix);
        } catch {
          // not created (download failed first) — nothing to tidy
        }
      }
    }
  }

  private async api(
    conn: BridgeConnection,
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    // Hard timeout so a hung connection can never wedge the poll loop. Without
    // this, one stalled request left `this.running` true forever and the
    // bridge silently stopped pulling orders (while manual actions kept
    // working). 20s is generous for one ≤1 MB cloud-copy chunk on shop Wi-Fi.
    // The clock stops once the headers are in: what is left of it is for
    // reading an ack or status answer (readAnswer).
    const controller = new AbortController();
    const by = Date.now() + API_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    const answered = (res: Response): Response => {
      answerLimits.set(res, { by, hangUp: () => controller.abort() });
      return res;
    };
    try {
      const request: RequestInit = {
        ...init,
        signal: controller.signal,
        // Redirects are followed by hand below. Left to fetch, a cross-origin
        // redirect drops the Authorization header (per the Fetch spec), so a
        // site URL of https://cheeseoclock.net — which 308s to www. — reached
        // the API with no bearer and every call 401'd: no orders, no cloud
        // backups, and only "Pull failed: HTTP 401" in Settings to show for it.
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${conn.bridgeSecret}`,
          ...(init?.headers ?? {}),
        },
      };
      const cached = this.canonicalOrigin;
      const origin = cached && cached.for === conn.siteUrl ? cached.origin : conn.siteUrl;
      const res = await fetch(`${origin}${path}`, request);
      if (res.status < 300 || res.status >= 400) return answered(res);
      // Only honour a redirect that is plain host canonicalisation (apex → www,
      // http → https). Anything that changes the path is not our API.
      const location = res.headers.get('location');
      if (!location) return answered(res);
      const target = new URL(location, `${origin}${path}`);
      const requested = new URL(`${origin}${path}`);
      if (target.protocol !== 'https:' || target.pathname !== requested.pathname) return answered(res);
      this.canonicalOrigin = { for: conn.siteUrl, origin: target.origin };
      return answered(await fetch(`${target.origin}${path}`, request));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Resolve the actor for bridge-created records. Web orders need a
   * cashier_id (FK to users) — we use the first active admin as the
   * system actor. Cached after first lookup.
   */
  private resolveActor(): { userId: string; deviceId: string } | null {
    if (!this.db) return null;
    if (!this.systemUserId) {
      const row = this.db
        .prepare(
          `SELECT id FROM users
            WHERE is_active = 1 AND deleted_at IS NULL
            ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END
            LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      this.systemUserId = row?.id ?? null;
    }
    if (!this.systemUserId) return null;
    return { userId: this.systemUserId, deviceId: this.deviceId };
  }

  // ---- inbound ------------------------------------------------------------

  /**
   * The site claims each order it hands out for the till that asked (two tills, one cook).
   * `bills=app_credit` (APP CREDIT, 0058): this till bills an app order's Cheese Cash, so the
   * site may hand it one that carries some; a till that does not say so is never given one.
   */
  private ordersPath(): string {
    return `/api/bridge/orders?device=${encodeURIComponent(this.deviceId)}&bills=app_credit`;
  }

  private async pullNewOrders(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db) return;
    const res = await this.api(cfg, this.ordersPath());
    if (!res.ok) throw new Error(`Pull failed: HTTP ${res.status}`);
    const json = (await res.json()) as { ok: boolean; data?: WebOrder[] };
    if (!json.ok || !json.data) throw new Error('Pull failed: bad response');

    for (const order of json.data) {
      await this.importOne(cfg, order);
    }
  }

  private async importOne(cfg: WebBridgeConfig, web: WebOrder): Promise<void> {
    const db = this.db!;
    const now = nowIso();

    // Idempotency: skip anything we've already imported (or permanently failed).
    const existing = db
      .prepare(`SELECT pos_order_id, status, attempts FROM web_order_imports WHERE web_order_id = ?`)
      .get(web.id) as
      | { pos_order_id: string | null; status: string; attempts: number }
      | undefined;
    if (existing?.pos_order_id) {
      // Imported before, and the website still hands it out as 'new': the
      // ack never landed. Ack it again (checked, and recorded if it lands).
      const local = findOrder(db, existing.pos_order_id);
      if (local) {
        await this.ackImported(cfg, { webOrderId: web.id, posOrderId: local.id, orderNumber: local.orderNumber });
      }
      return;
    }
    if (existing && existing.status === 'failed') return;
    if (isStaleWebOrder(web.createdAt, MAX_IMPORT_AGE_MS)) {
      // Placed too long ago to cook now (the till was down when it arrived).
      // Record it as failed so it is never retried, and tell the site so the
      // customer's tracker shows "couldn't confirm — please call".
      db.prepare(
        `INSERT INTO web_order_imports (web_order_id, status, attempts, last_error, created_at, updated_at)
         VALUES (?, 'failed', 0, 'stale', ?, ?)
         ON CONFLICT(web_order_id) DO UPDATE SET
           status = 'failed', last_error = 'stale', updated_at = excluded.updated_at`,
      ).run(web.id, now, now);
      await this.api(cfg, `/api/bridge/orders/${web.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'cancelled' }),
      }).catch(() => undefined);
      log.info('Web order too old to cook — cancelled instead of imported', {
        webOrderId: web.id,
        createdAt: web.createdAt,
        maxAgeMs: MAX_IMPORT_AGE_MS,
      });
      // Staff hear nothing of it otherwise, and the customer was told to call.
      const staleNotice = {
        webOrderId: web.id,
        customerName: web.customerName,
        customerPhone: web.customerPhone,
        message: 'came in while the till was off — cancelled on the website',
        final: true,
        reason: 'stale' as const,
      };
      notifyRenderer('web-order:import-failed', staleNotice);
      orderAlerts.importFailed(staleNotice);
      return;
    }
    if (existing && existing.attempts >= MAX_IMPORT_ATTEMPTS) {
      db.prepare(
        `UPDATE web_order_imports SET status = 'failed', updated_at = ? WHERE web_order_id = ?`,
      ).run(now, web.id);
      // Tell the site so the customer isn't watching a dead tracker.
      await this.api(cfg, `/api/bridge/orders/${web.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'cancelled' }),
      }).catch(() => undefined);
      const gaveUp = {
        webOrderId: web.id,
        customerName: web.customerName,
        customerPhone: web.customerPhone,
        message: `gave up after ${MAX_IMPORT_ATTEMPTS} attempts`,
        final: true,
        reason: 'gave_up' as const,
      };
      notifyRenderer('web-order:import-failed', gaveUp);
      orderAlerts.importFailed(gaveUp);
      return;
    }

    const actor = this.resolveActor();
    if (!actor) {
      log.warn('Web bridge: no active admin/manager user to attribute orders to');
      return;
    }

    // Record the attempt BEFORE importing so a crash mid-import is visible.
    db.prepare(
      `INSERT INTO web_order_imports (web_order_id, attempts, created_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(web_order_id) DO UPDATE SET
         attempts = web_order_imports.attempts + 1, updated_at = excluded.updated_at`,
    ).run(web.id, now, now);

    try {
      // Steps 1–4 are one transaction: an import that fails halfway (an item
      // gone from the menu, say) must leave nothing behind. It used to leave
      // an 'open' shell — and another on every retry — that sat on the Live
      // Orders board as a half-imported order.
      // A pickup is collected from the counter at PICKUP_DISCOUNT_PERCENT off:
      // a takeaway order with the discount on it, no address. Orders from a
      // site that predates pickup carry no fulfilment and are deliveries.
      const pickup = web.fulfilment === 'pickup';
      const pickupPercent = pickupPercentOf(web);
      // v0.7.37 (WEBSITE DELIVERY DISCOUNT): the % the website took off a
      // delivery's food, read back from the order; 0 for every delivery that
      // carries no discount (all of them before), which imports as before.
      const deliveryPercent = pickup ? 0 : deliveryPercentOf(web);
      // A discounted web order (a pick-up, or a delivery with the website's %)
      // with ANY line the website flagged no discount (NO DISCOUNT ON VALUE
      // DEALS) was priced by those flags: its lines take the website's flags
      // and its % leaves them alone. Every other web order (an undiscounted
      // delivery, nothing marked, a website older than the mark, which
      // discounted every line) takes the till's own categories, under a % over
      // every line (a delivery's % never over its charge).
      // v0.7.50 (WEBSITE DISCOUNT BY CATEGORY): an order whose discount came in parts — a category's own %
      // beside the main one — carries them (null for every other order, which imports as before).
      const parts = readDiscountParts(web.discountParts);
      const followSite = (pickup || deliveryPercent > 0 || parts !== null) && web.items.some((l) => l.noDiscount === true);
      // APP CREDIT (0058): the Cheese Cash the customer spent in the app, taken off AFTER tax
      // (web.totalCents is the bill less it). Whole rupees, 0 or more; absent (every website order,
      // a site from before phase 2) or unreadable: 0, and the order imports exactly as before.
      const appCreditCents = readAppCreditCents(web);
      const sentCredit = (web as { appCreditCents?: unknown }).appCreditCents;
      if (appCreditCents === 0 && sentCredit !== undefined && sentCredit !== null && sentCredit !== 0) {
        log.warn('Web order Cheese Cash unreadable: imported without it', { webOrderId: web.id, appCreditCents: sentCredit });
      }
      let appliedCreditCents = 0;
      const order = db.transaction(() => {
        // 1. Local order shell (delivery or takeaway, source web).
        const tag = pickup ? '[web pick-up]' : '[web]';
        const shell = createOrder(
          db,
          {
            mode: pickup ? 'takeaway' : 'delivery',
            source: 'web',
            notes: web.notes ? `${tag} ${web.notes}` : pickup ? '[web pick-up order]' : '[web order]',
          },
          actor,
        );

        // 2. Customer (+ address for a delivery; both dedupe internally).
        const customer = createCustomer(
          db,
          { name: web.customerName, phone: web.customerPhone },
          actor,
        );
        if (pickup) {
          snapshotCustomerOntoOrder(
            db,
            { orderId: shell.id, customerId: customer.id, addressId: null },
            actor,
          );
        } else {
          const address = createAddress(
            db,
            {
              customerId: customer.id,
              label: 'Web order',
              addressLine: web.addressLine,
              area: web.area ?? null,
            },
            actor,
          );
          snapshotCustomerOntoOrder(
            db,
            { orderId: shell.id, customerId: customer.id, addressId: address.id },
            actor,
          );
        }

        // 3. Items. POS re-prices from its own menu (authoritative). If an item
        //    vanished from the menu since publish, the whole import throws and
        //    retries — after MAX_IMPORT_ATTEMPTS it's cancelled with a notice.
        for (const line of web.items) {
          // A delivery charge the owner has just made on the other till, whose item the link has
          // not brought here yet: made here with the same (name-based) id rather than failing the
          // order until it is cancelled.
          const onMenu = db
            .prepare(`SELECT 1 AS x FROM menu_items WHERE id = ? AND deleted_at IS NULL`)
            .get(line.posItemId);
          const menuItemId = onMenu
            ? line.posItemId
            : (deliveryChargeItemForWebOrder(db, line, actor) ?? line.posItemId);
          addOrderItem(
            db,
            {
              orderId: shell.id,
              menuItemId,
              quantity: line.quantity,
              modifierIds: line.modifiers.map((m) => m.posModifierId),
              notes: line.notes,
              // Placed at the fee the website showed: a Save that has since moved the area to another
              // fee switched this one off, and the order still carries it (the customer's price).
              allowSwitchedOffDeliveryCharge: true,
              // The website's flag, true or false, on a pick-up it priced by its flags (followSite);
              // otherwise absent, so the till's own category decides (a delivery charge is never marked).
              ...(followSite ? { noDiscount: line.noDiscount === true } : {}),
              // The website priced it with its tax inside (0057): billed so, the customer's price, whatever
              // the till's item says now. Unmarked: the till's own item decides, as before.
              ...(line.taxIncluded === true ? { taxIncluded: true } : {}),
            },
            actor,
          );
        }

        // The pickup offer, priced by the till itself on its own subtotal
        // (the site showed the same maths — apps/web lib/pricing). It is the
        // owner's standing offer, above the percent that needs a manager PIN
        // at the counter, so the bridge's actor (the shop's admin — see
        // resolveActor) is recorded as its approver. It is worked by the
        // WEBSITE's rule, frozen on the row (the % over every line the site
        // priced, as lib/pricing priceOrder does), never the till's
        // "discount also comes off the delivery charge" switch: the till
        // takes off exactly what the customer was shown. On a pick-up the
        // website priced by its flags the rule leaves those lines alone; a
        // pick-up of flagged lines only reads 0% and gets no discount row.
        // The parts, when the order carries them (v0.7.50): one offer row each, over its own lines,
        // worked by the offers engine exactly as the website priced them. The one-% paths below are
        // every other order's.
        if (parts !== null) {
          applyWebsiteDiscountParts(db, shell.id, parts, actor, { pickup });
        } else if (pickup && pickupPercent > 0) {
          applyDiscount(
            db,
            {
              orderId: shell.id,
              discountType: 'percent',
              value: pickupPercent,
              reason: `Website pick-up ${pickupPercent}% off`,
              approverUserId: actor.userId,
            },
            actor,
            { rule: websiteDiscountRule(followSite) },
          );
        }

        // The website delivery % (v0.7.37): the same standing offer, on the
        // food only — the frozen rule leaves the delivery charge at full price
        // (the website priced it so) and, when the order carries the website's
        // marks, the value deals too. A delivery of value deals only reads 0%.
        if (parts === null && !pickup && deliveryPercent > 0) {
          applyDiscount(
            db,
            {
              orderId: shell.id,
              discountType: 'percent',
              value: deliveryPercent,
              reason: `Website delivery ${deliveryPercent}% off`,
              approverUserId: actor.userId,
            },
            actor,
            { rule: websiteDiscountRule(followSite, { alsoOffDeliveryCharge: false }) },
          );
        }

        // The Cheese Cash (app), after the discounts (the bill it comes off is final): its own
        // flat line on the order, never more than the till's total; the customer pays the rest.
        if (appCreditCents > 0) appliedCreditCents = setOrderAppCredit(db, shell.id, appCreditCents, actor).appCreditCents;

        // 4. Onto the Live Orders board (also validates customer/address).
        sendOrderToKitchen(db, shell.id, actor);

        // When the customer placed it and what the website showed them (0046):
        // the till shows when the website would cancel it unconfirmed, and a
        // changed total again after a restart. acked_at and alert_seen_at stay
        // NULL — not confirmed, not seen — until the ack lands and someone looks.
        db.prepare(
          `UPDATE web_order_imports
              SET pos_order_id = ?, status = 'imported', imported_at = ?,
                  last_pushed_status = 'accepted', updated_at = ?,
                  web_created_at = ?, web_total_cents = ?
            WHERE web_order_id = ?`,
        ).run(
          shell.id,
          now,
          now,
          typeof web.createdAt === 'string' && web.createdAt ? web.createdAt : null,
          Number.isInteger(web.totalCents) ? web.totalCents : null,
          web.id,
        );
        return shell;
      })();

      // 5. Kitchen ticket (per Settings → Printer) so the team sees paper for
      //    web orders too; the bill prints when the order goes out (Send out,
      //    or Assign rider).
      printSpooler.onOrderEvent(order.id, 'sent_to_kitchen');
      this.importedTotal += 1;

      // The order is saved and on the board: say so before talking to the site.
      // The till prices it from its own menu; if that is not what the customer
      // was shown (a price changed since the menu was last published), the
      // rider would ask for a different amount — so staff are told to call.
      // With Cheese Cash (app) on it: the website's total is the bill less the credit, so it is
      // compared with what the customer pays the till (the banner shows that too).
      const tillBillCents = getOrderSnapshot(db, order.id)?.order.totalCents ?? null;
      const tillTotalCents = tillBillCents === null ? null : tillBillCents - appliedCreditCents;
      const totalDiffers =
        tillTotalCents !== null && typeof web.totalCents === 'number' && tillTotalCents !== web.totalCents;
      log.info('Web order imported', {
        webOrderId: web.id,
        posOrder: order.orderNumber,
        totalCents: tillTotalCents,
        webTotalCents: web.totalCents,
        ...(appliedCreditCents > 0 ? { appCreditCents: appliedCreditCents, billCents: tillBillCents } : {}),
      });
      if (totalDiffers) {
        log.warn('Web order total differs from the website', {
          webOrderId: web.id,
          posOrder: order.orderNumber,
          tillTotalCents,
          webTotalCents: web.totalCents,
        });
      }
      const received = {
        orderId: order.id,
        orderNumber: order.orderNumber,
        customerName: web.customerName,
        // For the banner: "New online order #0042 · Delivery · Rs 1,850".
        webOrderId: web.id,
        fulfilment: pickup ? ('pickup' as const) : ('delivery' as const),
        totalCents: tillTotalCents,
        ...(totalDiffers && tillTotalCents !== null
          ? { totalMismatch: { webTotalCents: web.totalCents, tillTotalCents } }
          : {}),
      };
      notifyRenderer('web-order:received', received);
      // Kept in the main process too, so a screen that starts after this
      // (restart, reload) still rings; never throws.
      orderAlerts.orderReceived(received);
      this.lastImportError = null;

      // 6. Ack to the site (flips 'new' → 'accepted'), its answer checked and
      //    recorded. ackImported never throws: a timeout here (shop Wi-Fi)
      //    used to land in the import catch below, and staff got "Website
      //    order not imported — call the customer" for an order already on
      //    the board — and re-keyed it, so it was cooked twice (audit
      //    2026-09-25). An ack that did not land leaves acked_at NULL, and the
      //    next poll asks again before its GET (retryAcks).
      await this.ackImported(cfg, { webOrderId: web.id, posOrderId: order.id, orderNumber: order.orderNumber });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      db.prepare(
        `UPDATE web_order_imports SET last_error = ?, updated_at = ? WHERE web_order_id = ?`,
      ).run(message, nowIso(), web.id);
      // Surface the reason so Settings → Website shows it and the operator
      // isn't left guessing why an order didn't arrive.
      this.lastImportError = `${web.customerName}: ${message}`;
      log.warn('Web order import failed (will retry)', { webOrderId: web.id, message });
      notifyRenderer('web-order:import-failed', {
        webOrderId: web.id,
        customerName: web.customerName,
        customerPhone: web.customerPhone,
        message,
        // Still retrying: "call the customer" now is how an order got cooked twice.
        final: false,
        reason: 'error',
      });
    }
  }

  // ---- acks ---------------------------------------------------------------

  /**
   * POST the ack for an order this till imported, and CHECK the answer (it
   * used to be sent and forgotten, so a lost ack left the order 'new' on the
   * website until its 45-minute cancel, with nobody at the till knowing).
   * Never throws: the order is on the board whatever the website says.
   *   - no answer, or a refusal (not 2xx, or ok:false): 'failed', logged with
   *     the status. acked_at stays NULL and the next poll asks again.
   *   - acked:false: the website's order is not 'new' any more. That answer is
   *     the same for "an earlier ack landed" and "cancelled", so
   *     confirmNotNew finds out which.
   *   - anything else (an older website's {data:{}} included): confirmed,
   *     and recorded.
   */
  private async ackImported(cfg: WebBridgeConfig, t: AckTarget): Promise<AckOutcome> {
    try {
      let res: Response;
      try {
        res = await this.api(cfg, `/api/bridge/orders/${t.webOrderId}/ack`, {
          method: 'POST',
          body: JSON.stringify({ posOrderId: t.posOrderId, posOrderNumber: t.orderNumber }),
        });
      } catch (e) {
        log.warn('Web order ack failed (imported; will re-ack next poll)', {
          webOrderId: t.webOrderId,
          error: e instanceof Error ? e.message : String(e),
        });
        return 'failed';
      }
      const body = res.ok ? await readAnswer(res) : null;
      if (!res.ok || body?.ok === false) {
        log.warn('Web order ack refused (imported; will re-ack next poll)', {
          webOrderId: t.webOrderId,
          status: res.status,
        });
        return 'failed';
      }
      if (body?.data?.acked === false) return await this.confirmNotNew(cfg, t);
      markWebOrderAcked(this.db!, t.webOrderId, nowIso());
      return 'acked';
    } catch (e) {
      log.warn('Web order ack not recorded (will re-ack next poll)', {
        webOrderId: t.webOrderId,
        error: e instanceof Error ? e.message : String(e),
      });
      return 'failed';
    }
  }

  /**
   * The ack answered acked:false. The till pushes its own status for the
   * order — what pushStatusUpdates would send (a deleted order is
   * 'cancelled') — and reads the status route's answer
   * (apps/web .../orders/[id]/status/route.ts):
   *   - updated:true, or a final status it kept (delivered, or the cancel the
   *     till itself pushed): confirmed, and what it holds recorded;
   *   - updated:false holding 'cancelled' that the till did not push: the
   *     website cancelled an order the kitchen has → siteCancelled;
   *   - 404: the website has no such order — nothing to wait for (logged);
   *   - no answer or another refusal: 'failed', asked again next poll.
   * The till's own status can never move the customer's tracker back.
   */
  private async confirmNotNew(cfg: WebBridgeConfig, t: AckTarget): Promise<AckOutcome> {
    const db = this.db!;
    const pushed = this.webStatusOf(t.posOrderId);
    let res: Response;
    try {
      res = await this.api(cfg, `/api/bridge/orders/${t.webOrderId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: pushed }),
      });
    } catch (e) {
      log.warn('Web order check failed (imported; will re-ack next poll)', {
        webOrderId: t.webOrderId,
        error: e instanceof Error ? e.message : String(e),
      });
      return 'failed';
    }
    if (res.status === 404) {
      log.warn('Website has no record of an imported order', { webOrderId: t.webOrderId, posOrder: t.orderNumber });
      markWebOrderAcked(db, t.webOrderId, nowIso());
      return 'acked';
    }
    const body = res.ok ? await readAnswer(res) : null;
    if (!res.ok || body?.ok === false) {
      log.warn('Web order check refused (imported; will re-ack next poll)', {
        webOrderId: t.webOrderId,
        status: res.status,
      });
      return 'failed';
    }
    const held = heldStatus(body, pushed);
    if (held === 'cancelled' && pushed !== 'cancelled') {
      this.siteCancelled(t.webOrderId, t.posOrderId);
      return 'cancelled_on_site';
    }
    recordPushedStatus(db, t.webOrderId, held, nowIso());
    return 'acked';
  }

  /** The status the website should hold for this order, by the till: a deleted order is cancelled. */
  private webStatusOf(posOrderId: string): Exclude<WebOrderStatus, 'new'> {
    const row = this.db!
      .prepare(`SELECT status, deleted_at FROM orders WHERE id = ?`)
      .get(posOrderId) as { status: OrderStatus; deleted_at: string | null } | undefined;
    if (!row) return 'accepted';
    return row.deleted_at ? 'cancelled' : (mapPosStatusToWeb(row.status) ?? 'accepted');
  }

  /**
   * Ask again about every order imported in the last 2 hours that the
   * website has not confirmed, oldest first. It runs before the poll's GET,
   * which is what runs the website's 45-minute cancel; and it is needed at
   * all because once the website has accepted an order its GET stops handing
   * it back, so an ack whose answer was lost would otherwise never be put
   * right, and the till would warn "not confirmed" for nothing. Stops at the
   * first failure: offline, that is one call per poll, not 25 timeouts.
   * A database error throws (the tick logs it).
   */
  private async retryAcks(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db) return;
    const since = new Date(Date.now() - ACK_RETRY_WINDOW_MS).toISOString();
    for (const t of listUnackedImports(this.db, since, ACK_RETRY_BATCH)) {
      if ((await this.ackImported(cfg, t)) === 'failed') break;
    }
  }

  /**
   * The website cancelled an order the kitchen has (its 45-minute cancel of
   * an order it never saw confirmed, or by hand) and told the customer it
   * did not go through. Recorded once (markCancelledOnSite); the first time,
   * every screen gets a loud card and Windows its notice: someone has to call
   * the customer. The name and phone travel for the signed-in card only (the
   * notice and the PIN screen never show the phone). Never throws.
   */
  private siteCancelled(webOrderId: string, posOrderId: string): void {
    const db = this.db;
    if (!db) return;
    try {
      if (!markCancelledOnSite(db, webOrderId, nowIso())) return;
      const o = db
        .prepare(`SELECT order_number, customer_name_snapshot, customer_phone_snapshot FROM orders WHERE id = ?`)
        .get(posOrderId) as
        | { order_number: string; customer_name_snapshot: string | null; customer_phone_snapshot: string | null }
        | undefined;
      log.warn('Website cancelled an order the kitchen has', { webOrderId, posOrder: o?.order_number ?? posOrderId });
      const notice = {
        webOrderId,
        customerName: o?.customer_name_snapshot ?? '',
        customerPhone: o?.customer_phone_snapshot ?? null,
        orderNumber: o?.order_number ?? null,
        message: 'cancelled on the website while the kitchen had it',
        final: true,
        reason: 'cancelled_on_site' as const,
      };
      notifyRenderer('web-order:import-failed', notice);
      orderAlerts.importFailed(notice);
    } catch (e) {
      log.warn('Website cancel of an order not recorded', {
        webOrderId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // ---- outbound -----------------------------------------------------------

  private async pushStatusUpdates(cfg: WebBridgeConfig): Promise<void> {
    const db = this.db!;
    const rows = db
      .prepare(
        `SELECT wi.web_order_id, wi.pos_order_id, wi.last_pushed_status,
                o.status AS pos_status, o.deleted_at AS pos_deleted_at
           FROM web_order_imports wi
           JOIN orders o ON o.id = wi.pos_order_id
          WHERE wi.status = 'imported'
            -- Stop tracking once the customer-facing journey is over…
            AND (IFNULL(wi.last_pushed_status, '') NOT IN ('delivered', 'cancelled', '${REFUND_TOLD}')
                 -- …except a full refund (or a delete) after the website was told delivered: told
                 -- 'cancelled' once more, so an app order's Cheese Cash goes back (REFUND_TOLD).
                 OR (wi.last_pushed_status = 'delivered'
                     AND (o.status = 'refunded' OR o.deleted_at IS NOT NULL)))`,
      )
      .all() as Array<{
      web_order_id: string;
      pos_order_id: string;
      last_pushed_status: string | null;
      pos_status: OrderStatus;
      pos_deleted_at: string | null;
    }>;

    for (const row of rows) {
      // An order deleted here (the owner deleting a test order, 0043) is
      // cancelled as far as the customer is concerned. A site that already
      // holds a final status keeps it (it answers updated:false below).
      const webStatus = row.pos_deleted_at ? 'cancelled' : mapPosStatusToWeb(row.pos_status);
      if (!webStatus || webStatus === row.last_pushed_status) continue;
      const res = await this.api(cfg, `/api/bridge/orders/${row.web_order_id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: webStatus }),
      });
      if (!res.ok) continue;
      // A site that says the order is already final (delivered / cancelled)
      // answers updated:false — record what it holds so we stop pushing.
      const held = heldStatus(await readAnswer(res), webStatus);
      // 'cancelled' (a full refund, a delete) for an order the website holds as delivered: it keeps
      // 'delivered' for the customer (updated:false) and settles the app's Cheese Cash as cancelled.
      // Recorded as told, so it is never pushed again.
      if (webStatus === 'cancelled' && held === 'delivered') {
        recordPushedStatus(db, row.web_order_id, REFUND_TOLD, nowIso());
        continue;
      }
      // It holds 'cancelled' and the till did not cancel it: the website
      // cancelled an order the kitchen has. That used to be recorded
      // silently, and nobody called the customer.
      if (held === 'cancelled' && webStatus !== 'cancelled') {
        this.siteCancelled(row.web_order_id, row.pos_order_id);
        continue;
      }
      // Any answer is also the website confirming it has the order.
      recordPushedStatus(db, row.web_order_id, held, nowIso());
    }
  }

  // ---- store status heartbeat ---------------------------------------------

  /**
   * Tell the website whether this till is accepting online orders. Sent on
   * every tick and immediately whenever the setting changes, because the
   * website refuses checkout unless a recent heartbeat says yes: an order
   * placed while nobody is polling would be paid for on delivery and never
   * cooked. Going quiet (laptop shut, no internet) closes the site by itself
   * once the last beat goes stale.
   *
   * "Yes" needs both the owner's switch (cfg.enabled) and no shift pause
   * (storeAcceptingOrders). Pushes go one at a time, and the pause is read
   * when a push is sent rather than when it was asked for, so the last word
   * the site hears is always the current one.
   *
   * `closing` (sayTillClosing): "not accepting" with no reason, the same
   * words as the owner's switch-off, so the website needs no change for it.
   */
  private pushStoreStatus(cfg: WebBridgeConfig, opts: { closing?: boolean } = {}): Promise<void> {
    const push = this.storePush.then(async () => {
      const pause = this.db ? getWebOrdersShiftPause(this.db) : null;
      const beat = storeHeartbeatBody(opts.closing ? { enabled: false } : cfg, pause, this.deviceId);
      const res = await this.api(cfg, '/api/bridge/status', {
        method: 'PUT',
        body: JSON.stringify(beat),
      });
      if (!res.ok) {
        // A website deployed before this feature has no such route. Nothing to
        // do about it here — the gate lives on the site, so a site without the
        // route simply has no gate and keeps behaving as it did.
        log.warn('Store status heartbeat rejected', { status: res.status });
      }
    });
    // The queue carries on past a failed push; the caller still sees it fail.
    this.storePush = push.catch(() => undefined);
    return push;
  }

  // ---- menu publish -------------------------------------------------------

  /**
   * The owner's Publish (and a menu file import, and "Publish the menu by
   * itself"): the menu goes to the website, with the owner's settings block
   * (the delivery areas and fees, the pick-up offer) once one of those is
   * saved (shared-types web-bridge.ts, THE SETTINGS BLOCK). The block is
   * checked against the same menu first; one that would not pass goes
   * without, and the reason shows in Settings → Online orders. The website
   * stores menu and block together or neither: when it refuses the block,
   * the menu is sent again without it. The till records what the website
   * says it holds. (A Save sends the block ALONE: publishSettingsAlone.)
   *
   * Once one of the shop keys is saved, the SHOP block goes with it too
   * (THE SHOP BLOCK): refused (shop_invalid), the menu is sent again
   * without it — the settings block still goes. The website's answer names
   * the home page's featured items it can't find (homeMissing).
   */
  async publishMenu(): Promise<PublishMenuSummary> {
    if (!this.db) throw new Error('Bridge not initialized');
    const db = this.db;
    const cfg = getWebBridgeConfig(db);
    const ready = isWebBridgeReady(cfg);
    if (!ready.ok) throw new Error(`Configure first: ${ready.missing.join(', ')}`);

    this.settingsPublishing = true;
    try {
      // Menu and blocks read together, so the settings block's fee items are this menu's.
      const { menu, photosLeftOut, sb, shop } = db.transaction(() => {
        const r = buildPublishedMenuReport(db);
        return {
          menu: r.menu,
          photosLeftOut: r.photosLeftOut,
          sb: settingsBlockFor(db, r.menu, this.deviceId),
          shop: shopBlockFor(db, this.deviceId),
        };
      })();
      const itemCount = menu.categories.reduce((s, c) => s + c.items.length, 0);
      const send = (body: PublishedMenu) => this.api(cfg, '/api/bridge/menu', { method: 'PUT', body: JSON.stringify(body) });
      let sentBlock = sb.block !== null;
      let sentShop = shop.block !== null;
      // Nothing saved: exactly the menu as before (no `settings`, no `shop` key).
      const bodyOf = (): PublishedMenu => ({
        ...menu,
        ...(sentBlock && sb.block ? { settings: sb.block } : {}),
        ...(sentShop && shop.block ? { shop: shop.block } : {}),
      });
      let res = await send(bodyOf());
      // The website refuses a block with the menu: that block is dropped and the menu goes again (at most three sends).
      while (!res.ok) {
        const text = await res.text().catch(() => '');
        const settingsRefusal = sentBlock ? settingsRefusalOf(text) : null;
        const shopRefusal = settingsRefusal === null && sentShop ? shopRefusalOf(text) : null;
        if (settingsRefusal !== null) {
          this.noteSettings(sb.stamp, 'refused', settingsRefusal);
          sentBlock = false;
        } else if (shopRefusal !== null) {
          this.noteShop(shop.stamp, 'refused', shopRefusal);
          sentShop = false;
        } else {
          throw new Error(`Publish failed: HTTP ${res.status} ${text.slice(0, 200)}`);
        }
        res = await send(bodyOf());
      }
      const data = ((await res.json().catch(() => null)) as { data?: Partial<PublishMenuResult> } | null)?.data ?? null;
      this.settingsAnswered(sb.stamp, sentBlock, data);
      if (!sentBlock && sb.problem) this.noteSettings(sb.stamp, 'refused', sb.problem);
      this.shopAnswered(shop.stamp, sentShop, data);
      if (!sentShop && shop.problem) this.noteShop(shop.stamp, 'refused', shop.problem);
      // An older website took the menu (and the block) but dropped "Pick-up only" and the messages:
      // say so — the owner's Publish once the website is updated sends them again.
      const olderWebsite =
        data?.websiteMessages !== true && carriesWebsiteMessages(sentBlock ? sb.block : null, menu);
      if (olderWebsite) this.noteSettings(sb.stamp, 'unsupported', OLDER_WEBSITE_DROPS);
      // …and one older than v0.7.37 dropped "also on delivery orders": deliveries stay full price.
      else if (websiteDroppedDeliveryDiscount(sentBlock ? sb.block : null, data)) {
        this.noteSettings(sb.stamp, 'unsupported', OLDER_WEBSITE_NO_DELIVERY_DISCOUNT);
      }
      // …and one older than v0.7.34 dropped the items no discount comes off: its pick-up % still
      // comes off value deals. Noted under its own key (DEALS_NOTE_KEY), whatever the settings
      // block: Settings says it over the note above (the same update and Publish fix both), and
      // after a refusal of the block. A website that keeps the mark, or a menu with none, clears it.
      this.noteKeepsDeals(data?.noDiscountItems !== true && carriesNoDiscount(menu));

      log.info('Menu published to website', {
        categories: menu.categories.length,
        items: itemCount,
        settings: sentBlock ? (data?.settings ?? 'unknown') : sb.problem ? 'not sent' : 'none',
      });
      // Before, a photo too big for the website was left out silently (sweep B5): say which.
      if (photosLeftOut.length > 0) {
        log.warn('Menu published without some photos (too big for the website)', {
          items: photosLeftOut.map((p) => p.name),
        });
      }
      const homeMissing = Array.isArray(data?.homeMissing) ? data.homeMissing.filter((n): n is string => typeof n === 'string') : null;
      if (homeMissing && homeMissing.length > 0) log.warn('The website’s home page is missing featured items (hidden)', { items: homeMissing });
      const shopPublish = this.shopPublishStatus(true);
      return {
        categories: menu.categories.length,
        items: itemCount,
        photosLeftOut,
        ...(olderWebsite ? { olderWebsite } : {}),
        ...(homeMissing ? { homeMissing } : {}),
        ...(shopPublish.state !== 'none' ? { shopPublish } : {}),
      };
    } finally {
      this.publishingDone();
    }
  }

  /**
   * The till sending its settings block by itself (maybePublishSettings):
   * the block ALONE (PUT /api/bridge/settings, THE BLOCK ALONE) with only
   * the "Delivery Charge (Rs N)" items its areas charge, as this till's
   * menu has them. The website stores it with the menu it already holds —
   * the last one published — so a Save never publishes a price, an item or
   * a photo the owner changed on the till and has not published. When the
   * till's own check stops the block, the website refuses it, the website
   * has no menu yet or is older than this route, nothing more is sent and
   * the reason is noted for that stamp. Any other failure throws (retried).
   */
  private async publishSettingsAlone(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db) return;
    const db = this.db;
    this.settingsPublishing = true;
    try {
      // The block is checked against this till's menu, and its fee items come from it — nothing else of it goes.
      const { menu, sb } = db.transaction(() => {
        const m = buildPublishedMenu(db);
        return { menu: m, sb: settingsBlockFor(db, m, this.deviceId) };
      })();
      if (!sb.block) {
        if (sb.problem) this.noteSettings(sb.stamp, 'refused', sb.problem);
        return;
      }
      const body: PublishSettingsBody = { settings: sb.block, feeItems: feeItemsForBlock(sb.block, menu) };
      const res = await this.api(cfg, '/api/bridge/settings', { method: 'PUT', body: JSON.stringify(body) });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (res.status === 404) {
          // A website older than the block alone: it needs its update.
          this.noteSettings(sb.stamp, 'unsupported', UNSUPPORTED_WEBSITE);
          return;
        }
        const refusal = settingsRefusalOf(text);
        if (refusal !== null) {
          this.noteSettings(sb.stamp, 'refused', refusal);
          return;
        }
        if (res.status === 409 && /menu_not_published/.test(text)) {
          this.noteSettings(sb.stamp, 'refused', 'The website has no menu yet — press Publish once (it sends the menu with the delivery areas).');
          return;
        }
        throw new Error(`Settings publish failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const data = ((await res.json().catch(() => null)) as { data?: Partial<PublishMenuResult> } | null)?.data ?? null;
      this.settingsAnswered(sb.stamp, true, data);
      // An older website stored the areas but dropped the messages: say so, and send this stamp no more by itself.
      if (data?.websiteMessages !== true && carriesWebsiteMessages(sb.block, null)) {
        this.noteSettings(sb.stamp, 'unsupported', OLDER_WEBSITE_DROPS);
      } else if (websiteDroppedDeliveryDiscount(sb.block, data)) {
        this.noteSettings(sb.stamp, 'unsupported', OLDER_WEBSITE_NO_DELIVERY_DISCOUNT);
      }
      log.info('Website settings sent to the website (the menu stays as published)', {
        feeItems: body.feeItems.length,
        settings: data?.settings ?? 'unknown',
      });
    } finally {
      this.publishingDone();
    }
  }

  /**
   * The till sending its SHOP block by itself (maybePublishShop): the block
   * ALONE (PUT /api/bridge/shop, THE SHOP BLOCK) — the website stores it on
   * the row it holds and changes nothing else. When this till's own check
   * stops it, the website refuses it, has no menu yet or is older than the
   * route, nothing more is sent and the reason is noted for that stamp. Any
   * other failure throws (retried).
   */
  private async publishShopAlone(cfg: WebBridgeConfig): Promise<void> {
    if (!this.db) return;
    const db = this.db;
    this.settingsPublishing = true;
    try {
      const shop = shopBlockFor(db, this.deviceId);
      if (!shop.block) {
        if (shop.problem) this.noteShop(shop.stamp, 'refused', shop.problem);
        return;
      }
      const body: PublishShopBody = { shop: shop.block };
      const res = await this.api(cfg, '/api/bridge/shop', { method: 'PUT', body: JSON.stringify(body) });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (res.status === 404) {
          // A website older than the shop block: it needs its update.
          this.noteShop(shop.stamp, 'unsupported', UNSUPPORTED_WEBSITE_SHOP);
          return;
        }
        const refusal = shopRefusalOf(text);
        if (refusal !== null) {
          this.noteShop(shop.stamp, 'refused', refusal);
          return;
        }
        if (res.status === 409 && /menu_not_published/.test(text)) {
          this.noteShop(shop.stamp, 'refused', 'The website has no menu yet — press Publish once (it sends the menu with the shop details).', { noMenu: true });
          return;
        }
        throw new Error(`Shop details publish failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const data = ((await res.json().catch(() => null)) as { data?: Partial<PublishShopResult> } | null)?.data ?? null;
      this.shopAnswered(shop.stamp, true, data);
      log.info('Shop details sent to the website (the menu stays as published)', { shop: data?.shop ?? 'unknown' });
    } finally {
      this.publishingDone();
    }
  }

  /** What the website said about the shop block of a publish (sent with it or not), or of the block alone. */
  private shopAnswered(sent: ShopStamp, sentShop: boolean, data: WebsiteShopAnswer | null): void {
    if (!this.db) return;
    if (!data || data.shop === undefined) {
      // A website older than the shop block: it dropped it (the menu is stored). Update the website.
      if (sentShop) this.noteShop(sent, 'unsupported', UNSUPPORTED_WEBSITE_SHOP);
      return;
    }
    this.recordShopHeld(data);
    if (sentShop && data.shop === 'stored') this.clearShopNote();
    const held = this.shopHeld()?.held ?? null;
    const local = localShopStamp(this.db);
    const stillNeeded = websiteNeedsShop(local, held, this.deviceId);
    if (sentShop && data.shop === 'ignored_older') {
      // The website kept a newer block (the other till's). Should this till still think it needs its
      // own, the two disagree: never send the same stamp round and round.
      if (stillNeeded && compareShopStamp(local, sent) === 0) {
        this.noteShop(sent, 'refused', 'The website keeps newer shop details than this till’s — save a shop card again to replace them.');
      }
      return;
    }
    // A Save while this one was on its way, or a website that lost the block: look again shortly.
    // Bounded: each look sends this till's current block alone, which the website then holds, or stops.
    if (stillNeeded && !(sentShop && data.shop === 'stored' && compareShopStamp(local, sent) === 0)) {
      this.scheduleShopCheck(SETTINGS_PUBLISH_DELAY_MS);
    }
  }

  /** What the website last said it holds of the shop block, or null when it has never said. */
  private shopHeld(): WebsiteShopHeldRecord | null {
    if (!this.db) return null;
    const v = getSettingRaw(this.db, SHOP_CONFIRMED_KEY) as Partial<WebsiteShopHeldRecord> | null;
    if (!v || typeof v.confirmedAt !== 'string' || !('held' in v)) return null;
    const homeMissing = Array.isArray(v.homeMissing) ? v.homeMissing.filter((n): n is string => typeof n === 'string') : null;
    const h = v.held;
    if (h === null) return { held: null, homeMissing, confirmedAt: v.confirmedAt };
    if (!h || typeof h.stamp?.shopRev !== 'number' || typeof h.stamp.shopAt !== 'string') return null;
    return {
      held: {
        stamp: {
          shopRev: h.stamp.shopRev,
          shopAt: h.stamp.shopAt,
          shopTie: typeof h.stamp.shopTie === 'number' ? h.stamp.shopTie : null,
        },
        deviceId: typeof h.deviceId === 'string' ? h.deviceId : null,
      },
      homeMissing,
      confirmedAt: v.confirmedAt,
    };
  }

  /** Record what the website says it holds of the shop block (an answer, or its status read). */
  private recordShopHeld(data: WebsiteShopAnswer): void {
    if (!this.db) return;
    const held: WebsiteShopHeldRecord['held'] =
      typeof data.shopRev === 'number' && typeof data.shopAt === 'string'
        ? {
            stamp: { shopRev: data.shopRev, shopAt: data.shopAt, shopTie: typeof data.shopTie === 'number' ? data.shopTie : null },
            deviceId: typeof data.shopDeviceId === 'string' ? data.shopDeviceId : null,
          }
        : null;
    const homeMissing = Array.isArray(data.homeMissing)
      ? data.homeMissing.filter((n): n is string => typeof n === 'string')
      : (this.shopHeld()?.homeMissing ?? null);
    const value: WebsiteShopHeldRecord = { held, homeMissing, confirmedAt: nowIso() };
    setSetting(this.db, SHOP_CONFIRMED_KEY, value);
    // The website holds the very stamp a note is about (sent by the other till, say): nothing is
    // wrong with it any more — the note goes (else Settings would say "not updated" for a block it holds).
    const note = this.shopNoteRaw();
    if (held && note && note.stampKey === shopStampKey(held.stamp)) this.clearShopNote();
  }

  /** The note about this shop stamp (refused, this till's own check, an older website), or null. */
  private shopNoteFor(stamp: ShopStamp): SettingsNote | null {
    if (!this.db) return null;
    const v = getSettingRaw(this.db, SHOP_NOTE_KEY) as Partial<SettingsNote> | null;
    if (!v || v.stampKey !== shopStampKey(stamp) || typeof v.message !== 'string') return null;
    if (v.state !== 'refused' && v.state !== 'unsupported') return null;
    return { stampKey: v.stampKey, state: v.state, message: v.message };
  }

  /** The shop note, whatever its stamp (an updated website clears an 'unsupported' one, a start a 'no menu' one). */
  private shopNoteRaw(): SettingsNote | null {
    if (!this.db) return null;
    const v = getSettingRaw(this.db, SHOP_NOTE_KEY) as Partial<SettingsNote> | null;
    if (!v || typeof v.stampKey !== 'string' || typeof v.message !== 'string') return null;
    if (v.state !== 'refused' && v.state !== 'unsupported') return null;
    return { stampKey: v.stampKey, state: v.state, message: v.message, ...(v.noMenu === true ? { noMenu: true as const } : {}) };
  }

  private noteShop(stamp: ShopStamp, state: 'refused' | 'unsupported', message: string, opts: { noMenu?: true } = {}): void {
    if (!this.db) return;
    const note: SettingsNote = { stampKey: shopStampKey(stamp), state, message, ...(opts.noMenu ? { noMenu: true as const } : {}) };
    setSetting(this.db, SHOP_NOTE_KEY, note);
    log.warn('Shop details not on the website', { state, message });
  }

  private clearShopNote(): void {
    if (this.db && getSettingRaw(this.db, SHOP_NOTE_KEY) !== null) deleteSetting(this.db, SHOP_NOTE_KEY);
  }

  /** What the website said about a publish (a block sent with it or not). */
  private settingsAnswered(sent: SettingsStamp, sentBlock: boolean, data: Partial<PublishMenuResult> | null): void {
    if (!this.db) return;
    if (!data || data.settings === undefined) {
      // A website older than the settings block: it dropped it (the menu is stored). Update the website.
      if (sentBlock) this.noteSettings(sent, 'unsupported', UNSUPPORTED_WEBSITE);
      return;
    }
    this.recordWebsiteHeld(data);
    if (sentBlock && data.settings === 'stored') this.clearSettingsNote();
    const held = this.websiteHeld()?.held ?? null;
    const local = localSettingsStamp(this.db);
    const stillNeeded = websiteNeedsSettings(local, held, this.deviceId);
    if (sentBlock && data.settings === 'ignored_older') {
      // The website kept a newer block (the other till's). Should this till still think it needs
      // its own, the two disagree: never send the same stamp round and round.
      if (stillNeeded && compareSettingsStamp(local, sent) === 0) {
        this.noteSettings(sent, 'refused', 'The website keeps newer website settings than this till’s — save the delivery areas, the pick-up offer or the website messages again to replace them.');
      }
      return;
    }
    // What the website holds now may still need this till (a Save while this one was on its way, a
    // menu that lacks the block's fee item after a Publish without the block): look again shortly.
    // Bounded: each look sends this till's current block alone, which the website then holds, or stops.
    if (stillNeeded && !(sentBlock && data.settings === 'stored' && compareSettingsStamp(local, sent) === 0)) {
      this.scheduleSettingsCheck(SETTINGS_PUBLISH_DELAY_MS);
    }
  }

  private noteSettings(stamp: SettingsStamp, state: 'refused' | 'unsupported', message: string): void {
    if (!this.db) return;
    const note: SettingsNote = { stampKey: stampKey(stamp), state, message };
    setSetting(this.db, SETTINGS_NOTE_KEY, note);
    log.warn('Settings not on the website', { state, message });
  }

  private clearSettingsNote(): void {
    if (this.db && getSettingRaw(this.db, SETTINGS_NOTE_KEY) !== null) deleteSetting(this.db, SETTINGS_NOTE_KEY);
  }

  /** Note (or clear) that the website dropped the value-deals mark (DEALS_NOTE_KEY). */
  private noteKeepsDeals(keeps: boolean): void {
    if (!this.db) return;
    if (keeps) {
      setSetting(this.db, DEALS_NOTE_KEY, { at: nowIso() });
      log.warn('The website is older than this till: it still takes the pick-up discount off value deals');
    } else if (getSettingRaw(this.db, DEALS_NOTE_KEY) !== null) {
      deleteSetting(this.db, DEALS_NOTE_KEY);
    }
  }

  /** Did the last Publish find the website dropping the value-deals mark? */
  private keepsDealsNoted(): boolean {
    return !!this.db && getSettingRaw(this.db, DEALS_NOTE_KEY) !== null;
  }
}

// ---------------------------------------------------------------------------

/**
 * Trim the throwaway snapshot before it goes to the cloud. The cloud copy is
 * disaster recovery, not the ledger: it has to stay under the website's 3 MB
 * upload cap, and the two tables that grow fastest carry nothing a restore
 * needs. sync_queue rows are inert while multi-device sync is off (and already
 * delivered once synced_at is set); audit_log older than CLOUD_COPY_AUDIT_DAYS
 * is history that the local snapshots and USB exports keep in full. Measured
 * on a real database these two tables were ~85% of every order's footprint,
 * which moved the cap from ~2,700 orders to well past 15,000.
 *
 * Trimming cuts the audit hash chain, so the copy records the hash at the cut
 * (settings "audit.chainAnchor") for the verifier to start from — and for new
 * rows to link to if this copy is ever restored.
 *
 * Runs on the copy only. The live database is never touched. Row-by-row
 * deletes go in batches with the event loop given back in between (a year of
 * audit rows is hundreds of thousands); there is no VACUUM here any more: the
 * chunked upload exports rows, so free pages never leave the PC, and the
 * size it reports is the live data (pages in use), what a VACUUM would leave.
 */
async function slimCloudCopy(
  copyPath: string,
  syncMode: 'off' | 'mock' | 'http',
): Promise<{ removedSync: number; removedAudit: number; liveBytes: number }> {
  const copy = new Database(copyPath);
  try {
    // Rollback journal, so closing leaves no -wal/-shm siblings behind.
    copy.pragma('journal_mode = DELETE');
    // A throwaway file: a crash midway just means another copy next time, so
    // no fsyncs and no journal file created and deleted for every batch.
    copy.pragma('synchronous = OFF');
    copy.pragma('journal_mode = MEMORY');
    const cutoff = new Date(
      Date.now() - CLOUD_COPY_AUDIT_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const removedSync =
      syncMode === 'off'
        ? // No WHERE: SQLite drops the table's pages wholesale without visiting rows.
          copy.prepare(`DELETE FROM sync_queue`).run().changes
        : await deleteInBatches(copy, 'sync_queue', 'synced_at IS NOT NULL', []);
    if (syncMode === 'off') {
      // The copy's queue is gone: if it is ever restored and the second-till
      // link switched on, that till must be sent everything once (sync-worker).
      copy
        .prepare(
          `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(
          SYNC_SNAPSHOT_KEYS.needed,
          JSON.stringify({ reason: 'unsent_cleared', at: nowIso(), gen: `cloud-copy-${nowIso()}` }),
          nowIso(),
        );
    }
    const removedAudit = await deleteInBatches(copy, 'audit_log', 'created_at < ?', [cutoff]);
    if (removedAudit > 0) {
      const first = copy
        .prepare(`SELECT prev_hash FROM audit_log ORDER BY rowid LIMIT 1`)
        .get() as { prev_hash: string | null } | undefined;
      copy
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at) VALUES ('audit.chainAnchor', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(
          JSON.stringify({
            prevHash: first?.prev_hash ?? null,
            trimmedAt: nowIso(),
            auditRowsDropped: removedAudit,
            note: `cloud copy keeps the last ${CLOUD_COPY_AUDIT_DAYS} days of audit history`,
          }),
          nowIso(),
        );
    }
    const pageSize = Number(copy.pragma('page_size', { simple: true }));
    const pages = Number(copy.pragma('page_count', { simple: true }));
    const free = Number(copy.pragma('freelist_count', { simple: true }));
    return { removedSync, removedAudit, liveBytes: (pages - free) * pageSize };
  } finally {
    copy.close();
  }
}

/** Rowids examined per statement by slimCloudCopy: a step is ~40 ms on a 2 GB copy. */
const SLIM_BATCH_ROWS = 2_000;

/**
 * `DELETE FROM table WHERE …`, one window of rowids at a time with the event
 * loop given back in between. Windows (not "the first N matches") so every
 * row is read once in total, however many match.
 */
async function deleteInBatches(
  db: Database.Database,
  table: 'sync_queue' | 'audit_log',
  where: string,
  params: unknown[],
): Promise<number> {
  const span = db.prepare(`SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM ${table}`).get() as {
    lo: number | null;
    hi: number | null;
  };
  if (span.lo === null || span.hi === null) return 0;
  const stmt = db.prepare(`DELETE FROM ${table} WHERE rowid >= ? AND rowid < ? AND (${where})`);
  let removed = 0;
  for (let from = span.lo; from <= span.hi; from += SLIM_BATCH_ROWS) {
    removed += stmt.run(from, from + SLIM_BATCH_ROWS, ...params).changes;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return removed;
}

/**
 * Where a cloud copy's snapshot is written: named like a manual backup for the
 * website, with no ".db" ending on disk so listBackups() never offers it as a
 * local backup. Leftovers of a copy the app died in the middle of are removed
 * first (only one cloud copy runs at a time).
 */
function cloudSnapshotName(): { fileName: string; fullPath: string } {
  const dir = ensureBackupDir();
  for (const name of fs.readdirSync(dir)) {
    if (/^manual-.*\.db\.cloud/.test(name)) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        // still open somewhere — the next copy tries again
      }
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `manual-${stamp}.db`;
  return { fileName, fullPath: path.join(dir, `${fileName}.cloud`) };
}

/** VACUUM the throwaway copy: the old single-file upload sends the file itself. */
function compactCopy(copyPath: string): void {
  const copy = new Database(copyPath);
  try {
    copy.exec('VACUUM');
  } finally {
    copy.close();
  }
}

function mapPosStatusToWeb(pos: OrderStatus): Exclude<WebOrderStatus, 'new'> | null {
  switch (pos) {
    case 'open':
    case 'sent_to_kitchen':
      return 'accepted';
    case 'preparing':
      return 'preparing';
    case 'ready':
      return 'ready';
    case 'out_for_delivery':
      return 'out_for_delivery';
    case 'delivered':
    case 'served':
    case 'paid':
      return 'delivered';
    case 'void':
    case 'refunded':
      return 'cancelled';
    default:
      return null;
  }
}

/**
 * Serialize the active menu for the website. Read-only — direct SELECTs are
 * fine here (the repositories rule covers writes).
 *
 * Images: data-URLs over PUBLISHED_IMAGE_MAX_CHARS (~300KB) are dropped
 * (null) so a handful of photos can't blow past Vercel's request-body limit
 * — buildPublishedMenuReport says which, for the owner.
 */
export function buildPublishedMenu(db: AppDatabase): PublishedMenu {
  return buildPublishedMenuReport(db).menu;
}

/**
 * The menu the website gets, and the items published WITHOUT their photo
 * (too big: Settings → Online orders and the Menu editor say so).
 *
 * Selling on the website (migration 0045; shared-types web-bridge.ts,
 * SELLING ON THE WEBSITE): an item set "Not on the website", and every item
 * of a category that is off the website, is left out; a "Pick-up only" item
 * goes with `pickupOnly: true` — the key is absent on every other item, so
 * with every item and category at the default (on) the menu is byte-for-byte
 * what it was. A delivery charge (an area's fee item, or named like one) is
 * ALWAYS published, whatever its item's or category's website setting: the
 * settings block's fee check needs it. Empty categories are dropped as before.
 *
 * No discount on value deals (migration 0047; web-bridge.ts, NO DISCOUNT ON
 * VALUE DEALS): each item of a category never discounted (what the owner
 * set, else its name — Value Deals) goes with `noDiscount: true`, never a
 * delivery charge. The key is absent on every other item, so with nothing
 * marked the menu is byte-for-byte what it was.
 */
export function buildPublishedMenuReport(db: AppDatabase): { menu: PublishedMenu; photosLeftOut: PhotoLeftOut[] } {
  const branding = getReceiptBranding(db);
  const feeItemIds = readDeliveryFeeItemIds(db);
  const photosLeftOut: PhotoLeftOut[] = [];

  const categories = db
    .prepare(
      `SELECT id, name, display_order, is_on_website, no_discount FROM categories
        WHERE deleted_at IS NULL AND is_active = 1
        ORDER BY display_order`,
    )
    .all() as Array<{ id: string; name: string; display_order: number; is_on_website: number; no_discount: unknown }>;

  const items = (
    db
      .prepare(
        `SELECT mi.id, mi.category_id, mi.name, mi.description, mi.base_price_cents,
                mi.image_url, mi.sort_order, IFNULL(tc.rate_bps, 0) AS rate_bps, mi.web_availability,
                mi.price_includes_tax
           FROM menu_items mi
           LEFT JOIN tax_categories tc ON tc.id = mi.tax_category_id AND tc.deleted_at IS NULL
          WHERE mi.deleted_at IS NULL AND mi.is_active = 1
          ORDER BY mi.sort_order`,
      )
      .all() as Array<{
      id: string;
      category_id: string;
      name: string;
      description: string | null;
      base_price_cents: number;
      image_url: string | null;
      sort_order: number;
      rate_bps: number;
      web_availability: string;
      price_includes_tax: number;
    }>
  ).map((i) => ({
    ...i,
    isFee: isDeliveryChargeMenuItem({ id: i.id, name: i.name }, feeItemIds),
    web: webAvailabilityOf(i.web_availability),
  }));

  const itemGroups = db
    .prepare(
      `SELECT mig.menu_item_id, mig.sort_order AS group_sort,
              mg.id AS group_id, mg.name AS group_name, mg.selection_type,
              mg.min_select, mg.max_select, mg.is_required
         FROM menu_item_modifier_groups mig
         JOIN modifier_groups mg ON mg.id = mig.modifier_group_id AND mg.deleted_at IS NULL
        WHERE mig.deleted_at IS NULL
        ORDER BY mig.sort_order`,
    )
    .all() as Array<{
    menu_item_id: string;
    group_sort: number;
    group_id: string;
    group_name: string;
    selection_type: 'single' | 'multi';
    min_select: number;
    max_select: number;
    is_required: number;
  }>;

  const modifiers = db
    .prepare(
      `SELECT id, modifier_group_id, name, price_delta_cents, is_default, sort_order
         FROM modifiers WHERE deleted_at IS NULL ORDER BY sort_order`,
    )
    .all() as Array<{
    id: string;
    modifier_group_id: string;
    name: string;
    price_delta_cents: number;
    is_default: number;
    sort_order: number;
  }>;

  const modsByGroup = new Map<string, typeof modifiers>();
  for (const m of modifiers) {
    const arr = modsByGroup.get(m.modifier_group_id) ?? [];
    arr.push(m);
    modsByGroup.set(m.modifier_group_id, arr);
  }
  const groupsByItem = new Map<string, typeof itemGroups>();
  for (const g of itemGroups) {
    const arr = groupsByItem.get(g.menu_item_id) ?? [];
    arr.push(g);
    groupsByItem.set(g.menu_item_id, arr);
  }

  const publishedCategories: PublishedMenuCategory[] = categories
    .map((c) => ({
      posCategoryId: c.id,
      name: c.name,
      displayOrder: c.display_order,
      items: items
        // A delivery charge always; any other item only while it and its category are on the website.
        .filter((i) => i.category_id === c.id && (i.isFee || (c.is_on_website !== 0 && i.web !== 'off')))
        .map((i) => ({
          posItemId: i.id,
          name: i.name,
          description: i.description,
          basePriceCents: i.base_price_cents,
          taxRateBps: i.rate_bps,
          imageUrl: publishedPhoto(i, photosLeftOut),
          sortOrder: i.sort_order,
          modifierGroups: (groupsByItem.get(i.id) ?? []).map((g) => ({
            posGroupId: g.group_id,
            name: g.group_name,
            selectionType: g.selection_type,
            minSelect: g.min_select,
            maxSelect: g.max_select,
            isRequired: g.is_required === 1,
            sortOrder: g.group_sort,
            modifiers: (modsByGroup.get(g.group_id) ?? []).map((m) => ({
              posModifierId: m.id,
              name: m.name,
              priceDeltaCents: m.price_delta_cents,
              isDefault: m.is_default === 1,
              sortOrder: m.sort_order,
            })),
          })),
          // Only when true: every other item goes exactly as before (no key).
          ...(i.web === 'pickup_only' && !i.isFee ? { pickupOnly: true } : {}),
          ...(!i.isFee && categoryNeverDiscounted({ name: c.name, noDiscount: noDiscountOf(c.no_discount) })
            ? { noDiscount: true }
            : {}),
          // Its price includes the tax (0057), only when it does: every other item goes as before.
          ...(!i.isFee && i.price_includes_tax === 1 ? { taxIncluded: true } : {}),
        })),
    }))
    .filter((c) => c.items.length > 0);

  return {
    menu: {
      categories: publishedCategories,
      publishedAt: nowIso(),
      store: {
        name: branding.storeName,
        phone: branding.phoneLine ?? null,
        whatsapp: null,
        addressLine: branding.branchLine ?? null,
        tagline: branding.storeTagline ?? null,
      },
    },
    photosLeftOut,
  };
}

/** An item's photo as published: null when it has none, or it is over PUBLISHED_IMAGE_MAX_CHARS (then noted in `leftOut`). */
function publishedPhoto(item: { id: string; name: string; image_url: string | null }, leftOut: PhotoLeftOut[]): string | null {
  if (!item.image_url) return null;
  if (item.image_url.length <= PUBLISHED_IMAGE_MAX_CHARS) return item.image_url;
  leftOut.push({ id: item.id, name: item.name });
  return null;
}

/** A stamp as one comparable key (the status shows a refusal only while its stamp is current). */
function stampKey(s: SettingsStamp): string {
  return `${s.settingsRev}|${s.settingsAt}|${s.settingsTie ?? ''}`;
}

/** A shop stamp as one comparable key. */
function shopStampKey(s: ShopStamp): string {
  return `${s.shopRev}|${s.shopAt}|${s.shopTie ?? ''}`;
}

/** The website's reason for refusing a shop block (400 shop_invalid, THE SHOP BLOCK), or null for any other failure. */
export function shopRefusalOf(body: string): string | null {
  try {
    const j = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (j.error !== 'shop_invalid') return null;
    return typeof j.message === 'string' && j.message.trim() ? j.message.trim().slice(0, 300) : 'The website refused the shop details.';
  } catch {
    return null;
  }
}

/** The website's reason for refusing a settings block (400 settings_invalid), or null for any other failure. */
export function settingsRefusalOf(body: string): string | null {
  try {
    const j = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (j.error !== 'settings_invalid') return null;
    return typeof j.message === 'string' && j.message.trim() ? j.message.trim().slice(0, 300) : 'The website refused the delivery areas.';
  } catch {
    return null;
  }
}

/** This till's name as the website's history shows it (device_info), or null. */
function deviceDisplayName(db: AppDatabase): string | null {
  try {
    const row = db.prepare(`SELECT display_name FROM device_info WHERE id = 'singleton'`).get() as { display_name: string | null } | undefined;
    return row?.display_name ?? null;
  } catch {
    return null;
  }
}

/**
 * An answer's JSON body, or null when it has none, it is not JSON, or it has
 * not come by the end of its call's 20 s (api() stops its clock once the
 * headers are in; a body that never came held the poll for up to 5 minutes).
 * Never throws.
 */
async function readAnswer(res: Response): Promise<BridgeAnswer | null> {
  const limit = answerLimits.get(res);
  const left = Math.max(ANSWER_READ_MIN_MS, (limit?.by ?? Date.now() + API_TIMEOUT_MS) - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      limit?.hangUp();
      log.warn('Web bridge: the website’s answer did not come in time', { status: res.status });
    }, left);
  });
  try {
    const body: unknown = await Promise.race([res.json(), timeUp]);
    return body !== null && typeof body === 'object' ? (body as BridgeAnswer) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What the website holds after a status push: the final status it kept (updated:false), else the one pushed. */
function heldStatus(body: BridgeAnswer | null, pushed: string): string {
  const d = body?.data;
  return d && d.updated === false && typeof d.finalStatus === 'string' && d.finalStatus ? d.finalStatus : pushed;
}

function notifyRenderer(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    w.webContents.send(channel, payload);
  }
}

export const webOrdersBridge = new WebOrdersBridge();
void WEB_ACTOR_NAME; // reserved: future dedicated system-user row

/** better-sqlite3 as the row export's read side: INTEGERs as bigint, rows as arrays. */
function rowSource(db: Database.Database): RowSource {
  return {
    all: (sql) => db.prepare(sql).all() as Array<Record<string, unknown>>,
    rows: (sql) => db.prepare(sql).raw(true).safeIntegers(true).iterate() as Iterable<unknown[]>,
    pragma: (name) => Number(db.pragma(name, { simple: true })),
  };
}

/** better-sqlite3 as the row export's write side. */
function rowSink(db: Database.Database): RowSink {
  return {
    exec: (sql) => void db.exec(sql),
    insert: (sql) => {
      const stmt = db.prepare(sql);
      return (values) => void stmt.run(...values);
    },
  };
}

