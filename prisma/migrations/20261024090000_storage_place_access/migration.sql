-- Who may work a storage place (card #135).
--
-- Card #114 decided the opposite: no storage-place level in the roles, only a
-- responsible person on each place. A network with several places per branch
-- made that too little — a tenant admin wants to say that this cook runs the
-- bar and not the store room — so access gets a table of its own.
--
-- `storage_places.responsible_user_id` stays and keeps its old meaning: whose
-- name is on the stocktake. Signing for a place and being allowed into it are
-- two different statements, and one must not quietly become the other.
--
-- The rule both backends read from this table, and the only one:
--
--   no rows for the user  → every active place of their branch
--   rows for the user     → exactly those places
--
-- Empty means «everything», not «nothing», on purpose: every cafe already
-- running has no rows here, and an upgrade must not lock a kitchen out of its
-- own store room.
CREATE TABLE "storage_place_access" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"        UUID NOT NULL,
  "storage_place_id" UUID NOT NULL,
  "user_id"          UUID NOT NULL,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "storage_place_access_pkey" PRIMARY KEY ("id")
);

-- One row per pair: granting the same place twice is the same grant.
CREATE UNIQUE INDEX "storage_place_access_place_user_key"
  ON "storage_place_access" ("storage_place_id", "user_id");

-- Read by every stock query on the box: «which places may this person see».
CREATE INDEX "storage_place_access_user_idx" ON "storage_place_access" ("user_id", "branch_id");

ALTER TABLE "storage_place_access" ADD CONSTRAINT "storage_place_access_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "storage_place_access" ADD CONSTRAINT "storage_place_access_storage_place_id_fkey"
  FOREIGN KEY ("storage_place_id") REFERENCES "storage_places"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- The same shape storage_places.responsible_user_id already has: a grant to a
-- user who is gone is not a grant.
ALTER TABLE "storage_place_access" ADD CONSTRAINT "storage_place_access_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT sync_attach('storage_place_access');
