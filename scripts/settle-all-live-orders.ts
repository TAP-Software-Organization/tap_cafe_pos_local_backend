/**
 * Разовое: принять все блюда во всех живых заказах и закрыть их как
 * оплаченные.
 *
 * Зачем. За день тестов на коробке накопились два десятка незакрытых
 * заказов — часть завёл Расул, часть я, проверяя услуги, порции и заказ
 * «с собой» с планшета. Столы под ними заняты, и правило «один активный
 * заказ на стол» не даёт завести новые. Расул попросил считать их все
 * оплаченными и закрыть.
 *
 * Что делает, правилами самого кода, а не выдумывая состояние:
 *   1. Принимает строки — `lockedAt = now` у непринятых и неснятых, как
 *      `OrdersService.acceptOrder`. Снятая строка не принимается.
 *   2. Заводит платёж наличными на недостающую сумму (total − amountPaid),
 *      CAPTURED, в открытой смене — так же, как его завёл бы кассир.
 *   3. Доводит `amountPaid` до суммы заказа и закрывает: `paidAt`,
 *      `closedAt`, `orderStatus = CLOSED` — то, что делает
 *      `PaymentsService.syncAmountPaid` вместе с `closeOrder`.
 *   4. Освобождает столы, на которых не осталось живых заказов, тем же
 *      условием, что `TablesService.releaseIfNoActiveOrders`.
 *
 * Чего НЕ делает: не списывает склад. У Mado учёт выключен
 * (`branches.stock_enabled = false`), списывать нечего. На филиале со
 * включённым складом этот скрипт запускать нельзя — он напечатает отказ.
 *
 * Записи идут через Prisma, поэтому триггеры захвата их зафиксируют и
 * сервер сойдётся (SYNC-CONTRACT R8). По умолчанию только печатает;
 * --apply пишет.
 *
 *   npx ts-node scripts/settle-all-live-orders.ts [--apply]
 */
import { PrismaClient, Prisma, OrderStatus } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const TERMINAL: OrderStatus[] = ['CLOSED', 'CANCELLED'];
const money = (v: Prisma.Decimal | number | null) => new Prisma.Decimal(v ?? 0);

async function main() {
  const live = await prisma.order.findMany({
    where: { orderStatus: { notIn: TERMINAL } },
    include: { items: true, payments: true, table: true },
    orderBy: { orderNumber: 'asc' },
  });

  if (live.length === 0) {
    console.log('Живых заказов нет — делать нечего.');
    return;
  }

  // Склад: закрытие списывает ингредиенты, а этого скрипт не умеет. Если
  // учёт включён, останавливаемся, пока кто-нибудь не решит, как быть.
  const branchIds = [...new Set(live.map((o) => o.branchId))];
  const branches = await prisma.branch.findMany({
    where: { id: { in: branchIds } },
    select: { id: true, name: true, stockEnabled: true },
  });
  const withStock = branches.filter((b) => b.stockEnabled);
  if (withStock.length > 0) {
    console.error(
      `Отказ: учёт склада включён у ${withStock.map((b) => b.name).join(', ')}. ` +
        'Закрытие должно списать ингредиенты, а этот скрипт этого не делает.',
    );
    process.exitCode = 1;
    return;
  }

  if (branchIds.length > 1) {
    console.error(`Отказ: живые заказы сразу у ${branchIds.length} филиалов — коробка обслуживает один.`);
    process.exitCode = 1;
    return;
  }

  const shift = await prisma.shift.findFirst({ where: { status: 'OPEN' } });
  if (!shift) {
    console.error('Отказ: нет открытой смены — платёж некуда записать.');
    process.exitCode = 1;
    return;
  }
  // Управляющий этого филиала, а не любой попавшийся: таблица пользователей
  // синкается целиком, и без привязки к филиалу платёж записался бы на
  // человека из чужого кафе.
  const branchId = branchIds[0];
  const closer = await prisma.user.findFirst({
    where: {
      userRoles: {
        some: { isActive: true, branchId, role: { name: 'BRANCH_ADMIN' } },
      },
    },
    select: { id: true, username: true },
  });
  if (!closer) {
    console.error('Отказ: у филиала нет управляющего, от чьего имени закрывать.');
    process.exitCode = 1;
    return;
  }

  console.log(`Закрывает: ${closer.username ?? closer.id}, смена ${shift.id}`);
  console.log(`Живых заказов: ${live.length}\n`);

  const now = new Date();
  let accepted = 0;
  let paid = money(0);

  for (const order of live) {
    const toAccept = order.items.filter((i) => i.lockedAt === null && i.cancelledAt === null);
    const captured = order.payments
      .filter((p) => p.status === 'CAPTURED')
      .reduce((sum, p) => sum.add(money(p.amount)), money(0));
    const refunded = order.payments
      .filter((p) => p.status === 'REFUNDED')
      .reduce((sum, p) => sum.add(money(p.amount)), money(0));
    const already = captured.sub(refunded);
    const shortfall = money(order.total).sub(already);
    const owes = shortfall.gt(0);

    console.log(
      `#${order.orderNumber} ${order.orderStatus}` +
        `${order.table ? ` стол ${order.table.name}` : ''}` +
        ` — принять строк: ${toAccept.length}, доплатить: ${owes ? shortfall.toFixed(2) : '0.00'}`,
    );

    accepted += toAccept.length;
    if (owes) paid = paid.add(shortfall);

    if (!APPLY) continue;

    await prisma.$transaction(async (tx) => {
      if (toAccept.length > 0) {
        await tx.orderItem.updateMany({
          where: { orderId: order.id, lockedAt: null, cancelledAt: null },
          data: { lockedAt: now },
        });
      }
      if (owes) {
        await tx.orderPayment.create({
          data: {
            orderId: order.id,
            branchId: order.branchId,
            shiftId: shift.id,
            type: 'CASH',
            amount: shortfall,
            status: 'CAPTURED',
            capturedAt: now,
            createdBy: closer.id,
          },
        });
      }
      await tx.order.update({
        where: { id: order.id },
        data: {
          amountPaid: money(order.total),
          paidAt: order.paidAt ?? now,
          orderStatus: 'CLOSED',
          closedAt: order.closedAt ?? now,
          servedBy: order.servedBy ?? closer.id,
        },
      });
    });
  }

  console.log(
    `\nИтого: строк принять ${accepted}, денег записать ${paid.toFixed(2)}, ` +
      `заказов закрыть ${live.length}`,
  );

  if (!APPLY) {
    console.log('\nЭто был разбор без записи. Повторить с --apply, чтобы применить.');
    return;
  }

  // Столы, на которых больше ничего живого, освобождаются — то же условие,
  // что у releaseIfNoActiveOrders.
  const tableIds = [...new Set(live.map((o) => o.tableId).filter((id): id is string => !!id))];
  let freed = 0;
  for (const tableId of tableIds) {
    const stillLive = await prisma.order.count({
      where: { tableId, orderStatus: { notIn: TERMINAL } },
    });
    if (stillLive > 0) continue;
    await prisma.diningTable.update({ where: { id: tableId }, data: { status: 'FREE' } });
    freed += 1;
  }
  console.log(`Столов освобождено: ${freed}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
