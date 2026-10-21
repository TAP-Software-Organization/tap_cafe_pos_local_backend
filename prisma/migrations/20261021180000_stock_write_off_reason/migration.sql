-- Why something was written off, and the sentence that goes with it.
--
-- A write-off with no reason is a number that explains nothing: the ledger
-- says two kilos of mince left the fridge and the cafe cannot tell theft from
-- a power cut. The reason is the whole value of recording it at all.
--
-- Expand-only, both sides, same name and SQL (R1). The columns go into
-- HELD_COLUMNS as well as the table being in HELD_TABLES: a box that has the
-- stock tables but not this migration would otherwise be served a key it does
-- not have (42703).
CREATE TYPE "StockWasteReason" AS ENUM ('SPOILED', 'EXPIRED', 'BROKEN', 'OTHER');

ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "waste_reason" "StockWasteReason";
ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "note" VARCHAR(400);
