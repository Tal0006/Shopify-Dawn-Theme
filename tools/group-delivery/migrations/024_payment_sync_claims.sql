-- Durable, fenced claims for recording a Cardcom payment on its Shopify order (orderCreateManualPayment).
-- Additive on top of 008. It changes no existing value: every existing row keeps its state (NOT_STARTED, SYNCED or
-- SYNC_REQUIRED) and gets intent_open=false, attempts 0 and no claim.
--
-- Why: orderCreateManualPayment has no documented idempotency (Admin API 2026-10). Two workers (Process and Reconcile,
-- two instances, or a worker whose answer arrived late) could each record a payment on the same order. Every attempt is
-- now claimed in the database first, and the request is sent only after a durable send intent was written under that
-- claim. Once an intent is open the row can only end SYNCED (Shopify verified PAID with nothing outstanding) or be
-- closed by the claim owner after Shopify definitively refused the request (nothing executed). An uncertain outcome
-- (timeout, lost answer, crash, expired claim) leaves the intent open: SYNC_UNKNOWN, then SYNC_REVIEW. Neither state can
-- ever go back to a state from which a payment is sent again; the only way out is SYNCED after a read-only check.
--
-- States of shopify_payment_state:
--   NOT_STARTED, SYNC_REQUIRED  may be claimed (no request can still be running for them)
--   SYNCING                     claimed by shopify_sync_claim_id since shopify_sync_claimed_at (lease, see payments.ts)
--   SYNC_UNKNOWN                a request may have reached Shopify; read-only reconciliation only
--   SYNC_REVIEW                 owner review required (shopify_sync_review_code says why); read-only reconciliation only
--   SYNCED                      final

-- Fail fast instead of queueing every query on the table behind a long reader (the start-up runner retries on the next
-- start; nothing is applied on failure). SET LOCAL ends with the runner's transaction.
SET LOCAL lock_timeout='5s';
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_claim_id uuid;
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_claimed_at timestamptz;
-- The send intent: written (and committed) before the request; intent_id is the claim that sent it. Kept after it is
-- closed, as the last attempt's record.
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_intent_id uuid;
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_intent_at timestamptz;
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_intent_open boolean NOT NULL DEFAULT false;
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_review_code text;
-- Last outcome as a fixed code (e.g. SENT, REFUSED:USER_ERROR, AMBIGUOUS:TIMEOUT, LEASE_EXPIRED). Never a response body.
ALTER TABLE group_payment_charges ADD COLUMN IF NOT EXISTS shopify_sync_outcome text;

-- The 008 column check allowed only NOT_STARTED, SYNCED, SYNC_REQUIRED. It was declared inline, so PostgreSQL named it
-- group_payment_charges_shopify_payment_state_check; drop it by that name and refuse to continue if any other check
-- still restricts the state to the old three values (it would make the new states impossible and hide the cause).
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_shopify_payment_state_check;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='group_payment_charges'::regclass AND contype='c'
  AND pg_get_constraintdef(oid) LIKE '%SYNC_REQUIRED%' AND pg_get_constraintdef(oid) NOT LIKE '%SYNC_UNKNOWN%') THEN
  RAISE EXCEPTION '024: an unexpected check constraint still limits shopify_payment_state to the 008 values';
 END IF;
