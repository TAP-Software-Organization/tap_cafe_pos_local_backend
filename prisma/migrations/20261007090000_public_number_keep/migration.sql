-- A guest's order number never goes back to empty (TAPeatit W-011, card #55).
--
-- The box numbers an order that arrived from the server (numberArrivals) with a
-- local UPDATE. Until that numbered row reaches the server, any change the
-- server makes to the same order is sent back as the full row, number still
-- NULL. Under last-writer-wins that NULL used to land on the box, which then
-- numbered the order again with the next free number: the guest was told #1042
-- and the till showed #1047.
--
-- A number, once given, is kept: an UPDATE that would set it to NULL keeps the
-- old value. Nothing legitimately clears a number, so this needs no exception.
-- The kept number then travels back with the row, and both sides converge on
-- it. Same migration on the server and on every box.
CREATE OR REPLACE FUNCTION orders_keep_public_number() RETURNS trigger AS $fn$
BEGIN
  IF NEW.public_number IS NULL AND OLD.public_number IS NOT NULL THEN
    NEW.public_number := OLD.public_number;
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS aa_orders_keep_public_number ON orders;
CREATE TRIGGER aa_orders_keep_public_number BEFORE UPDATE OF public_number ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_keep_public_number();
