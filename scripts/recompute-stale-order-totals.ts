/**
 * One-off: recompute the totals of orders whose money columns never caught up
 * with their lines.
 *
 * What went wrong. Four orders carry lines but `orders.total = 0.00` — #5 and
 * #7 from 22 Sep, #25 and #26 from 9–10 Oct. The waiter app reads that column,
 * so a table with 750 manat of food on it showed 0, and #26 went to the
 * kitchen priced at nothing.
 *
 * The current code is not the cause: `createPublicOrder` has called
 * `recomputeTotals` since August, and `guest-sees-order.e2e-spec.ts` holds it
 * to a real subtotal. These rows are left over from older builds.
 *
 * So this does not compute anything of its own — recomputing a bill outside
 * the service would mean reimplementing the promotion engine, and the second
 * implementation is the one that goes wrong. It boots the app and calls the
 * service's own `recomputeTotals`, the same one every order mutation uses.
 * Writes go through Prisma, so sync capture records them (SYNC-CONTRACT R8).
 *
 *   npx ts-node scripts/recompute-stale-order-totals.ts [--apply]
 */
import { NestFactory } from '@nestjs/core';
import { PrismaClient, Prisma } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { OrdersService } from '../src/modules/orders/orders.service';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const d = (v: Prisma.Decimal | number | null) => new Prisma.Decimal(v ?? 0);

/// Orders whose stored total is zero while their live lines are not.
///
/// Cancelled and closed ones are left alone on purpose. Their zero is history
/// now: nobody is going to be billed from them, and rewriting their figures
/// would move what the reports already said about those days. Only orders
/// still in play are repaired — those are the ones a waiter reads and a
/// cashier bills from.
async function stale() {
  const orders = await prisma.order.findMany({
    where: { total: 0, orderStatus: { notIn: ['CANCELLED', 'CLOSED'] } },
    include: { items: true, table: true },
    orderBy: { createdAt: 'asc' },
  });
  return orders.filter((o) => {
    const live = o.items.filter((i) => i.cancelledAt === null || i.chargeGuest);
    return live.reduce((s, i) => s.add(d(i.totalPrice)), d(0)).gt(0);
  });
}

async function main() {
  const found = await stale();
  console.log(`Заказов с позициями и нулевой суммой: ${found.length}\n`);
  for (const o of found) {
    const live = o.items.filter((i) => i.cancelledAt === null || i.chargeGuest);
    const sum = live.reduce((s, i) => s.add(d(i.totalPrice)), d(0));
    console.log(
      `#${o.orderNumber}  ${o.orderStatus}  стол ${o.table?.name ?? '—'}  ` +
        `${o.createdAt.toISOString().slice(0, 10)}  в базе ${d(o.total).toFixed(2)}  ` +
        `по строкам ${sum.toFixed(2)}`,
    );
  }
  if (!found.length) return;

  if (!APPLY) {
    console.log('\nПрогон без записи. Повтори с --apply.');
    return;
  }

  // The service, with everything it depends on — the promotion engine most of
  // all, which is why this is not reimplemented here.
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const orders = app.get(OrdersService);
  const recompute = (orders as unknown as {
    recomputeTotals(id: string): Promise<unknown>;
  }).recomputeTotals.bind(orders);

  for (const o of found) {
    await recompute(o.id);
  }
  await app.close();

  console.log('\nПосле:');
  const after = await prisma.order.findMany({
    where: { id: { in: found.map((o) => o.id) } },
    include: { table: true },
    orderBy: { createdAt: 'asc' },
  });
  for (const o of after) {
    console.log(
      `#${o.orderNumber}  ${o.orderStatus}  стол ${o.table?.name ?? '—'}  ` +
        `subtotal ${d(o.subtotal).toFixed(2)}  скидка ${d(o.discountTotal).toFixed(2)}  ` +
        `итог ${d(o.total).toFixed(2)}`,
    );
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
