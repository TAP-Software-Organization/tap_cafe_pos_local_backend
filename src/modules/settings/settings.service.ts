import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import {
  PreviewLine,
  PrinterStatus,
  rollColumns,
  buildTestPage,
  sendTicket,
  blockingFault,
  composeReceipt,
  isTicketLang,
  probeStatus,
  renderPreview,
} from '../kitchen/escpos-printer';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { OrderEventsService } from '../realtime/order-events.service';
import { pausedUntil } from './branch-settings';
import {
  CreateReceiptPrinterDto,
  UpdateReceiptPrinterDto,
} from './dto/receipt-printer.dto';
import { SetBranchHoursDto } from './dto/branch-hours.dto';
import { evaluateOpen, hoursProblem, sanitizeSpecialDays } from './opening-hours';
import { menuBaseUrl } from '../../common/utils/menu-base-url';
import {
  ReceiptPlacementMap,
  ReceiptStylesMap,
  UpdateBranchSettingsDto,
} from './dto/update-settings.dto';
import {
  CreateServiceChargeDto,
  UpdateServiceChargeDto,
} from './dto/service-charge.dto';

/// The styling column as the receipt builder wants it.
///
/// Prisma hands back `JsonValue`, which is anything at all. The shape was
/// checked by the DTO on the way in, and a row written before this column
/// existed is null — either way what the builder needs is a plain object or
/// nothing, and an unexpected value is treated as nothing rather than
/// thrown over: a malformed style should cost a branch its styling, not its
/// receipt.
const readJsonMap = <T>(value: unknown): T | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as T)
    : null;

const readStyles = (value: unknown): ReceiptStylesMap | null =>
  readJsonMap<ReceiptStylesMap>(value);

const readPlacement = (value: unknown): ReceiptPlacementMap | null =>
  readJsonMap<ReceiptPlacementMap>(value);

