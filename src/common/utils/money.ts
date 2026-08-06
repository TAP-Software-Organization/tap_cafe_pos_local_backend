import { Prisma } from '@prisma/client';

/// All money in this system lives in Decimal(10,2) columns. Doing the
/// arithmetic in JS `number` (IEEE-754 float) silently accumulates rounding
/// errors — 0.1 + 0.2, percentage tax, per-item subtotals — which for a
/// cash register turn into real till discrepancies. These helpers keep every
/// calculation in Prisma.Decimal (decimal.js) and only round at the edges.

export type Money = Prisma.Decimal;

/// Round to the 2 decimal places the money columns store, half-up — the
/// convention a cashier expects (0.005 -> 0.01).
const ROUND_HALF_UP = Prisma.Decimal.ROUND_HALF_UP;

export function money(value: Prisma.Decimal.Value): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

export const ZERO = new Prisma.Decimal(0);

export function round2(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, ROUND_HALF_UP);
}

/// Sum a list into a Decimal without ever touching float.
export function sumMoney(values: Prisma.Decimal.Value[]): Prisma.Decimal {
  return values.reduce<Prisma.Decimal>((acc, v) => acc.add(v), new Prisma.Decimal(0));
}
