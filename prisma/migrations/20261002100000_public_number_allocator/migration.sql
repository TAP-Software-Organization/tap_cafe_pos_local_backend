-- W-011: the number a guest sees (#1042), one sequence per branch. Box-only:
-- this box is the only allocator (it keeps taking orders offline), so the
-- remote never numbers an order and there is nothing to collide with.
--
-- No counter column: branch rows sync both ways, and a stale counter coming
-- back from the remote would hand out a number already used. The next number
-- is MAX + 1 under a per-branch advisory lock, read through the unique index
-- on (branch_id, public_number).

CREATE OR REPLACE FUNCTION next_public_number(p_branch uuid) RETURNS integer AS $fn$
DECLARE n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('public_number:' || p_branch::text));
  -- Start at #1001 so the first orders don't read as test data.
  SELECT COALESCE(MAX(public_number), 1000) + 1 INTO n FROM orders WHERE branch_id = p_branch;
  RETURN n;
END $fn$ LANGUAGE plpgsql;

-- Orders created here (till, waiter tablet, kiosk) get their number as they
-- are written, so the capture trigger sends it to the remote with the row.
-- Rows applied from the remote are left alone here: the capture trigger is
-- silent for them, so a number set now would never reach the remote.
-- SyncedOrdersService numbers those right after the batch lands instead.
CREATE OR REPLACE FUNCTION orders_assign_public_number() RETURNS trigger AS $fn$
DECLARE
  v_node   text := COALESCE(NULLIF(current_setting('sync.node', true), ''), 'local');
  v_origin text := COALESCE(NULLIF(current_setting('sync.origin', true), ''), v_node);
BEGIN
  IF NEW.public_number IS NULL AND v_origin = v_node THEN
    NEW.public_number := next_public_number(NEW.branch_id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS aa_orders_public_number ON orders;
CREATE TRIGGER aa_orders_public_number BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_assign_public_number();

-- Numbers every recent order still without one, as an ordinary local write
-- (captured, so the number syncs to the remote). Called after a sync batch
-- lands; also heals an order whose number a last-write-wins update from the
-- remote blanked. Oldest first, so numbers follow arrival.
CREATE OR REPLACE FUNCTION assign_missing_public_numbers() RETURNS integer AS $fn$
DECLARE r record; k integer := 0;
BEGIN
  FOR r IN
    SELECT id, branch_id FROM orders
     WHERE public_number IS NULL AND created_at > now() - interval '7 days'
     ORDER BY created_at, id
  LOOP
    UPDATE orders SET public_number = next_public_number(r.branch_id)
     WHERE id = r.id AND public_number IS NULL;
    k := k + 1;
  END LOOP;
  RETURN k;
END $fn$ LANGUAGE plpgsql;
