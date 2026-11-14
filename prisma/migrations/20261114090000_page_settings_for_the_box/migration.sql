-- The cafe's look reaches the box, so the guest tablet can wear it.
--
-- The cloud has had `branch_page_settings` since 12 Nov as a cloud-only
-- table: one JSON row per branch holding the «Внешний вид» choices, with a
-- version for the admin's optimistic lock. It was deliberately not synced,
-- because at the time nothing outside the website and the admin read it.
--
-- The guest tablet changes that. It is being given the same look as the
-- website — theme, layout, the shape of its cards — and it talks to this box,
-- never to the cloud. So the box needs somewhere to keep what the cafe chose,
-- and the honest somewhere is the same table, synced, rather than a second
-- store that can disagree with the first.
--
-- Same name and same resulting shape as the server's side of this pair
-- (SYNC-CONTRACT R1). The SQL differs only in that the server created the
-- table two days ago and this side has to create it now; both end with the
-- same columns, the same key and the same capture trigger.
--
-- The box never writes this table: the cafe admin owns the look and the
-- server refuses a push of it. It is read on the way out to the tablet.
CREATE TABLE "branch_page_settings" (
  "branch_id"  UUID NOT NULL,
  -- Whitelisted and sanitised by the gateway before it is ever stored; the
  -- box reads it and does not judge it.
  "settings"   JSONB NOT NULL,
  -- Bumped by every save on the server; kept so the row is identical here.
  "version"    INTEGER NOT NULL DEFAULT 1,
  -- Who saved it. A plain id: `users` is synced and a key would park.
  "updated_by" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "branch_page_settings_pkey" PRIMARY KEY ("branch_id")
);

ALTER TABLE "branch_page_settings" ADD CONSTRAINT "branch_page_settings_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT sync_attach('branch_page_settings');
