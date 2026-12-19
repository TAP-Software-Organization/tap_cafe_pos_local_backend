import { Injectable, Logger } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';
import { v5 as uuidv5 } from 'uuid';

import { PrismaService } from '../../common/prisma/prisma.service';
import { PrepRecipe, spendWithPrepFloor, yieldOf } from './prep-floor';
import { appliesTo } from './recipe-order-types';
import { StockAvailabilityService } from './stock-availability.service';
import { pricedArrivals } from './priced-arrivals';

/**
 * Fixed namespace for movement ids. Any constant uuid does, as long as it
 * never changes: the id of a movement must be the same every time the same
 * event is turned into one, on either side of the sync.
 */
const MOVEMENT_NS = '6f0f5b4e-6c1a-5a3e-9a2a-4f0b9c7d1e20';

/** A movement about to be written. */
export interface MovementDraft {
  productId: string;
  storagePlaceId: string;
  /** Signed, in the product's base unit. */
  qtyDelta: Prisma.Decimal;
  /** What that quantity was worth. Average cost is a sum of these over a sum
   * of the quantities, so a row that carries none makes its product free. */
  valueDelta?: Prisma.Decimal;
  reason: $Enums.StockMoveReason;
  /** Only on a write-off: why it went. */
  wasteReason?: $Enums.StockWasteReason | null;
  /** The sentence a person added, when the reason alone does not say it. */
  note?: string | null;
  sourceKind: $Enums.StockSourceKind;
  sourceId: string;
  /** Which revision of that source this is. */
  sourceSeq: number;
  occurredAt: Date;
  createdBy?: string | null;
}

/** The id this movement must always have. */
export function movementId(d: Pick<MovementDraft, 'sourceKind' | 'sourceId' | 'sourceSeq' | 'productId'>): string {
  return uuidv5(`${d.sourceKind}:${d.sourceId}:${d.sourceSeq}:${d.productId}`, MOVEMENT_NS);
}

/** Which revision of a line a sale and its undo are. */
export const SALE_SEQ = 0;
export const RETURN_SEQ = 1;
/** From here up: corrections of a sale whose order changed its type. */
export const RETYPE_SEQ = 2;

type Tx = Prisma.TransactionClient;

/**
 * Writing to the stock ledger, and working out what a sale took off it.
 *
 * Nothing here ever updates or deletes a movement: an undo is a second,
 * opposite row (SYNC-CONTRACT R10). Nor does anything here hold a balance —
 * the balance is the sum of the rows, and asking for it is a SELECT.
 */
@Injectable()
export class StockLedgerService {
  private readonly log = new Logger(StockLedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: StockAvailabilityService,
  ) {}

  /**
   * Write these movements, once.
   *
   * The id is derived from the event, so running the same deduction twice —
   * a retried close, a replayed batch — writes the same rows and changes
   * nothing. That is the whole reason the id is not generated.
   */
  async record(tx: Tx, branchId: string, drafts: MovementDraft[]): Promise<number> {
    if (!drafts.length) return 0;
    let written = 0;
    for (const d of drafts) {
      if (d.qtyDelta.isZero()) continue;
      const created = await tx.stockMovement.createMany({
        data: [{ id: movementId(d), branchId, ...d }],
        skipDuplicates: true,
      });
      written += created.count;
    }
    // The shelf just changed, so last answer about what can be made is stale.
    if (written > 0) this.availability.invalidate(branchId);
    return written;
  }

