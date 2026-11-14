-- A dish may not be born without a tech card.
--
-- Both backends' DTOs already refuse one; this is the floor under them. A
-- dish that sells and never deducts makes the shelf drift from the day it
-- is added, and the ways to make one are more numerous than the endpoints
-- we remember: an older route, a script, a psql session on a bad night.
--
-- Three things it deliberately does not do.
--
-- It does not look at the dishes already here. Only an INSERT is checked,
-- so a cafe's existing menu keeps working, keeps being edited, and nothing
-- has to be backfilled before this ships.
--
-- It does not fire on replication. A row arriving through sync was already
-- judged where it was written, and a dish and its lines travel as separate
-- entries: checking them here would park every dish once on the way in,
-- and a box whose lines are still behind in the queue would park it for as
-- long as that lasts. `sync.origin` is set by apply and by nothing else
-- (see sync_capture, which reads the same pair), so that is the signal.
-- A provisioning snapshot does not reach it at all: it loads under
-- session_replication_role = replica, which turns user triggers off.
--
-- It is DEFERRED, so a service may write the dish and its lines in
-- whichever order suits it, as long as both are in by COMMIT.

CREATE OR REPLACE FUNCTION dish_needs_a_tech_card() RETURNS trigger AS $fn$
DECLARE
  v_origin text := NULLIF(current_setting('sync.origin', true), '');
  v_node   text := NULLIF(current_setting('sync.node', true), '');
BEGIN
  IF v_origin IS NOT NULL AND v_origin IS DISTINCT FROM v_node THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM stock_recipe_lines
     WHERE owner_kind = 'DISH' AND owner_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'dish % has no tech card', NEW.id
      USING ERRCODE = '23514',
            HINT = 'Say what one portion takes off the shelf: a stock_recipe_lines row with owner_kind DISH.';
  END IF;
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS zz_dish_needs_a_tech_card ON dishes;
CREATE CONSTRAINT TRIGGER zz_dish_needs_a_tech_card
  AFTER INSERT ON dishes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION dish_needs_a_tech_card();
