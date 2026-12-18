import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import type { RequestContext } from '../../common/types/request-context';
import { SaveCountDto, StartCountDto } from './dto/stock-count.dto';
import { CountQueryDto } from './dto/stock-history.dto';
import { StockAccessService } from './stock-access.service';
import { StockLedgerService } from './stock-ledger.service';

/**
 * Stocktaking (card #115).
 *
 * Walking round with a sheet is the only thing that tells a cafe what it
 * actually has; everything else is what the books believe. The job of this
 * service is to turn the difference between the two into one ordinary
 * movement, with a reason, and then to leave it alone forever.
 *
 * Three rules make it honest:
 *
 * 1. **Nothing is frozen.** A kitchen cannot stop selling while somebody
 *    counts, and a box shares no lock with the cloud or the tablets anyway.
 *    The document carries `countedAt`, and only what happened before that
 *    moment is counted into the difference.
 * 2. **The difference is computed once**, at posting, and never again. An
 *    invoice typed in two days late does not rewrite Monday's count — it
 *    surfaces as a difference on the next one, where a person can still act.
 * 3. **Every correction says why.** Without a reason a count just overwrites
 *    a number, and the cafe learns nothing from having walked round.
 */
/// Сколько живёт незаконченный лист. Считают ночью, после закрытия смены
/// (Расул, 16 дек 2026), и за одну ночь лист закрывают; к следующему вечеру
/// книга ушла вперёд, и мерить сегодняшнюю полку по вчерашней отметке нельзя.
const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * Склад из фильтра не расширяет права: человек, которому отдали бар,
 * спросив кухню, получает пусто, а не чужие пересчёты.
 */
function countPlace(allowed: string[] | null, asked?: string) {
  if (!asked) return allowed ? { storagePlaceId: { in: allowed } } : {};
  if (allowed && !allowed.includes(asked)) return { storagePlaceId: { in: [] as string[] } };
  return { storagePlaceId: asked };
}

/** Период считается по дате пересчёта, а не по тому, когда его записали. */
function countPeriod(q: CountQueryDto) {
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  if (!from && !to) return {};
  return { countedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } };
}