  /**
   * What an order took off the shelves, line by line.
   *
   * A semi-finished good in a recipe is deducted **as itself**: the broth
   * leaves stock, not the bones it was made from. The bones left when the cook
   * recorded the production — which is the point of recording it, and why a
   * pot boiled but not sold still shows up (card #130).
   *
   * Пока заготовка на полке есть. Когда её не хватает, в минус она не уходит:
   * сколько есть — столько и списывается, остальное берётся её собственной
   * техкартой (`spendWithPrepFloor`, Расул, 15 дек 2026). Ингредиенты в минус
   * уходят по-прежнему — там минус честно означает невнесённый приход.
   *
   * A line that was cancelled is left out. If the kitchen had already cooked
   * it, the food is gone but it is not a sale — that is a write-off with a
   * reason, and it belongs to the waste screen, not here.
   */
  async saleDrafts(tx: Tx, orderId: string): Promise<MovementDraft[]> {
    const usage = await this.orderUsage(tx, orderId);
    if (!usage) return [];

    const fallback = await this.defaultPlace(tx, usage.branchId);
    if (!fallback) return [];
    const stationPlaces = await this.stationPlaces(tx, usage.branchId);

    const at = usage.closedAt ?? new Date();
    const drafts: MovementDraft[] = [];
    // Каждая строка уходит со склада своей станции: бар списывает с барной
    // полки, кухня — с кухонной. Станция без склада и строка без станции
    // берут склад филиала по умолчанию — так было до 17 дек 2026, когда
    // весь филиал списывал с одной полки и кофе зерновой уходил в минус
    // на кухне, где его никогда не было (Расул).
    const byPlace = new Map<string, typeof usage.items>();
    for (const item of await this.unsold(tx, usage.items)) {
      const place = (item.stationId ? stationPlaces.get(item.stationId) : null) ?? fallback;
      const list = byPlace.get(place);
      if (list) list.push(item);
      else byPlace.set(place, [item]);
    }

    for (const [place, lines] of byPlace) {
      // Заготовки считаются по полке того же склада: сколько соуса стоит
      // в баре, столько бар и спишет собой.
      const spent = await this.spendOnShelf(tx, usage.branchId, place, lines);
      for (const item of spent) {
        for (const [productId, qty] of item.used) {
          drafts.push({
            productId,
            storagePlaceId: place,
            qtyDelta: qty.negated(),
            reason: 'SALE',
            sourceKind: 'ORDER_ITEM',
            sourceId: item.id,
            sourceSeq: SALE_SEQ,
            occurredAt: at,
          });
        }
      }
    }
    return drafts;
  }

  /** Склад каждой станции филиала, где он у станции задан. */
  private async stationPlaces(tx: Tx, branchId: string): Promise<Map<string, string>> {
    const rows = await tx.kitchenStation.findMany({
      where: { branchId, storagePlaceId: { not: null } },
      select: { id: true, storagePlaceId: true },
    });
    return new Map(rows.map((r) => [r.id, r.storagePlaceId as string]));
  }

  /**
   * What an order cost the cafe: every live line's tech card at the average
   * purchase price of each product — the same products and quantities a sale
   * would take off the shelf (saleDrafts), priced by averageCost.
   *
   * `unpriced` names the lines that added nothing — no tech card, or only
   * products never received with a price. The till shows them, because an
   * order «по закупочной» with a free line in it is a line given away.
   */
  async orderCost(
    tx: Tx,
    orderId: string,
  ): Promise<{ cost: Prisma.Decimal; unpriced: string[] }> {
    const usage = await this.orderUsage(tx, orderId);
    let cost = new Prisma.Decimal(0);
    const unpriced: string[] = [];
    if (!usage) return { cost, unpriced };
    const prices = new Map<string, Prisma.Decimal>();
    for (const item of usage.items) {
      let line = new Prisma.Decimal(0);
      for (const [productId, qty] of item.used) {
        let price = prices.get(productId);
        if (price === undefined) {
          price = await this.averageCost(tx, productId);
          prices.set(productId, price);
        }
        line = line.add(qty.mul(price));
      }
      if (line.lte(0)) unpriced.push(item.name);
      cost = cost.add(line);
    }
    return { cost: cost.toDecimalPlaces(2), unpriced };
  }

