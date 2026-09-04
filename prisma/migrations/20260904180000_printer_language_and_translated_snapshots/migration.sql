-- A ticket prints in its printer's language, so each printer carries one.
-- Per station rather than per branch: the bar and the kitchen can be staffed
-- by different people.
ALTER TABLE kitchen_stations ADD COLUMN language VARCHAR(2) NOT NULL DEFAULT 'en';
ALTER TABLE branches ADD COLUMN receipt_printer_language VARCHAR(2) NOT NULL DEFAULT 'en';

-- Names are snapshotted at order time so a ticket shows what was ordered
-- rather than what the dish is called now. That has to hold in every language
-- the ticket might print in, so the other two are captured alongside.
-- Nullable: rows written before this fall back to name_snapshot.
ALTER TABLE order_items
  ADD COLUMN name_ru_snapshot VARCHAR(250),
  ADD COLUMN name_tm_snapshot VARCHAR(250);

ALTER TABLE order_item_extras
  ADD COLUMN name_ru_snapshot VARCHAR(50),
  ADD COLUMN name_tm_snapshot VARCHAR(50);

ALTER TABLE order_item_combo_slots
  ADD COLUMN name_ru_snapshot VARCHAR(50),
  ADD COLUMN name_tm_snapshot VARCHAR(50);

ALTER TABLE order_item_combo_slot_options
  ADD COLUMN name_ru_snapshot VARCHAR(50),
  ADD COLUMN name_tm_snapshot VARCHAR(50);

ALTER TABLE order_item_combo_slot_option_extras
  ADD COLUMN name_ru_snapshot VARCHAR(50),
  ADD COLUMN name_tm_snapshot VARCHAR(50);
