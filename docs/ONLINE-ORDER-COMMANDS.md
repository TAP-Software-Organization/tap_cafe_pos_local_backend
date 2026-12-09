# Orders from the cabinet: commands to the box, and «На проверке»

8 Dec 2026. Rasul: «в онлайн-админке управлять заказом как админ в локальной кассе», «заказы в
онлайн-админке как в локальной», «раздел, где админ подтверждает скидки, отмены, закрытые без оплаты».

## The rule this keeps

The box owns an order (SYNC-CONTRACT R5, R9). The cloud never writes an order row for a branch
with a box. So the cabinet does not change an order: it sends the box a **command**, the box runs
it through its own service code, and the result comes back by ordinary sync.

```
cabinet ──POST /restaurant/box-commands──▶ cloud: INSERT box_commands (PENDING)
                                            │  SyncEvents.emitCommandQueued
                                            ▼
                       socket /sync, room sync:<branch> ── 'sync:command' (a nudge, no data)
                                            ▼
box ──GET /sync/commands (branch token)──▶ cloud: PENDING → DELIVERED, returned
box: RemoteCommandExecutor → OrdersService / PaymentsService / DebtsService (same DTOs,
     same permission check for the same person, same journal: actor = the cabinet admin,
     device = 'cabinet')
box ──POST /sync/commands/:id/result {ok, result | errorCode, error}──▶ cloud: DONE / FAILED
box ──sync (order rows, order_events)──▶ cloud: the cabinet sees the new state
```

- **Transport.** The nudge rides the existing sync socket; the command itself is fetched over
  plain HTTP with the branch token, like `/sync/licence`, whichever transport the box runs. The
  box also asks on start, on every reconnect and every 30 s, so an HTTP-transport box and a lost
  nudge cost at most 30 s.
- **Offline box.** The command stays PENDING. After `BOX_COMMAND_TTL_MINUTES` (default 10) it is
  EXPIRED and never handed out. The cloud judges expiry with its own clock (box clocks drift —
  Mado, 10 Oct). A result that arrives after expiry is still accepted: if the box did it, it is done.
- **At-least-once, executed once.** A DELIVERED command not answered within 60 s is handed out
  again. The box records every executed command as an `order_events` row whose **id is the command
  id** (action `cabinet.command`, details = kind, ok, result or error). A repeat finds that row
  and answers with the recorded outcome instead of running again; an in-process map stops two
  concurrent deliveries. The row also syncs up, so the order history shows what the cabinet did.
- **Double click.** The cabinet sends a `clientKey`; `(branch_id, client_key)` is unique, a repeat
  returns the same command.
- **Permissions.** The cloud only checks that the user works in the branch (CompanyBranchGuard).
  The box asks `hasPermission` for the actor exactly like its PermissionGuard (any of the route's
  permissions, `BOX_COMMAND_PERMISSION` in `box-command-kinds.ts`). An actor the box does not know
  yet → `ACTOR_NOT_ON_BOX`.

### Tables (cloud only — no capture trigger, never synced)

| table | what |
|---|---|
| `box_commands` | id, branch_id, kind, order_id, payload jsonb, client_key, status (CHECK: PENDING, DELIVERED, DONE, FAILED, EXPIRED), actor_user_id, actor_name, attempts, result, error_code, error, created/expires/delivered/finished_at |
| `box_command_links` | branch_id → last_poll_at, node, app_version: which box asks for commands |

Migration `20261208121000_box_commands` (cloud repo only). Code reads them with raw SQL.

### Command kinds (`box-command-kinds.ts`, the same file in both repos)

