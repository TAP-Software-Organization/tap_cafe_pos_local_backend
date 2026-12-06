import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Правка Lounge Bar (6 дек 2026): в карточке заказа видно, кто добавил
/// каждый подзаказ и кто закрыл заказ. Колонки `added_by` / `closed_by`
/// синкаются; API отдаёт имена (`addedByName`, `closedByName`).
describe('who added a round and who closed the order', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let waiter: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    waiter = fixture.tokenFor(world.waiterCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => (req: request.Test) => req.set('Authorization', `Bearer ${token}`);
  const dish = (quantity = 1) => ({ itemType: 'DISH', dishId: world.dishId, quantity });

  type Line = { id: string; roundNumber: number; addedBy: string | null; addedByName: string | null };
  type OrderBody = {
    id: string;
    total: string;
    closedBy: string | null;
    closedByName: string | null;
    items: Line[];
  };

  const getOrder = async (id: string) =>
    (await as(cashier)(request(server()).get(`/orders/${id}`)).expect(200)).body as OrderBody;

  it('saves the author of every round and the one who closed the order', async () => {
    // Первый подзаказ — официант.
    const opened = await as(waiter)(request(server()).post('/orders'))
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [dish(1)] })
      .expect(201);
    const id = opened.body.id as string;
    await as(cashier)(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);

    // Второй — кассир.
    await as(cashier)(request(server()).post(`/orders/${id}/items`))
      .send(dish(2))
      .expect(201);

    const rows = await fixture.prisma.orderItem.findMany({ where: { orderId: id } });
    const byRound = new Map(rows.map((r) => [r.roundNumber, r.addedBy]));
    expect(byRound.get(1)).toBe(world.waiterCtx.userId);
    expect(byRound.get(2)).toBe(world.cashierCtx.userId);

    const live = await getOrder(id);
    const name = (round: number) => live.items.find((i) => i.roundNumber === round)!.addedByName;
    expect(name(1)).toBe('Waiter');
    expect(name(2)).toBe('Cashier');
    expect(live.closedBy).toBeNull();
    expect(live.closedByName).toBeNull();

    // Кассир принимает оплату — заказ закрывается.
    await as(cashier)(request(server()).post(`/orders/${id}/payments`))
      .send({ type: 'CASH', amount: Number(live.total) })
      .expect(201);

    const closed = await fixture.prisma.order.findUniqueOrThrow({ where: { id } });
    expect(closed.orderStatus).toBe('CLOSED');
    expect(closed.closedBy).toBe(world.cashierCtx.userId);
    expect((await getOrder(id)).closedByName).toBe('Cashier');
  });

  it('shows no names on rows taken before the columns existed', async () => {
    const opened = await as(cashier)(request(server()).post('/orders'))
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [dish(1)] })
      .expect(201);
    const id = opened.body.id as string;
    await fixture.prisma.orderItem.updateMany({ where: { orderId: id }, data: { addedBy: null } });

    const order = await getOrder(id);
    expect(order.items[0].addedByName).toBeNull();
    expect(order.closedByName).toBeNull();
  });

  it('a guest-tablet round has no staff author', async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({ tableId: world.assignedTableId, items: [dish(1)] })
      .expect(201);
    const row = await fixture.prisma.orderItem.findFirstOrThrow({
      where: { orderId: created.body.id as string },
    });
    expect(row.addedBy).toBeNull();
  });
});