  /** Each live line of an order and the products it consumes. */
  private async orderUsage(tx: Tx, orderId: string) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        branchId: true,
        closedAt: true,
        orderType: true,
        items: {
          where: { cancelledAt: null },
          select: {
            id: true,
            dishId: true,
            variantId: true,
            quantity: true,
            nameSnapshot: true,
            // Снимок станции, снятый в момент заказа: по нему решается, с
            // какой полки уйдут продукты этой строки.
            kitchenStationId: true,
            extras: { select: { extraId: true } },
            comboSlots: {
              select: {
                options: {
                  select: {
                    dishId: true,
                    pick: true,
                    extras: { select: { extraId: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!order) return null;

    // Sizes that have a tech card of their own. A large plov is a different
    // recipe, not a bigger helping of the same one — but only where the cafe
    // has written that card; everywhere else the dish's own card stands
    // (card #131).
    const sized = new Set(
      (
        await tx.stockRecipeLine.findMany({
          where: { branchId: order.branchId, ownerKind: 'DISH_SIZE' },
          select: { ownerId: true },
          distinct: ['ownerId'],
        })
      ).map((r) => r.ownerId),
    );

    const items: {
      id: string;
      name: string;
      stationId: string | null;
      used: Map<string, Prisma.Decimal>;
      typed: Set<string>;
    }[] = [];
    for (const item of order.items) {
      // Everything one line of the order consumes, as (owner, multiplier).
      const owners: { kind: $Enums.StockRecipeOwner; id: string; times: number }[] = [];
      if (item.dishId) {
        const size = item.variantId && sized.has(item.variantId) ? item.variantId : null;
        owners.push(
          size
            ? { kind: 'DISH_SIZE', id: size, times: item.quantity }
            : { kind: 'DISH', id: item.dishId, times: item.quantity },
        );
      }
      for (const e of item.extras) {
        if (e.extraId) owners.push({ kind: 'EXTRA', id: e.extraId, times: item.quantity });
      }
      for (const slot of item.comboSlots) {
        for (const opt of slot.options) {
          // A combo's slot holds a dish, so it consumes that dish's recipe.
          if (opt.dishId) owners.push({ kind: 'DISH', id: opt.dishId, times: item.quantity * opt.pick });
          for (const e of opt.extras) {
            if (e.extraId) owners.push({ kind: 'EXTRA', id: e.extraId, times: item.quantity * opt.pick });
          }
        }
      }
      const typed = new Set<string>();
      items.push({
        id: item.id,
        name: item.nameSnapshot,
        stationId: item.kitchenStationId,
        used: await this.consumed(tx, order.branchId, owners, order.orderType, typed),
        typed,
      });
    }
    return { branchId: order.branchId, closedAt: order.closedAt, items };
  }

  /**
   * What a second close has to correct.
   *
   * A bill is closed as takeaway, the payment is voided, the order moves to a
   * table and is paid again. The sale's ids are the same, so writing it again
   * changes nothing — and the pizza box the first close took would stay gone
   * although the pizza went out on a plate. So for the products whose recipe
   * line depends on the order type, the difference between what the ledger
   * says and what this type uses is written as a row of its own.
   *
   * Only those products: an ingredient every order uses keeps the first
   * close's answer, as it always did. Nothing to correct writes nothing, so
   * a retried close is still harmless.
   */
  private async retypeDrafts(tx: Tx, orderId: string): Promise<MovementDraft[]> {
    const usage = await this.orderUsage(tx, orderId);
    const typed = usage?.items.filter((i) => i.typed.size) ?? [];
    if (!usage || !typed.length) return [];

    const rows = await tx.stockMovement.findMany({
      where: { sourceKind: 'ORDER_ITEM', sourceId: { in: typed.map((i) => i.id) } },
      orderBy: { sourceSeq: 'asc' },
      select: { sourceId: true, productId: true, storagePlaceId: true, qtyDelta: true, sourceSeq: true },
    });
    const drafts: MovementDraft[] = [];
    for (const item of typed) {
      const ofItem = rows.filter((r) => r.sourceId === item.id);
      // Never sold: the first close writes it whole.
      if (!ofItem.length) continue;
      for (const productId of item.typed) {
        const own = ofItem.filter((r) => r.productId === productId);
        // Not taken before: the sale itself adds it.
        if (!own.length) continue;
        const net = own.reduce((sum, r) => sum.add(r.qtyDelta), new Prisma.Decimal(0));
        const delta = (item.used.get(productId) ?? new Prisma.Decimal(0)).negated().sub(net);
        if (delta.isZero()) continue;
        const back = delta.gt(0);
        drafts.push({
          productId,
          storagePlaceId: own[0].storagePlaceId,
          qtyDelta: delta,
          // A row that adds stock without a value makes the product cheaper on
          // average, so what comes back comes back at its price.
          ...(back
            ? { valueDelta: delta.mul(await this.averageCost(tx, productId)).toDecimalPlaces(2) }
            : {}),
          reason: back ? 'SALE_RETURN' : 'SALE',
          sourceKind: 'ORDER_ITEM',
          sourceId: item.id,
          sourceSeq: Math.max(RETYPE_SEQ, own[own.length - 1].sourceSeq + 1),
          occurredAt: usage.closedAt ?? new Date(),
        });
      }
    }
    return drafts;
  }

  /**
   * Put back what a sale took — but only for food that was never made.
   *
   * A bill can be closed, the payment voided (which puts the order back in
   * service: un-paid is not un-cooked) and the order then cancelled. If the
   * kitchen had the line, the ingredients are gone whatever happens to the
   * bill, and putting them back on the shelf would be a lie the next
   * stocktake has to pay for. That loss is a write-off with a reason, which
   * the waste screen records (card #114).
   *
   * A line the kitchen never saw — closed by mistake, on the wrong table — is
   * a different thing, and that stock does come back.
   */
  async returnDrafts(tx: Tx, orderId: string, at = new Date()): Promise<MovementDraft[]> {
    const neverCooked = (
      await tx.orderItem.findMany({
        where: { orderId, printedAt: null },
        select: { id: true },
      })
    ).map((i) => i.id);
    if (!neverCooked.length) return [];
    const sold = await tx.stockMovement.findMany({
      // Everything but the return itself: a sale may have been corrected since
      // (retypeDrafts), and only what is still off the shelf goes back.
      where: { sourceKind: 'ORDER_ITEM', sourceSeq: { not: RETURN_SEQ }, sourceId: { in: neverCooked } },
      orderBy: { sourceSeq: 'asc' },
      select: { productId: true, storagePlaceId: true, qtyDelta: true, sourceId: true },
    });
    const net = new Map<string, (typeof sold)[number]>();
    for (const m of sold) {
      const key = `${m.sourceId}:${m.productId}`;
      const seen = net.get(key);
      net.set(key, seen ? { ...seen, qtyDelta: seen.qtyDelta.add(m.qtyDelta) } : m);
    }
    return [...net.values()].map((m) => ({
      productId: m.productId,
      storagePlaceId: m.storagePlaceId,
      qtyDelta: m.qtyDelta.negated(),
      reason: 'SALE_RETURN' as const,
      sourceKind: 'ORDER_ITEM' as const,
      sourceId: m.sourceId,
      sourceSeq: RETURN_SEQ,
      occurredAt: at,
    }));
  }

  /** Deduct an order's lines. Safe to call again: the ids are the same. */
  async deductForOrder(tx: Tx, orderId: string): Promise<number> {
    // Corrections first: they compare with what was written before this close.
    const drafts = [...(await this.retypeDrafts(tx, orderId)), ...(await this.saleDrafts(tx, orderId))];
    if (!drafts.length) return 0;
    const branchId = (await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { branchId: true } })).branchId;
    const n = await this.record(tx, branchId, drafts);
    if (n) this.log.log(`order ${orderId}: ${n} stock movement(s) written`);
    return n;
  }

  /** Undo an order's deduction. Safe to call again. */
  async returnForOrder(tx: Tx, orderId: string): Promise<number> {
    const drafts = await this.returnDrafts(tx, orderId);
    if (!drafts.length) return 0;
    const branchId = (await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { branchId: true } })).branchId;
    return this.record(tx, branchId, drafts);
  }

  /**
   * The cook made a batch: the ingredients leave, the semi-finished good
   * arrives, in one transaction (card #130).
   *
   * `outputQty` is what actually came out. The screen offers the recipe's
   * planned yield times the batches and the cook corrects it after weighing
   * the pot; the cost of a kilo of the result is the ingredients' cost over
   * that number, so a short yield shows up as a dearer kilo rather than as
   * stock that never existed.
   *
   * Idempotent like everything else here: the movements' ids come from the
   * act, so repeating it writes the same rows.
   */
  async produce(
    tx: Tx,
    input: {
      branchId: string;
      productId: string;
      storagePlaceId: string;
      batches: number;
      outputQty: Prisma.Decimal;
      producedAt?: Date;
      createdBy?: string | null;
      note?: string | null;
    },
  ): Promise<{ actId: string; movements: number; inputCost: Prisma.Decimal }> {
    const at = input.producedAt ?? new Date();
    const used = await this.consumed(tx, input.branchId, [
      { kind: 'PRODUCT', id: input.productId, times: input.batches },
    ]);

    // What the batch cost: each ingredient at its average, which is itself a
    // function of the ledger (Σvalue ÷ Σqty), never a number kept up to date.
    let inputCost = new Prisma.Decimal(0);
    for (const [productId, qty] of used) {
      inputCost = inputCost.add(qty.mul(await this.averageCost(tx, productId)));
    }

    const act = await tx.productionAct.create({
      data: {
        branchId: input.branchId,
        productId: input.productId,
        storagePlaceId: input.storagePlaceId,
        batches: input.batches,
        outputQty: input.outputQty,
        inputCost: inputCost.toDecimalPlaces(2),
        producedAt: at,
        createdBy: input.createdBy ?? null,
        note: input.note ?? null,
      },
    });

    const drafts: MovementDraft[] = [];
    for (const [productId, qty] of used) {
      drafts.push({
        productId,
        storagePlaceId: input.storagePlaceId,
        qtyDelta: qty.negated(),
        reason: 'PRODUCTION_OUT',
        sourceKind: 'PRODUCTION',
        sourceId: act.id,
        sourceSeq: SALE_SEQ,
        occurredAt: at,
        createdBy: input.createdBy ?? null,
      });
    }
    drafts.push({
      productId: input.productId,
      storagePlaceId: input.storagePlaceId,
      qtyDelta: input.outputQty,
      // What the batch cost rides in with it, or the broth arrives free and
      // every dish made of it reads as costing nothing. Average cost is
      // value-in over quantity-in, so the value has to be on the row.
      valueDelta: inputCost.toDecimalPlaces(2),
      reason: 'PRODUCTION_IN',
      sourceKind: 'PRODUCTION',
      sourceId: act.id,
      sourceSeq: SALE_SEQ,
      occurredAt: at,
      createdBy: input.createdBy ?? null,
    });

    const movements = await this.record(tx, input.branchId, drafts);
    return { actId: act.id, movements, inputCost: inputCost.toDecimalPlaces(2) };
  }

  /**
   * What a unit of this product has cost on average: the value that came in
   * over the quantity that came in.
   *
   * Read from the ledger every time rather than cached on the product. A
   * cached average is a number two sides can disagree about; this one is a
   * question with one answer.
   */
  async averageCost(tx: Tx, productId: string): Promise<Prisma.Decimal> {
    const agg = await tx.stockMovement.aggregate({
      where: { productId, ...(await pricedArrivals(tx, { id: productId })) },
      _sum: { qtyDelta: true, valueDelta: true },
    });
    const qty = agg._sum.qtyDelta ?? new Prisma.Decimal(0);
    if (qty.isZero()) return new Prisma.Decimal(0);
    return (agg._sum.valueDelta ?? new Prisma.Decimal(0)).div(qty);
  }

  /** The stock of a product in a place: the sum of its movements, nothing else. */
  async balance(productId: string, storagePlaceId?: string): Promise<Prisma.Decimal> {
    const agg = await this.prisma.stockMovement.aggregate({
      where: { productId, ...(storagePlaceId ? { storagePlaceId } : {}) },
      _sum: { qtyDelta: true },
    });
    return agg._sum.qtyDelta ?? new Prisma.Decimal(0);
  }

  /**
   * Products and how much of each these owners use, added up.
   *
   * Gross, not net: what leaves the shelf includes the trimmings. A recipe
   * line pointing at a semi-finished good stops there and is not expanded —
   * see saleDrafts.
   *
   * `orderType` leaves out the lines that are not for this kind of order: a
   * pizza box goes with a delivery and stays on the shelf for the hall. A
   * production has no order, so every line of it counts.
   *
   * `typed` collects the products that have such a line, whether or not this
   * order uses it.
   */
  private async consumed(
    tx: Tx,
    branchId: string,
    owners: { kind: $Enums.StockRecipeOwner; id: string; times: number }[],
    orderType: $Enums.OrderType | null = null,
    typed?: Set<string>,
  ): Promise<Map<string, Prisma.Decimal>> {
    const used = new Map<string, Prisma.Decimal>();
    if (!owners.length) return used;

    const lines = await tx.stockRecipeLine.findMany({
      where: { branchId, OR: owners.map((o) => ({ ownerKind: o.kind, ownerId: o.id })) },
      select: { ownerKind: true, ownerId: true, productId: true, grossQty: true, orderTypes: true },
    });
    for (const o of owners) {
      for (const l of lines) {
        if (l.ownerKind !== o.kind || l.ownerId !== o.id) continue;
        if (l.orderTypes.length) typed?.add(l.productId);
        if (orderType && !appliesTo(l, orderType)) continue;
        const add = l.grossQty.mul(o.times);
        used.set(l.productId, (used.get(l.productId) ?? new Prisma.Decimal(0)).add(add));
      }
    }
    return used;
  }

  /**
   * Строки счёта, которых ещё нет в книге.
   *
   * Повторное закрытие не пересчитывает списание заново. Раньше пересчёт был
   * безобиден: идентификаторы движений выводятся из события, и повтор писал
   * те же строки. Теперь раскладка заготовки зависит от остатка, а после
   * первого списания остаток уже другой — второй проход насчитал бы
   * ингредиенты поверх списанной заготовки и съел бы склад дважды.
   */
  private async unsold<T extends { id: string }>(tx: Tx, items: T[]): Promise<T[]> {
    if (!items.length) return [];
    const done = new Set(
      (
        await tx.stockMovement.findMany({
          where: { sourceKind: 'ORDER_ITEM', sourceSeq: SALE_SEQ, sourceId: { in: items.map((i) => i.id) } },
          select: { sourceId: true },
          distinct: ['sourceId'],
        })
      ).map((r) => r.sourceId),
    );
    return items.filter((i) => !done.has(i.id));
  }

  /**
   * Что эти строки счёта на самом деле снимут с полки.
   *
   * Заготовка списывается собой, пока она есть, а дальше — своим составом.
   * Остаток расходуется по ходу: две порции одного соуса в счёте не могут
   * списать одни и те же граммы дважды.
   */
  private async spendOnShelf<T extends { used: Map<string, Prisma.Decimal> }>(
    tx: Tx,
    branchId: string,
    storagePlaceId: string,
    items: T[],
  ): Promise<T[]> {
    if (!items.length) return items;
    const preps = await this.prepRecipes(tx, branchId);
    if (!preps.size) return items;
    // Разворачивать есть что только там, где в карте стоит заготовка.
    if (!items.some((i) => [...i.used.keys()].some((id) => preps.has(id)))) return items;

    const onHand = await this.prepBalances(tx, storagePlaceId, [...preps.keys()]);
    return items.map((item) => {
      const used = spendWithPrepFloor({ demand: item.used, onHand, preps });
      // Сколько заготовки ушло собой — столько её на полке и убыло.
      for (const [productId, qty] of used) {
        if (!preps.has(productId)) continue;
        const left = (onHand.get(productId) ?? new Prisma.Decimal(0)).sub(qty);
        onHand.set(productId, left.gt(0) ? left : new Prisma.Decimal(0));
      }
      return { ...item, used };
    });
  }

  /** Техкарты заготовок филиала: свои строки и выход — вписанный или по составу. */
  private async prepRecipes(tx: Tx, branchId: string): Promise<Map<string, PrepRecipe>> {
    const lines = await tx.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'PRODUCT' },
      select: { ownerId: true, productId: true, grossQty: true, netQty: true },
    });
    if (!lines.length) return new Map();
    const products = new Map(
      (
        await tx.stockProduct.findMany({
          where: { branchId, id: { in: [...new Set(lines.flatMap((l) => [l.ownerId, l.productId]))] } },
          select: { id: true, baseUnit: true, plannedYield: true },
        })
      ).map((p) => [p.id, p]),
    );
    const byPrep = new Map<string, typeof lines>();
    for (const l of lines) byPrep.set(l.ownerId, [...(byPrep.get(l.ownerId) ?? []), l]);