@Injectable()
export class StockCountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
    private readonly access: StockAccessService,
  ) {}

  /**
   * Open a count sheet: every product the cafe keeps, with what the books
   * say it should have right now.
   *
   * The expected figure travels for the counter's eyes only. What it is
   * measured against at posting is recomputed as of `countedAt`, because by
   * then the shelf has moved and the sheet has not.
   */
  async start(ctx: RequestContext, dto: StartCountDto) {
    const at = new Date();
    const allowed = await this.access.placesFor(ctx.userId, ctx.branchId);
    if (allowed) {
      // Somebody who holds two of the branch's five places cannot count the
      // branch: a sheet of everything would ask them for numbers they are
      // not allowed to see, and post differences on shelves that are not
      // theirs. They count a place, and it has to be one of theirs.
      if (!dto.storagePlaceId) {
        throw new ForbiddenException('Choose one of your storage places to count');
      }
      await this.access.assertMay(ctx.userId, ctx.branchId, dto.storagePlaceId);
    }
    const placeId: string | null = dto.storagePlaceId
      ? ((
          await this.prisma.storagePlace.findFirst({
            where: { id: dto.storagePlaceId, branchId: ctx.branchId, isActive: true },
            select: { id: true },
          })
        )?.id ?? null)
      : null;
    if (dto.storagePlaceId && !placeId) throw new NotFoundException('Storage place not found');

    // Лист, уже открытый на этом месте, продолжается, а не заводится заново:
    // иначе каждое нажатие кнопки и каждое переключение места плодит
    // брошенный черновик (у «Алтын Бильярда» их набралось 34 за вечер).
    // Отметка времени у него своя, прежняя, — расхождение так и считается от
    // момента, когда человек пошёл считать.
    //
    // Лист живёт до конца ночи: считают после закрытия смены, и считают
    // долго — полторы сотни позиций руками. Если касса закрылась или
    // перезапустилась, человек возвращается к своим числам, а не начинает
    // заново. Вчерашний лист не подхватываем: за день книга ушла вперёд.
    const resumable = await this.prisma.stockCount.findFirst({
      where: {
        branchId: ctx.branchId,
        storagePlaceId: placeId,
        status: 'DRAFT',
        countedAt: { gt: new Date(at.getTime() - RESUME_WINDOW_MS) },
      },
      orderBy: { countedAt: 'desc' },
    });
    // Продолжение отдаётся тем же путём, что и открытие по ссылке: с уже
    // вписанными числами и причинами, иначе человек увидит пустой лист и
    // перепишет свою же работу.
    if (resumable) return this.get(ctx, resumable.id);

    const count = await this.prisma.stockCount.create({
      data: {
        branchId: ctx.branchId,
        storagePlaceId: placeId,
        countedAt: at,
        createdBy: ctx.userId,
        note: dto.note?.trim() || null,
      },
    });

    return { ...count, lines: await this.sheet(ctx.branchId, placeId, at) };
  }

  /** A count and what has been typed into it so far. */
  async get(ctx: RequestContext, id: string) {
    const branchId = ctx.branchId;
    const count = await this.prisma.stockCount.findFirst({
      where: { id, branchId },
      include: { lines: true },
    });
    if (!count) throw new NotFoundException('Count not found');
    await this.access.assertMay(ctx.userId, branchId, count.storagePlaceId);

    const products = await this.products(branchId);
    const typed = new Map(count.lines.map((l) => [l.productId, l]));
    const sheet = await this.sheet(branchId, count.storagePlaceId, count.countedAt);

    return {
      ...count,
      lines: sheet.map((row) => ({
        ...row,
        countedQty: typed.get(row.productId)?.countedQty ?? null,
        reason: typed.get(row.productId)?.reason ?? null,
        note: typed.get(row.productId)?.note ?? null,
        // A posted count keeps the numbers it was posted with, not today's.
        ...(count.status === 'POSTED'
          ? {
              expectedQty: typed.get(row.productId)?.expectedQty ?? row.expectedQty,
              diffQty: typed.get(row.productId)?.diffQty ?? null,
            }
          : {}),
        name: products.get(row.productId)?.nameEn ?? '',
      })),
    };
  }

  /**
   * Save what has been counted so far. Replaces the sheet wholesale, so a
   * till that was offline can send everything it has without working out
   * what the box already knows.
   */
  async save(ctx: RequestContext, id: string, dto: SaveCountDto) {
    const count = await this.draft(ctx.branchId, id);
    const owned = await this.products(ctx.branchId);
    for (const line of dto.lines) {
      if (!owned.has(line.productId)) throw new NotFoundException('Product not found');
    }
    const seen = new Set(dto.lines.map((l) => l.productId));
    if (seen.size !== dto.lines.length) {
      httpFail(400, 'The same product is counted twice');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.stockCountLine.deleteMany({ where: { countId: count.id } });
      if (dto.lines.length) {
        await tx.stockCountLine.createMany({
          data: dto.lines.map((l) => ({
            branchId: ctx.branchId,
            countId: count.id,
            productId: l.productId,
            countedQty: new Prisma.Decimal(l.countedQty),
            reason: l.reason as $Enums.StockCountReason | undefined,
            note: l.note?.trim() || null,
          })),
        });
      }
      await tx.stockCount.update({ where: { id: count.id }, data: { updatedAt: new Date() } });
    });

    return this.get(ctx, id);
  }

  /**
   * Post it: work out each difference as of `countedAt`, write one movement
   * per difference, and close the document.
   */
  async post(ctx: RequestContext, id: string) {
    const count = await this.draft(ctx.branchId, id);
    const lines = await this.prisma.stockCountLine.findMany({ where: { countId: count.id } });
    if (!lines.length) httpFail(400, 'Nothing has been counted yet');

    const expected = await this.expectedAt(
      ctx.branchId,
      count.storagePlaceId,
      count.countedAt,
      lines.map((l) => l.productId),
    );

    const moved = lines
      .map((line) => {
        const was = expected.get(line.productId) ?? new Prisma.Decimal(0);
        return { line, was, diff: new Prisma.Decimal(line.countedQty).sub(was) };
      })
      .filter((x) => !x.diff.isZero());

    for (const { line } of moved) {
      // A correction with no reason overwrites a number and explains nothing;
      // the whole point of walking round was to learn something.
      if (!line.reason) httpFail(400, 'Every correction needs a reason');
    }

    const placeId = count.storagePlaceId ?? (await this.defaultPlace(ctx.branchId));

    await this.prisma.$transaction(async (tx) => {
      for (const { line, was, diff } of moved) {
        const cost = await this.ledger.averageCost(tx, line.productId);
        await tx.stockCountLine.update({
          where: { id: line.id },
          // Written once, at posting. Not a view of today's ledger: this is
          // what was true when somebody counted, and it stays that way.
          data: { expectedQty: was, diffQty: diff },
        });
        await this.ledger.record(tx, ctx.branchId, [
          {
            productId: line.productId,
            storagePlaceId: placeId,
            qtyDelta: diff,
            // Value follows the quantity at what the product has cost, so a
            // shortfall is a loss and a surplus is not free stock.
            valueDelta: diff.mul(cost).toDecimalPlaces(2),
            reason: 'COUNT_ADJ',
            note: line.note,
            sourceKind: 'COUNT_LINE',
            sourceId: line.id,
            sourceSeq: 0,
            // Dated when it was counted, not when it was typed in.
            occurredAt: count.countedAt,
            createdBy: ctx.userId,
          },
        ]);
      }
      // Lines that matched are closed too, so the document says plainly that
      // they were counted and agreed.
      const same = lines.filter((l) => !moved.some((m) => m.line.id === l.id));
      for (const line of same) {
        await tx.stockCountLine.update({
          where: { id: line.id },
          data: { expectedQty: expected.get(line.productId) ?? 0, diffQty: 0 },
        });
      }
      await tx.stockCount.update({
        where: { id: count.id },
        data: { status: 'POSTED', postedAt: new Date(), postedBy: ctx.userId },
      });
    });

    return this.get(ctx, id);
  }

  /** The counts this branch has made, newest first. */
  async list(ctx: RequestContext, q: CountQueryDto = {}) {
    const branchId = ctx.branchId;
    const allowed = await this.access.placesFor(ctx.userId, branchId);
    return this.listFor(branchId, allowed, q);
  }

  private async listFor(branchId: string, allowed: string[] | null, q: CountQueryDto = {}) {
    const counts = await this.prisma.stockCount.findMany({
      // A count of the whole branch (no place) belongs to whoever may work
      // all of it; a narrowed person sees the counts of their own places.
      // Только проведённые: история — запись о том, что случилось, а не о
      // том, что кто-то открыл лист и бросил (Расул, 16 дек 2026). Открытый
      // лист возвращается сам, когда инвентаризацию открывают снова.
      where: {
        branchId,
        status: 'POSTED',
        ...countPlace(allowed, q.storagePlaceId),
        ...countPeriod(q),
      },
      orderBy: { countedAt: 'desc' },
      take: q.take ?? 50,
      skip: q.skip ?? 0,
      include: {
        storagePlace: { select: { nameEn: true, nameRu: true, nameTm: true } },
        createdByUser: { select: { id: true, username: true, phone: true } },
        postedByUser: { select: { id: true, username: true, phone: true } },
        // Сколько строк разошлось — то, ради чего список и открывают
        // (Расул, 15 дек 2026). Расхождение считается при проведении, у
        // черновика его ещё нет: там это просто число вписанных строк.
        lines: { select: { diffQty: true } },
      },
    });
    return counts.map(({ lines, ...count }) => ({
      ...count,
      typedLines: lines.length,
      differences: lines.filter((l) => l.diffQty !== null && !l.diffQty.isZero()).length,
    }));
  }

  // ---------------------------------------------------------------------

  /** The sheet to walk round with: every product, and what the books say. */
  private async sheet(branchId: string, placeId: string | null, at: Date) {
    const products = await this.products(branchId);
    const expected = await this.expectedAt(branchId, placeId, at, [...products.keys()]);
    return [...products.values()].map((p) => ({
      productId: p.id,
      nameEn: p.nameEn,
      nameRu: p.nameRu,
      nameTm: p.nameTm,
      unit: p.baseUnit,
      expectedQty: expected.get(p.id) ?? new Prisma.Decimal(0),
    }));
  }

  private async products(branchId: string) {
    const rows = await this.prisma.stockProduct.findMany({
      where: { branchId, isActive: true },
      orderBy: { nameEn: 'asc' },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true },
    });
    return new Map(rows.map((p) => [p.id, p]));
  }

  /**
   * What the books say was on the shelf at that moment.
   *
   * By `occurredAt`, not by when the row was written: a sale that reaches the
   * box late still happened when it happened, and a count taken at five
   * o'clock must not be measured against six o'clock's shelf.
   */
  private async expectedAt(
    branchId: string,
    placeId: string | null,
    at: Date,
    productIds: string[],
  ): Promise<Map<string, Prisma.Decimal>> {
    if (!productIds.length) return new Map();
    const rows = await this.prisma.stockMovement.groupBy({
      by: ['productId'],
      where: {
        branchId,
        productId: { in: productIds },
        occurredAt: { lte: at },
        ...(placeId ? { storagePlaceId: placeId } : {}),
      },
      _sum: { qtyDelta: true },
    });
    return new Map(rows.map((r) => [r.productId, r._sum.qtyDelta ?? new Prisma.Decimal(0)]));
  }

  private async draft(branchId: string, id: string) {
    const count = await this.prisma.stockCount.findFirst({ where: { id, branchId } });
    if (!count) throw new NotFoundException('Count not found');
    // A posted count is history. Correcting it would mean rewriting a
    // movement, and a movement is written once (SYNC-CONTRACT R10); the way
    // to fix a bad count is to count again.
    if (count.status === 'POSTED') httpFail(400, 'This count is already posted');
    return count;
  }

  private async defaultPlace(branchId: string): Promise<string> {
    const place = await this.prisma.storagePlace.findFirst({
      where: { branchId, isActive: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { id: true },
    });
    if (!place) httpFail(400, 'This branch has no storage place to count');
    return place!.id;
  }
}
