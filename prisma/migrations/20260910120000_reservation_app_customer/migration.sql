-- A booking made from the qr menu carries the guest who made it, the way an
-- online order carries app_customer_id. The remote server started sending this
-- column with every reservation; without it here sync_apply_upsert builds an
-- INSERT naming a column this table does not have, and the whole batch behind
-- that booking fails to land.
--
-- A booking taken at the till leaves it null and knows the guest by the name
-- and phone snapshots.

ALTER TABLE "reservations" ADD COLUMN IF NOT EXISTS "app_customer_id" UUID;

DO $$
BEGIN
  ALTER TABLE "reservations"
    ADD CONSTRAINT "reservations_app_customer_id_fkey"
    FOREIGN KEY ("app_customer_id") REFERENCES "app_customers"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "reservations_app_customer_id_idx"
  ON "reservations"("app_customer_id");
