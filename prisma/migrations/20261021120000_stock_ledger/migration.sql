-- The warehouse, version 1.1: what a cafe holds and where it went.
--
-- Stock on hand is NOT a column anywhere. It is the sum of stock_movements,
-- and that is forced by sync rather than chosen: rows replicate whole and the
-- later write wins, so a quantity column would be a last-write-wins register,
-- and a register loses increments. A till writing «6.7 left» and a store
-- keeper writing «17 left» overwrite each other and one of the two operations
-- disappears whole. Immutable rows add up in any order and lose nothing
-- (docs/SYNC-CONTRACT.md, R10).
--
-- Every table here carries branch_id, so sync_row_branch resolves them by its
-- first rule and needs no new CASE arm. That is the reason for the column on
-- children that could have reached their branch through a parent.

-- Units. Weight and volume do not convert into each other: that is a property
-- of the product (density), not of the unit, and guessing it silently is how
-- «200 ml of oil» becomes the wrong number of grams.
CREATE TYPE "StockUnit" AS ENUM ('G', 'ML', 'PCS');

-- Why a movement exists. Add-only (R2): a value may not be written until
-- every box of the branch reports this migration.
CREATE TYPE "StockMoveReason" AS ENUM (
  'PURCHASE', 'SALE', 'SALE_RETURN', 'PRODUCTION_OUT', 'PRODUCTION_IN',
  'WASTE', 'TRANSFER_OUT', 'TRANSFER_IN', 'COUNT_ADJ'
);

-- What kind of document a movement came from. With source_id and source_seq
-- it is the movement's identity.
CREATE TYPE "StockSourceKind" AS ENUM (
  'ORDER_ITEM', 'PURCHASE_LINE', 'PRODUCTION', 'WASTE', 'TRANSFER', 'COUNT_LINE'
);

-- What a recipe line hangs off: a dish, one of its sizes, an extra, a combo
-- option, or another product — which is what makes that product a
-- semi-finished good.
CREATE TYPE "StockRecipeOwner" AS ENUM (
  'DISH', 'DISH_SIZE', 'EXTRA', 'COMBO_OPTION', 'PRODUCT'
);

