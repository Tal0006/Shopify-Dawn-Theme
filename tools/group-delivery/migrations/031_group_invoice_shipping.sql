-- Shopify Draft Order invoices, Step 4: the group's shipping amount and Shopify webhook receipts. Additive on top of
-- 030: new nullable columns, one new table, two triggers; no existing row, column or constraint changes.
-- Manual rollback (only on approval): ops/rollback-031-group-invoice-shipping.sql.
--
-- 1. The owner sets one fixed shipping amount per group (the source of truth for every invoice of the group; a request
--    can never choose it). It may change only while the group has no invoice that exists in Shopify or was paid
--    (CREATING, OPEN, DELETING, REVIEW or PAID), so the invoices of one group never mix shipping amounts.
-- 2. Every new invoice must carry exactly the group's shipping amount (enforced here, whatever the application does).
-- 3. Shopify webhook deliveries already seen (X-Shopify-Webhook-Id): a replay triggers no second check. A webhook is
--    only ever a reason to read Shopify again; nothing is recorded from its body.

SET LOCAL lock_timeout = '5s';

ALTER TABLE delivery_groups ADD COLUMN IF NOT EXISTS invoice_shipping_agorot bigint;
ALTER TABLE delivery_groups ADD COLUMN IF NOT EXISTS invoice_shipping_set_at timestamptz;
ALTER TABLE delivery_groups ADD COLUMN IF NOT EXISTS invoice_shipping_set_by text;
ALTER TABLE delivery_groups DROP CONSTRAINT IF EXISTS delivery_groups_invoice_shipping;
ALTER TABLE delivery_groups ADD CONSTRAINT delivery_groups_invoice_shipping CHECK(
 (invoice_shipping_agorot IS NULL AND invoice_shipping_set_at IS NULL AND invoice_shipping_set_by IS NULL)
 OR (invoice_shipping_agorot BETWEEN 0 AND 100000 AND invoice_shipping_set_at IS NOT NULL
  AND char_length(invoice_shipping_set_by) BETWEEN 3 AND 40 AND payment_mode='NONE'));

CREATE OR REPLACE FUNCTION delivery_groups_invoice_shipping_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.invoice_shipping_agorot IS DISTINCT FROM OLD.invoice_shipping_agorot AND EXISTS(
  SELECT 1 FROM member_draft_orders d WHERE d.group_id=NEW.id AND d.status IN ('CREATING','OPEN','DELETING','REVIEW','PAID')) THEN
  RAISE EXCEPTION 'group shipping: invoices of this group already exist';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS delivery_groups_invoice_shipping_guard ON delivery_groups;
CREATE TRIGGER delivery_groups_invoice_shipping_guard BEFORE UPDATE OF invoice_shipping_agorot ON delivery_groups
 FOR EACH ROW EXECUTE FUNCTION delivery_groups_invoice_shipping_guard();

CREATE OR REPLACE FUNCTION member_draft_orders_shipping() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM delivery_groups g WHERE g.id=NEW.group_id AND g.invoice_shipping_agorot=NEW.shipping_agorot) THEN
  RAISE EXCEPTION 'draft invoice: the shipping amount must be the group''s shipping amount';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS member_draft_orders_shipping ON member_draft_orders;
CREATE TRIGGER member_draft_orders_shipping BEFORE INSERT ON member_draft_orders
 FOR EACH ROW EXECUTE FUNCTION member_draft_orders_shipping();

CREATE TABLE IF NOT EXISTS shopify_webhook_receipts (
 webhook_id text PRIMARY KEY CHECK(webhook_id ~ '^[A-Za-z0-9-]{1,100}$'),
 topic text NOT NULL CHECK(topic ~ '^[a-z_]{1,30}/[a-z_]{1,30}$'),
 received_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS shopify_webhook_receipts_at ON shopify_webhook_receipts(received_at);
