/**
 * One-off: close orders that were paid for but never closed, and free the
 * tables they were holding.
 *
 * What went wrong. `orders.amount_paid` is kept in step with the captured
 * payments by `PaymentsService.syncAmountPaid`, which also closes the order
 * the moment the money covers the bill. On three orders from 9–10 Oct the
 * payments are CAPTURED but `amount_paid` stayed 0.00, so the rule never
 * fired: the orders sat in READY / SENT_TO_KITCHEN, and the partial unique
 * index `orders_one_active_per_table` then refused to let any new order on
 * those tables leave PENDING — the waiter's "send to kitchen" came back as a
 * 500 (P2002).
 *
 * This does not invent a state. It applies the rule the code already has:
 *   amount_paid = sum(CAPTURED) - sum(REFUNDED)
 *   amount_paid >= total  ->  CLOSED, paid_at, closed_at
 * and then frees the table if nothing live is left on it, the same test
 * `TablesService.releaseIfNoActiveOrders` uses.
 *
 * Writes go through Prisma, so the sync capture triggers record them and the
 * server converges (SYNC-CONTRACT R8). Prints before and after; --apply to
 * write, otherwise it only reports.
 *
 *   npx ts-node scripts/close-paid-orders-holding-tables.ts [--apply]
 */
import { PrismaClient, Prisma } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const d = (v: Prisma.Decimal | number | null) => new Prisma.Decimal(v ?? 0);

async function main() {
  const held = await prisma.order.findMany({
    where: {
      tableId: { not: null },
      orderStatus: { notIn: ['CLOSED', 'CANCELLED', 'PENDING'] },
    },
    include: { payments: true, table: true },
    orderBy: { orderNumber: 'asc' },
  });

  console.log(`Заказов, держащих стол: ${held.length}\n`);
  const toClose: typeof held = [];

  for (const o of held) {
    const captured = o.payments
      .filter((p) => p.status === 'CAPTURED')
      .reduce((s, p) => s.add(d(p.amount)), d(0));
    const refunded = o.payments
      .filter((p) => p.status === 'REFUNDED')
      .reduce((s, p) => s.add(d(p.amount)), d(0));
    const paid = captured.sub(refunded);
    const covers = paid.gte(d(o.total));

    console.log(
      `#${o.orderNumber}  стол ${o.table?.name ?? '—'}  ${o.orderStatus}  ` +
        `итог ${d(o.total).toFixed(2)}  в базе amount_paid ${d(o.amountPaid).toFixed(2)}  ` +
        `реально проведено ${paid.toFixed(2)}  -> ${covers ? 'ЗАКРЫТЬ' : 'оставить (не покрыт)'}`,
    );
    if (covers) toClose.push(o);
  }

  if (!APPLY) {
    console.log(`\nПрогон без записи. Закрыть можно: ${toClose.length}. Повтори с --apply.`);
    return;
  }

  for (const o of toClose) {
    const captured = o.payments
      .filter((p) => p.status === 'CAPTURED')
      .reduce((s, p) => s.add(d(p.amount)), d(0));
    const refunded = o.payments
      .filter((p) => p.status === 'REFUNDED')
      .reduce((s, p) => s.add(d(p.amount)), d(0));
    const paid = captured.sub(refunded);
    const now = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: o.id },
        data: {
          amountPaid: paid,
          orderStatus: 'CLOSED',
          // The money was taken on the day it was taken; the close is now.
          paidAt: o.paidAt ?? o.payments[0]?.capturedAt ?? o.payments[0]?.createdAt ?? now,
          closedAt: now,
        },
      });
    });

    // Outside the transaction, like the service does: the count has to see
    // the order already closed, or the table stays occupied.
    if (o.tableId) {
      const live = await prisma.order.count({
        where: { tableId: o.tableId, orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
      });
      if (live === 0) {
        await prisma.diningTable.update({
          where: { id: o.tableId },
          data: { status: 'FREE' },
        });
      }
      console.log(`#${o.orderNumber}: закрыт, на столе осталось живых заказов: ${live}`);
    }
  }

  console.log('\nПосле:');
  const after = await prisma.order.findMany({
    where: { orderNumber: { in: toClose.map((o) => o.orderNumber) } },
    include: { table: true },
    orderBy: { orderNumber: 'asc' },
  });
  for (const o of after) {
    console.log(
      `#${o.orderNumber}  ${o.orderStatus}  amount_paid ${d(o.amountPaid).toFixed(2)}  ` +
        `стол ${o.table?.name ?? '—'} ${o.table?.status ?? ''}`,
    );
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
