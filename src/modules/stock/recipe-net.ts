import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Брутто, нетто и отход строки техкарты (6 дек 2026).
 *
 * Брутто — что уходит с полки: по нему списывается склад и считается
 * себестоимость, как и раньше. Нетто — что остаётся после чистки и обработки:
 * из него складывается выход блюда. Отход — разница в процентах, его не
 * хранят, а считают из двух чисел.
 *
 * The same rules live in the cloud (`apps/gateway/src/modules/cafe/recipe-net.ts`): a till
 * and the cabinet must not disagree about what a line saves.
 */

type Num = Prisma.Decimal | number | string;

/// A line as the client sent it.
export type IncomingLine = { productId: string; grossQty: number; netQty?: number | null };

/// What the line held before this save, if anything.
export type PreviousLine = { grossQty: Num; netQty: Num | null } | undefined;

/**
 * The net to store for one line.
 *
 *  - a number: that, if it is not more than the gross;
 *  - null: no net, no waste — the yield is the gross;
 *  - left out (an older client that knows only gross): the line keeps the net
 *    it had when its gross did not change; otherwise the product's typical
 *    waste fills it in; otherwise none.
 */
export function resolveNet(
  line: IncomingLine,
  previous: PreviousLine,
  wastePercent: Num | null | undefined,
): Prisma.Decimal | null {
  const gross = new Prisma.Decimal(line.grossQty);
  if (line.netQty === null) return null;
  if (line.netQty !== undefined) {
    const net = new Prisma.Decimal(line.netQty);
    if (net.gt(gross)) {
      throw new BadRequestException('Net cannot be more than gross');
    }
    return net;
  }
  if (previous && previous.netQty != null && new Prisma.Decimal(previous.grossQty).eq(gross)) {
    return new Prisma.Decimal(previous.netQty);
  }
  if (wastePercent != null) {
    const w = new Prisma.Decimal(wastePercent);
    if (w.gt(0)) {
      return gross.mul(new Prisma.Decimal(100).sub(w)).div(100).toDecimalPlaces(6);
    }
  }
  return null;
}

/// What a line puts in the dish: the net, or the gross when no net was given.
export function yieldOf(line: { grossQty: Num; netQty: Num | null }): Prisma.Decimal {
  return new Prisma.Decimal(line.netQty ?? line.grossQty);
}

/// Waste in percent between gross and net, to one decimal; null with no net.
export function wasteOf(line: { grossQty: Num; netQty: Num | null }): number | null {
  if (line.netQty == null) return null;
  const gross = new Prisma.Decimal(line.grossQty);
  if (gross.lte(0)) return null;
  return gross.sub(line.netQty).div(gross).mul(100).toDecimalPlaces(1).toNumber();
}
