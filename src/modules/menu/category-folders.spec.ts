import { planFolders, FolderRow } from './category-folders';

/**
 * Третье правило папок: наверху либо все, либо никто.
 *
 * Пока папок нет, все категории живут верхним уровнем — так у большинства
 * кафе, и это нормально. Но стоит завести первую папку, и наверху не должно
 * остаться ни одной категории: меню наполовину разложенное читается хуже
 * плоского, гость видит две папки и россыпь разделов рядом и не понимает,
 * по какому принципу его просят искать.
 *
 * Здесь проверяется решение, а не запись: что сметать, когда заводить
 * «Другие» и когда её распускать. Ошибка тут стоит дорого — правило правит
 * чужое меню само, без спроса.
 */
describe('planFolders', () => {
  const cat = (id: string, parent: string | null = null): FolderRow => ({
    id,
    parentCategoryId: parent,
    isOthers: false,
  });
  const others = (id: string, parent: string | null = null): FolderRow => ({
    id,
    parentCategoryId: parent,
    isOthers: true,
  });

  it('плоское меню оставляет плоским', () => {
    // Папок нет — трогать нечего, и это самый частый случай.
    const plan = planFolders([cat('a'), cat('b'), cat('c')]);

    expect(plan.sweep).toEqual([]);
    expect(plan.others).toBe('keep');
  });

  it('первая папка уводит всех оставшихся в «Другие»', () => {
    // «drinks» стала папкой: в неё положили «tea». «food» и «salad» остались
    // наверху — им там больше не место.
    const plan = planFolders([
      cat('drinks'),
      cat('tea', 'drinks'),
      cat('food'),
      cat('salad'),
    ]);

    expect(plan.sweep).toEqual(['food', 'salad']);
    expect(plan.others).toBe('keep');
  });

  it('сама папка наверху остаётся папкой, а не уезжает в «Другие»', () => {
    const plan = planFolders([
      cat('drinks'),
      cat('tea', 'drinks'),
      cat('sweets'),
      cat('cake', 'sweets'),
    ]);

    expect(plan.sweep).toEqual([]);
  });

  it('новая категория наверху доезжает в уже существующую «Другие»', () => {
    // Второй «Другие» заводить нельзя: свалка должна быть одна.
    const plan = planFolders([
      cat('drinks'),
      cat('tea', 'drinks'),
      others('misc'),
      cat('food', 'misc'),
      cat('fresh'),
    ]);

    expect(plan.sweep).toEqual(['fresh']);
    expect(plan.others).toBe('keep');
  });

  it('«Другие» сама себя не удерживает', () => {
    // Настоящих папок не осталось: «Другие» — единственная, и держать меню
    // одной папкой на всё бессмысленно. Её дети возвращаются наверх.
    const plan = planFolders([others('misc'), cat('food', 'misc'), cat('tea', 'misc')]);

    expect(plan.others).toBe('dissolve');
    expect(plan.sweep).toEqual([]);
  });

  it('опустевшая «Другие» убирается', () => {
    // Кафе разложило всё по своим папкам — свалка больше не нужна.
    const plan = planFolders([
      cat('drinks'),
      cat('tea', 'drinks'),
      cat('sweets'),
      cat('cake', 'sweets'),
      others('misc'),
    ]);

    expect(plan.others).toBe('empty');
    expect(plan.sweep).toEqual([]);
  });

  it('пустая «Другие» при появившихся бездомных не удаляется, а наполняется', () => {
    const plan = planFolders([
      cat('drinks'),
      cat('tea', 'drinks'),
      others('misc'),
      cat('fresh'),
    ]);

    expect(plan.sweep).toEqual(['fresh']);
    expect(plan.others).toBe('keep');
  });

  it('пустое меню не ломает правило', () => {
    expect(planFolders([])).toEqual({ sweep: [], others: 'keep' });
  });
});
