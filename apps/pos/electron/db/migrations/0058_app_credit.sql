-- 0058_app_credit.sql
-- Cheese Cash on the bill (the rewards app's phase 2; the owner approved
-- going live with every reward, Dec 2026). A customer can spend the Cheese
-- Cash in their app wallet on an app order: the website takes it off the
-- bill AFTER tax (web_orders.app_credit_cents; its total_cents is the shop's
-- total less the credit, the tax the shop's own) and the till bills it as its
-- own flat line, "Cheese Cash (app)".
--
--   orders.app_credit_cents   the Cheese Cash the customer spent on this
--                             order in the app, written once when the till
--                             imports it (order-repo setOrderAppCredit),
--                             never more than the order's total. 0 on every
--                             other order: a counter, website or foodpanda
--                             order, and every order before this version.
--                             The customer pays the total less it.
--   payments.method           gains 'app_credit': the credit's settlement,
--                             written by the till itself when the order is
--                             paid (never chosen on a screen), for exactly
--                             app_credit_cents, so the payments still add up
--                             to the whole bill: Reports, refunds and the FBR
--                             invoice read the sale as before. It is not
--                             'cash', so the drawer's expected cash leaves it
--                             out; a full refund reverses it as a negative
--                             'app_credit' row (no money leaves the drawer;
--                             the website returns the Cheese Cash).
--
-- SQLite can't ALTER a CHECK constraint, so `payments` is rebuilt with 0020's
-- recipe: foreign keys OFF (only legal outside a transaction), swap inside one
-- transaction, foreign keys back ON. Columns in the live table's order (0009's
-- rebuild, then 0016's shift_id), and every index that lived on it: 0009 +
-- 0016 (as 0020 made them) and 0053's idx_payments_updated. No table points at
-- payments. Row images are built from the live schema, so the new column
-- travels without a sync-core change; a till without this version drops the
-- column and parks an 'app_credit' payment (its CHECK): install both tills the
-- same day.

PRAGMA foreign_keys=OFF;

BEGIN TRANSACTION;

ALTER TABLE orders ADD COLUMN app_credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (app_credit_cents >= 0);

CREATE TABLE payments_new (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders(id),
  method              TEXT NOT NULL
                        CHECK (method IN ('cash', 'card', 'easypaisa', 'jazzcash', 'bank_transfer', 'foodpanda', 'app_credit')),
  amount_cents        INTEGER NOT NULL CHECK (amount_cents != 0),
  tendered_cents      INTEGER,
  reference_no        TEXT,
  received_by_user_id TEXT NOT NULL REFERENCES users(id),
  paid_at             TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  synced_at           TEXT,
  deleted_at          TEXT,
  device_id           TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  shift_id            TEXT REFERENCES shifts(id)
);

INSERT INTO payments_new (
  id, order_id, method, amount_cents, tendered_cents, reference_no,
  received_by_user_id, paid_at, created_at, updated_at, synced_at, deleted_at,
  device_id, version, shift_id
)
SELECT
  id, order_id, method, amount_cents, tendered_cents, reference_no,
  received_by_user_id, paid_at, created_at, updated_at, synced_at, deleted_at,
  device_id, version, shift_id
FROM payments;

DROP TABLE payments;
ALTER TABLE payments_new RENAME TO payments;

-- Every index that lived on the old table (0009 + 0016 as 0020 made them, and 0053's).
CREATE INDEX IF NOT EXISTS idx_payments_order
  ON payments(order_id, paid_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_payments_method_paid
  ON payments(method, paid_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_payments_shift ON payments(shift_id);
CREATE INDEX IF NOT EXISTS idx_payments_updated ON payments(updated_at);

COMMIT;

PRAGMA foreign_keys=ON;
