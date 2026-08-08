# Local ⇄ Remote Sync

Bidirectional, always-on replication between this **local backend** (the root of
truth, runs on in-cafe hardware) and the **remote backend**
(`tap_cafe_pos_backend`, cloud). Every write on either side reaches the other
automatically — no user action — and the cafe keeps working with zero internet,
reconciling the moment the link returns.

Implements the design in the remote repo's `LOCAL-BACKEND-ARCHITECTURE.md`
(transactional outbox, last-write-wins, conflict log, local dials out).

---

## How it works

### 1. Capture (database triggers, zero app changes)
A single generic trigger `sync_capture()` is attached to every syncable table.
On any `INSERT/UPDATE/DELETE`, **in the same transaction as the write**, it:
- discovers the table's primary key from the catalog (works for composite PKs),
- bumps `row_version` and records the LWW clock in `sync_row_state`,
- appends the full post-write row to `sync_outbox` (only for writes this node
  authored — see echo suppression),
- fires `pg_notify` so the sync client can drain instantly.

Because capture is a DB trigger, **nothing is missed** — writes from any service,
a script, or psql are all captured, and the outbox row is durable across a crash
or an offline window.

### 2. Ship (the SyncModule)
- **Push (upstream):** the local backend drains its outbox and `POST`s batches to
  the remote `/sync/push` the instant there's anything to send. On ack it marks
  rows `synced_at`. Offline → the queue simply persists and drains on reconnect.
- **Pull (downstream):** the local backend **long-polls** the remote
  `/sync/pull?since=<cursor>` so remote-authored changes (owner-dashboard edits,
  online/QR/delivery orders) arrive within milliseconds.
- Local **dials out** for both directions — the cafe box is behind NAT, the
  remote can't reach in. Auth is a long-lived **branch sync token**.

### 3. Apply (last-write-wins + conflict log)
Incoming changes are applied via in-DB functions (`sync_apply_upsert` /
`sync_apply_delete`) that use `jsonb_populate_record`, so column types (money,
timestamps, uuids) stay exact. Each apply:
- is tagged `sync.origin = <peer>` so the capture trigger **does not echo it
  back** (no infinite loops),
- carries the peer's authoring timestamp as the LWW clock,
- if the local row was modified more recently, **local wins and the losing
  incoming change is written to `sync_conflicts`** — never dropped silently.

### Node identity & echo suppression
Each database labels the writes it authors via the `sync.node` setting
(`local` here, `remote` on the server). The capture trigger only enqueues rows
whose origin equals this node, and applying a peer change sets
`sync.origin = <peer>` for that transaction — so applied changes are never
re-shipped.

---

## What syncs

**34 tables** — the full shared domain:
menu (categories, dishes, extras, combos + slots/options, images, kitchen
stations, promotions + targets, dish/combo category links), halls & tables
(+ table calls, waiter assignments), orders (+ all order-item children),
payments, applied promotions, shifts, IAM (users, roles, permissions, grants),
and tenant/branch config.

**Never synced** (device-local / security state): `otp_codes`, `refresh_tokens`
— the local backend mints its own tokens (architecture doc §7) — plus the
`sync_*` engine tables and `_prisma_migrations`.

---

## Configuration

Set these on the **local backend** (client):

| Env | Default | Meaning |
|---|---|---|
| `SYNC_ROLE` | `client` | `client` dials out & runs the loops; `server` just serves |
| `SYNC_NODE` | `local` | this node's origin label |
| `SYNC_PEER` | `remote` | the peer's origin label |
| `SYNC_ENABLED` | `true` | master switch for the client loops |
| `REMOTE_SYNC_URL` | — | remote base URL, e.g. `https://api.shuglabilim.com/api` |
| `BRANCH_SYNC_TOKEN` | — | shared branch node credential |
| `SYNC_BRANCH_ID` | — | this branch's id; scopes the downstream pull on a shared remote |
| `SYNC_PUSH_INTERVAL_MS` | `500` | idle gap between upstream drains |
| `SYNC_LONGPOLL_SECONDS` | `25` | how long the pull is held open |
| `SYNC_BATCH_SIZE` | `200` | rows per batch |

The loops **only start** once `REMOTE_SYNC_URL` and `BRANCH_SYNC_TOKEN` are set;
until then the triggers still capture writes durably, so nothing is lost before
sync is switched on.

On the **remote** (`tap_cafe_pos_backend` gateway): set `SYNC_ROLE=server`,
`SYNC_NODE=remote`, `BRANCH_SYNC_TOKEN=<same token>` and apply
`prisma/sql/sync_engine.sql` to its database.

---

## Observability

- `GET /sync/status` — online state, pending outbox count, cursors, last
  push/pull times, last error, conflict count.
- `GET /sync/conflicts` — the 200 most recent logged conflicts.

---

## Running the tests

```bash
npm test                 # fast unit specs (wire encoding, config)
npm run test:sync        # both DB integration proofs (needs local Postgres)
npm run test:sync:roundtrip   # bidirectional round-trip across two DBs
npm run test:sync:http        # real HTTP transport (push + long-poll pull)
```

The integration proofs create throwaway `sync_test_*` / `sync_http_*` databases,
migrate them, and drop them afterwards. They cover: insert/update/delete both
directions, composite-PK joins, echo suppression, automatic push, long-poll
delivery, and an offline conflict (local wins, loser logged).

---

## Known follow-ups

1. **4 local-only tables** (`dish_categories`, `combo_categories`,
   `order_item_combo_slot_option_extras`, `order_promotions`) don't exist on the
   remote yet — the local schema diverged from the remote's canonical model
   there. Create them on the remote (or map them) to sync those. The other 30
   tables are column-verified compatible.
2. **Multi-branch downstream isolation.** Pull filtering by `SYNC_BRANCH_ID`
   covers branch-scoped rows; branch-agnostic rows (tenants, and order-item
   children without a `branch_id` column) are served broadly. For a shared
   remote serving many cafes, the server should also verify the requested
   `branch` matches the token.
3. **Outbox retention.** Synced rows accumulate; add a periodic prune of
   `sync_outbox WHERE synced_at < now() - interval '7 days'`.
4. **Provisioning.** Minting the branch sync token and the first-boot full
   sync (`sync_bootstrap()` runs automatically on client start) — wire a
   platform endpoint to issue tokens per branch.
