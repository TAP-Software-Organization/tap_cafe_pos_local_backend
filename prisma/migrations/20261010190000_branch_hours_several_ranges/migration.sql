-- A-18: several ranges a day, so a cafe can shut for lunch and open again.
-- One row per weekday could only ever say one thing.
--
-- branch_hours does not sync: the server carries this same change in
-- 20261002090000_schema_batch_3, marked SERVER-ONLY there, and the box keeps
-- its own copy of the hours. The two indexes match all the same, so the
-- evaluator shared by both sides reads the same shape of data.
DROP INDEX IF EXISTS "branch_hours_branch_id_weekday_key";
CREATE UNIQUE INDEX IF NOT EXISTS "branch_hours_branch_id_weekday_opens_at_key"
  ON "branch_hours"("branch_id", "weekday", "opens_at");