-- Where stock sits. A branch always has at least one, so «the branch as a
-- warehouse» needs no second kind of thing, and a warehouse serving several
-- branches belongs to the branch whose box keeps its books: a storage place
-- with no box has nobody to write its movements while the line is down.
CREATE TABLE "storage_places" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"           UUID NOT NULL,
  "name_en"             VARCHAR(80) NOT NULL,
  "name_ru"             VARCHAR(80),
  "name_tm"             VARCHAR(80),
  "is_default"          BOOLEAN NOT NULL DEFAULT false,
  "responsible_user_id" UUID,
  "is_active"           BOOLEAN NOT NULL DEFAULT true,
  "created_at"          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "storage_places_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "storage_places" ADD CONSTRAINT "storage_places_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "storage_places" ADD CONSTRAINT "storage_places_responsible_user_id_fkey"
  FOREIGN KEY ("responsible_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- One catalogue for raw ingredients and the semi-finished goods made from
-- them: the difference between the two is a recipe, not a table. A dish stays
-- in `dishes` — it has a price, a photo and a place on the menu, none of which
-- stock cares about — and its recipe points here.
--
-- tenant_id rides along unused in 1.1: a box is served only its own branch's
-- rows, so a network-wide catalogue cannot reach it, but a report across a
-- network must group by an id and not by a matching name.
CREATE TABLE "stock_products" (
  "id"            UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"     UUID NOT NULL,
  "tenant_id"     UUID NOT NULL,
  "name_en"       VARCHAR(120) NOT NULL,
  "name_ru"       VARCHAR(120),
  "name_tm"       VARCHAR(120),
  "base_unit"     "StockUnit" NOT NULL,
  "min_qty"       DECIMAL(18,6),
  "planned_yield" DECIMAL(18,6),
  "is_active"     BOOLEAN NOT NULL DEFAULT true,
  "created_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_products_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_products" ADD CONSTRAINT "stock_products_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A unit the product is bought in and what it is worth in the base unit: a
-- case is 12.5 kg is 12500 g. The factor is copied onto every document line
-- that uses it, so a supplier changing the pack size cannot silently reprice
-- last month's invoice.
CREATE TABLE "stock_product_units" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"           UUID NOT NULL,
  "product_id"          UUID NOT NULL,
  "code"                VARCHAR(40) NOT NULL,
  "factor_to_base"      DECIMAL(18,6) NOT NULL,
  "is_purchase_default" BOOLEAN NOT NULL DEFAULT false,
  "created_at"          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_product_units_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_product_units" ADD CONSTRAINT "stock_product_units_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_product_units" ADD CONSTRAINT "stock_product_units_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A recipe line. The owner is a pair of columns rather than five nullable
-- foreign keys, and carries no FK of its own: a recipe line may reach the
-- server before the thing it belongs to (R3).
--
-- `dish_ingredients` is not this table and is left alone: it holds the menu's
-- text list of what is in a dish, written for a guest, not for stock.
CREATE TABLE "stock_recipe_lines" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"  UUID NOT NULL,
  "owner_kind" "StockRecipeOwner" NOT NULL,
  "owner_id"   UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "gross_qty"  DECIMAL(18,6) NOT NULL,
  "net_qty"    DECIMAL(18,6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_recipe_lines_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_recipe_lines" ADD CONSTRAINT "stock_recipe_lines_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_recipe_lines" ADD CONSTRAINT "stock_recipe_lines_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "stock_recipe_lines_owner_idx" ON "stock_recipe_lines"("owner_kind", "owner_id");

CREATE TABLE "suppliers" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"  UUID NOT NULL,
  "name"       VARCHAR(160) NOT NULL,
  "phone"      VARCHAR(40),
  "note"       VARCHAR(400),
  "is_active"  BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Goods arriving from a supplier, into one storage place. received_at is when
-- the goods came, which is not when somebody got round to typing them in.
CREATE TABLE "supply_invoices" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"        UUID NOT NULL,
  "supplier_id"      UUID,
  "storage_place_id" UUID NOT NULL,
  "number"           VARCHAR(60),
  "received_at"      TIMESTAMPTZ(6) NOT NULL,
  "total"            DECIMAL(18,2) NOT NULL DEFAULT 0,
  "note"             VARCHAR(400),
  "created_by"       UUID,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "supply_invoices_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "supply_invoices" ADD CONSTRAINT "supply_invoices_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supply_invoices" ADD CONSTRAINT "supply_invoices_supplier_id_fkey"
  FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "supply_invoices" ADD CONSTRAINT "supply_invoices_storage_place_id_fkey"
  FOREIGN KEY ("storage_place_id") REFERENCES "storage_places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supply_invoices" ADD CONSTRAINT "supply_invoices_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Both what was typed and what it came to: entered_qty in the unit the cafe
-- buys in, base_qty in the unit it counts in, and the factor that was used
-- between them at that moment.
CREATE TABLE "supply_invoice_lines" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  "invoice_id"   UUID NOT NULL,
  "product_id"   UUID NOT NULL,
  "entered_qty"  DECIMAL(18,6) NOT NULL,
  "entered_unit" VARCHAR(40),
  "factor_used"  DECIMAL(18,6) NOT NULL,
  "base_qty"     DECIMAL(18,6) NOT NULL,
  "unit_price"   DECIMAL(18,4) NOT NULL,
  "line_total"   DECIMAL(18,2) NOT NULL,
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "supply_invoice_lines_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "supply_invoice_lines" ADD CONSTRAINT "supply_invoice_lines_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supply_invoice_lines" ADD CONSTRAINT "supply_invoice_lines_invoice_id_fkey"
  FOREIGN KEY ("invoice_id") REFERENCES "supply_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supply_invoice_lines" ADD CONSTRAINT "supply_invoice_lines_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The cook recorded what they made: ingredients out, a semi-finished good in.
-- It exists because those happen at a different time from the sale. Broth
-- boiled in the morning and sold as soup all day leaves the stock of bones
-- right only if the bones leave when the pot does.
--
-- output_qty starts at the recipe's planned yield and is corrected by whoever
-- weighed the pot; the cost of a kilo of the result is input_cost ÷ output_qty.
CREATE TABLE "production_acts" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"        UUID NOT NULL,
  "product_id"       UUID NOT NULL,
  "storage_place_id" UUID NOT NULL,
  "batches"          DECIMAL(18,6) NOT NULL DEFAULT 1,
  "output_qty"       DECIMAL(18,6) NOT NULL,
  "input_cost"       DECIMAL(18,2) NOT NULL DEFAULT 0,
  "produced_at"      TIMESTAMPTZ(6) NOT NULL,
  "created_by"       UUID,
  "note"             VARCHAR(400),
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "production_acts_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "production_acts" ADD CONSTRAINT "production_acts_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "production_acts" ADD CONSTRAINT "production_acts_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "production_acts" ADD CONSTRAINT "production_acts_storage_place_id_fkey"
  FOREIGN KEY ("storage_place_id") REFERENCES "storage_places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "production_acts" ADD CONSTRAINT "production_acts_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The ledger. One line, written once.
--
-- No DEFAULT on the id: it is derived in code from the event that caused the
-- row, so a redelivered batch or a recomputed deduction upserts onto the same
-- row instead of doubling the stock. gen_random_uuid() here would hand every
-- replay a new identity.
--
-- No CHECK on qty_delta and no running balance column. A till that is offline
-- cannot verify stock and must not refuse a guest over it, so a negative
-- balance is a report; and a balance stored in the row would be invalidated by
-- every backdated arrival, which is a rewrite of history we will not do.
--
-- source_id carries no foreign key: a movement may reach the server before the
-- order or invoice it came from (R3).
CREATE TABLE "stock_movements" (
  "id"               UUID NOT NULL,
  "branch_id"        UUID NOT NULL,
  "storage_place_id" UUID NOT NULL,
  "product_id"       UUID NOT NULL,
  "qty_delta"        DECIMAL(18,6) NOT NULL,
  "value_delta"      DECIMAL(18,2) NOT NULL DEFAULT 0,
  "reason"           "StockMoveReason" NOT NULL,
  "source_kind"      "StockSourceKind" NOT NULL,
  "source_id"        UUID NOT NULL,
  "source_seq"       INTEGER NOT NULL DEFAULT 0,
  "occurred_at"      TIMESTAMPTZ(6) NOT NULL,
  "created_by"       UUID,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_storage_place_id_fkey"
  FOREIGN KEY ("storage_place_id") REFERENCES "storage_places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "stock_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The event's identity, spelled out as a constraint so a second attempt at
-- the same deduction cannot become a second row.
CREATE UNIQUE INDEX "stock_movements_source_key"
  ON "stock_movements"("source_kind", "source_id", "source_seq", "product_id");

-- What every balance query groups by.
CREATE INDEX "stock_movements_balance_idx"
  ON "stock_movements"("branch_id", "product_id", "storage_place_id");

-- Capture, so all of it replicates. Every table above carries branch_id, so
-- sync_row_branch resolves each by its first rule and is left untouched.
SELECT sync_attach('storage_places');
SELECT sync_attach('stock_products');
SELECT sync_attach('stock_product_units');
SELECT sync_attach('stock_recipe_lines');
SELECT sync_attach('suppliers');
SELECT sync_attach('supply_invoices');
SELECT sync_attach('supply_invoice_lines');
SELECT sync_attach('production_acts');
SELECT sync_attach('stock_movements');
