-- One credential per cafe, instead of one shared by all of them.
--
-- Until now every branch presented the same BRANCH_SYNC_TOKEN, and the branch a
-- socket claimed to be came from the client's own handshake. Both are fine with
-- one pilot cafe and wrong at 165: a token lifted from any till reads every
-- cafe's feed, and nothing stopped a box from simply asking for a different
-- branch's data.
--
-- The token now identifies the branch. The server looks it up and takes the
-- branch from the row, ignoring whatever the client said, so a cafe can only
-- ever receive its own changes. Tokens are stored hashed — the plaintext is
-- shown once when minted and never again, so a copy of this table is not a copy
-- of the estate's credentials.

CREATE TABLE IF NOT EXISTS "sync_branch_tokens" (
  "id"           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  -- sha256 of the presented token, hex.
  "token_hash"   TEXT NOT NULL,
  -- Human label so a token can be recognised without revealing it —
  -- "till 1", "kitchen pi", the box it was issued for.
  "label"        TEXT,
  "created_at"   TIMESTAMPTZ NOT NULL DEFAULT now(),
  "last_seen_at" TIMESTAMPTZ,
  -- Set rather than deleted, so a revoked credential leaves a trace of having
  -- existed and of when it stopped being trusted.
  "revoked_at"   TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS "sync_branch_tokens_hash_key"
  ON "sync_branch_tokens" ("token_hash");

-- A branch may hold several live tokens at once, which is what makes rotation
-- possible without an outage: issue the new one, move the box, revoke the old.
CREATE INDEX IF NOT EXISTS "sync_branch_tokens_branch_idx"
  ON "sync_branch_tokens" ("branch_id") WHERE "revoked_at" IS NULL;
