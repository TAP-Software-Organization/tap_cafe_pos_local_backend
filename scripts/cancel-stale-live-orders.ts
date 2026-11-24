/**
 * One-off: cancel orders that have been live since another day, and free the
 * tables they are holding.
 *
 * What went wrong. Nothing in the code — these are orders nobody closed. On a
 * test box they pile up: a shift is opened, a few orders are sent to the
 * kitchen, the laptop is shut, and next week the floor still shows the tables
 * as occupied with a bill on them. Four of them on this box are from 13–16
 * October, two of them in COOKING, and they make every floor check read
 * wrong: the waiter app cannot tell a forgotten order from a party that sat
 * down an hour ago.
 *
 * This invents no state. It does what `OrdersService.cancelOrder` does, in
 * the same order:
 *   orderPromotion.deleteMany   — a cancelled order never spent the promotion
 *   order -> CANCELLED, cancelled_at, cancelled_reason
 *   free the table if nothing live is left on it
 * Stock is not returned: `returnForOrder` undoes a deduction that happens on
 * close, and an order that never closed deducted nothing.
 *
 * Deliberately not a DELETE and not raw SQL. Writes go through Prisma, so the
 * capture triggers record them and the server converges (SYNC-CONTRACT R8),
 * and the orders stay readable in history as cancelled rather than vanishing
 * from a shift that already counted them.
 *
 * Today's orders are never touched, whatever --days says: a live order from
 * this morning is somebody's lunch.
 *
 *   npx ts-node scripts/cancel-stale-live-orders.ts [--days N] [--apply]
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');

const REASON = 'Забытый заказ прошлых дней — снят при уборке тестовых данных';

function olderThanDays(): number {
  const at = process.argv.indexOf('--days');
  if (at === -1) return 1;
  const value = Number(process.argv[at + 1]);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

function money(value: unknown): string {
  return String(value ?? '0');
}

async function main(): Promise<void> {
  const days = olderThanDays();

  // Полночь сегодня минус N-1 дней: «старше суток» — это вчера и раньше, а
  // не «двадцать четыре часа назад», иначе заказ вчерашнего вечера то
  // попадает под уборку, то нет, смотря когда её запустили.
  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  cutoff.setDate(cutoff.getDate() - (days - 1));

  const stale = await prisma.order.findMany({
    where: {
      orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
      createdAt: { lt: cutoff },
    },
    include: { table: true, payments: true },
    orderBy: { createdAt: 'asc' },
  });

  console.log(`Граница: заказы, открытые до ${cutoff.toISOString()}`);
  console.log(`Найдено зависших заказов: ${stale.length}\n`);

  if (stale.length === 0) {
    console.log('Убирать нечего.');
    return;
  }

  // Заказ, за который уже платили, снимать нельзя: деньги в кассе есть, а
  // заказа не будет, и смена перестанет сходиться. Такой случай — к кассиру,
  // а не к скрипту.
  const paid = stale.filter((order) =>
    order.payments.some((payment) => payment.status === 'CAPTURED'),
  );
  const safe = stale.filter((order) => !paid.includes(order));

  for (const order of stale) {
    const mark = paid.includes(order) ? 'ПРОПУСК (есть оплата)' : 'снять';
    console.log(
      `  №${order.orderNumber}  ${order.createdAt.toISOString().slice(0, 10)}  ` +
        `${order.orderStatus.padEnd(16)} ${money(order.total).padStart(9)}  ` +
        `стол ${order.table?.name ?? '—'}  → ${mark}`,
    );
  }

  if (paid.length > 0) {
    console.log(
      `\nПропущено с оплатой: ${paid.length}. Их закрывает кассир, не скрипт.`,
    );
  }

  if (!APPLY) {
    console.log(`\nЭто отчёт. Чтобы снять ${safe.length}, добавьте --apply.`);
    return;
  }

  const freedTables = new Set<string>();

  for (const order of safe) {
    await prisma.$transaction(async (tx) => {
      await tx.orderPromotion.deleteMany({ where: { orderId: order.id } });
      await tx.order.update({
        where: { id: order.id },
        data: {
          orderStatus: 'CANCELLED',
          cancelledReason: REASON,
          cancelledAt: new Date(),
        },
      });
    });
    if (order.tableId) freedTables.add(order.tableId);
  }

  // Освобождаем стол только если на нём не осталось ничего живого — тем же
  // правилом, что и `TablesService.releaseIfNoActiveOrders`.
  let freed = 0;
  for (const tableId of freedTables) {
    const live = await prisma.order.count({
      where: { tableId, orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
    });
    if (live > 0) continue;
    await prisma.diningTable.update({
      where: { id: tableId },
      data: { status: 'FREE' },
    });
    freed += 1;
  }

  console.log(`\nСнято заказов: ${safe.length}. Освобождено столов: ${freed}.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
