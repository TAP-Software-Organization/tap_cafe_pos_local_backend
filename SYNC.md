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
Local **dials out** — the cafe box is behind NAT and the remote can't reach in.
Auth is a long-lived **branch sync token**. Two transports sit behind one
interface; the engine below is identical either way.

**Socket (default).** One Socket.IO connection on `/sync` carries both
directions. The client emits `sync:push`; the server emits `sync:changes` the
moment its own database says there is something for that branch. Neither side
polls.

Both ends consume the `pg_notify('sync_outbox', <node>)` the capture trigger has
always fired, so a write wakes replication directly instead of waiting for a
tick. That preserves what made a DB trigger the right place to capture: a write
from a script, a migration or psql wakes the loop exactly like a write from the
app. The remaining timers (`SYNC_PUSH_INTERVAL_MS`, `SYNC_SOCKET_CATCHUP_MS`)
are backstops that repair a missed delivery, not the mechanism — the socket e2e
sets them to 5s and 30s and still sees propagation in ~170ms, which is what
proves it.

**HTTP long-poll (`SYNC_TRANSPORT=http`).** `POST /sync/push` and a held-open
`GET /sync/pull?since=<cursor>`. Kept because some networks break WebSocket
upgrades while passing ordinary POSTs, and a cafe that cannot sync is a cafe
whose owner sees stale numbers. Socket.IO negotiates its own fallback on top.

Offline in either mode → the queue persists and drains on reconnect.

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
| `BRANCH_SYNC_TOKEN` | — | this branch's own credential (see below) |
| `SYNC_BRANCH_ID` | — | this branch's id; scopes the downstream pull on a shared remote |
| `SYNC_TRANSPORT` | `socket` | `socket` or `http` |
| `SYNC_PUSH_INTERVAL_MS` | `500` | backstop gap between upstream drains |
| `SYNC_SOCKET_CATCHUP_MS` | `60000` | backstop catch-up on the socket transport |
| `SYNC_LONGPOLL_SECONDS` | `25` | how long the pull is held open |
| `SYNC_BATCH_SIZE` | `200` | rows per batch |

The loops **only start** once `REMOTE_SYNC_URL` and `BRANCH_SYNC_TOKEN` are set;
until then the triggers still capture writes durably, so nothing is lost before
sync is switched on.

On the **remote** (`tap_cafe_pos_backend` gateway): set `SYNC_ROLE=server`,
`SYNC_NODE=remote`, `BRANCH_SYNC_TOKEN=<same token>` and apply
`prisma/sql/sync_engine.sql` to its database.

---

## Credentials

Each cafe holds its own token, and **the token decides which branch it is** — the
server ignores whatever branch the client names in its handshake. A credential
lifted from one till therefore reads that cafe's feed and no other, and cannot
be pointed at a different branch by editing a config file.

Issue one on the node that accepts the connections (the remote):

```bash
npx ts-node -r tsconfig-paths/register scripts/sync-token.ts issue <branchId> "till 1"
npx ts-node -r tsconfig-paths/register scripts/sync-token.ts list
npx ts-node -r tsconfig-paths/register scripts/sync-token.ts revoke <tokenId>
```

The plaintext is printed once and stored only as a sha256 hash, so a dump of
`sync_branch_tokens` is not a copy of the estate's credentials. Lose one and you
issue another; a branch may hold several at once, which is what makes rotation
possible without an outage — issue the new token, move the box onto it, revoke
the old.

Until the first token is issued the old shared `BRANCH_SYNC_TOKEN` still works,
so an existing deployment keeps syncing across the upgrade. From the moment one
exists the shared secret stops being accepted — otherwise issuing tokens would
add a lock while leaving the door open.

`SYNC_BRANCH_ID` becomes unnecessary once a per-branch token is in use.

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
npm run test:sync:socket      # real socket transport, incl. an outage
```

The integration proofs create throwaway `sync_test_*` / `sync_http_*` /
`sync_ws_*` databases, migrate them, and drop them afterwards. They cover:
insert/update/delete both directions, composite-PK joins, echo suppression,
automatic push, long-poll delivery, socket fan-out, and an offline conflict
(local wins, loser logged).

The socket proof additionally kills the server mid-run, writes on **both** sides
while it is down, brings it back and asserts each side received the other's
work — the case that actually matters in a cafe, and the one a happy-path test
would miss.

---

## Known follow-ups

1. **Multi-branch downstream isolation.** Pull filtering by `SYNC_BRANCH_ID`
   covers branch-scoped rows; branch-agnostic rows (tenants, and order-item
   children without a `branch_id` column) are served broadly. For a shared
   remote serving many cafes, the server should also verify the requested
   `branch` matches the token.
2. **Outbox retention.** Synced rows accumulate; add a periodic prune of
   `sync_outbox WHERE synced_at < now() - interval '7 days'`.
3. **Provisioning.** Minting the branch sync token and the first-boot full
   sync (`sync_bootstrap()` runs automatically on client start) — wire a
   platform endpoint to issue tokens per branch.
