-- A dish with no kitchen station is one the kitchen never sees: the ticket
-- has nowhere to print, and the order still advances to SENT_TO_KITCHEN with
-- nothing on paper. Make the station required.

-- Anything still unrouted goes to the branch's first active station, so no
-- existing menu is left unprintable. A branch with no station at all gets one
-- rather than losing its dishes.
INSERT INTO kitchen_stations (branch_id, name, printer_port, is_active)
SELECT DISTINCT d.branch_id, 'Kitchen', 9100, true
  FROM dishes d
 WHERE d.kitchen_station_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM kitchen_stations k WHERE k.branch_id = d.branch_id);

UPDATE dishes d
   SET kitchen_station_id = (
         SELECT k.id FROM kitchen_stations k
          WHERE k.branch_id = d.branch_id
          ORDER BY k.is_active DESC, k.name ASC
          LIMIT 1)
 WHERE d.kitchen_station_id IS NULL;

ALTER TABLE dishes ALTER COLUMN kitchen_station_id SET NOT NULL;

-- SET NULL would now violate that constraint, so a station with dishes on it
-- can no longer be deleted out from under them.
ALTER TABLE dishes DROP CONSTRAINT dishes_kitchen_station_id_fkey;
ALTER TABLE dishes ADD CONSTRAINT dishes_kitchen_station_id_fkey
  FOREIGN KEY (kitchen_station_id) REFERENCES kitchen_stations(id)
  ON DELETE RESTRICT ON UPDATE CASCADE;
