-- A guest books a table from home: the booking is taken by the remote server
-- and replicated here, so two things have to change.
--
-- Nobody on this branch took it, so there is no staff member to record as its
-- author — the same hole a tablet's order has, and answered the same way.
ALTER TABLE "reservations" ALTER COLUMN "created_by" DROP NOT NULL;

-- And the rows have to travel at all. `customers` comes along because a
-- booking points at one, and a child arriving before its parent is a foreign
-- key violation that stops the whole queue behind it.
SELECT sync_attach(t) FROM unnest(ARRAY['reservations', 'customers']) AS t;
