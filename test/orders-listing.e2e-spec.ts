import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Paging and search. These moved to the server precisely because filtering
/// the page in hand cannot find a match on another one, so the thing worth
/// proving is that a query reaches past the current page.
describe('order listing', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const list = (query = '') =>
    request(fixture.app.getHttpServer())
      .get(`/orders${query}`)
      .set('Authorization', `Bearer ${token}`);

  /// Takeaway keeps the "one active order per table" rule out of the way when
  /// a test just needs many orders.
  async function createTakeaways(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await request(fixture.app.getHttpServer())
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'TAKEAWAY',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
    }
  }

  it('pages the results and reports the totals', async () => {
    await createTakeaways(7);

    const first = await list('?limit=3&page=1').expect(200);
    expect(first.body.items).toHaveLength(3);
    expect(first.body.total).toBe(7);
    expect(first.body.totalPages).toBe(3);

    const last = await list('?limit=3&page=3').expect(200);
    expect(last.body.items).toHaveLength(1);
  });

  it('hands back the last page when asked past the end', async () => {
    // The list refreshes on every realtime event, so a cashier on the last
    // page can have it disappear under them — an empty screen would read as
    // "no orders" rather than "you drifted off the end".
    await createTakeaways(4);

    const res = await list('?limit=2&page=99').expect(200);

    expect(res.body.page).toBe(2);
    expect(res.body.items).toHaveLength(2);
  });

  it('returns newest first', async () => {
    await createTakeaways(3);

    const res = await list().expect(200);
    const numbers = res.body.items.map((o: { orderNumber: number }) => o.orderNumber);

    expect(numbers).toEqual([...numbers].sort((a, b) => b - a));
  });

  describe('search', () => {
    beforeEach(async () => {
      await request(fixture.app.getHttpServer())
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          customerName: 'Aygul',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      await createTakeaways(2);
    });

    it('finds an order by the table it sits on', async () => {
      const res = await list('?search=Table 1').expect(200);

      expect(res.body.total).toBe(1);
      expect(res.body.items[0].table.name).toBe('Table 1');
    });

    it('finds orders by a dish on them', async () => {
      const res = await list('?search=Latte').expect(200);

      expect(res.body.total).toBe(3);
    });

    it('matches part of a name, ignoring case', async () => {
      const res = await list('?search=lat').expect(200);

      expect(res.body.total).toBe(3);
    });

    it('finds an order by its number', async () => {
      const res = await list('?search=1').expect(200);

      expect(res.body.items.some((o: { orderNumber: number }) => o.orderNumber === 1)).toBe(
        true,
      );
    });

    it('finds an order by the short number printed on its ticket', async () => {
      // The shift has run past a hundred: the next order is #104 in the
      // books and #4 on paper. A cashier types what the guest says.
      await fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { lastOrderNumber: 103 },
      });
      await createTakeaways(1);

      const short = await list('?search=4').expect(200);
      const numbers = short.body.items.map((o: { orderNumber: number }) => o.orderNumber);
      expect(numbers).toContain(104);

      const full = await list('?search=104').expect(200);
      expect(full.body.total).toBe(1);
      expect(full.body.items[0].orderNumber).toBe(104);
    });

    it('lists the newest of several orders sharing a short number first', async () => {
      // #3 is taken by the seeded takeaway; push the shift on to make 103.
      await fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { lastOrderNumber: 102 },
      });
      await createTakeaways(1);

      const res = await list('?search=3').expect(200);
      const numbers = res.body.items.map((o: { orderNumber: number }) => o.orderNumber);
      expect(numbers.slice(0, 2)).toEqual([103, 3]);
    });

    it('finds an order by the customer', async () => {
      const res = await list('?search=Aygul').expect(200);

      expect(res.body.total).toBe(1);
    });

    it('reaches orders that are not on the first page', async () => {
      // The whole reason search moved to the server.
      const res = await list('?search=Aygul&limit=1').expect(200);

      expect(res.body.total).toBe(1);
      expect(res.body.items[0].customerName).toBe('Aygul');
    });

    it('returns an empty page for a term nothing matches', async () => {
      const res = await list('?search=nothing-matches-this').expect(200);

      expect(res.body.total).toBe(0);
      expect(res.body.totalPages).toBe(1);
    });
  });

  describe('filters', () => {
    it('narrows by status', async () => {
      await createTakeaways(2);
      const res = await list('?status=OPEN').expect(200);

      expect(res.body.total).toBe(2);
    });

    it('accepts PENDING, which the DTO used to reject', async () => {
      await list('?status=PENDING').expect(200);
    });

    it('refuses a status that is not in the enum', async () => {
      // PAID was dropped when paying started closing the order outright.
      await list('?status=PAID').expect(400);
    });

    it('refuses a page size beyond the cap', async () => {
      await list('?limit=5000').expect(400);
    });
  });

  /// "Still going" is the question a cashier scanning the day asks, and it
  /// is not one status: an order can be OPEN, SENT_TO_KITCHEN, COOKING,
  /// READY or OUT_FOR_DELIVERY and be equally live. Filtering by
  /// `status=OPEN` to mean that hides everything the kitchen has picked up.
  describe('the orders that are still going', () => {
    async function threeOrders(): Promise<void> {
      await createTakeaways(3);
      const all = await fixture.prisma.order.findMany({
        orderBy: { orderNumber: 'asc' },
        select: { id: true },
      });
      await fixture.prisma.order.update({
        where: { id: all[0].id },
        data: { orderStatus: 'COOKING' },
      });
      await fixture.prisma.order.update({
        where: { id: all[1].id },
        data: { orderStatus: 'CLOSED' },
      });
      await fixture.prisma.order.update({
        where: { id: all[2].id },
        data: { orderStatus: 'CANCELLED' },
      });
    }

    it('keeps everything the kitchen still has', async () => {
      await threeOrders();

      const res = await list('?live=true').expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].orderStatus).toBe('COOKING');
    });

    it('a named status still wins, because it was the one asked for', async () => {
      await threeOrders();

      const res = await list('?live=true&status=CLOSED').expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].orderStatus).toBe('CLOSED');
    });

    it('without it, the list is still everything', async () => {
      await threeOrders();

      const res = await list().expect(200);

      expect(res.body.items).toHaveLength(3);
    });
  });
});
