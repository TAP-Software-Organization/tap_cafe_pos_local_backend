# Sync contract — box ↔ server

Every cafe runs a POS box (`tap_cafe_pos_local_backend`) that syncs with the server
(`tap_backend_main`) through change capture: each write lands in `sync_outbox`, the other side
replays it with `sync_apply_upsert` / `sync_apply_delete` straight into the table, past every
DTO and service. A box may be offline for weeks and come back running code that is months
older than the server. **Sync must survive that without anyone touching a database.**

This file is the contract both backends follow. It is binding for every PR that touches a
synced table, the sync engine, or a constraint — on either side. Read it before you start.

The copy in each repo is the same document: change one, change the other in the same PR. A
`diff` between them is drift, and drift here is how the rules quietly stop applying to one
side — on 20 Oct the box's copy was twelve days and one rule behind.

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
- **Holding is not postponing: what was held is sent again.** The pull skips a held table's rows
  in SQL and strips a held column from the payload, and the box's cursor moves on past them (R4),
  so they never come back by themselves. The first pull in which a box reports a higher schema
  therefore runs a catch-up (`held-catchup.ts`, `SyncEngineService.catchUpHeld`): for every
  migration the box has just crossed, the current rows of each table held at it, and the rows
  whose held column had a value, get a fresh outbox entry — a version bump through
  `sync_row_state`, with `updated_at` on the row itself untouched. The last schema seen per box
  lives in `sync_box_schema` (server-only, no capture trigger), keyed by the box's **branch
  token** — the node id is almost always `local`, which tells two boxes of one branch apart no
  better than nothing; a box's first sighting records the schema and sends nothing. Without this
  a box that migrates an hour after a load stays empty for good — Crystal's box missed 31 stock
  categories that way on 7 Dec 2026.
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
  Since card #89 the server can hold a value like a column: an entry in `HELD_ENUM_VALUES`
  (`box-schema.ts`: migration, table, column, value, `asOldBox`) makes the server send a box below
  that migration the older value it knows instead (SERVED → READY) — in pulls, the live feed,
  snapshots and `/sync/rows`. Server code that writes a held value asks
  `SyncHealthService.mayWrite(branchId, table, column, value)` first and keeps to the older value
  while any live box of the branch is below. The parity check accepts a held server-only value.
- A rule that looks at **more than one row** cannot be a CHECK, so it is a `CONSTRAINT TRIGGER`
  — and such a trigger must not fire on replication. Rows arrive one at a time, in their own
  transactions, in whatever order the outbox holds them: a dish and its tech card travel
  separately, so a check run on the way in would park the dish until its lines caught up, every
  time, on both sides. The row was already judged where it was written, so the trigger returns
  early when `sync.origin` says apply is the writer (`dish_needs_a_tech_card` is the pattern), and
  is `DEFERRABLE INITIALLY DEFERRED` so a service may write the parts in any order within one
  transaction. A provisioning snapshot never reaches it: that loads under
  `session_replication_role = replica`, which turns user triggers off.
- Foreign keys between synced tables are allowed only when the parent is guaranteed to reach
  every box before the child (R3). A reference that may arrive out of order is a plain column
  without a FK (example: `orders.reservation_id`).

### R3 — Every box receives every row of its branch

- The server serves a box **all rows of its branch it has not seen, whoever wrote them** — the
  server, the guest app, a courier, or *another box*. Echo suppression is per node, never "per
  side": a row is withheld only from the exact node that wrote it. The server captures every write
  under its author (the server, or the box node that pushed it) and serves a box everything of its
  branch except its own rows. A box that still calls itself `local` (code from before node ids) is
  *unnamed* and gets the server's rows only. (Card #84.)
