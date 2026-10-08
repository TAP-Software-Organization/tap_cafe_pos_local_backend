# Sync contract — box ↔ server

Every cafe runs a POS box (`tap_cafe_pos_local_backend`) that syncs with the server
(`tap_backend_main`) through change capture: each write lands in `sync_outbox`, the other side
replays it with `sync_apply_upsert` / `sync_apply_delete` straight into the table, past every
DTO and service. A box may be offline for weeks and come back running code that is months
older than the server. **Sync must survive that without anyone touching a database.**

This file is the contract both backends follow. It is binding for every PR that touches a
synced table, the sync engine, or a constraint — on either side. Read it before you start.

---

## 1. Why sync has broken so far

Every incident had one of six causes. Each rule below closes one of them.

| # | What broke | Error | Cause |
|---|---|---|---|
| A | A column on one side only | 42703 | Schema drift: apply writes every key of the row, so an unknown column kills it |
| B | A value the other side forbids | 23514 / 22P02 | Constraint or enum drift: a CHECK range or enum value exists on one side only |
| C | Two orders #8 in one shift; two open bills on one table (Mado, 7 Oct) | 23505 | Uniqueness drift (box-only UNIQUE) **and** two boxes writing for one branch |
| D | A delivery for an order the box never had (Mado, 8 Oct) | 23503 | The server re-serves only the rows it wrote itself; a row another box wrote never reaches a second box |
| E | One bad row stopped all sync for days | — | Head-of-line blocking: apply stops at the first failure and retries it forever |
| F | Prod hand-patched, migrations missing on prod | — | Out-of-band SQL bypassed migrations and capture |

Sync is exact replication of rows between two independently versioned databases. Anything that
lets the two schemas, the two rule sets or the two copies of the data disagree turns into an
apply failure on the side that is stricter, later, or older.

---

## 2. Rules

### R1 — Schema changes are expand-only, in the same migration on both sides

- **Additive only.** A new synced column is nullable or has a `DEFAULT`. Never rename, drop,
  retype or narrow a synced column in one release.
- **Renames and type changes go expand → migrate → contract.** Add the new column, write both,
  backfill, read the new one; drop the old one only when *every* box reports a schema at or past
  the expand migration (see R6), and never earlier than 90 days after.
- **One migration, one name, both repos.** Same folder name, same SQL, byte for byte
  (`ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` first — a re-run must be harmless).
- **Register every new synced column in `box-schema.ts` (`HELD_COLUMNS`)** with the migration
  that adds it. The server then holds it back from boxes that have not reached that migration,
  so the server can always ship first.
- **Prisma schema in step**: the four fields land in `schema.prisma` in the same PR.

### R2 — Constraints and enums are identical on both sides

- A `CHECK`, `UNIQUE`, `FOREIGN KEY` or partial index on a synced table exists **on both sides
  or on neither**. The DTO enforces the same rule (`@Min`, `@IsIn` …) — sync bypasses DTOs, so
  the table is where the rule actually lives.
- New constraints on tables that already hold data are added `NOT VALID`, the data is cleaned
  by a reviewed script, then `VALIDATE CONSTRAINT`.
- **Enum values are add-only.** Never rename or remove one. A new value is not *written* by any
  code until every connected box reports a schema past the migration that added it — a box
  without the value fails with 22P02, and `HELD_COLUMNS` cannot hide a value inside a column.
- Foreign keys between synced tables are allowed only when the parent is guaranteed to reach
  every box before the child (R3). A reference that may arrive out of order is a plain column
  without a FK (example: `orders.reservation_id`).

### R3 — Every box receives every row of its branch

- The server serves a box **all rows of its branch it has not seen, whoever wrote them** — the
  server, the guest app, a courier, or *another box*. Echo suppression is per node, never "per
  side": a row is withheld only from the exact node that wrote it. (Today the server serves only
  `origin = 'remote'` rows; this is cause D and is being fixed — see §3.)
