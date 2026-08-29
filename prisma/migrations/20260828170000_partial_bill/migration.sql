-- A table splitting the bill gets a paper for part of the order: the cashier
-- picks which dishes go on this one. The figure is kept so the payment screen
-- can offer it instead of the whole remainder.
ALTER TABLE "orders" ADD COLUMN "bill_amount" DECIMAL(10,2);
