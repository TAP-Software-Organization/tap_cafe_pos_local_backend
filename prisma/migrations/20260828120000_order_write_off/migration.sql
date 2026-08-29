-- A bill can be closed without being fully paid: the owner ate on the house, a
-- guest walked out, a complaint was settled by waiving the food. Closing used
-- to be silent — the order simply went CLOSED with `amount_paid` short of the
-- total and nothing said why. These columns make it an act with an author.
ALTER TABLE "orders"
  ADD COLUMN "write_off_amount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN "write_off_reason" VARCHAR(250),
  ADD COLUMN "write_off_by" UUID,
  ADD COLUMN "write_off_at" TIMESTAMPTZ(6);
