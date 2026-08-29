import { compareNatural, sortByName } from './tables.service';

const rows = (...names: string[]) => names.map((name, i) => ({ id: `id-${i}`, name }));
const names = <T extends { name: string }>(list: T[]) => list.map((r) => r.name);

describe('compareNatural', () => {
  it('orders by the number, not the string', () => {
    // The reason a plain `orderBy: { name: 'asc' }` is not enough: it would
    // put Table 10 and Table 11 between Table 1 and Table 2.
    expect(names(sortByName(rows('Table 10', 'Table 2', 'Table 1', 'Table 11')))).toEqual([
      'Table 1',
      'Table 2',
      'Table 10',
      'Table 11',
    ]);
  });

  it('handles bare numeric names', () => {
    expect(names(sortByName(rows('12', '3', '1', '20')))).toEqual(['1', '3', '12', '20']);
  });

  it('keeps non-numeric names alphabetical', () => {
    expect(names(sortByName(rows('Terrace', 'Bar', 'Main hall')))).toEqual([
      'Bar',
      'Main hall',
      'Terrace',
    ]);
  });

  it('groups by prefix before number', () => {
    expect(names(sortByName(rows('Bar 2', 'Table 1', 'Bar 10', 'Table 2')))).toEqual([
      'Bar 2',
      'Bar 10',
      'Table 1',
      'Table 2',
    ]);
  });

  it('sorts Cyrillic names too', () => {
    expect(names(sortByName(rows('Стол 10', 'Стол 2', 'Стол 1')))).toEqual([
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
      { id: 'b', name: 'Table 1' },
      { id: 'a', name: 'Table 1' },
    ];
    expect(sortByName(duplicates).map((r) => r.id)).toEqual(['a', 'b']);
    expect(sortByName(sortByName(duplicates)).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('does not mutate the array it was given', () => {
    const original = rows('Table 3', 'Table 1');
    sortByName(original);
    expect(names(original)).toEqual(['Table 3', 'Table 1']);
  });
});