    const preps = new Map<string, PrepRecipe>();
    for (const [id, own] of byPrep) {
      const prep = products.get(id);
      if (!prep) continue;
      const plannedYield = yieldOf(
        prep,
        own.map((l) => ({ ...l, unit: products.get(l.productId)?.baseUnit })),
      );
      if (!plannedYield) continue;
      preps.set(id, { plannedYield, lines: own.map((l) => ({ productId: l.productId, grossQty: l.grossQty })) });
    }
    return preps;
  }

  /** Остаток заготовок в этом месте хранения — сумма их движений. */
  private async prepBalances(
    tx: Tx,
    storagePlaceId: string,
    productIds: string[],
  ): Promise<Map<string, Prisma.Decimal>> {
    const rows = await tx.stockMovement.groupBy({
      by: ['productId'],
      where: { storagePlaceId, productId: { in: productIds } },
      _sum: { qtyDelta: true },
    });
    return new Map(rows.map((r) => [r.productId, r._sum.qtyDelta ?? new Prisma.Decimal(0)]));
  }

  /**
   * Where a sale takes stock from.
   *
   * One place per branch for now — the one it was created with. Which station
   * holds what is the subject of card #114 (receiving, write-offs, transfers);
   * until a cafe has more than one place, asking is noise.
   */
  private async defaultPlace(tx: Tx, branchId: string): Promise<string | null> {
    const place = await tx.storagePlace.findFirst({
      where: { branchId, isActive: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { id: true },
    });
    return place?.id ?? null;
  }
}
