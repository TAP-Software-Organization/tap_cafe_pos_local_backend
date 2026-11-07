import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/// The licence check sits in one method, and that only protects anything if
/// every new order passes through it. This fails the day someone writes a
/// second way of creating an order, which is when they need to hear about it.
describe('the one way a new order is made', () => {
  const root = join(__dirname, '..', '..');

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
    });
  }

  const NEW_ORDER = [
    /\.order\s*\.\s*(create|createMany|createManyAndReturn|upsert)\b/g,
    /\borders\s*:\s*\{\s*(create|createMany|connectOrCreate|upsert)\b/g,
    /INSERT\s+INTO\s+"?orders"?\b/gi,
  ];

  const writers = sources(root).flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    return NEW_ORDER.flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => ({ path, index: match.index })),
    );
  });

  it('has exactly one place in the whole source', () => {
    expect(writers.map((w) => w.path.slice(root.length + 1))).toEqual([
      join('modules', 'orders', 'orders.service.ts'),
    ]);
  });

  it('checks the licence in that place, before the order exists', () => {
    const text = readFileSync(writers[0].path, 'utf8');
    const start = text.lastIndexOf('private async insertNewOrder(', writers[0].index);
    const body = text.slice(start, writers[0].index);

    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('this.licence.assertNewOrdersOpen(');
  });
});