- **One live box per branch.** Two boxes writing for one branch each count from their own
  counters (order numbers, table occupancy). The server refuses a second box for a branch;
  re-provisioning a box is the deliberate way to replace one. (Card #80.)
- Each box has a stable, unique node id (stored in `sync-config.json`), not the shared `local`.

### R4 — Apply never blocks the stream

- An entry that fails to apply is **parked** (dead-letter table, with the error), the cursor
  moves on, and the parked entry is retried after each later batch.
- A foreign-key miss (23503) is not an error: the applier asks the other side for the missing
  parent by id (`GET /sync/rows?table=&id=`), applies it, then the child.
- A uniqueness clash on a natural key (order number per shift) is resolved by rule, not by
  failing: the receiving side renumbers and reports it back (card #81).
- Every parked entry is visible on the server (R7). Parked for more than a day = an incident.

### R5 — Numbers and natural keys have one owner

- Order numbers, public numbers, table occupancy and anything else counted per branch are
  allocated by **one** authority — the branch's box. The server allocates only for branches
  without a box, and the two never share a range.
- A value, once given, never goes back to empty (`aa_orders_keep_public_number`).

### R6 — Old boxes stay supported

- Every box reports its **schema watermark** (newest migration with nothing missing before it)
  and **app version** on every connection. The server keeps serving every watermark still in
  use; code for an old shape is removed only when no box reports it.
- A box offline longer than the server's outbox retention is **re-provisioned from a snapshot**,
  never replayed from a gap. Its own unsynced outbox is pushed **before** the snapshot is applied
  — nothing written in the cafe is lost.
- Outbox retention is at least **90 days** (a cafe closed for a season must come back by replay
  when possible).

### R7 — The server can see every box's sync health

- Each box reports cursor, pending outbox, parked entries, last error, watermark and app version
  to the server every few minutes; super-admin shows it and alerts on a stuck box. A box that
  has been failing silently for days must not be found by a phone call from the cafe.

### R8 — No data changes outside migrations and capture

- Never hand-edit a synced table on prod or on a box with raw SQL. A data fix is a reviewed
  script that runs through normal writes so capture records it and both sides converge (the
  7 Oct Mado fix is the model: one transaction, before/after printed, old values kept).
- Never hand-patch a schema. If prod drifted, write the migration that brings it back.

---

## 3. Engineering work that makes the rules true

| Rule | Work | Owner | Card |
|---|---|---|---|
| R3 | Per-box node id; server serves every branch row except to its author node | R + L | new |
| R3 | One box per branch | R | #80 |
| R4 | Park failing entries, fetch missing parents, keep the cursor moving | L (box) + R (server side + `/sync/rows`) | new |
| R4/R5 | Renumber a clashing order instead of failing | L | #81 |
| R2 | Same order uniqueness rules on the server | R | #82 |
| R2 | Enum values held from boxes below the migration (`HELD_ENUM_VALUES`) | R | new |
| R6 | Retention 90 days; snapshot reset pushes the box outbox first | R + L | new |
| R7 | Box health report + super-admin sync screen + alert | R + L | new |
| R1/R2 | CI parity check: columns, constraints, unique/partial indexes, enums, triggers, `HELD_COLUMNS` coverage | R | new |
| R6 | CI compat test: a box at the last released schema syncs against the new server | R + L | new |

Until these land, the rules are enforced by review; where a rule is not yet automated, the PR
says how it was checked.

---

## 4. Checklist for every PR that touches sync or a synced table

- [ ] New synced columns: nullable / defaulted, same migration name and SQL in **both** repos.
- [ ] Each new synced column added to `HELD_COLUMNS` with its migration.
- [ ] No rename / drop / retype / narrowing of a synced column (or it follows expand → contract).
- [ ] Constraints, unique and partial indexes, enums identical on both sides; DTO matches.
- [ ] No new enum value written before boxes report the migration.
- [ ] No FK that can be violated by arrival order.
- [ ] Old box: what does a box at the previous released schema receive? Checked how.
- [ ] Data fixes: scripted, through capture, reviewed — no raw SQL on prod or boxes.
- [ ] The card comment states which rules applied and how each was verified.
