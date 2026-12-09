-- Manual rollback of migration 030 (Shopify Draft Order invoices). NOT a migration: it lives outside migrations/ and
-- never runs on start-up. Only on approval; prefer a forward fix.
--
-- It refuses, changing nothing, while any invoice row exists or any payment was recorded with method SHOPIFY_CHECKOUT:
-- those are payment history, and the release before 030 cannot show or check them. In practice it is safe only before
-- the first invoice was ever created (for example, right after a release in which the feature stayed off).
-- It removes the table, its triggers and functions, restores the 018 payment-method check and forgets 030.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE member_payment_records IN ACCESS EXCLUSIVE MODE;
LOCK TABLE member_draft_orders IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 -- 031 builds on this table (group shipping amounts, a trigger on it): ops/rollback-031-group-invoice-shipping.sql first.
 IF EXISTS(SELECT 1 FROM schema_migrations WHERE name='031_group_invoice_shipping.sql') THEN
  RAISE EXCEPTION 'rollback refused: roll back 031 first';
 END IF;
 IF EXISTS(SELECT 1 FROM member_draft_orders) THEN
  RAISE EXCEPTION 'rollback refused: draft order invoices exist';
 END IF;
 IF EXISTS(SELECT 1 FROM member_payment_records WHERE method='SHOPIFY_CHECKOUT') THEN
  RAISE EXCEPTION 'rollback refused: payments were recorded as SHOPIFY_CHECKOUT';
 END IF;
END $$;
DROP TABLE member_draft_orders;
DROP FUNCTION IF EXISTS member_draft_orders_guard();
DROP FUNCTION IF EXISTS member_draft_orders_keep();
ALTER TABLE member_payment_records DROP CONSTRAINT IF EXISTS member_payment_records_method_check;
ALTER TABLE member_payment_records ADD CONSTRAINT member_payment_records_method_check CHECK(method IN ('CASH','BANK_TRANSFER','BIT','PAYBOX','CARD_EXTERNAL','OTHER'));
DELETE FROM schema_migrations WHERE name='030_member_draft_orders.sql';
COMMIT;
