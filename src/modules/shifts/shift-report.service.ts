import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Shift } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  buildShiftReport,
  encodeTicket,
  isTicketLang,
  sendTicket,
  type ShiftReportParams,
} from '../kitchen/escpos-printer';
import { receiptTarget } from '../settings/receipt-printer-target';
import { ShiftDrawerService } from './shift-drawer.service';

const D = (v: Prisma.Decimal | number | string | null | undefined) =>
  new Prisma.Decimal(v ?? 0);
const f2 = (v: Prisma.Decimal) => v.toFixed(2);

/**
 * Отчёт о смене на бумаге (Расул, 16 дек 2026).
 *
 * Цифры берутся там же, где их берёт сверка: ящик считает
 * `ShiftDrawerService`, то есть напечатанное «должно быть» — ровно то число,
 * по которому кассира спрашивают. Считать его здесь второй раз значило бы
 * завести вторую правду, которая однажды разойдётся с первой.
 *
 * Продажи считаются по закрытым заказам смены: отменённый заказ денег не
 * принёс и в выручке ему места нет — он уходит отдельной строкой внизу.
 */
@Injectable()
export class ShiftReportService {
  private readonly logger = new Logger(ShiftReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly drawers: ShiftDrawerService,
  ) {}

  /// Что продали за смену. Числа — строками с двумя знаками, как везде.
  async sales(shift: Shift) {
    const [closed, cancelled, cancelledLines, charges, voidedLines, credit] = await Promise.all([
      this.prisma.order.aggregate({
        where: { shiftId: shift.id, orderStatus: 'CLOSED' },
        _count: { _all: true },
        _sum: {
          subtotal: true,
          discountTotal: true,
          taxTotal: true,
          deliveryFee: true,
          bookingFee: true,
          total: true,
        },
      }),
      this.prisma.order.aggregate({
        where: { shiftId: shift.id, orderStatus: 'CANCELLED' },
        _count: { _all: true },
        _sum: { total: true },
      }),
      // Порции внутри отменённых заказов. Деньги за них уже посчитаны выше —
      // это число отвечает на другой вопрос: сколько еды пропало. Строки
      // здесь живые: отмена заказа гасит их на кухне, но отменёнными по
      // отдельности не помечает.
      this.prisma.orderItem.aggregate({
        where: { order: { shiftId: shift.id, orderStatus: 'CANCELLED' }, cancelledAt: null },
        _sum: { quantity: true },
      }),
      // Время столов и обслуживание — обе строки услуг, но для кассы это
      // разные деньги: за время платят как за товар, обслуживание берут
      // процентом сверху. На бумаге они и стоят порознь.
      this.prisma.orderServiceCharge.findMany({
        where: { order: { shiftId: shift.id, orderStatus: 'CLOSED' } },
        select: { total: true, tableSessionId: true, direction: true, atCost: true },
      }),
      // Блюда, снятые со счёта, который сам остался жить: гость передумал,
      // официант пробил не то. Отменённый заказ целиком считается отдельно
      // (ниже), а эти строки не попадали никуда — хотя кухня могла их уже
      // приготовить, и тогда за ними стоят настоящие продукты (Расул, 19 дек
      // 2026).
      this.prisma.orderItem.aggregate({
        where: {
          order: { shiftId: shift.id, orderStatus: { not: 'CANCELLED' } },
          cancelledAt: { not: null },
        },
        _sum: { quantity: true, totalPrice: true },
      }),
      // Долг пишется в тот момент, когда счёт закрыли в долг, то есть в эту
      // же смену: окно смены и есть её долги. Смены у филиала не
      // перекрываются, так что по времени считать безопасно.
      this.prisma.debt.aggregate({
        where: {
          branchId: shift.branchId,
          createdAt: { gte: shift.openedAt, lte: shift.closedAt ?? new Date() },
        },
        _sum: { amount: true },
      }),
    ]);

    let tableTime = D(0);
    let service = D(0);
    let serviceDiscounts = D(0);
    for (const row of charges) {
      // «Гость 1 рассчитался · счёт №74» — это не скидка, а часть времени,
      // которую гость оплатил своим счётом. Когда компания расходится
      // порознь, время стола остаётся в общем заказе целиком и вдобавок
      // попадает долями в счета ушедших, поэтому в бумаге оно оказывалось
      // посчитанным дважды, а вычет висел среди скидок и гасил задвоение.
      // Выручка внизу сходилась, но обе строки врали: 18 дек у «Алтына»
      // время показало 2243.70 вместо 2001.96, а скидки — 617.88 вместо
      // настоящих 376.14 (Расул, 19 дек 2026). Вычет уменьшает время, как
      // это давно делают отчёты по продажам.
      //
      // Узнаётся по привязке к сеансу: скидка из справочника, даже данная на
      // счёт с одним только временем, сеанса не знает.
      if (row.tableSessionId && row.direction === 'DISCOUNT') {
        tableTime = tableTime.sub(D(row.total));
      } else if (row.direction === 'DISCOUNT' || row.atCost) {
        // Услуга вниз — «минус 20% персоналу», «по закупочной» — это скидка, и
        // место ей в скидках, а не в обслуживании со знаком минус: иначе в
        // хорошую смену строка «Обслуживание» уходит в минус и пугает.
        serviceDiscounts = serviceDiscounts.add(D(row.total));
      } else if (row.tableSessionId) {
        // Время столов — отдельной строкой: в бильярдной это половина
        // выручки, и валить его в еду значит не знать, чем кафе заработало.
        tableTime = tableTime.add(D(row.total));
      } else {
        service = service.add(D(row.total));
      }
    }

    // Блюда — это подытог заказа: он считается по позициям, а время,
    // обслуживание, доставка и бронь приходят строками сверху.
    const dishes = D(closed._sum.subtotal);

    return {
      bills: closed._count._all,
      dishes: f2(dishes),
      tableTime: f2(tableTime),
      serviceCharges: f2(service),
      // Скидки на бумаге — всё, что сняли со счёта: акции заказа и услуги
      // вниз. Так строки отчёта складываются в напечатанную выручку.
      discounts: f2(D(closed._sum.discountTotal).add(serviceDiscounts)),
      delivery: f2(D(closed._sum.deliveryFee)),
      booking: f2(D(closed._sum.bookingFee)),
      tax: f2(D(closed._sum.taxTotal)),
      revenue: f2(D(closed._sum.total)),
      onCredit: f2(D(credit._sum.amount)),
      cancelledCount: cancelled._count._all,
      cancelledTotal: f2(D(cancelled._sum.total)),
      cancelledItemsCount: cancelledLines._sum.quantity ?? 0,
      // Порции, а не строки: «9 порций на 357» кассир понимает, «4 строки» —
      // нет.
      voidedItemsCount: voidedLines._sum.quantity ?? 0,
      voidedItemsTotal: f2(D(voidedLines._sum.totalPrice)),
    };
  }