- **One live box per branch.** Two boxes writing for one branch each count from their own
  counters (order numbers, table occupancy). The server refuses a second box for a branch;
  re-provisioning a box is the deliberate way to replace one. (Card #80.)
- Each box has a stable, unique node id (stored in `sync-config.json`), not the shared `local`.
- **A box writes its own branch only.** Every pushed entry is checked against the token's branch,
  both as sent and as the server holds it (`push-scope.ts`): rows of another branch or tenant,
  platform users, roles and permissions, a role on another cafe's person, and server-owned tables (`permissions`, `roles`, `role_permissions`,
  `app_customers`) are dropped and logged in `sync_conflicts` as `refused (…)`, and the stream moves
  on. Media uploads from a box are create-only. A new synced table needs a branch rule here, or it is
  refused when it names no branch. (Card #90.) A table without the `zz_sync_capture` trigger on the
  server is refused the same way, and refused entries are dropped for good: a table's trigger reaches
  the server before any box pushes it. `rowPk` must name exactly the table's primary key, and an
  upsert's payload the same key; the server applies the key as typed by the table. These checks hold
  for the shared secret too. (Audit Ц-3.) A box cannot lift a limit either: `tenants.status`,
  `branches.is_active` and `branches.tenant_id` are the cloud's, so a box's value for them is ignored
  and the rest of the row applies, and a pushed DELETE of a `tenants` or `branches` row is
  refused, because it would cascade to the subscription (`CLOUD_OWNED_COLUMNS` in `push-scope.ts`).

### R4 — Apply never blocks the stream

- An entry that fails to apply is **parked** (dead-letter table, with the error), the cursor
  moves on, and the parked entry is retried after each later batch.
- A foreign-key miss (23503) is not an error: the applier asks the other side for the missing
  parent by id (`GET /sync/rows?table=&id=`), applies it, then the child.
- A uniqueness clash on a natural key (order number per shift) is resolved by rule, not by
  failing: the receiving side renumbers and reports it back (card #81).
- Every parked entry is visible on the server (R7). Parked for more than a day = an incident.
- Server side (card #85): a box's push never fails on one entry — it is parked in `sync_parked`
  (error code, attempts), the box's cursor moves on, and parked entries are retried after each push
  of their branch and every 5 minutes; `/sync/status` counts them. `GET /sync/rows?table=&id=`
  (or `pk=` JSON for a composite key; socket `sync:rows`) returns one row the box is missing, as an
  entry with id 0 stamped with the row's last change, limited to what the box would be served.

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
- Server side (card #88): retention defaults to 90 days (`SYNC_OUTBOX_RETENTION_DAYS` overrides).
  A pull below the floor answers `{ reset: true, floor, resetReason }`; the server still accepts that
  box's pushes, and super-admin › Sync shows it STUCK ("needs a fresh snapshot") until it pulls
  normally again. The box then: (1) pushes until nothing is pending, (2) `GET /sync/snapshot`,
  (3) applies it in place as upserts — never a wipe, so nothing written since is lost — (4) sets its
  cursor to the snapshot's `cursor` and resumes.

### R7 — The server can see every box's sync health

- Each box reports cursor, pending outbox, parked entries, last error, watermark and app version
  to the server every few minutes; super-admin shows it and alerts on a stuck box. A box that
  has been failing silently for days must not be found by a phone call from the cafe.
- Report (card #86): socket `sync:health` or `POST /sync/health` with the box token, every 2 min
  and on every error — `{ node, cursor, pendingOutbox, oldestPendingAt, parked, lastError,
  lastErrorAt, schema, appVersion }`, every field optional. The server adds what only it knows
  (connected, how far it served the box, what it parked from it) and super-admin › Sync shows one
  row per box: PARKED / STUCK (rows waiting and the cursor still for 15 min, or writes not pushed
  for 15 min) in red, ERROR / NO_REPORT amber, OFFLINE grey. A box red for 30 min sends one SMS to
  `SYNC_ALERT_PHONES` (and one when it recovers).

### R8 — No data changes outside migrations and capture

- Never hand-edit a synced table on prod or on a box with raw SQL. A data fix is a reviewed
  script that runs through normal writes so capture records it and both sides converge (the
  7 Oct Mado fix is the model: one transaction, before/after printed, old values kept).
- Never hand-patch a schema. If prod drifted, write the migration that brings it back.

### R9 — An order's money has one writer: the box

- Rows sync whole and the later write wins (R4), but some columns have a single owner, and the
  other side never writes them. **`orders.amount_paid` and `orders.paid_at` are the box's** —
  only its till takes payments. **The order status a courier step sets** (OUT_FOR_DELIVERY,
  DELIVERED) **is the cloud's**, and the cloud never moves an order out of CLOSED or CANCELLED.
  The box closes a delivery (CLOSED) after the cloud's DELIVERED. (17 Oct 2026, courier pays at
  pickup.)
- Each side protects the owner's columns when a row from the other side lands:
  - **Box** (`keepBoxMoney`, local backend): a newer server row keeps the box's
    `amount_paid` (summed from its `order_payments`), `paid_at`, and a CLOSED set on payment.
  - **Cloud** (`boxMoneyPatch` / `SyncEngineService.takeBoxMoney`): a box row that loses
    last-write-wins still writes its `amount_paid`, `paid_at`, and CLOSED over DELIVERED. It
    writes only those columns, is not echoed back, and leaves the row's LWW record as it was.
  - **Cloud** (`keepCourierStatus`): a box row that wins last-write-wins does not put a delivery
    the courier moved to OUT_FOR_DELIVERY or DELIVERED back to an earlier live status
    (PENDING … SERVED, or OUT_FOR_DELIVERY under DELIVERED). It lands with the cloud's status, and
    the row is captured again so the box gets that status back. CLOSED and CANCELLED from the box
    land as before.
  - **Cafe admin** never moves an order out of CLOSED or CANCELLED, and never cancels a delivery
    the courier has paid for (`amount_paid` > 0): the money is returned on the till.
- A new column with a single owner gets the same treatment on both sides, in the same PR.
- **The shift reconciliation** (9 Dec 2026, `20261209130000_shift_reconciliation`):
  `shifts.expected_cash / expected_card / counted_card / cash_difference / card_difference` are the
  box's — written once, by the till, in the UPDATE that closes the shift; the cloud never writes
  them, and for a shift closed by an older box it computes the expected figures in the report
  instead. `shift_reconciliations` (an admin's explanation of a difference) is the cloud's —
  `CLOUD_ONLY_TABLES` refuses it from a box — and append-only like R10: taken back by a reversing
  row, never edited. Whatever stays unexplained counts as real money (profit line «Недостача /
  излишек по кассе»).

### R10 — A stock movement is written once and never changed

- **Stock on hand is never a synced number.** It is the sum of immutable movement rows. A
  quantity column would be a last-write-wins register, and a register loses increments: a till
  writing «6.7 left» and a store keeper writing «17 left» overwrite each other, and one of the
  two operations disappears whole. Movement rows add up in any order and lose nothing. (1.1
  Склад, 21 Oct 2026 — cards #109, #112, #130.)
- **A movement is INSERT only.** Never UPDATE, never DELETE, on either side. A mistake is
  corrected by a reversing movement, the way a ledger is corrected. The cloud never updates or
  deletes a movement a box wrote (R9 in a different coat). Enforced on the push path by
  `APPEND_ONLY` in `apps/gateway/src/modules/sync/push-scope.ts`: an UPDATE or DELETE on
  `stock_movements` is refused and logged, and the stream moves on (R4). A rule only a document
  knows is a rule that gets broken on a bad night. (Card #113, 22 Oct 2026.)
- **How an arrival or a write-off is cancelled** (16 Dec 2026, cabinet «Отменить»). The document
  stays; the cloud writes its own movements again under the same `source_kind` / `source_id`:
  - `source_seq = 1` — the opposite sign, the same `reason`, dated `occurred_at` **of the
    document**; `created_by`, `created_at` and `note` say who, when and why. A document whose rows
    have a `source_seq = 1` twin is cancelled; the unique key refuses a second cancellation.
  - `source_seq = 2`, `COUNT_ADJ` — only where a stocktake counted the product after the document:
    it moves that stocktake's correction, so the counted balance stays counted.
  - Average cost, on both sides alike (`priced-arrivals.ts`): `PURCHASE` rows of `PURCHASE_LINE`
    with their cancellations, plus positive rows of every other source except `WASTE`. Change it
    in both repos or the till and the cabinet show different prices.
  - No new column or enum value, so a box of any version lands the rows. A box before 1.1.45 shows
    the right balance and may show the old average cost until it is updated.
- **Its key comes from the event, not from a generator.** A movement's id is derived from what
  caused it — the kind of source, the source row, its revision, the product — so a redelivered
  batch, a re-pushed outbox or a recomputed deduction upsert onto the same row instead of
  doubling the stock. `gen_random_uuid()` as a default is wrong here.
- **No running balance in the row.** «Quantity after this movement» depends on where the row
  sits in history, so a backdated arrival would invalidate every row after it and demand a
  rewrite of the past — the mutable rows this rule exists to avoid.
- **The reference to the source is a plain column, no FK** (R3): a movement may reach the server
  before the order that caused it.
- **No `CHECK (quantity >= 0)`.** A till that is offline cannot know the whole truth, and must
  not refuse a guest over it; negative stock is a report, not a constraint. A CHECK here would
  park the row and break R4.
- **A movement row in `sync_conflicts` is a bug, not a conflict.** Immutable rows merge by
  construction; if one is in there, something wrote the table that should not have.
- Semi-finished goods follow from the same rule: ingredients leave stock when the cook records
  the production, not when a dish is sold, so what was prepared and not sold is still counted.

### R11 — Accounting: who writes what, and a recurring month is made once

«Бухгалтерия» works on the box too (9 Dec 2026, migration `20261210090000_accounting_on_the_box`,
the same file in both repos). The five tables sync from that migration on; before it they were the
cloud's alone, and `HELD_TABLES` keeps them from older boxes.

- **One writer where a clash would be a natural key or a company rule.** `expense_categories` (the
  company's list, kept by the owner) and `salary_rates` (one live rate per person per day) are the
  cloud's: `CLOUD_ONLY_TABLES` refuses them from a box, which only reads them.
- **Two writers, last write wins, for the branch's own rows.** `expenses`, `expense_templates` and
  `salary_entries` are written by the cabinet and by the till of their branch. A box writes only its
  own company and branch (`push-scope.ts`); a row of no branch («вся компания») is the owner's and is
  refused from a box. A payout and its «Зарплата» expense are written in one transaction, the expense
  first, so the FK `salary_entries.expense_id` never meets a missing parent on the other side.
- **A company's no-branch rows go to that company only.** A row whose branch is NULL used to go to
  every box. For `TENANT_TABLES` it goes only to the boxes of its `tenant_id` — in the pull, the
  snapshot, `/sync/rows` and the held catch-up.
- **A recurring month has one id on both sides.** Either side may generate a template's months
  (lazily, on read); the row's id is uuid v3 of `template_id:YYYY-MM-01` (`generatedExpenseId`, the same
  code in both repos), so the two make one row. A generated row nobody touched (`updated_by` and
  `deleted_at` empty) is a default, not an edit: it never lands over a row the receiving side has, and
  a row of ours that nobody touched gives way to any incoming edit, whatever the clocks say (guard
  `generatedMonth`, both sync engines). On a tie the cloud keeps its copy and the box takes it.
  `generated_through` is not written any more: a bookkeeping write would win last-write-wins over an
  offline edit of the template.
- `accounting_events` (who changed what) is each side's own journal and does not sync.

### R12 — Halls and tables: deleted by a mark, and the floor belongs to the box

(25 Dec 2026, migration `20261225100000_halls_order_and_soft_delete`.)

- **A hall or a table is never hard-deleted.** Orders, bookings and reports point at it, and the
  cascade used to blank `orders.table_id` on both sides. Delete = `deleted_at` (a hall also gets
  `is_active = false`, for readers that do not know the mark), refused while a live bill, running
  time or a coming booking is on the table. Every list filters `deleted_at`; the one exception is a
  table with a live bill, deleted on the other side while the link was down — it stays visible until
  the bill is closed.
- **A box below the migration gets a DELETE instead of the mark** (`HELD_DELETES` in
  `box-schema.ts`): stripping `deleted_at` and sending the rest would bring the table back there.
  Its snapshot and `/sync/rows` leave such rows out. After it upgrades, the catch-up sends the rows
  again with the mark.
- **`tables.status` and `tables.parent_table_id` are the box's** — it is the one that seats people.
  A cabinet edit rewrites whole rows with the state the cloud last saw, so the box keeps its own
  (`keepBoxFloor`). The cloud's one word about it — FREE, not joined, after it closed the last order
  (`releaseTableIfIdle`) — is taken when nobody is at the table on the box either.
- **Order = `sort_order`, then the natural name, then `id`**, on both sides alike (`floor-lists.ts`
  on the box, `libs/common/src/utils/floor.ts` in the cloud: change both). Zero is an ordinary place,
  not «unplaced». Reordering writes only the rows whose place changed.

---

## 3. Engineering work that makes the rules true

| Rule | Work | Owner | Card |
|---|---|---|---|
| R3 | Per-box node id; server serves every branch row except to its author node | R + L | #84 |
| R3 | One box per branch | R | #80 |
| R3 | Push accepts the token's own branch only; media create-only | R | #90 |
| R4 | Park failing entries, fetch missing parents, keep the cursor moving | L (box) + R (server side + `/sync/rows`) | #85 |
| R4/R5 | Renumber a clashing order instead of failing | L | #81 |
| R2 | Same order uniqueness rules on the server | R | #82 |
| R2 | Enum values held from boxes below the migration (`HELD_ENUM_VALUES`) | R | #89 |
| R6 | Retention 90 days; snapshot reset pushes the box outbox first | R + L | #88 |
| R7 | Box health report + super-admin sync screen + alert | R + L | #86 |
| R1/R2 | CI parity check: columns, constraints, unique/partial indexes, enums, triggers, `HELD_COLUMNS` coverage (`npm run qa:parity`, CI job *Sync parity*) | R | #87 |
| R6 | CI compat test: what the server serves a box at `BOX_SCHEMA_BASELINE` applies there | R + L | #87 |
| R10 | Stock movement ledger: immutable rows, event-derived ids, balance by sum | R + L | #109 |
| R10 | Deduction on sale writes movements; a semi-finished good is deducted as itself | L | #112 |
| R10 | Production act on the till: ingredients out, semi-finished good in, one transaction | L | #130 |
| R11 | Accounting on the box: writers per table, tenant-scoped no-branch rows, one id per recurring month | R + L | 9 Dec 2026 |

Until these land, the rules are enforced by review; where a rule is not yet automated, the PR
says how it was checked.

The parity check is the gate for R1/R2: a column, CHECK, unique rule, foreign key, enum value or
capture trigger on one side only fails the PR. Known drift is listed in
`scripts/sync-parity.allow.json` with its card, and leaves that list in the PR that fixes it.

---

## 4. Checklist for every PR that touches sync or a synced table

- [ ] New synced columns: nullable / defaulted, same migration name and SQL in **both** repos.
- [ ] Each new synced column added to `HELD_COLUMNS` with its migration.
- [ ] No rename / drop / retype / narrowing of a synced column (or it follows expand → contract).
- [ ] Constraints, unique and partial indexes, enums identical on both sides; DTO matches.
- [ ] No new enum value written before boxes report the migration.
- [ ] No FK that can be violated by arrival order.
- [ ] Old box: what does a box at the previous released schema receive? Checked how.
- [ ] New held table or column: the catch-up plan covers its migration, so the box gets the
      rows when it upgrades (`held-catchup.spec.ts` fails on a migration it misses).
- [ ] Data fixes: scripted, through capture, reviewed — no raw SQL on prod or boxes.
- [ ] Stock movements: INSERT only, id derived from the event, no FK to the source, no
      `CHECK (quantity >= 0)`, no balance stored in the row.
- [ ] Accounting tables: the writer of each table as in R11; a generated month's id from
      `generatedExpenseId`, never a random one.
- [ ] Both copies of this file changed together.
- [ ] The card comment states which rules applied and how each was verified.
