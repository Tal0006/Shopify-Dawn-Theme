-- Manual rollback of migration 024 (payment sync claims). NOT a migration: it lives outside migrations/ and never runs
-- on start-up. Only on approval, and NOT recommended: prefer a forward fix.
--
-- Order matters, because a release before 024 sends a payment record for every charged row that is not SYNCED,
-- without any claim (it does not know SYNCING, SYNC_UNKNOWN or SYNC_REVIEW):
--   1. Pause: nobody uses approve / "process" / "reconcile" on card groups (or suspend the service), and wait until no
--      row is SYNCING.
--   2. Resolve every SYNCING / SYNC_UNKNOWN / SYNC_REVIEW row and every open intent (Shopify shows the payment ->
--      "reconcile" marks it SYNCED; see "Owner handling" in the README).
--   3. Run this script while the 024 release is still the one running. It refuses, changing nothing, if step 2 is not
--      complete.
--   4. Only then deploy the release before 024, and keep the pause until only that release is serving.
--
-- It removes the rules (trigger, checks, indexes) and restores the 008 state check. The 024 columns are kept: they hold
-- the attempt history, the release before 024 ignores them, and 024 applies again on top of them.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE group_payment_charges IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM group_payment_charges WHERE shopify_payment_state IN ('SYNCING','SYNC_UNKNOWN','SYNC_REVIEW') OR shopify_sync_intent_open) THEN
  RAISE EXCEPTION 'rollback refused: payment synchronizations are claimed, uncertain or under review';
 END IF;
END $$;
DROP TRIGGER IF EXISTS group_payment_charges_sync_transition ON group_payment_charges;
DROP FUNCTION IF EXISTS group_payment_charges_sync_transition();
DROP TRIGGER IF EXISTS group_payment_charges_sync_keep ON group_payment_charges;
DROP FUNCTION IF EXISTS group_payment_charges_sync_keep();
DROP INDEX IF EXISTS group_payment_charges_one_open_sync_intent;
DROP INDEX IF EXISTS group_payment_charges_sync_attention;
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_claim;
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_review;
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_intent;
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_sync_misc;
ALTER TABLE group_payment_charges DROP CONSTRAINT IF EXISTS group_payment_charges_shopify_payment_state_check;
ALTER TABLE group_payment_charges ADD CONSTRAINT group_payment_charges_shopify_payment_state_check CHECK(shopify_payment_state IN ('NOT_STARTED','SYNCED','SYNC_REQUIRED'));
DELETE FROM schema_migrations WHERE name='024_payment_sync_claims.sql';
COMMIT;
