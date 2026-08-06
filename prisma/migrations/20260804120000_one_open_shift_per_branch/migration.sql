-- Enforce the "one open shift per branch" invariant at the database level.
-- The application check in ShiftsService.openShift is check-then-create and
-- races under concurrent requests; this partial unique index makes a second
-- OPEN shift for the same branch impossible no matter the interleaving.
--
-- Partial unique indexes can't be expressed in schema.prisma, so this is a
-- hand-written migration. `prisma migrate diff` will not see it as part of
-- the schema — leave it in place; it is intentionally out-of-band.
CREATE UNIQUE INDEX "shifts_one_open_per_branch"
  ON "shifts" ("branch_id")
  WHERE "status" = 'OPEN';