| kind | box code | permission on the box |
|---|---|---|
| `order.cancel` {orderId, reason} | `OrdersService.cancelOrder` (kitchen window, courier-paid rule) | orders.cancel |
| `item.cancel` {orderId, itemId, chargeGuest, reason?, note?} | `settleItemCancel` (stop ticket to the kitchen) | orders.cancel |
| `item.restore` {orderId, itemId} | `rejectItemCancel` — the refused dish back on the bill | orders.cancel |
| `order.services` {orderId, serviceChargeIds, note?} | `setServiceCharges` — discounts, «По закупочной», waiving a service | orders.create or orders.cost_price (+ the service's own waive/at-cost rules) |
| `order.move_table` {orderId, tableId} | `moveToTable` | orders.create |
| `order.print_bill` {orderId} | `requestBill` — also a copy of a closed bill | orders.create |
| `order.close_debt` {orderId, debtorKind, debtorId, note?} | `DebtsService.closeAsDebt` | orders.debt |
| `order.close_write_off` {orderId, writeOffReason} | `PaymentsService.closeOrder` with a write-off | payments.capture |
| `payment.void` {orderId, paymentId} | `PaymentsService.voidPayment` | payments.void |
| `review.mark` {key, status, note?, orderId?} | journal row `review.checked` / `review.question` | reports.view |

**Box 1.1.23 (9 Dec 2026, «точно как на кассе, даже пробитие»)** — the whole order from the cabinet.
Each kind calls the same service method as the till's HTTP route, through the same DTO:

| kind | box code | permission |
|---|---|---|
| `order.create` {orderType, tableId?, guestsCount?, customerName?, customerPhone?, deliveryAddress?, deliveryFee?, note?, scheduledFor?, items[]} | `createOrder` (a busy table gets the dishes on its open bill, as on the till) | orders.create |
| `order.add_items` {orderId, items[]} | `addItems` | orders.create |
| `item.update` {orderId, itemId, quantity?, note?, variantId?, extraIds?, comboSlotSelections?} | `updateItem` | orders.create |
| `item.remove` {orderId, itemId} | `removeItem` (lines the kitchen has go through `item.cancel`) | orders.create |
| `item.served` {orderId, itemId, served} | `setItemServed` | orders.create |
| `order.send_to_kitchen` / `order.accept` / `order.accept_items` / `order.served` {orderId} | `sendToKitchen` / `acceptOrder` / `acceptPendingItems` / `markServed` | orders.create |
| `order.reject_items` {orderId, itemIds?} | `rejectPendingItems` | orders.create |
| `order.details` {orderId, customerName?, customerPhone?, deliveryAddress?, deliveryFee?, note?, scheduledFor?} | `updateOrderDetails` ("" clears, null fee = branch price) | orders.create |
| `order.change_type` {orderId, orderType, deliveryAddress?} | `changeOrderType` | orders.create |
| `order.merge` {orderId, targetOrderId} | `mergeInto` (box 1.1.20 rules) | orders.create |
| `order.split` {orderId, lines[{itemId, quantity}], tableId?} | `splitOrder` | orders.create |
| `order.print_bill` + `lines?` | `requestBill` with the till's bill picker lines | orders.create |
| `order.assign_courier` {orderId, courierId} / `order.unassign_courier` {orderId} | `CouriersService.assign` / `unassign` | delivery.assign |
| `order.delivered` {orderId} | `PaymentsService.markDelivered` | payments.capture or delivery.assign |
| `payment.capture` {orderId, type CASH/CARD, amount, givenAmount?, cardLastFour?} | `PaymentsService.capturePayment` — one payment per command, a mixed bill is two, as on the till | payments.capture |

`order.create`, `payment.capture` and `order.split` need an open shift on the till: without one the
box answers `NO_SHIFT` (also when the service's own "No open shift" refusal comes back). Results
carry `orderId` (+ `orderNumber`, `orderStatus`, `total`, `amountPaid`; `change` for cash,
`newOrderId` for a split; `order.merge` answers with the target), so the cabinet opens the order.

**Box 1.1.24 (9 Dec 2026, «в кабинете всё, что на кассе»; Rasul: «как я могу добавить аванс в
онлайн?»)** — the drawer, the shift, refunds and the rest of the till:

| kind | box code | permission |
|---|---|---|
| `cash.create` {type EXPENSE/SALARY_ADVANCE/CASH_IN/CASH_OUT, amount, comment, categoryId? (EXPENSE), staffId (SALARY_ADVANCE)} | `CashMovementsService.create`, row id = command id (a retry lands on the same row) | accounting.till_cash |
| `cash.reverse` {movementId, comment} | `CashMovementsService.reverse` — the reversing row, id = command id | accounting.till_cash |
| `shift.open` {openingCash} | `ShiftsService.openShift` | shifts.open |
| `shift.close` {closingCash, countedCard?, notes?} | `ShiftsService.closeShift` — the 1.1.22 reconciliation; result has `expectedCash/Card`, `cash/cardDifference` | shifts.close |
| `payment.refund` {orderId, paymentId, amount?, reason} | `PaymentsService.refundPayment` (a new REFUNDED row in the open shift) | payments.refund |
| `order.courier_returned` {orderId, cancel?, notTaken?} | `PaymentsService.courierReturned` — «Еда вернулась» / «Клиент не взял» | payments.capture or payments.void or payments.refund |
| `order.booking_fee` {orderId, bookingFee} | `OrdersService.setBookingFee` (0 removes it) | orders.create |
| `order.close` {orderId} | `PaymentsService.closeOrder` without a write-off — a bill paid in full | payments.capture |
| `debt.repay` {debtId, type CASH/CARD, amount} | `DebtsService.repay` | payments.capture |
| `table.join` {tableId, tableIds[]} / `table.split` {tableId, tableIds?} | `TablesService.joinTables` / `splitTables` | tables.set_status |

`cash.*`, `payment.refund`, `order.courier_returned` and `debt.repay` also need an open shift
(`NO_SHIFT`). A courier's cash («Курьер оплатил …») and a card taken at the door are
`payment.capture` — nothing new on the box.

**Which box knows what.** `BOX_COMMAND_SINCE` in `box-command-kinds.ts` names the first box version
of every new kind (and `order.print_bill` with `lines`). The box sends `x-box-version` on every poll;
the cloud keeps it in `box_command_links.app_version`. `POST /restaurant/box-commands` refuses a kind
the box does not know with 409 `BOX_TOO_OLD` (`needVersion` in the body), `/sync/commands` never
hands one out to an older box (such a command fails at once with `BOX_TOO_OLD`, in case the box was
swapped for an older one), and `GET box-commands/link` returns `kinds` — the cabinet hides or
explains the buttons the box cannot do yet («обновите бокс до 1.1.23» / «до 1.1.24»).

## Old boxes (RELEASES §5, C4)

A box older than 1.1.15 never calls `/sync/commands`, so it has no `box_command_links` row. The
cabinet asks `GET /restaurant/box-commands/link` → `{hasBox, supported, online}` and shows:

- no live token for the branch → «У филиала нет бокса — только просмотр» (`NO_BOX` on POST);
- a token but no poll in 30 days → «Обновите бокс…» (`BOX_TOO_OLD` on POST, 409);
- supported but no poll in 3 min → «Касса не на связи, действие ждёт до 10 минут».

An old box also ignores the `sync:command` socket event (no listener). A newer box against an
older cloud gets 404 from `/sync/commands` and stays quiet. Nothing here changes a synced table
except the one nullable column below.

## «На проверке» — the review queue

The till never waits for an admin (it must work offline), so review is after the fact. The queue
is **not stored**: `review-queue.ts` (the same file in both repos) builds it with one SQL union
over synced tables, so the till and the cabinet show the same list:

| kind | source |
|---|---|
| DISCOUNT | `order_service_charges` direction DISCOUNT (incl. at cost), not on cancelled orders, ≥ the branch threshold |
| LINE_CANCEL | `order_items` cancelled after the kitchen had them (printed_at or locked_at) |
| ORDER_CANCEL | `orders` CANCELLED with total > 0 |
| WRITE_OFF | `orders.write_off_*` (`extra.unpaid` when nothing was paid) |
| UNPAID_CLOSE | `orders` CLOSED, amount_paid 0, total > 0, no write-off; `extra.onTab` + debtor from `debts` |
| SERVICE_WAIVED | `order_events` `order.service_removed` (direction CHARGE) and `order.services_set` with `details.removed` (new on box 1.1.15) |
| REFUND / PAYMENT_VOID | `order_events` `payment.refunded` / `payment.voided` |

**Where the review state lives: once, on the box.** A mark is an `order_events` row
`review.checked` / `review.question` with `details.key` (`<kind>:<row id>`) and `note`; the latest
row per key wins. The till writes it directly (`POST /review/mark`); the cabinet sends a
`review.mark` command. It syncs up like every journal row (append-only, R10-style), so nothing is
written on both sides and nothing new is synced. Filters: open (no mark), question, checked,
reviewed, all.

Threshold: `branches.review_discount_from` (DECIMAL(10,2), nullable; empty = every manual
discount). Pair migration `20261208120000_review_discount_from`, same SQL in both repos, in
`HELD_COLUMNS`; a box below it simply shows every discount. Written by the cabinet
(`PUT /restaurant/review/settings`, settings.manage).

Who sees it: `reports.view` — owner and branch admin — on the till («На проверке» tab) and in
the cabinet.

## Endpoints

Cabinet (`/restaurant`, staff JWT): `GET till/orders?view=live|closed|cancelled|all&from&to&search`,
`GET till/orders/:id` (lines, services, payments, debt, history, recent commands),
`GET till/tables`, `GET till/service-charges`, `GET box-commands/link`, `GET box-commands?orderId=`,
`GET box-commands/:id`, `POST box-commands {kind, payload, clientKey}`, `GET review?filter&from&to&kind`,
`GET|PUT review/settings`.

Box-facing (branch sync token): `GET /sync/commands` (headers `x-sync-node`, `x-box-version`),
`POST /sync/commands/:id/result`.

Box (till JWT): `GET /review`, `POST /review/mark`.

## Not done yet

- A realtime push of command results to the cabinet (it polls the command every 1.5 s, then 10 s).
- Setting up the box itself (licence import, provisioning, printer tests, kitchen station tests)
  stays on the box — it is about that machine, not the cafe's data.
