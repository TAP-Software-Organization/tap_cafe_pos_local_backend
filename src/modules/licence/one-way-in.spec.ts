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

  // Two places since the order split (6 Dec 2026): a new order, and the part
  // of an order split off into a new one. Both live in OrdersService.
  it('lives only in OrdersService: new order and split', () => {
    expect(writers.map((w) => w.path.slice(root.length + 1))).toEqual([
      join('modules', 'orders', 'orders.service.ts'),
      join('modules', 'orders', 'orders.service.ts'),
    ]);
  });

  it('checks the licence in each place, before the order exists', () => {
    for (const writer of writers) {
      const text = readFileSync(writer.path, 'utf8');
      const start = Math.max(
        text.lastIndexOf('private async insertNewOrder(', writer.index),
        text.lastIndexOf('async splitOrder(', writer.index),
      );
      const body = text.slice(start, writer.index);

      expect(start).toBeGreaterThan(-1);
      expect(body).toContain('this.licence.assertNewOrdersOpen(');
    }
  });
});
