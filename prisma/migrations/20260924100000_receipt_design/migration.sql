-- How the guest's bill is dressed.
--
-- A thermal printer has its own font and a fixed 48-character roll, so there
-- is no "choose a typeface" here in the sense a designer means it. What a
-- branch can change is the words around the order, the weight and size of
-- each block of the bill, and which blocks print at all.
--
-- Every column is nullable or defaulted, so a branch that never opens the
-- screen keeps printing exactly the receipt it printed yesterday.

ALTER TABLE "branches"
  ADD COLUMN "receipt_slogan"    VARCHAR(80),
  ADD COLUMN "receipt_address"   VARCHAR(120),
  ADD COLUMN "receipt_phone"     VARCHAR(40),
  ADD COLUMN "receipt_footer"    VARCHAR(160),
  ADD COLUMN "receipt_styles"    JSONB,
  ADD COLUMN "receipt_show_logo" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "receipt_show_qr"   BOOLEAN NOT NULL DEFAULT true;

-- receipt_styles holds one entry per block of the bill — name, slogan,
-- contact, order, stamp, tableHeader, items, summary, total, qrCaption,
-- footer — each `{"bold": bool, "size": "NORMAL"|"TALL"|"BIG"}`. It is left
-- unconstrained here on purpose: the shape is checked in the DTO, where a
-- bad value can be refused with a sentence a manager can read rather than a
-- constraint violation surfacing as a 500.
--
-- The printer's second face (Font B) is deliberately not offered anywhere:
-- it is 64 characters to the line instead of 48, and every rule, frame and
-- column on this bill is measured in characters against ROLL_WIDTH.
-- Switching faces means re-deriving the whole table, which wants a printer
-- to test against.
COMMENT ON COLUMN "branches"."receipt_styles" IS
  'Per-block {bold,size} overrides for the guest receipt; null = stock look';