  /// Собрать отчёт закрытой смены — всё, что нужно принтеру.
  async compose(shift: Shift, paperWidth: number | null, lang: string) {
    const [branch, drawer, sales, staff] = await Promise.all([
      this.prisma.branch.findUniqueOrThrow({ where: { id: shift.branchId } }),
      this.drawers.drawer(shift),
      this.sales(shift),
      this.prisma.user.findMany({
        where: {
          id: { in: [shift.openedBy, shift.closedBy].filter((x): x is string => !!x) },
        },
        select: { id: true, username: true },
      }),
    ]);
    const nameOf = (id: string | null) =>
      id ? (staff.find((u) => u.id === id)?.username ?? null) : null;

    const params: ShiftReportParams = {
      branchName: branch.name,
      lang: isTicketLang(lang) ? lang : 'en',
      paperWidth,
      openedAt: shift.openedAt,
      closedAt: shift.closedAt ?? new Date(),
      openedBy: nameOf(shift.openedBy),
      closedBy: nameOf(shift.closedBy),
      ...sales,
      payments: {
        // Доставку, которую курьер оставляет себе, ящик уже вычел — на
        // бумаге «Наличные» значат то же, что в сверке.
        cash: drawer.cashPayments,
        card: drawer.cardPayments,
        other: drawer.otherPayments,
      },
      refunds: {
        cash: drawer.cashRefunds,
        card: drawer.cardRefunds,
        other: drawer.otherRefunds,
      },
      debtsRepaid: { cash: drawer.debtRepaidCash, card: drawer.debtRepaidCard },
      drawer: {
        opening: drawer.openingCash,
        cashIn: drawer.cashIn,
        expenses: drawer.expenses,
        advances: drawer.salaryAdvances,
        cashOut: drawer.cashOut,
        transfersIn: drawer.transfersIn,
        transfersOut: drawer.transfersOut,
        expectedCash: drawer.expectedCash,
        countedCash: f2(D(shift.closingCash)),
        cashDifference:
          shift.cashDifference == null
            ? f2(D(shift.closingCash).sub(D(drawer.expectedCash)))
            : f2(D(shift.cashDifference)),
        expectedCard: drawer.expectedCard,
        countedCard: shift.countedCard == null ? null : f2(D(shift.countedCard)),
        cardDifference: shift.cardDifference == null ? null : f2(D(shift.cardDifference)),
      },
      note: shift.notes,
    };
    return buildShiftReport(params);
  }

  /**
   * Напечатать отчёт закрытой смены на кассовом принтере.
   *
   * Смену закрывает не бумага: принтер выключили, кончилась лента, его вовсе
   * нет — смена всё равно должна закрыться, иначе кассир останется с открытой
   * сменой и чужой выручкой на себе. Поэтому ошибки печати только в журнал.
   */
  async print(shiftId: string): Promise<void> {
    try {
      // Смену перечитываем, а не берём объект, который вернуло закрытие: тот
      // уже причёсан для кассы — суммы в нём строки, а не Decimal.
      const shift = await this.prisma.shift.findUniqueOrThrow({ where: { id: shiftId } });
      const branch = await this.prisma.branch.findUniqueOrThrow({
        where: { id: shift.branchId },
      });
      const target = await receiptTarget(this.prisma, shift.branchId, null);
      if (!target) {
        this.logger.log('Отчёт о смене не напечатан: кассовый принтер не настроен');
        return;
      }
      const paperWidth = target.paperWidth ?? branch.receiptPaperWidth;
      const lang = target.language ?? branch.receiptPrinterLanguage;
      const text = await this.compose(shift, paperWidth, lang);
      const result = await sendTicket(
        target.ip,
        target.port,
        encodeTicket(text, target.model),
        undefined,
        target.model,
      );
      if (!result.success) {
        this.logger.warn(`Отчёт о смене не напечатан: ${result.error}`);
      }
    } catch (error) {
      this.logger.warn(
        `Отчёт о смене не напечатан: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
