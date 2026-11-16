-- Складской учёт — дело кафе, а не системы.
--
-- Правило «блюдо без техкарты не бывает» писалось для заведения, которое
-- ведёт склад: там блюдо без карты и правда ломает учёт с первого дня. Но
-- оно встало поперёк всех остальных — тех, кому нужно просто меню. Такое
-- кафе заводит новое блюдо и упирается в отказ базы, не понимая, при чём
-- тут склад, которого оно не ведёт.
--
-- Поэтому склад включается на филиале и по умолчанию выключен: система не
-- должна требовать учёта у того, кто его не просил. Кафе, которое склад
-- включит, получает правило целиком — и тогда оно осмысленно.
--
-- Выключение не трогает уже заведённые техкарты: они остаются и снова
-- начнут действовать, когда склад включат обратно.
ALTER TABLE branches
  ADD COLUMN IF NOT EXISTS stock_enabled boolean NOT NULL DEFAULT false;

-- То же правило, с одной оговоркой в начале: филиал, который склад не
-- ведёт, его и не касается.
CREATE OR REPLACE FUNCTION dish_needs_a_tech_card() RETURNS trigger AS $fn$
DECLARE
  v_origin  text := NULLIF(current_setting('sync.origin', true), '');
  v_node    text := NULLIF(current_setting('sync.node', true), '');
  v_enabled boolean;
BEGIN
  -- Пришло репликацией: судили там, где писали.
  IF v_origin IS NOT NULL AND v_origin IS DISTINCT FROM v_node THEN
    RETURN NULL;
  END IF;

  SELECT stock_enabled INTO v_enabled FROM branches WHERE id = NEW.branch_id;
  IF v_enabled IS NOT TRUE THEN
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
