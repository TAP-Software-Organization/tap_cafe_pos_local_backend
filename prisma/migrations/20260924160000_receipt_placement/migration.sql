-- Where the branch's own words print.
--
-- The slogan, the address and the phone used to print in one place: under
-- the cafe name, always. A cafe that wanted its phone above the sign-off
-- instead, or in both halves of the roll, had no way to say so.
--
-- Keyed by the receipt's own block names, so `slogan` is the copy under the
-- name and `sloganBottom` the copy above the sign-off, each with its own
-- entry in receipt_styles. Null, and any block missing from the map, keeps
-- what the bill did before: all three at the top and none at the bottom.
--
-- The words are not in here. They stay in receipt_slogan, receipt_address
-- and receipt_phone, one field apiece however many places they print: a
-- cafe has one address, and a second copy of it is a way to end up with two
-- different ones on the same bill.

ALTER TABLE "branches"
  ADD COLUMN "receipt_placement" JSONB;

COMMENT ON COLUMN "branches"."receipt_placement" IS
  'Which movable receipt blocks print; null = slogan/address/phone at the top only';
