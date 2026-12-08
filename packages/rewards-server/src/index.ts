// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * @cheeseoclock/rewards-server: the rewards app's API handlers and tables, framework-free. The shop site's Worker wires them:
 * - the app API route builds a HandlerContext per request (its postgres.js client through postgresJsDb, the clock,
 *   the bearer token and cf-connecting-ip, its ShopPolicy, NullSmsProvider, a `log` to console.error) and calls
 *   `handle(name, ctx, input)` (503 'unavailable' until the migration has run);
 * - its WhatsApp webhook checks `isAppLoginText` before the bot and calls `handleInboundAppLogin` (no reply);
 * - its till status route calls `onOrderStatusChange` (in try/catch), the bridge's auto-cancel `reconcileAppOrders`;
 * - a cron calls `runNightlyBatches` and `exportRewardsTables` (to R2);
 * - the dashboard's Rewards section calls the admin functions (admin.ts) with the owner's dashboard login.
 */
export { serverConfig, DEFAULT_CONFIG, LIMITS, SIGN_IN, type ServerConfig } from './config';
export type { DashboardOwner, EndpointInput, HandlerContext, OwnerActor, RequestAuth, SafeError, ServerLogEvent } from './context';
export type { QuizBank } from './quiz/engine';
export { pgliteDb, postgresJsDb, type Db, type PostgresJsLike, type Row } from './db';
export { HandlerError, safeError, toErrorResponse, UNAVAILABLE_MESSAGE } from './errors';
export { REQUIRED_SCHEMA_VERSION, schemaReady, schemaVersion } from './schema';
export type {
  PriceCartLine,
  PriceCartRequest,
  PriceCartResult,
  ShopBuy1Get1Rules,
  ShopCategoryPercent,
  ShopChoiceGroup,
  ShopChoiceOption,
  ShopMenu,
  ShopMenuItem,
  ShopPolicy,
  ShopPricedCart,
  ShopPricedLine,
  ShopRefusal,
  ShopRefusalCode,
  ShopStatus,
  ShopZone,
  ShopZones,
} from './shop-policy';
export type { PublishedMenu, WebOrderItem } from './menu/shop-types';
export { NullSmsProvider, StubSmsProvider, type SmsProvider } from './sms';
export { HANDLERS, handle, type EndpointResult, type Handler } from './handlers';
export { handleInboundAppLogin, isAppLoginText, type InboundDeps, type InboundLoginResult } from './handlers/auth';
export { onOrderStatusChange, reconcileAppOrders, type ReconcileReport, type StatusChangeResult } from './rewards/order-status';
export {
  runNightly,
  runNightlyBatches,
  SESSION_PRUNE_DAYS,
  type NightlyOptions,
  type NightlyReminder,
  type NightlyReport,
  type NightlyRun,
} from './rewards/nightly';
export { deleteCustomerData } from './rewards/deletion';
export { EXPORT_TABLES, exportRewardsTables, type ExportTableName, type RewardsExport, type TableExport } from './export';
export {
  adminActivity,
  adminDeleteCustomer,
  adminFindCustomer,
  adminGetSettings,
  adminItemCosts,
  adminPatchSettings,
  adminProfessionCounts,
  adminQueue,
  adminQueueAct,
  adminSetItemCost,
  adminSetStaff,
  adminSettingsHistory,
  adminSummary,
  type AdminContext,
  type AdminCustomer,
  type AdminItemCost,
  type AdminLogEntry,
  type AdminSettingsChange,
  type AdminSettingsView,
} from './admin';
