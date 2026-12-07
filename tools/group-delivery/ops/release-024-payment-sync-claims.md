# Release runbook: payment-record fix + migration 024

Change: `orderCreateManualPayment` is sent without a payment method name (production refuses the old name with
`GATEWAY_NOT_FOUND`). Each payment record is now claimed in the database and sent at most once per durable intent.
Migration 024 is additive and runs automatically when the new release starts.

Every step that touches Render, Neon, Shopify or Cardcom needs the owner's explicit approval at that time. Nothing
here is automated.

## Why a controlled pause

- On Render, a deploy starts the new instance before it stops the old one, so the two overlap even with one configured
  instance. The old code knows no claims.
- Charging and payment-record work starts only from the admin. There are no timers. The triggers are:
  - "אישור קבוצה" (approve, which starts a background run);
  - "המשך חיובים שטרם נשלחו" (process);
  - "בדיקה מול קארדקום ושופיפיי" (reconcile).
- The old code sends a payment record for every charged row that is not SYNCED **before** it writes anything. The
  database cannot stop that: after 024 it refuses the old code's writes on claimed or uncertain rows, but only after
  its request went out. The pause is therefore the control that prevents old and new code from both sending.
- Remaining safety net during the overlap: the old code sends the payment method name "Cardcom (Group Delivery)",
  which production refuses (`GATEWAY_NOT_FOUND`, nothing recorded). This holds only while the store has no manual
  payment method with that name. Do not create one.

## 1. Before (read-only)

1. Render: note the service's instance count and autoscaling (expected: 1, off), and whether `CARDCOM_ENABLED` is
   `true`. If it is not `true`, no card group can have been charged. Steps 2–3 then only confirm empty results.
2. Admin: list Cardcom groups whose payment state is CHARGING or PAYMENT_REVIEW_REQUIRED. Note their
   "נדרש עדכון תשלום בשופיפיי" counts.
3. Neon (read-only SQL, approved by the owner):
   ```sql
   SELECT status, shopify_payment_state, count(*), max(updated_at)
     FROM group_payment_charges
    WHERE status IN ('ORDER_CREATING','IN_FLIGHT') OR (status='SUCCEEDED' AND shopify_payment_state<>'SYNCED')
    GROUP BY 1,2;
   ```
   For each SUCCEEDED row that is not SYNCED, open its Shopify order and record whether the timeline shows a payment
   or any transaction. Under the old code nothing can have been recorded, because the name was refused. Confirm that
   anyway. These rows become claimable under 024, and only the read before sending protects them: an order showing
   any transaction goes to review instead of being paid.
4. Neon: create a restore point or branch before the deploy (owner action).

## 2. Pause

1. Announce a window. During it, nobody clicks approve, process or reconcile on any Cardcom group.
2. Wait until the query from 1.3 shows no `ORDER_CREATING` / `IN_FLIGHT` row and no `updated_at` change for at least
   5 minutes. Background runs started earlier have then finished.
   - `ORDER_CREATING` or `IN_FLIGHT` rows older than 2 minutes are leftovers from a crash. The new release turns them
     into `ORDER_UNKNOWN` / `UNKNOWN`, and they are reconciled, never re-sent.

## 3. Deploy

1. Deploy the approved commit on Render (owner action).
2. On start, the new instance runs 024 inside the migration transaction (advisory lock 4330001).
   - It takes a short ACCESS EXCLUSIVE lock on `group_payment_charges` (column adds with constant defaults, check
     validation over a small table, one trigger).
   - The old instance's queries on that table wait for it.
   - If the old 3-value state check is not found by its expected name, the migration fails as a whole, nothing
     changes, and the new instance does not start. Stop and investigate.
3. Wait until Render reports the deploy live and the old instance has stopped. Keep the pause until then.

## 4. Verify (read-only)

1. `/health` is OK.
2. Run these and check the results:
   - `SELECT name FROM schema_migrations WHERE name='024_payment_sync_claims.sql'` returns one row.
   - `SELECT tgname FROM pg_trigger WHERE tgname='group_payment_charges_sync_transition'` returns one row.
   - The query from 1.3 returns the same rows as before. No value was changed.
3. The admin group pages render.

## 5. Resume

1. For each group with SYNC_REQUIRED rows, the owner clicks reconcile once.
2. Check each affected Shopify order:
   - exactly one manual payment;
   - financial status Paid with nothing outstanding;
   - tags `cardcom-tx-<id>` and `gd-charge-<ref>`.
3. Rows that end in SYNC_UNKNOWN / SYNC_REVIEW are never re-sent. Follow "Owner handling" in the README:
   1. Do not change their payment state in Shopify or Cardcom (no "mark as paid", no retry, no refund).
   2. Reconcile only reads Shopify. It finalizes a row when Shopify itself shows the order paid in full.
   3. A row that stays in SYNC_REVIEW stays blocked for investigation. A manual payment-state change needs
      independently established safety first, including confirmation that no earlier payment-recording request can
      still complete.
4. End the pause.

## Rollback

Prefer a forward fix. A release before 024 sends for every not-SYNCED row without a claim; while it sends the refused
name it cannot record anything, but that is the only protection left. If a rollback is approved, in this order:

1. Pause as in step 2. Wait until no row is SYNCING.
2. While the 024 release is still running, resolve every SYNCING / SYNC_UNKNOWN / SYNC_REVIEW row and every open
   intent ("Owner handling" in the README). Rows that cannot be resolved (canceled orders, mismatches) block the
   rollback; decide them first.
3. Run `ops/rollback-024-payment-sync-claims.sql` (owner, on Neon). It refuses and changes nothing if step 2 is
   incomplete. It takes an ACCESS EXCLUSIVE lock with a 5 s lock timeout, removes the rules, restores the 008 check
   and keeps the history columns.
4. Only then deploy the release before 024. Keep the pause until only that release is serving.

## Not covered by this release

- Payment Links (feature branch, migrations 019–023) record payments on their own orders through their own gateway.
  Those orders are not in `group_payment_charges`, so 024 does not protect them.
- The same claim/intent discipline must be applied there before Payment Links can record payments in production.
