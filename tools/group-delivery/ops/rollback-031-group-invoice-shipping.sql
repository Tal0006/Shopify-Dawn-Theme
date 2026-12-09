-- Manual rollback of migrations/031_group_invoice_shipping.sql. Run by hand, only with the owner's approval, in one
-- transaction. Refuses while any group has a shipping amount set (it is the source of truth of its invoices).
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE delivery_groups, member_draft_orders IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM delivery_groups WHERE invoice_shipping_agorot IS NOT NULL) THEN
  RAISE EXCEPTION 'rollback 031 refused: groups have an invoice shipping amount';
 END IF;
END $$;
DROP TRIGGER IF EXISTS member_draft_orders_shipping ON member_draft_orders;
DROP FUNCTION IF EXISTS member_draft_orders_shipping();
DROP TRIGGER IF EXISTS delivery_groups_invoice_shipping_guard ON delivery_groups;
DROP FUNCTION IF EXISTS delivery_groups_invoice_shipping_guard();
ALTER TABLE delivery_groups DROP CONSTRAINT IF EXISTS delivery_groups_invoice_shipping;
ALTER TABLE delivery_groups DROP COLUMN IF EXISTS invoice_shipping_set_by;
ALTER TABLE delivery_groups DROP COLUMN IF EXISTS invoice_shipping_set_at;
ALTER TABLE delivery_groups DROP COLUMN IF EXISTS invoice_shipping_agorot;
DROP TABLE IF EXISTS shopify_webhook_receipts;
DELETE FROM schema_migrations WHERE name='031_group_invoice_shipping.sql';
COMMIT;
