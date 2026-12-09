-- Shopify Draft Order payment invoices (Step 2 of the Draft Orders integration; client: src/shopify-draft-orders.ts).
-- Additive on top of 001-018 and 024 (production's schema): one new table, its trigger functions and indexes, and one
-- widened check that keeps every existing payment method. No existing column, row or other constraint changes. Number
-- 030 leaves room for the unreleased 019-023 and 025-029 of the Cardcom payment-links branch: the runner applies
-- missing files by name, so the gap is harmless. Manual rollback (only on approval): ops/rollback-030-member-draft-orders.sql.
--
-- After the owner approves a group, one Shopify draft order (invoice) is created per participating order; the customer
-- pays its invoiceUrl through Shopify Checkout. Payment is recorded only after a read of the draft shows it COMPLETED
-- with a PAID order of the expected total (never from a webhook body or a redirect).
--
-- Two different deadlines (never confused):
--   reserve_until  Shopify's reserveInventoryUntil: holds stock only. DO-1 showed the invoice stays payable after it.
--   pay_by         our payment deadline. Only deleting the draft makes the invoice unpayable, so after pay_by the
--                  application deletes it (DELETING, then DELETED). reserve_until is never later than pay_by.
--
-- Statuses:
--   CREATING  claimed in our database before draftOrderCreate is sent (reference = the draft's tag gd-draft-<reference>).
--             After an ambiguous answer it stays CREATING and is resolved by finding the draft by tag, never re-sent blindly.
--   OPEN      the draft exists and its invoice may be paid (draft_order_id and invoice_url known)
--   DELETING  our deletion intent, written before draftOrderDelete is sent; ends DELETED, or PAID if Shopify shows it paid
--   PAID      verified paid: the completed Shopify order is stored (unique: one order pays one invoice)
--   DELETED   Shopify confirmed the draft deleted; the invoice can no longer be paid
--   FAILED    Shopify definitively created nothing (userErrors); no draft exists
--   REVIEW    needs the owner (review_code says why): e.g. total mismatch, payment after deletion, several drafts per tag
-- PAID, DELETED and FAILED are final. CREATING, OPEN, DELETING and REVIEW are live: at most one live invoice per order.
-- The invoice URL is a bearer link to pay: it is kept only while the invoice can still be paid or needs review, and is
-- cleared when the row becomes final. Rows are never deleted (payment history), like groups and orders.

-- Fail fast instead of queueing behind a long lock at start-up (scoped to the migration transaction).
SET LOCAL lock_timeout = '5s';

-- 1. Payment method SHOPIFY_CHECKOUT (a payment verified on its Shopify order), alongside every method 018 allows.
--    018 declared the check inline, so PostgreSQL named it member_payment_records_method_check. Every existing row
--    keeps a valid value (the new list is a superset).
ALTER TABLE member_payment_records DROP CONSTRAINT IF EXISTS member_payment_records_method_check;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='member_payment_records'::regclass AND contype='c'
  AND pg_get_constraintdef(oid) LIKE '%CARD_EXTERNAL%') THEN
  RAISE EXCEPTION '030: an unexpected check constraint still limits member_payment_records.method';
 END IF;
END $$;
ALTER TABLE member_payment_records ADD CONSTRAINT member_payment_records_method_check
 CHECK(method IN ('CASH','BANK_TRANSFER','BIT','PAYBOX','CARD_EXTERNAL','OTHER','SHOPIFY_CHECKOUT'));

-- 2. One row per Shopify invoice of a group order. Money is integer agorot; amount_agorot is the expected invoice total
--    (products at the approved total plus shipping), shipping_agorot the fixed custom group-delivery shipping line.
--    cart_fingerprint is md5 of the order's cart when the invoice was claimed (as in member_payment_records).
--    Timestamps are written by the application clock (no defaults), so one action uses one consistent time.
CREATE TABLE IF NOT EXISTS member_draft_orders (
 id uuid PRIMARY KEY,
 member_id uuid NOT NULL REFERENCES group_members(id) ON DELETE RESTRICT,
 group_id uuid NOT NULL REFERENCES delivery_groups(id) ON DELETE RESTRICT,
 reference text NOT NULL UNIQUE CHECK(reference ~ '^[a-z0-9]{12,31}$'),
 status text NOT NULL CHECK(status IN ('CREATING','OPEN','PAID','DELETING','DELETED','FAILED','REVIEW')),
 draft_order_id text UNIQUE CHECK(draft_order_id IS NULL OR draft_order_id ~ '^gid://shopify/DraftOrder/[1-9][0-9]{0,19}$'),
 invoice_url text CHECK(invoice_url IS NULL OR (char_length(invoice_url)<=2048 AND invoice_url ~ '^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(:[0-9]{1,5})?/[^[:space:]]*$')),
 amount_agorot bigint NOT NULL CHECK(amount_agorot>0),
 shipping_agorot bigint NOT NULL CHECK(shipping_agorot>=0),
 cart_fingerprint text NOT NULL CHECK(char_length(cart_fingerprint)=32),
 pay_by timestamptz NOT NULL,
 reserve_until timestamptz NOT NULL,
 shopify_order_id text UNIQUE CHECK(shopify_order_id IS NULL OR shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'),
 -- Anonymous admin session reference ('session:' + 12 hex), as in admin_audit.
 created_by text NOT NULL CHECK(char_length(created_by) BETWEEN 3 AND 40),
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 opened_at timestamptz,
 paid_at timestamptz,
 closed_at timestamptz,
 -- Enum-like codes only (never provider text): why a row became final, and why it needs the owner.
 close_reason text CHECK(close_reason IS NULL OR close_reason ~ '^[A-Z0-9_]{3,40}$'),
 review_code text CHECK(review_code IS NULL OR review_code ~ '^[A-Z0-9_]{3,40}$'),
 CONSTRAINT member_draft_orders_shipping_within_amount CHECK(shipping_agorot<amount_agorot),
 CONSTRAINT member_draft_orders_deadlines CHECK(pay_by>created_at AND reserve_until>created_at AND reserve_until<=pay_by),
 CONSTRAINT member_draft_orders_times CHECK(updated_at>=created_at AND (opened_at IS NULL OR opened_at>=created_at)
  AND (paid_at IS NULL OR paid_at>=created_at) AND (closed_at IS NULL OR closed_at>=created_at)),
 CONSTRAINT member_draft_orders_review CHECK((status='REVIEW')=(review_code IS NOT NULL)),
 CONSTRAINT member_draft_orders_state CHECK(
  (status='CREATING' AND draft_order_id IS NULL AND invoice_url IS NULL AND shopify_order_id IS NULL AND opened_at IS NULL
   AND paid_at IS NULL AND closed_at IS NULL AND close_reason IS NULL)
  OR (status='OPEN' AND draft_order_id IS NOT NULL AND invoice_url IS NOT NULL AND shopify_order_id IS NULL AND opened_at IS NOT NULL
   AND paid_at IS NULL AND closed_at IS NULL AND close_reason IS NULL)
  OR (status='DELETING' AND draft_order_id IS NOT NULL AND shopify_order_id IS NULL AND paid_at IS NULL AND closed_at IS NULL
   AND close_reason IS NULL)
  OR (status='PAID' AND draft_order_id IS NOT NULL AND invoice_url IS NULL AND shopify_order_id IS NOT NULL AND paid_at IS NOT NULL
   AND closed_at IS NOT NULL)
  OR (status='DELETED' AND draft_order_id IS NOT NULL AND invoice_url IS NULL AND shopify_order_id IS NULL AND paid_at IS NULL
   AND closed_at IS NOT NULL AND close_reason IS NOT NULL)
  OR (status='FAILED' AND draft_order_id IS NULL AND invoice_url IS NULL AND shopify_order_id IS NULL AND paid_at IS NULL
   AND closed_at IS NOT NULL AND close_reason IS NOT NULL)
  OR (status='REVIEW' AND paid_at IS NULL AND closed_at IS NULL AND close_reason IS NULL))
);
-- At most one live invoice per order (a new one only after the previous one ended).
CREATE UNIQUE INDEX IF NOT EXISTS member_draft_orders_one_live ON member_draft_orders(member_id) WHERE status IN ('CREATING','OPEN','DELETING','REVIEW');
CREATE INDEX IF NOT EXISTS member_draft_orders_group ON member_draft_orders(group_id,created_at);
-- Work lists: unresolved creations and deletions, open invoices by deadline, and rows waiting for the owner.
CREATE INDEX IF NOT EXISTS member_draft_orders_attention ON member_draft_orders(pay_by) WHERE status IN ('CREATING','OPEN','DELETING','REVIEW');

-- 3. Lifecycle rules, enforced in the database whatever the application does:
--    - the order and group must match (the member belongs to the group) on insert;
--    - a row starts CREATING; transitions follow the graph below; PAID, DELETED and FAILED are final;
--    - identity, amounts, cart and creation data never change; a draft id or order id, once known, never changes;
--    - pay_by and reserve_until may be moved only while the invoice is live, and only together with the checks above.
--    CREATING -> OPEN | FAILED | REVIEW        OPEN -> PAID | DELETING | REVIEW
--    DELETING -> DELETED | PAID | REVIEW       REVIEW -> OPEN | DELETING | PAID | DELETED | FAILED
CREATE OR REPLACE FUNCTION member_draft_orders_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o text; n text:=NEW.status;
BEGIN
 IF TG_OP='INSERT' THEN
  IF n<>'CREATING' THEN RAISE EXCEPTION 'draft invoice: a new row must start CREATING'; END IF;
  IF NOT EXISTS(SELECT 1 FROM group_members m WHERE m.id=NEW.member_id AND m.group_id=NEW.group_id) THEN
   RAISE EXCEPTION 'draft invoice: the order does not belong to the group';
  END IF;
  RETURN NEW;
 END IF;
 o:=OLD.status;
 IF NEW.id IS DISTINCT FROM OLD.id OR NEW.member_id IS DISTINCT FROM OLD.member_id OR NEW.group_id IS DISTINCT FROM OLD.group_id
  OR NEW.reference IS DISTINCT FROM OLD.reference OR NEW.amount_agorot IS DISTINCT FROM OLD.amount_agorot
  OR NEW.shipping_agorot IS DISTINCT FROM OLD.shipping_agorot OR NEW.cart_fingerprint IS DISTINCT FROM OLD.cart_fingerprint
  OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
  RAISE EXCEPTION 'draft invoice: identity, amounts and cart are frozen';
 END IF;
 IF OLD.draft_order_id IS NOT NULL AND NEW.draft_order_id IS DISTINCT FROM OLD.draft_order_id THEN
  RAISE EXCEPTION 'draft invoice: the draft order id never changes once known';
 END IF;
 IF OLD.shopify_order_id IS NOT NULL AND NEW.shopify_order_id IS DISTINCT FROM OLD.shopify_order_id THEN
  RAISE EXCEPTION 'draft invoice: the paid order id never changes once known';
 END IF;
 IF o IN ('PAID','DELETED','FAILED') THEN
  IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN RAISE EXCEPTION 'draft invoice: % is final',o; END IF;
  RETURN NEW;
 END IF;
 IF n<>o AND NOT (
  (o='CREATING' AND n IN ('OPEN','FAILED','REVIEW')) OR
  (o='OPEN' AND n IN ('PAID','DELETING','REVIEW')) OR
  (o='DELETING' AND n IN ('DELETED','PAID','REVIEW')) OR
  (o='REVIEW' AND n IN ('OPEN','DELETING','PAID','DELETED','FAILED'))) THEN
  RAISE EXCEPTION 'draft invoice: % may not become %',o,n;
 END IF;
 IF NEW.updated_at<OLD.updated_at THEN RAISE EXCEPTION 'draft invoice: updated_at moved backwards'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS member_draft_orders_guard ON member_draft_orders;
CREATE TRIGGER member_draft_orders_guard BEFORE INSERT OR UPDATE ON member_draft_orders
 FOR EACH ROW EXECUTE FUNCTION member_draft_orders_guard();

-- Payment history is never deleted (also not by a cascade: the foreign keys RESTRICT).
CREATE OR REPLACE FUNCTION member_draft_orders_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'draft invoice: rows cannot be deleted'; END $$;
DROP TRIGGER IF EXISTS member_draft_orders_keep ON member_draft_orders;
CREATE TRIGGER member_draft_orders_keep BEFORE DELETE ON member_draft_orders
 FOR EACH ROW EXECUTE FUNCTION member_draft_orders_keep();
