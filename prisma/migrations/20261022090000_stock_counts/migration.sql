-- Stocktaking (card #115).
--
-- A count is a document, not a correction: it records what somebody walked
-- round and counted, and the correction it causes goes into the ledger as an
-- ordinary movement. The document keeps the counted number for the audit; the
-- ledger keeps the difference, once.
--
-- Movements are not frozen while a count runs. In a working kitchen that is
-- impossible, and on a box there is no lock the till, the cloud and the tablet
-- all share. Instead the document carries `counted_at`: sales go on as usual,
-- and only what happened before that moment is counted into the difference.

-- Why the books and the shelf disagreed. Required on every line that moved
-- something: a count with no reason overwrites a number and explains nothing.
CREATE TYPE "StockCountReason" AS ENUM (
  'MISPOSTED', 'SHRINKAGE', 'SPOILED', 'BROKEN', 'OTHER'
);

CREATE TYPE "StockCountStatus" AS ENUM ('DRAFT', 'POSTED');

CREATE TABLE "stock_counts" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"        UUID NOT NULL,
  -- Null counts the whole branch; a place counts that place alone, which is
  -- how a cafe actually works — the bar at midnight, the store room on Monday.
  "storage_place_id" UUID,
  "status"           "StockCountStatus" NOT NULL DEFAULT 'DRAFT',
  -- The moment the count refers to. Everything that happened after it belongs
  -- to the next count, not to this one's difference.
  "counted_at"       TIMESTAMPTZ(6) NOT NULL,
  "posted_at"        TIMESTAMPTZ(6),
  "created_by"       UUID,
  "posted_by"        UUID,
  "note"             VARCHAR(400),
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_counts_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_storage_place_id_fkey"
  FOREIGN KEY ("storage_place_id") REFERENCES "storage_places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_posted_by_fkey"
  FOREIGN KEY ("posted_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "stock_counts_branch_idx" ON "stock_counts"("branch_id", "counted_at");

-- One product on one count.
--
-- expected_qty and diff_qty are written at posting and never recomputed. A
-- purchase typed in two days late does not quietly rewrite what was counted
-- on Monday — it shows up as a difference on the next count, which is the
-- only place a person can still act on it.
CREATE TABLE "stock_count_lines" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  "count_id"     UUID NOT NULL,
  "product_id"   UUID NOT NULL,
  "counted_qty"  DECIMAL(18,6) NOT NULL,
  "expected_qty" DECIMAL(18,6),
  "diff_qty"     DECIMAL(18,6),
  "reason"       "StockCountReason",
  "note"         VARCHAR(400),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_count_lines_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_count_id_fkey"
  FOREIGN KEY ("count_id") REFERENCES "stock_counts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One line per product per count: two lines for the same product is a typo
-- every time, and summing them silently hides it.
CREATE UNIQUE INDEX "stock_count_lines_product_key"
  ON "stock_count_lines"("count_id", "product_id");

-- Capture, so a count made on the till reaches the cloud's reports. Both
-- tables carry branch_id, so sync_row_branch resolves them by its first rule.
SELECT sync_attach('stock_counts');
SELECT sync_attach('stock_count_lines');
