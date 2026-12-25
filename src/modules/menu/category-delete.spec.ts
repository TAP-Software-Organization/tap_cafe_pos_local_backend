import { categoryIsEmpty, categoryNotEmptyMessage, planCategoryDelete, withContentsFlag } from './category-delete';

/** Что уходит вместе с категорией. Ошибка тут удаляет чужие блюда. */
describe('planCategoryDelete', () => {
  // drinks/ (tea, juice), soups, hidden
  const live = [
    { id: 'drinks', parentCategoryId: null },
    { id: 'tea', parentCategoryId: 'drinks' },
    { id: 'juice', parentCategoryId: 'drinks' },
    { id: 'soups', parentCategoryId: null },
  ];

  it('категория уходит со своими блюдами, соседние не тронуты', () => {
    const plan = planCategoryDelete(
      'tea',
      live,
      [
        { id: 'green', primary: 'tea', categoryIds: ['tea'] },
        { id: 'borsch', primary: 'soups', categoryIds: ['soups'] },
      ],
      [],
    );
    expect(plan).toEqual({ categories: ['tea'], dishes: ['green'], keptDishes: [], combos: [], keptCombos: [] });
  });

  it('папка уходит вместе с категориями внутри и всем, что в них', () => {
    const plan = planCategoryDelete(
      'drinks',
      live,
      [
        { id: 'green', primary: 'tea', categoryIds: ['tea'] },
        { id: 'apple', primary: 'juice', categoryIds: ['juice', 'tea'] },
      ],
      [{ id: 'teaSet', categoryIds: ['tea'] }],
    );
    expect(plan.categories).toEqual(['drinks', 'tea', 'juice']);
    expect(plan.dishes).toEqual(['green', 'apple']);
    expect(plan.combos).toEqual(['teaSet']);
  });

  it('блюдо, которое стоит ещё в одной категории, остаётся в ней', () => {
    const plan = planCategoryDelete(
      'tea',
      live,
      [
        { id: 'a', primary: 'tea', categoryIds: ['tea', 'soups'] },
        { id: 'b', primary: 'soups', categoryIds: ['soups', 'tea'] },
      ],
      [{ id: 'c', categoryIds: ['tea', 'soups'] }],
    );
    expect(plan.dishes).toEqual([]);
    expect(plan.keptDishes).toEqual([
      { id: 'a', primary: 'soups' },
      { id: 'b', primary: null },
    ]);
    expect(plan.keptCombos).toEqual([{ id: 'c', primary: null }]);
  });

  it('связь с уже удалённой категорией блюдо не держит', () => {
    const plan = planCategoryDelete('tea', live, [{ id: 'a', primary: 'tea', categoryIds: ['tea', 'long-gone'] }], []);
    expect(plan.dishes).toEqual(['a']);
  });

  it('главная категория уходит, а экран блюдо в ней и не показывал: меняется только она', () => {
    const plan = planCategoryDelete('tea', live, [{ id: 'a', primary: 'tea', categoryIds: ['soups'] }], []);
    expect(plan.dishes).toEqual([]);
    expect(plan.keptDishes).toEqual([{ id: 'a', primary: 'soups' }]);
  });

  it('пустая — только сама категория; иначе отказ говорит, что внутри', () => {
    expect(categoryIsEmpty(planCategoryDelete('soups', live, [], []))).toBe(true);
    const full = planCategoryDelete('drinks', live, [{ id: 'green', primary: 'tea', categoryIds: ['tea'] }], []);
    expect(categoryIsEmpty(full)).toBe(false);
    expect(categoryNotEmptyMessage(full)).toContain('категорий — 2, блюд — 1');
  });

  it('клиент, который о содержимом не знает, отличим от ответа «нет»', () => {
    expect([withContentsFlag('true'), withContentsFlag('false'), withContentsFlag(undefined)]).toEqual([true, false, undefined]);
  });
});