END $$;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_shopify_payment_state_check
 CHECK(shopify_payment_state IN ('NOT_STARTED','SYNC_REQUIRED','SYNCING','SYNC_UNKNOWN','SYNC_REVIEW','SYNCED'));

ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_claim;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_sync_claim CHECK(
 (shopify_payment_state='SYNCING')=(shopify_sync_claim_id IS NOT NULL) AND (shopify_sync_claim_id IS NULL)=(shopify_sync_claimed_at IS NULL));
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_review;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_sync_review CHECK(
 (shopify_payment_state='SYNC_REVIEW')=(shopify_sync_review_code IS NOT NULL)
 AND (shopify_sync_review_code IS NULL OR shopify_sync_review_code ~ '^[A-Z0-9_]{3,40}$'));
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_intent;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_sync_intent CHECK(
 (shopify_sync_intent_id IS NULL)=(shopify_sync_intent_at IS NULL)
 AND (NOT shopify_sync_intent_open OR (shopify_sync_intent_id IS NOT NULL AND shopify_sync_attempts>=1
  AND shopify_payment_state IN ('SYNCING','SYNC_UNKNOWN','SYNC_REVIEW')))
 AND (shopify_payment_state<>'SYNC_UNKNOWN' OR shopify_sync_intent_open));
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_misc;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_sync_misc CHECK(
 shopify_sync_attempts>=0
 AND (shopify_sync_outcome IS NULL OR shopify_sync_outcome ~ '^[A-Z_]{3,30}(:[A-Z0-9_]{1,40})?$')
 AND (shopify_payment_state NOT IN ('SYNCING','SYNC_UNKNOWN','SYNC_REVIEW') OR shopify_order_id IS NOT NULL));

-- Order-level invariant: UNIQUE(shopify_order_id) from 008 maps each Shopify order to exactly one charge row, so only that
-- row's claim can ever send for it, and the trigger below freezes the order id once synchronization started. This index
-- additionally states "at most one open send intent per order" (redundant today; kept as a guard should 008's
-- uniqueness ever be relaxed).
CREATE UNIQUE INDEX IF NOT EXISTS group_payment_charges_one_open_sync_intent
 ON group_payment_charges(shopify_order_id) WHERE shopify_sync_intent_open;
-- Lease sweeper / reconciliation lookups.
CREATE INDEX IF NOT EXISTS group_payment_charges_sync_attention
 ON group_payment_charges(group_id) WHERE shopify_payment_state IN ('SYNCING','SYNC_UNKNOWN','SYNC_REVIEW');

