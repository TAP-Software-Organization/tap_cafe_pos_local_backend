-- Where a station's tickets go: paper, a tablet, or both.
CREATE TYPE "KitchenTicketMode" AS ENUM ('PRINTER', 'SCREEN', 'BOTH');

ALTER TABLE "kitchen_stations"
  ADD COLUMN "ticket_mode" "KitchenTicketMode" NOT NULL DEFAULT 'PRINTER';
