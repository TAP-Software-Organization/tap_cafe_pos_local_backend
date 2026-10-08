# TAP Cafe POS — local backend (the cafe box)

Team process, ownership and the Trello workflow live in `tap_backend_main/CLAUDE.md` and on the
Cafe POS Trello board; this file only adds what is specific to this repo.

## Sync contract — binding

`docs/SYNC-CONTRACT.md` (kept identical in `tap_backend_main/docs/`) is binding for every change
to a synced table, a constraint, an enum or the sync engine. Read it before you start. Core rules:

- Expand-only schema: new synced columns nullable/defaulted, **same migration name and SQL in both
  repos**; the server registers each in `box-schema.ts` `HELD_COLUMNS`. Never rename/drop/retype a
  synced column in one release.
- Constraints, unique/partial indexes and enums **identical on both sides**; enum values add-only
  and not written until every box reports the migration.
- No FK between synced tables that arrival order can violate.
- One box per branch; numbers per branch (order number, public number) have one owner — the box.
- No raw SQL on synced tables on a box or on prod — data fixes are reviewed scripts through capture.
- A box at the previous released schema must keep syncing against the current server.

After pulling: `prisma migrate deploy`, then `prisma generate`, then restart the service from the
repo root (the box reads its schema watermark from `prisma/migrations` at start-up).
