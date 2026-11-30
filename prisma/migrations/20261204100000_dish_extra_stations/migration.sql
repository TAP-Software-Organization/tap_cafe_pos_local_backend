-- Одно блюдо — на несколько станций кухни (карточка #176, 30 Nov 2026).
--
-- A dish keeps its one main station in `dishes.kitchen_station_id`: that is
-- where the line is cooked and whose screen says it is ready. A row here adds
-- one more station that gets the line on paper too — the grill fries the
-- patty, the cold kitchen builds the salad, both off the same burger. The
-- whole line prints there (name, size, extras, note); the kitchen screen of
-- such a station shows it for reading only.
--
-- A table and not a uuid[] column on `dishes`, for one reason: a box below
-- this migration is held the whole table (HELD_TABLES), and held rows wait in
-- the outbox until the box reports the migration. A held column is stripped
-- from the row instead and never served again (#175), so stations set in the
-- cabinet before the box was updated would be lost.
--
-- The key is the pair itself, so the same link added on the till and in the
-- cabinet lands as one row rather than a 23505.
--
-- No foreign key to `dishes` or `kitchen_stations`: both are synced, and a
-- link that arrives before its dish or station would park. A link to a
-- station that is gone or switched off is skipped when printing, and deleting
-- a station deletes its links. The only key is to `branches`, whose deletion
-- a box cannot push (`CLOUD_OWNED_COLUMNS` in push-scope.ts).
CREATE TABLE IF NOT EXISTS "dish_kitchen_stations" (
  "dish_id"            UUID NOT NULL,
  "kitchen_station_id" UUID NOT NULL,
  "branch_id"          UUID NOT NULL,
  "created_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "dish_kitchen_stations_pkey" PRIMARY KEY ("dish_id", "kitchen_station_id")
);

ALTER TABLE "dish_kitchen_stations" DROP CONSTRAINT IF EXISTS "dish_kitchen_stations_branch_id_fkey";
ALTER TABLE "dish_kitchen_stations" ADD CONSTRAINT "dish_kitchen_stations_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Deleting a station looks up its links.
CREATE INDEX IF NOT EXISTS "dish_kitchen_stations_station_idx"
  ON "dish_kitchen_stations"("kitchen_station_id");

-- Capture. The table carries branch_id, so sync_row_branch resolves it by its
-- first rule, and push-scope needs no rule of its own.
SELECT sync_attach('dish_kitchen_stations');