-- Allowed transitions (the checks above cover each row on its own; this covers how a row may change):
--  * SYNCED is final.
--  * SYNC_UNKNOWN -> SYNC_UNKNOWN | SYNC_REVIEW | SYNCED;  SYNC_REVIEW -> SYNC_REVIEW | SYNCED.
--    (There is no way back to a state that can be claimed: no automatic resend after an uncertain attempt.)
--  * SYNCING is entered only from NOT_STARTED or SYNC_REQUIRED; a claim is never taken over while SYNCING.
--  * SYNC_UNKNOWN is entered only from SYNCING (an uncertain attempt or an expired claim).
--  * An intent opens only under the current claim (intent_id = claim id) and counts one attempt.
--  * An open intent closes only by SYNCED, or by its own claim going back to SYNC_REQUIRED after Shopify
--    definitively refused the request (outcome REFUSED:...). Its id never changes while it is open.
--  * Attempts never decrease.
--  * Once synchronization started (state other than NOT_STARTED), the Shopify order id, the charge status and the Cardcom
--    transaction id are frozen, so a read-only check can only ever finalize against the order the payment was sent to.
CREATE OR REPLACE FUNCTION group_payment_charges_sync_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o text:=OLD.shopify_payment_state; n text:=NEW.shopify_payment_state;
BEGIN
 IF o='SYNCED' AND n<>'SYNCED' THEN RAISE EXCEPTION 'payment sync: SYNCED is final'; END IF;
 IF o='SYNC_UNKNOWN' AND n NOT IN ('SYNC_UNKNOWN','SYNC_REVIEW','SYNCED') THEN RAISE EXCEPTION 'payment sync: SYNC_UNKNOWN may not become %',n; END IF;
 IF o='SYNC_REVIEW' AND n NOT IN ('SYNC_REVIEW','SYNCED') THEN RAISE EXCEPTION 'payment sync: SYNC_REVIEW may not become %',n; END IF;
 IF n='SYNCING' AND o NOT IN ('NOT_STARTED','SYNC_REQUIRED','SYNCING') THEN RAISE EXCEPTION 'payment sync: % may not be claimed',o; END IF;
 IF n='SYNCING' AND o='SYNCING' AND NEW.shopify_sync_claim_id IS DISTINCT FROM OLD.shopify_sync_claim_id THEN RAISE EXCEPTION 'payment sync: claim takeover'; END IF;
 IF n='SYNC_UNKNOWN' AND o NOT IN ('SYNCING','SYNC_UNKNOWN') THEN RAISE EXCEPTION 'payment sync: % may not become SYNC_UNKNOWN',o; END IF;
 IF NEW.shopify_sync_attempts<OLD.shopify_sync_attempts THEN RAISE EXCEPTION 'payment sync: attempts decreased'; END IF;
 IF o<>'NOT_STARTED' AND (NEW.shopify_order_id IS DISTINCT FROM OLD.shopify_order_id OR NEW.status IS DISTINCT FROM OLD.status
   OR NEW.cardcom_transaction_id IS DISTINCT FROM OLD.cardcom_transaction_id) THEN
  RAISE EXCEPTION 'payment sync: order, status and transaction are frozen once synchronization started';
 END IF;
 IF NEW.shopify_sync_intent_open AND NOT OLD.shopify_sync_intent_open AND NOT COALESCE(o='SYNCING' AND n='SYNCING'
   AND NEW.shopify_sync_claim_id=OLD.shopify_sync_claim_id AND NEW.shopify_sync_intent_id=OLD.shopify_sync_claim_id
   AND NEW.shopify_sync_attempts=OLD.shopify_sync_attempts+1,false) THEN
  RAISE EXCEPTION 'payment sync: an intent opens only under the current claim';
 END IF;
 IF OLD.shopify_sync_intent_open AND NEW.shopify_sync_intent_open AND (NEW.shopify_sync_intent_id IS DISTINCT FROM OLD.shopify_sync_intent_id
   OR NEW.shopify_sync_intent_at IS DISTINCT FROM OLD.shopify_sync_intent_at) THEN
  RAISE EXCEPTION 'payment sync: an open intent cannot change';
 END IF;
 -- COALESCE: a NULL (e.g. a NULL outcome) must count as "not allowed", never let the write through.
 IF OLD.shopify_sync_intent_open AND NOT NEW.shopify_sync_intent_open AND NOT COALESCE(n='SYNCED' OR (o='SYNCING' AND n='SYNC_REQUIRED'
   AND OLD.shopify_sync_claim_id=OLD.shopify_sync_intent_id AND NEW.shopify_sync_outcome LIKE 'REFUSED:%'),false) THEN
  RAISE EXCEPTION 'payment sync: an open intent closes only when Shopify shows the payment or refused the request';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS group_payment_charges_sync_transition ON group_payment_charges;
CREATE TRIGGER group_payment_charges_sync_transition BEFORE UPDATE ON group_payment_charges
 FOR EACH ROW EXECUTE FUNCTION group_payment_charges_sync_transition();

-- A row whose payment record is claimed, uncertain or under review (or has an open intent) is the only record of that
-- attempt: it cannot be deleted, directly or through ON DELETE CASCADE from its group or member. (TRUNCATE, used only
-- by tests, bypasses row triggers.)
CREATE OR REPLACE FUNCTION group_payment_charges_sync_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.shopify_sync_intent_open OR OLD.shopify_payment_state IN ('SYNCING','SYNC_UNKNOWN','SYNC_REVIEW') THEN
  RAISE EXCEPTION 'payment sync: a charge whose Shopify payment record is unresolved cannot be deleted';
 END IF;
 RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS group_payment_charges_sync_keep ON group_payment_charges;
CREATE TRIGGER group_payment_charges_sync_keep BEFORE DELETE ON group_payment_charges
 FOR EACH ROW EXECUTE FUNCTION group_payment_charges_sync_keep();
