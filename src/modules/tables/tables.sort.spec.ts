import { compareNatural, inPlaceOrder, nextPlace, placesFor } from './floor-lists';

const rows = (...names: string[]) => names.map((name, i) => ({ id: `id-${i}`, name, sortOrder: 0 }));
const names = <T extends { name: string }>(list: T[]) => list.map((r) => r.name);

describe('compareNatural', () => {
  it('orders by the number, not the string', () => {
    // The reason a plain `orderBy: { name: 'asc' }` is not enough: it would
    // put Table 10 and Table 11 between Table 1 and Table 2.
    expect(names(inPlaceOrder(rows('Table 10', 'Table 2', 'Table 1', 'Table 11')))).toEqual([
      'Table 1',
      'Table 2',
      'Table 10',
      'Table 11',
    ]);
  });

  it('handles bare numeric names', () => {
    expect(names(inPlaceOrder(rows('12', '3', '1', '20')))).toEqual(['1', '3', '12', '20']);
  });

  it('keeps non-numeric names alphabetical', () => {
    expect(names(inPlaceOrder(rows('Terrace', 'Bar', 'Main hall')))).toEqual([
      'Bar',
      'Main hall',
      'Terrace',
    ]);
  });

  it('groups by prefix before number', () => {
    expect(names(inPlaceOrder(rows('Bar 2', 'Table 1', 'Bar 10', 'Table 2')))).toEqual([
      'Bar 2',
      'Bar 10',
      'Table 1',
      'Table 2',
    ]);
  });

  it('sorts Cyrillic names too', () => {
    expect(names(inPlaceOrder(rows('Стол 10', 'Стол 2', 'Стол 1')))).toEqual([
      'Стол 1',
      'Стол 2',
      'Стол 10',
    ]);
  });

  it('is case-insensitive', () => {
    expect(compareNatural('table 1', 'Table 1')).toBe(0);
  });

  it('breaks ties on id so the order never drifts between requests', () => {
    // Two tables may legitimately share a name across halls. Without the id
    // tiebreak Postgres heap order decides, and an UPDATE reshuffles the list.
    const duplicates = [
      { id: 'b', name: 'Table 1', sortOrder: 0 },
      { id: 'a', name: 'Table 1', sortOrder: 0 },
    ];
    expect(inPlaceOrder(duplicates).map((r) => r.id)).toEqual(['a', 'b']);
    expect(inPlaceOrder(inPlaceOrder(duplicates)).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('does not mutate the array it was given', () => {
    const original = rows('Table 3', 'Table 1');
    inPlaceOrder(original);
    expect(names(original)).toEqual(['Table 3', 'Table 1']);
  });
});

describe('место, поставленное перетаскиванием', () => {
  const at = (name: string, sortOrder: number) => ({ id: name, name, sortOrder });

  it('идёт раньше имени', () => {
    expect(names(inPlaceOrder([at('Бар', 3), at('Терраса', 1), at('Зал', 2)]))).toEqual([
      'Терраса',
      'Зал',
      'Бар',
    ]);
  });

  it('считается и с нуля: первый стол Байхана остаётся первым', () => {
    expect(names(inPlaceOrder([at('3', 2), at('1', 0), at('2', 1)]))).toEqual(['1', '2', '3']);
  });

  it('новому достаётся последнее, а где не расставляли — ноль', () => {
    expect(nextPlace([at('1', 0), at('2', 1)])).toBe(2);
    expect(nextPlace([at('1', 0), at('2', 0)])).toBe(0);
    expect(nextPlace([])).toBe(0);
  });
});

describe('placesFor', () => {
  const at = (name: string, sortOrder: number) => ({ id: name, name, sortOrder });
  const rows = [at('a', 0), at('b', 0), at('c', 0)];

  it('ставит названные по порядку', () => {
    expect(placesFor(rows, ['c', 'a', 'b'])).toEqual([
      { id: 'c', sortOrder: 1 },
      { id: 'a', sortOrder: 2 },
      { id: 'b', sortOrder: 3 },
    ]);
  });

  it('повтор того же запроса не пишет ничего', () => {
    expect(placesFor([at('a', 2), at('b', 3), at('c', 1)], ['c', 'a', 'b'])).toEqual([]);
  });

  it('чужие, удалённые и повторённые id пропускает, неназванные оставляет в конце', () => {
    expect(placesFor(rows, ['c', 'нет такого', 'c'])).toEqual([
      { id: 'c', sortOrder: 1 },
      { id: 'a', sortOrder: 2 },
      { id: 'b', sortOrder: 3 },
    ]);
  });
});
