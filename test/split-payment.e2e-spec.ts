import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A bill can be settled in more than one go — half in cash, half on a card —
/// which is what a table of two splitting the bill actually does. Each capture
/// is its own row; the order closes when they add up to the total.
describe('paying a bill in parts', () => {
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

  /// An order for a round 100.00, so the arithmetic in these tests is
  /// readable rather than being an artefact of the seed price.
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

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { payments: true },
    });

  it('a single full payment closes the order', async () => {
    const { id, total } = await bill();

    await pay(id, { type: 'CASH', amount: total }).expect(201);

    const order = await reload(id);
    expect(order.orderStatus).toBe('CLOSED');
    expect(Number(order.amountPaid)).toBeCloseTo(total, 2);
  });

  it('half in cash leaves the order open and the rest owed', async () => {
    const { id, total } = await bill();
    const half = Number((total / 2).toFixed(2));

    await pay(id, { type: 'CASH', amount: half }).expect(201);

    const order = await reload(id);
    expect(order.orderStatus).not.toBe('CLOSED');
    expect(Number(order.amountPaid)).toBeCloseTo(half, 2);
  });

  it('the other half on a card closes it', async () => {
    const { id, total } = await bill();
    const half = Number((total / 2).toFixed(2));

    await pay(id, { type: 'CASH', amount: half }).expect(201);
    await pay(id, {
      type: 'CARD',
      amount: Number((total - half).toFixed(2)),
      cardLastFour: '4242',
    }).expect(201);

    const order = await reload(id);
    expect(order.orderStatus).toBe('CLOSED');
    expect(Number(order.amountPaid)).toBeCloseTo(total, 2);
  });

  it('both parts are kept as separate rows', async () => {
    // The shift report is built from these, so a split has to stay two
    // payments rather than being merged into one.
    const { id, total } = await bill();
    const half = Number((total / 2).toFixed(2));

    await pay(id, { type: 'CASH', amount: half }).expect(201);
    await pay(id, {
      type: 'CARD',
      amount: Number((total - half).toFixed(2)),
      cardLastFour: '4242',
    }).expect(201);

    const order = await reload(id);
    expect(order.payments).toHaveLength(2);
    expect(order.payments.map((p) => p.type).sort()).toEqual(['CARD', 'CASH']);
    expect(order.payments.find((p) => p.type === 'CARD')?.cardLastFour).toBe(
      '4242',
    );
  });

  it('a bill can be settled in more than two goes', async () => {
    const { id, total } = await bill();
    const third = Number((total / 4).toFixed(2));

    await pay(id, { type: 'CASH', amount: third }).expect(201);
    await pay(id, { type: 'CARD', amount: third }).expect(201);
    expect((await reload(id)).orderStatus).not.toBe('CLOSED');

    await pay(id, {
      type: 'CASH',
      amount: Number((total - third * 2).toFixed(2)),
    }).expect(201);
    expect((await reload(id)).orderStatus).toBe('CLOSED');
  });

  describe('guards', () => {
    it('refuses to take more than is owed', async () => {
      // Otherwise the shift reports more money taken than was ever charged.
      const { id, total } = await bill();
      await pay(id, { type: 'CASH', amount: total + 10 }).expect(400);
    });

    it('refuses to take more than the remainder after a part payment', async () => {
      const { id, total } = await bill();
      const half = Number((total / 2).toFixed(2));

      await pay(id, { type: 'CASH', amount: half }).expect(201);
      await pay(id, { type: 'CARD', amount: total }).expect(400);
    });

    it('refuses a payment on an order already settled', async () => {
      const { id, total } = await bill();
      await pay(id, { type: 'CASH', amount: total }).expect(201);
      await pay(id, { type: 'CASH', amount: 1 }).expect(400);
    });

    it('a rejected overpayment leaves the bill untouched', async () => {
      const { id, total } = await bill();
      const half = Number((total / 2).toFixed(2));

      await pay(id, { type: 'CASH', amount: half }).expect(201);
      await pay(id, { type: 'CASH', amount: total }).expect(400);

      const order = await reload(id);
      expect(Number(order.amountPaid)).toBeCloseTo(half, 2);
      expect(order.payments).toHaveLength(1);
    });
  });

  describe('cash and change', () => {
    it('change is what was handed over minus what was applied', async () => {
      const { id, total } = await bill();
      const half = Number((total / 2).toFixed(2));

      await pay(id, {
        type: 'CASH',
        amount: half,
        givenAmount: half + 20,
      }).expect(201);

      const payment = (await reload(id)).payments[0];
      expect(Number(payment.changeAmount)).toBeCloseTo(20, 2);
      // Only the applied amount reaches the bill; the change is not revenue.
      expect(Number((await reload(id)).amountPaid)).toBeCloseTo(half, 2);
    });

    it('handing over less than the amount is refused', async () => {
      const { id, total } = await bill();
      await pay(id, {
        type: 'CASH',
        amount: total,
        givenAmount: total - 5,
      }).expect(400);
    });

    it('a card payment records no change', async () => {
      const { id, total } = await bill();
      await pay(id, { type: 'CARD', amount: total }).expect(201);

      expect(Number((await reload(id)).payments[0].changeAmount)).toBe(0);
    });
  });

  it('the table is freed once the last part is taken', async () => {
    const { id, total } = await bill();
    const half = Number((total / 2).toFixed(2));

    await pay(id, { type: 'CASH', amount: half }).expect(201);
    let table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('OCCUPIED');

    await pay(id, {
      type: 'CARD',
      amount: Number((total - half).toFixed(2)),
    }).expect(201);
    table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('FREE');
  });
});
