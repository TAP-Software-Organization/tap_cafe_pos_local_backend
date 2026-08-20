-- Closing an order is two moves at the counter: the guest asks for the bill,
-- it prints, and only then does money change hands. Recording the first move
-- means any device can see the bill is already out — a second waiter will not
-- print it again, and the cashier knows the table is settling up.
ALTER TABLE "orders"
  ADD COLUMN "bill_requested_at" TIMESTAMPTZ(6);

-- Receipts print at the counter, not at a cooking station, so the branch has
-- its own printer. Null means no receipt printer wired up, and requesting the
-- bill just records the request.
ALTER TABLE "branches"
  ADD COLUMN "receipt_printer_ip" VARCHAR(45),
  ADD COLUMN "receipt_printer_port" INTEGER NOT NULL DEFAULT 9100;
