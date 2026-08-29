import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A bill can be closed without the money all coming in — the owner ate on the
/// house, a guest walked out, a complaint was settled by waiving the food.
///
/// That used to be silent: the order went CLOSED with `amountPaid` short of
/// the total and nothing said why, so the difference vanished between the till
/// and the books. It is a named act now.
describe('closing a bill short', () => {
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

  /// An order for a round 100.00, so the arithmetic reads.
  async function bill(): Promise<{ id: string; total: number }> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
      })
      .expect(201);
    return { id: res.body.id as string, total: Number(res.body.total) };
  }

  const pay = (orderId: string, body: Record<string, unknown>) =>
    request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const close = (orderId: string, body: Record<string, unknown> = {}) =>
    request(server())
      .post(`/orders/${orderId}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('refuses to close a short bill without a reason', async () => {
    const { id } = await bill();

    const res = await close(id).expect(400);
    expect(res.body.message).toMatch(/short/i);

    expect((await reload(id)).orderStatus).not.toBe('CLOSED');
  });

  it('names the shortfall in the refusal', async () => {
    // The cashier should not have to work out what is missing.
    const { id, total } = await bill();
    await pay(id, { type: 'CASH', amount: 40 }).expect(201);

    const res = await close(id).expect(400);
    expect(res.body.message).toContain((total - 40).toFixed(2));
  });

  it('closes with a reason and records what was written off', async () => {
    const { id, total } = await bill();
    await pay(id, { type: 'CASH', amount: 40 }).expect(201);

    await close(id, { writeOffReason: 'Админ ресторана поел в долг' }).expect(
      201,
    );

    const order = await reload(id);
    expect(order.orderStatus).toBe('CLOSED');
    expect(Number(order.writeOffAmount)).toBeCloseTo(total - 40, 2);
    expect(order.writeOffReason).toBe('Админ ресторана поел в долг');
    expect(order.writeOffBy).toBe(world.cashierCtx.userId);
    expect(order.writeOffAt).not.toBeNull();
  });

  it('writes off the whole bill when nothing was paid', async () => {
    const { id, total } = await bill();

    await close(id, { writeOffReason: 'На дом, по распоряжению' }).expect(201);

    const order = await reload(id);
    expect(Number(order.writeOffAmount)).toBeCloseTo(total, 2);
    expect(Number(order.amountPaid)).toBe(0);
  });

  it('what was paid stays paid — a write-off is not a refund', async () => {
    const { id } = await bill();
    await pay(id, { type: 'CARD', amount: 40 }).expect(201);

    await close(id, { writeOffReason: 'Гость ушёл' }).expect(201);

    const order = await reload(id);
    expect(Number(order.amountPaid)).toBeCloseTo(40, 2);
  });

  it('frees the table', async () => {
    const { id } = await bill();
    await close(id, { writeOffReason: 'Гость ушёл' }).expect(201);

    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('FREE');
  });

  describe('a bill that owes nothing', () => {
    it('closes with no reason at all', async () => {
      const { id, total } = await bill();
      await pay(id, { type: 'CASH', amount: total }).expect(201);

      // Paying the last of it already closes the order, so closing again is
      // refused — but as "already closed", not as a missing reason.
      const res = await close(id).expect(400);
      expect(res.body.message).toMatch(/already/i);
    });

    it('refuses a reason when there is nothing to write off', async () => {
      // Otherwise a phantom loss lands in the books on a bill that was paid.
      const { id, total } = await bill();
      await pay(id, { type: 'CASH', amount: total - 10 }).expect(201);
      await pay(id, { type: 'CASH', amount: 10 }).expect(201);

      await close(id, { writeOffReason: 'Просто так' }).expect(400);
    });

    it('leaves the write-off empty on an ordinary paid order', async () => {
      const { id, total } = await bill();
      await pay(id, { type: 'CASH', amount: total }).expect(201);

      const order = await reload(id);
      expect(Number(order.writeOffAmount)).toBe(0);
      expect(order.writeOffReason).toBeNull();
    });
  });

  describe('guards', () => {
    it('refuses a reason shorter than a reason', async () => {
      const { id } = await bill();
      await close(id, { writeOffReason: 'x' }).expect(400);
    });

    it('refuses to close an order twice', async () => {
      const { id } = await bill();
      await close(id, { writeOffReason: 'Гость ушёл' }).expect(201);
      await close(id, { writeOffReason: 'Ещё раз' }).expect(400);
    });

    it('a cancelled order cannot be written off', async () => {
      const { id } = await bill();
      await request(server())
        .post(`/orders/${id}/cancel`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'test' })
        .expect(201);

      await close(id, { writeOffReason: 'Гость ушёл' }).expect(400);
    });
  });
});
