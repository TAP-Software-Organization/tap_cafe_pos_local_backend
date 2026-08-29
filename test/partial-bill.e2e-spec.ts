import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A table splitting the bill: the cashier picks which dishes go on this
/// paper, and the rest stays on the order for the next one.
///
/// The order itself is untouched — one order, one running `amountPaid`. What a
/// partial bill produces is a figure to ask for, kept on the order so the
/// payment screen offers it instead of the whole remainder.
describe('billing part of an order', () => {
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

  const server = () => fixture.app.getHttpServer();

  /// Two lines: 2 of the seed dish, and 1 of the other one.
  async function order(): Promise<{
    id: string;
    items: { id: string; quantity: number; unitPrice: number }[];
    total: number;
  }> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
          { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
        ],
      })
      .expect(201);

    return {
      id: res.body.id as string,
      items: (res.body.items as Record<string, unknown>[]).map((i) => ({
        id: i.id as string,
        quantity: Number(i.quantity),
        unitPrice: Number(i.unitPrice),
      })),
      total: Number(res.body.total),
    };
  }

  const bill = (orderId: string, body: Record<string, unknown> = {}) =>
    request(server())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('with no selection, bills the whole order as before', async () => {
    const o = await order();

    await bill(o.id).expect(201);

    const after = await reload(o.id);
    expect(after.billRequestedAt).not.toBeNull();
    expect(Number(after.billAmount)).toBeCloseTo(o.total, 2);
  });

  it('bills only the chosen lines', async () => {
    const o = await order();
    const [first] = o.items;

    await bill(o.id, {
      lines: [{ itemId: first.id, quantity: first.quantity }],
    }).expect(201);

    const after = await reload(o.id);
    expect(Number(after.billAmount)).toBeLessThan(o.total);
    expect(Number(after.billAmount)).toBeGreaterThan(0);
  });

  it('bills part of a line — two of the three coffees', async () => {
    // A line of two, billed one at a time.
    const o = await order();
    const twoOf = o.items.find((i) => i.quantity === 2)!;

    await bill(o.id, { lines: [{ itemId: twoOf.id, quantity: 1 }] }).expect(201);
    const one = Number((await reload(o.id)).billAmount);

    await bill(o.id, { lines: [{ itemId: twoOf.id, quantity: 2 }] }).expect(201);
    const two = Number((await reload(o.id)).billAmount);

    expect(two).toBeCloseTo(one * 2, 1);
  });

  it('the order itself is untouched by a partial bill', async () => {
    // One order, one running total: the paper is a figure to ask for, not a
    // second order.
    const o = await order();
    const [first] = o.items;

    await bill(o.id, { lines: [{ itemId: first.id, quantity: 1 }] }).expect(201);

    const after = await reload(o.id);
    expect(Number(after.total)).toBeCloseTo(o.total, 2);
    expect(after.orderStatus).not.toBe('CLOSED');
  });

  it('the parts add up to the whole', async () => {
    const o = await order();
    const [a, b] = o.items;

    await bill(o.id, { lines: [{ itemId: a.id, quantity: a.quantity }] });
    const first = Number((await reload(o.id)).billAmount);
    await bill(o.id, { lines: [{ itemId: b.id, quantity: b.quantity }] });
    const second = Number((await reload(o.id)).billAmount);

    expect(first + second).toBeCloseTo(o.total, 1);
  });

  it('the service charge follows this bill\'s own food', async () => {
    const o = await order();
    const [first] = o.items;

    await bill(o.id, { lines: [{ itemId: first.id, quantity: 1 }] }).expect(201);
    const partial = Number((await reload(o.id)).billAmount);

    // One dish at unit price, plus whatever percent the branch charges — so
    // never below the food itself and never above the order.
    expect(partial).toBeGreaterThanOrEqual(first.unitPrice);
    expect(partial).toBeLessThan(o.total);
  });

  describe('paying against it', () => {
    it('the figure can be taken and leaves the rest owed', async () => {
      const o = await order();
      const [first] = o.items;
      await bill(o.id, {
        lines: [{ itemId: first.id, quantity: first.quantity }],
      }).expect(201);
      const asked = Number((await reload(o.id)).billAmount);

      await request(server())
        .post(`/orders/${o.id}/payments`)
        .set('Authorization', `Bearer ${token}`)
        .send({ type: 'CASH', amount: asked })
        .expect(201);

      const after = await reload(o.id);
      expect(after.orderStatus).not.toBe('CLOSED');
      expect(Number(after.total) - Number(after.amountPaid)).toBeGreaterThan(0);
    });
  });

  describe('asking for the rest afterwards', () => {
    const billed = async (orderId: string) => {
      const items = await fixture.prisma.orderItem.findMany({
        where: { orderId },
        orderBy: { sortOrder: 'asc' },
        select: { billedQuantity: true },
      });
      return items.map((i) => i.billedQuantity);
    };

    it('remembers how much of each line has been on paper', async () => {
      const o = await order();
      const [first] = o.items;

      await bill(o.id, { lines: [{ itemId: first.id, quantity: 1 }] }).expect(201);

      expect(await billed(o.id)).toEqual([1, 0]);
    });

    it('the rest can be billed on a second paper', async () => {
      // The guest paid for the first round, ate on, and now wants the rest.
      const o = await order();
      const [a, b] = o.items;

      await bill(o.id, { lines: [{ itemId: a.id, quantity: a.quantity }] }).expect(201);
      await bill(o.id, { lines: [{ itemId: b.id, quantity: b.quantity }] }).expect(201);

      expect(await billed(o.id)).toEqual([a.quantity, b.quantity]);
    });

    it('a reprint of the same dishes does not count them twice', async () => {
      const o = await order();
      const twoOf = o.items.find((i) => i.quantity === 2)!;

      await bill(o.id, { lines: [{ itemId: twoOf.id, quantity: 2 }] }).expect(201);
      await bill(o.id, { lines: [{ itemId: twoOf.id, quantity: 2 }] }).expect(201);

      const after = await fixture.prisma.orderItem.findUniqueOrThrow({
        where: { id: twoOf.id },
      });
      expect(after.billedQuantity).toBe(2);
    });

    it('billing the whole order marks all of it billed', async () => {
      const o = await order();

      await bill(o.id).expect(201);

      expect(await billed(o.id)).toEqual(o.items.map((i) => i.quantity));
    });

    it('a dish added after the bill is not billed yet', async () => {
      // The paper was voided by the new dish; what was on it still was.
      const o = await order();
      await bill(o.id).expect(201);

      await request(server())
        .post(`/orders/${o.id}/items`)
        .set('Authorization', `Bearer ${token}`)
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
        .expect(201);

      const rest = await billed(o.id);
      expect(rest[rest.length - 1]).toBe(0);
    });

    it('the apps can read it off the order', async () => {
      const o = await order();
      const [first] = o.items;
      await bill(o.id, { lines: [{ itemId: first.id, quantity: 1 }] }).expect(201);

      const res = await request(server())
        .get(`/orders/${o.id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      const quantities = (res.body.items as Record<string, unknown>[]).map(
        (i) => i.billedQuantity,
      );
      expect(quantities).toEqual([1, 0]);
    });
  });

  describe('when the order changes underneath', () => {
    it('a new dish voids the paper and the figure with it', async () => {
      const o = await order();
      await bill(o.id).expect(201);
      expect((await reload(o.id)).billAmount).not.toBeNull();

      await request(server())
        .post(`/orders/${o.id}/items`)
        .set('Authorization', `Bearer ${token}`)
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
        .expect(201);

      const after = await reload(o.id);
      expect(after.billRequestedAt).toBeNull();
      expect(after.billAmount).toBeNull();
    });
  });

  describe('guards', () => {
    it('refuses a dish that is not on this order', async () => {
      const o = await order();
      await bill(o.id, {
        lines: [
          { itemId: '11111111-1111-4111-8111-111111111111', quantity: 1 },
        ],
      }).expect(400);
    });

    it('refuses more of a dish than the order holds', async () => {
      const o = await order();
      const [first] = o.items;

      const res = await bill(o.id, {
        lines: [{ itemId: first.id, quantity: first.quantity + 1 }],
      }).expect(400);
      expect(res.body.message).toMatch(/only/i);
    });

    it('refuses the same dish listed twice', async () => {
      const o = await order();
      const [first] = o.items;

      await bill(o.id, {
        lines: [
          { itemId: first.id, quantity: 1 },
          { itemId: first.id, quantity: 1 },
        ],
      }).expect(400);
    });

    it('refuses a quantity of zero', async () => {
      const o = await order();
      const [first] = o.items;
      await bill(o.id, {
        lines: [{ itemId: first.id, quantity: 0 }],
      }).expect(400);
    });
  });
});