/// Branch-level knobs the manager owns: the service charge, the discount
/// guardrail, and where receipts print. Small enough not to need a screen of
/// its own on the backend, but it has to be reachable — the service charge was
/// already wired into every total and there was no way to set it.
@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly events?: OrderEventsService,
  ) {}

  // ---------------------------------------------------------------------
  // Receipt printers — one per till, and one for the courier slip
  // ---------------------------------------------------------------------

  /// The branch's receipt printers. Readable by any till (orders.view): each
  /// till picks its own from this list.
  listReceiptPrinters(ctx: RequestContext) {
    return this.prisma.receiptPrinter.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
  }

  /// Only one printer takes the courier slip: marking one unmarks the rest,
  /// in the same transaction, so two never print the same slip.
  async createReceiptPrinter(ctx: RequestContext, dto: CreateReceiptPrinterDto) {
    return this.prisma.$transaction(async (tx) => {
      if (dto.isCourier) {
        await tx.receiptPrinter.updateMany({
          where: { branchId: ctx.branchId, isCourier: true, deletedAt: null },
          data: { isCourier: false },
        });
      }
      return tx.receiptPrinter.create({
        data: {
          branchId: ctx.branchId,
          name: dto.name,
          printerIp: dto.printerIp ?? null,
          printerPort: dto.printerPort ?? 9100,
          printerModel: dto.printerModel ?? 'xprinter',
          paperWidth: dto.paperWidth ?? 80,
          language: dto.language ?? 'ru',
          isCourier: dto.isCourier ?? false,
          isActive: dto.isActive ?? true,
        },
      });
    });
  }

  async updateReceiptPrinter(ctx: RequestContext, id: string, dto: UpdateReceiptPrinterDto) {
    await this.findReceiptPrinter(ctx, id);
    return this.prisma.$transaction(async (tx) => {
      if (dto.isCourier) {
        await tx.receiptPrinter.updateMany({
          where: { branchId: ctx.branchId, isCourier: true, deletedAt: null, id: { not: id } },
          data: { isCourier: false },
        });
      }
      return tx.receiptPrinter.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.printerIp !== undefined ? { printerIp: dto.printerIp || null } : {}),
          ...(dto.printerPort !== undefined ? { printerPort: dto.printerPort } : {}),
          ...(dto.printerModel !== undefined ? { printerModel: dto.printerModel } : {}),
          ...(dto.paperWidth !== undefined ? { paperWidth: dto.paperWidth } : {}),
          ...(dto.language !== undefined ? { language: dto.language } : {}),
          ...(dto.isCourier !== undefined ? { isCourier: dto.isCourier } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });
    });
  }

  /// Soft, like the service list: the deletion syncs as an ordinary update.
  /// A till still pointing at it falls back to the branch's default printer.
  async removeReceiptPrinter(ctx: RequestContext, id: string) {
    await this.findReceiptPrinter(ctx, id);
    await this.prisma.receiptPrinter.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false, isCourier: false },
    });
    return { deleted: true };
  }

  async testReceiptPrinterById(ctx: RequestContext, id: string, print = false) {
    const p = await this.findReceiptPrinter(ctx, id);
    if (!p.printerIp) throw new BadRequestException('This printer has no address');
    const status = await probeStatus(p.printerIp, p.printerPort);
    const fault = blockingFault(status);
    if (!print) return { ...status, fault };
    if (fault) return { ...status, fault, printed: false };
    const result = await sendTicket(
      p.printerIp,
      p.printerPort,
      buildTestPage({
        printerName: p.name,
        lang: isTicketLang(p.language) ? p.language : 'en',
        paperWidth: p.paperWidth,
      }),
      undefined,
      p.printerModel,
    );
    return { ...status, fault, printed: result.success, printError: result.error };
  }

  private async findReceiptPrinter(ctx: RequestContext, id: string) {
    const row = /^[0-9a-f-]{36}$/i.test(id)
      ? await this.prisma.receiptPrinter.findFirst({
          where: { id, branchId: ctx.branchId, deletedAt: null },
        })
      : null;
    if (!row) throw new NotFoundException('Receipt printer not found');
    return row;
  }

  async get(ctx: RequestContext) {
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: {
        id: true,
        name: true,
        serviceTaxPercent: true,
        maxOrderDiscountPercent: true,
        bookingFee: true,
        menuPasswordHash: true,
        receiptPrinterIp: true,
        receiptPrinterLanguage: true,
        receiptPrinterPort: true,
        receiptPaperWidth: true,
        receiptPrinterModel: true,
        receiptSlogan: true,
        receiptAddress: true,
        receiptPhone: true,
        receiptFooter: true,
        receiptStyles: true,
        receiptPlacement: true,
        receiptShowLogo: true,
        receiptShowQr: true,
        deliveryFee: true,
        minOrder: true,
        freeDeliveryFrom: true,
        deliveryEtaMin: true,
        deliveryEtaMax: true,
        delayPercent: true,
        deliveryRadiusKm: true,
        courierFee: true,
        // Кому идёт доставка (branch-settings.ts, deliveryFeeToCafe).
        deliveryFeeToCafe: true,
        dineInEnabled: true,
        deliveryEnabled: true,
        takeawayEnabled: true,
        ordersPausedUntil: true,
        acceptsReservations: true,
        allowsPreorder: true,
        bookingSlotMinutes: true,
        bookingHorizonDays: true,
        tableHoldMinutes: true,
        lastSeatingMinutes: true,
        specialDays: true,
        timezone: true,
        // Ведёт ли филиал склад. Касса читает это, чтобы не требовать
        // техкарту там, где склада нет: правило техкарт условное с
        // миграции 20261116120000, а экран блюда об этом не знал и
        // отказывал всем подряд.
        stockEnabled: true,
        // Продаёт ли филиал время столов. Решает платформа; касса по этому
        // флагу прячет настройки тарифов, отчёт и плашку игры — в кафе без
        // бильярда этих вещей не существует.
        sellsTableTime: true,
        // Сколько минут после кухни касса ещё отменяет заказ сама.
        kitchenCancelMinutes: true,
        // Может ли официант сам снять принятое блюдо: приложение официанта
        // читает это, чтобы не предлагать то, в чём бокс откажет.
        waiterCanCancelAccepted: true,
      },
    });
    const { menuPasswordHash, ...rest } = branch;
    return {
      ...rest,
      serviceTaxPercent: branch.serviceTaxPercent ?? 0,
      bookingFee: branch.bookingFee.toFixed(2),
      // Money as strings, the way every other amount leaves this server: a
      // price that has been through a float is a price nobody can audit.
      deliveryFee: branch.deliveryFee.toFixed(2),
      minOrder: branch.minOrder.toFixed(2),
      freeDeliveryFrom: branch.freeDeliveryFrom?.toFixed(2) ?? null,
      deliveryRadiusKm: branch.deliveryRadiusKm?.toFixed(2) ?? null,
      courierFee: branch.courierFee?.toFixed(2) ?? null,
      // A pause whose moment has passed reads as no pause at all, rather
      // than as a branch that never got reopened.
      ordersPausedUntil: pausedUntil(branch)?.toISOString() ?? null,
      specialDays: sanitizeSpecialDays(branch.specialDays),
      // Whether one is set, never what it is. A hash on the wire is a hash
      // on a tablet, and one of those tablets is handed to guests.
      menuPasswordSet: menuPasswordHash !== null,
    };
  }

  /// Live condition of the receipt printer, for the console's test button.
  /// A branch with no receipt printer has nothing to ask.
  /// With `print`, and nothing in the way, it also prints a test page laid
  /// out for the paper the printer is set to.
  async testReceiptPrinter(
    ctx: RequestContext,
    print = false,
  ): Promise<PrinterStatus & { fault: string | null; printed?: boolean; printError?: string }> {
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: {
        name: true,
        receiptPrinterIp: true,
        receiptPrinterPort: true,
        receiptPrinterLanguage: true,
        receiptPaperWidth: true,
        receiptPrinterModel: true,
      },
    });
    if (!branch.receiptPrinterIp) {
      throw new BadRequestException('No receipt printer is configured');
    }
    const status = await probeStatus(branch.receiptPrinterIp, branch.receiptPrinterPort);
    const fault = blockingFault(status);
    if (!print) return { ...status, fault };
    if (fault) return { ...status, fault, printed: false };
    const result = await sendTicket(
      branch.receiptPrinterIp,
      branch.receiptPrinterPort,
      buildTestPage({
        printerName: branch.name,
        lang: isTicketLang(branch.receiptPrinterLanguage) ? branch.receiptPrinterLanguage : 'en',
        paperWidth: branch.receiptPaperWidth,
      }),
      undefined,
      branch.receiptPrinterModel,
    );
    return { ...status, fault, printed: result.success, printError: result.error };
  }

  /// A bill with invented figures, dressed the way the console is proposing.
  ///
  /// The sample is fixed on purpose: a preview built from a real order would
  /// change under the manager as the floor works, and the point of it is to
  /// judge the wording and the spacing, not the numbers.
  async receiptPreview(
    ctx: RequestContext,
    dto: UpdateBranchSettingsDto,
  ): Promise<{ width: number; lines: PreviewLine[] }> {
    const saved = await this.get(ctx);
    const pick = <T>(sent: T | undefined, stored: T): T =>
      sent === undefined ? stored : sent;

    const language = pick(dto.receiptPrinterLanguage, saved.receiptPrinterLanguage);
    const paperWidth = pick(dto.receiptPaperWidth, saved.receiptPaperWidth);

    // The sample charges what this branch charges, so the manager is not
    // shown a service line the cafe does not have — or shown "0%" beside a
    // figure, which is how the first draft of this read.
    const servicePercent = pick(dto.serviceTaxPercent, saved.serviceTaxPercent ?? 0);
    const subtotal = 244;
    const serviceCharge = (subtotal * servicePercent) / 100;

    const bill = composeReceipt({
      branchName: saved.name,
      orderNumber: 108,
      lang: isTicketLang(language) ? language : 'en',
      paperWidth,
      tableLabel: 'Stol 4',
      // The sample carries names because every real bill will. A manager
      // styling the stamp block is styling these lines too, and should be able
      // to see what that does before saving it.
      waiterName: 'Jemal',
      cashierName: 'Selbi',
      items: [
        {
          name: 'Plov',
          quantity: 2,
          unitPrice: '86.00',
          totalPrice: '172.00',
          details: ['Sogansyz'],
        },
        { name: 'Cay', quantity: 3, unitPrice: '24.00', totalPrice: '72.00', details: [] },
      ],
      subtotal: subtotal.toFixed(2),
      discountTotal: '0.00',
      serviceCharge: serviceCharge.toFixed(2),
      serviceChargePercent: servicePercent,
      total: (subtotal + serviceCharge).toFixed(2),
      currency: 'TMT',
      // The same address the printed receipt uses, so a cafe previewing its
      // slip sees what a guest will actually scan.
      qrUrl: `${menuBaseUrl()}/claim/preview`,
      design: {
        slogan: pick(dto.receiptSlogan, saved.receiptSlogan),
        address: pick(dto.receiptAddress, saved.receiptAddress),
        phone: pick(dto.receiptPhone, saved.receiptPhone),
        footer: pick(dto.receiptFooter, saved.receiptFooter),
        showQr: pick(dto.receiptShowQr, saved.receiptShowQr),
        styles: pick(dto.receiptStyles, readStyles(saved.receiptStyles)),
        placement: pick(
          dto.receiptPlacement,
          readPlacement(saved.receiptPlacement),
        ),
      },
    });

    // The preview reads the very string that would go down the socket, and
    // carries the block tags alongside it so the console knows what a line
    // is when a manager taps it.
    return { width: rollColumns(paperWidth), lines: renderPreview(bill.ticket, bill.elements) };
  }

  /// The week as it stands, with whether the doors are open right now.
  ///
  /// The branch answers "open" when no hours are set at all: a cafe that has
  /// never filled this in is one that has been trading all along, and
  /// shutting it on first sight of an empty table would be a strange way to
  /// introduce the feature.
  async hours(ctx: RequestContext) {
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: { timezone: true, specialDays: true },
    });
    const rows = await this.prisma.branchHours.findMany({
      where: { branchId: ctx.branchId },
      orderBy: [{ weekday: 'asc' }, { opensAt: 'asc' }],
      select: { weekday: true, opensAt: true, closesAt: true, isClosed: true },
    });
    return {
      hours: rows,
      ...evaluateOpen(
        rows,
        new Date(),
        branch.timezone,
        sanitizeSpecialDays(branch.specialDays),
      ),
    };
  }

  /// Replace the week.
  ///
  /// Checked before anything is written, by the same function the server
  /// uses, so a week that one side would refuse is never half-saved by the
  /// other.
  async setHours(ctx: RequestContext, dto: SetBranchHoursDto) {
    const rows = dto.hours.map((h) => ({
      weekday: h.weekday,
      opensAt: h.opensAt,
      closesAt: h.closesAt,
      isClosed: h.isClosed === true,
    }));
    const problem = hoursProblem(rows);
    if (problem) throw new BadRequestException(problem);

    await this.prisma.$transaction([
      this.prisma.branchHours.deleteMany({ where: { branchId: ctx.branchId } }),
      this.prisma.branchHours.createMany({
        data: rows.map((r) => ({ ...r, branchId: ctx.branchId })),
      }),
    ]);
    return this.hours(ctx);
  }

  async update(ctx: RequestContext, dto: UpdateBranchSettingsDto) {
    await this.prisma.branch.update({
      where: { id: ctx.branchId },
      data: {
        // Every field is optional; only what was sent is touched, so a client
        // editing one knob cannot blank the others.
        ...(dto.serviceTaxPercent !== undefined
          ? { serviceTaxPercent: dto.serviceTaxPercent }
          : {}),
        ...(dto.maxOrderDiscountPercent !== undefined
          ? { maxOrderDiscountPercent: dto.maxOrderDiscountPercent }
          : {}),
        ...(dto.bookingFee !== undefined ? { bookingFee: dto.bookingFee } : {}),
        // Stored as a hash and never read back. Null clears it, which leaves
        // the tablets saying no password has been set rather than silently
        // opening the gate it guards.
        ...(dto.menuPassword !== undefined
          ? {
              menuPasswordHash:
                dto.menuPassword === null
                  ? null
                  : await bcrypt.hash(dto.menuPassword, 10),
            }
          : {}),
        ...(dto.receiptPrinterIp !== undefined
          ? { receiptPrinterIp: dto.receiptPrinterIp || null }
          : {}),
        ...(dto.receiptPrinterPort !== undefined
          ? { receiptPrinterPort: dto.receiptPrinterPort }
          : {}),
        ...(dto.receiptPrinterLanguage !== undefined
          ? { receiptPrinterLanguage: dto.receiptPrinterLanguage }
          : {}),
        ...(dto.receiptPaperWidth !== undefined
          ? { receiptPaperWidth: dto.receiptPaperWidth }
          : {}),
        ...(dto.receiptPrinterModel !== undefined
          ? { receiptPrinterModel: dto.receiptPrinterModel }
          : {}),
        // An empty box means "print nothing here", so it is stored as null
        // rather than as an empty string the builder would have to guess at.
        ...(dto.receiptSlogan !== undefined
          ? { receiptSlogan: dto.receiptSlogan?.trim() || null }
          : {}),
        ...(dto.receiptAddress !== undefined
          ? { receiptAddress: dto.receiptAddress?.trim() || null }
          : {}),
        ...(dto.receiptPhone !== undefined
          ? { receiptPhone: dto.receiptPhone?.trim() || null }
          : {}),
        ...(dto.receiptFooter !== undefined
          ? { receiptFooter: dto.receiptFooter?.trim() || null }
          : {}),
        ...(dto.receiptStyles !== undefined
          ? {
              // Prisma wants a plain JSON value here; the shape was already
              // checked by the DTO. `DbNull` is how a column is cleared —
              // passing null would be read as "leave it alone".
              receiptStyles: (dto.receiptStyles ??
                Prisma.DbNull) as Prisma.InputJsonValue,
            }
          : {}),
        ...(dto.receiptPlacement !== undefined
          ? {
              receiptPlacement: (dto.receiptPlacement ??
                Prisma.DbNull) as Prisma.InputJsonValue,
            }
          : {}),
        ...(dto.receiptShowLogo !== undefined
          ? { receiptShowLogo: dto.receiptShowLogo }
          : {}),
        ...(dto.receiptShowQr !== undefined
          ? { receiptShowQr: dto.receiptShowQr }
          : {}),
        ...(dto.deliveryFee !== undefined ? { deliveryFee: dto.deliveryFee } : {}),
        ...(dto.minOrder !== undefined ? { minOrder: dto.minOrder } : {}),
        ...(dto.freeDeliveryFrom !== undefined
          ? { freeDeliveryFrom: dto.freeDeliveryFrom }
          : {}),
        ...(dto.deliveryEtaMin !== undefined
          ? { deliveryEtaMin: dto.deliveryEtaMin }
          : {}),
        ...(dto.deliveryEtaMax !== undefined
          ? { deliveryEtaMax: dto.deliveryEtaMax }
          : {}),
        ...(dto.delayPercent !== undefined ? { delayPercent: dto.delayPercent } : {}),
        ...(dto.deliveryRadiusKm !== undefined
          ? { deliveryRadiusKm: dto.deliveryRadiusKm }
          : {}),
        ...(dto.courierFee !== undefined ? { courierFee: dto.courierFee } : {}),
        ...(dto.deliveryFeeToCafe !== undefined
          ? { deliveryFeeToCafe: dto.deliveryFeeToCafe }
          : {}),
        ...(dto.dineInEnabled !== undefined
          ? { dineInEnabled: dto.dineInEnabled }
          : {}),
        ...(dto.deliveryEnabled !== undefined
          ? { deliveryEnabled: dto.deliveryEnabled }
          : {}),
        ...(dto.takeawayEnabled !== undefined
          ? { takeawayEnabled: dto.takeawayEnabled }
          : {}),
        ...(dto.ordersPausedUntil !== undefined
          ? {
              ordersPausedUntil:
                dto.ordersPausedUntil === null
                  ? null
                  : new Date(dto.ordersPausedUntil),
            }
          : {}),
        ...(dto.acceptsReservations !== undefined
          ? { acceptsReservations: dto.acceptsReservations }
          : {}),
        ...(dto.allowsPreorder !== undefined
          ? { allowsPreorder: dto.allowsPreorder }
          : {}),
        ...(dto.bookingSlotMinutes !== undefined
          ? { bookingSlotMinutes: dto.bookingSlotMinutes }
          : {}),
        ...(dto.bookingHorizonDays !== undefined
          ? { bookingHorizonDays: dto.bookingHorizonDays }
          : {}),
        ...(dto.tableHoldMinutes !== undefined
          ? { tableHoldMinutes: dto.tableHoldMinutes }
          : {}),
        ...(dto.lastSeatingMinutes !== undefined
          ? { lastSeatingMinutes: dto.lastSeatingMinutes }
          : {}),
        ...(dto.kitchenCancelMinutes !== undefined
          ? { kitchenCancelMinutes: dto.kitchenCancelMinutes }
          : {}),
        ...(dto.waiterCanCancelAccepted !== undefined
          ? { waiterCanCancelAccepted: dto.waiterCanCancelAccepted }
          : {}),
        // Cleaned on the way in, not on the way out: a malformed holiday
        // stored today is a malformed holiday every screen has to survive.
        ...(dto.specialDays !== undefined
          ? {
              specialDays: sanitizeSpecialDays(
                dto.specialDays,
              ) as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    // Касса без заголовка (до 1.6.61) прочла время блюд с прежним запасом
    // «не успеваем»; пусть перечитает меню, пока не сохранила его обратно.
    if (dto.delayPercent !== undefined) this.events?.menuChanged(ctx.branchId);

    // Changing the service charge does not rewrite bills already running:
    // totals are recomputed whenever an order changes, so a live order picks
    // the new rate up on its next edit and a settled one keeps what it was
    // charged.
    return this.get(ctx);
  }

  /// Что филиал берёт деньги за, кроме еды.
  ///
  /// The branch's own list — a VIP room, a corkage, a table setting. Deleted
  /// ones are left out rather than removed: an order that already carries
  /// one keeps its own snapshot of the name and the price, and this only
  /// decides what the pickers offer.
  async serviceCharges(ctx: RequestContext) {
    const rows = await this.prisma.serviceCharge.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      nameRu: row.nameRu,
      nameTm: row.nameTm,
      nameTr: row.nameTr,
      direction: row.direction,
      chargeType: row.chargeType,
      amount: row.amount.toFixed(2),
      hallId: row.hallId,
      tableId: row.tableId,
      orderType: row.orderType,
      isAuto: row.isAuto,
      atCost: row.atCost,
      staffSharePercent: row.staffSharePercent.toFixed(2),
      onBooking: row.onBooking,
      isActive: row.isActive,
      sortOrder: row.sortOrder,
    }));
  }

  async createServiceCharge(ctx: RequestContext, dto: CreateServiceChargeDto) {
    this.assertChargeFits(dto.chargeType, dto.amount);
    await this.assertHallIsOurs(ctx, dto.hallId ?? null);
    await this.assertTableIsOurs(ctx, dto.tableId ?? null);
    const row = await this.prisma.serviceCharge.create({
      data: {
        branchId: ctx.branchId,
        name: dto.name.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        nameTr: dto.nameTr?.trim() || null,
        // Строка «По закупочной» всегда снимает деньги.
        direction: dto.atCost ? 'DISCOUNT' : (dto.direction ?? 'CHARGE'),
        chargeType: dto.chargeType,
        amount: new Prisma.Decimal(dto.amount),
        // Заказ без стола — ни зала, ни стола у строки: их там не читают.
        hallId: dto.orderType ? null : (dto.hallId ?? null),
        tableId: dto.orderType ? null : (dto.tableId ?? null),
        orderType: dto.orderType ?? null,
        isAuto: dto.isAuto ?? false,
        atCost: dto.atCost ?? false,
        staffSharePercent: dto.staffSharePercent ?? 0,
        onBooking: dto.onBooking ?? false,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    return { id: row.id };
  }

  async updateServiceCharge(ctx: RequestContext, id: string, dto: UpdateServiceChargeDto) {
    const current = await this.ourServiceCharge(ctx, id);
    // Checked against what the row will be, not what was sent: switching a
    // 200-manat charge to a percentage without naming a new amount would
    // otherwise save 200 per cent.
    this.assertChargeFits(
      dto.chargeType ?? current.chargeType,
      dto.amount ?? Number(current.amount),
    );
    // Not `'tableId' in dto`: compiled for ES2023, the DTO class defines every
    // field on the instance, sent or not (undefined). That made a plain price
    // edit from the till wipe the table — «kabina» landed on every table (8 Dec).
    // null still means «clear».
    if (dto.hallId !== undefined) await this.assertHallIsOurs(ctx, dto.hallId ?? null);
    if (dto.tableId !== undefined) await this.assertTableIsOurs(ctx, dto.tableId ?? null);

    await this.prisma.serviceCharge.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.nameRu !== undefined ? { nameRu: dto.nameRu.trim() || null } : {}),
        ...(dto.nameTm !== undefined ? { nameTm: dto.nameTm.trim() || null } : {}),
        ...(dto.nameTr !== undefined ? { nameTr: dto.nameTr.trim() || null } : {}),
        ...(dto.direction !== undefined ? { direction: dto.direction } : {}),
        ...(dto.chargeType !== undefined ? { chargeType: dto.chargeType } : {}),
        ...(dto.amount !== undefined ? { amount: new Prisma.Decimal(dto.amount) } : {}),
        ...(dto.hallId !== undefined ? { hallId: dto.hallId ?? null } : {}),
        ...(dto.tableId !== undefined ? { tableId: dto.tableId ?? null } : {}),
        ...(dto.orderType !== undefined ? { orderType: dto.orderType ?? null } : {}),
        ...(dto.orderType ? { hallId: null, tableId: null } : {}),
        ...(dto.isAuto !== undefined ? { isAuto: dto.isAuto } : {}),
        ...(dto.atCost !== undefined ? { atCost: dto.atCost } : {}),
        ...(dto.staffSharePercent !== undefined ? { staffSharePercent: dto.staffSharePercent } : {}),
        ...(dto.onBooking !== undefined ? { onBooking: dto.onBooking } : {}),
        ...(dto.atCost ? { direction: 'DISCOUNT' } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });
    return { ok: true };
  }

  /// Dropped from the list, not from the database: see [serviceCharges].
  async removeServiceCharge(ctx: RequestContext, id: string) {
    await this.ourServiceCharge(ctx, id);
    await this.prisma.serviceCharge.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    return { ok: true };
  }

  private async ourServiceCharge(ctx: RequestContext, id: string) {
    const row = await this.prisma.serviceCharge.findFirst({
      where: { id, branchId: ctx.branchId, deletedAt: null },
    });
    if (!row) throw new NotFoundException('Service charge not found');
    return row;
  }

  private assertChargeFits(chargeType: string, amount: number) {
    if (chargeType === 'PERCENT' && amount > 100) {
      throw new BadRequestException('A percentage charge cannot be over 100');
    }
  }

  /// A charge may only be hooked to a hall of this branch. Without the check
  /// a hall id from another cafe would be saved and quietly never match.
  /// Стол чужого филиала услугой не обвесишь.
  private async assertTableIsOurs(ctx: RequestContext, tableId: string | null) {
    if (tableId === null) return;
    const table = await this.prisma.diningTable.findFirst({
      where: { id: tableId, hall: { branchId: ctx.branchId } },
      select: { id: true },
    });
    if (!table) throw new NotFoundException('Table not found');
  }

  private async assertHallIsOurs(ctx: RequestContext, hallId: string | null) {
    if (hallId === null) return;
    const hall = await this.prisma.hall.findFirst({
      where: { id: hallId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!hall) throw new NotFoundException('Hall not found');
  }
}
