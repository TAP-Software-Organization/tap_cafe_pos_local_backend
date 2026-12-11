import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Расул, 11 Dec 2026: гость за столом пробил на планшете «с собой» или
/// доставку. Заказ за стол не садится, но официант этого стола видит его на
/// странице стола и принимает сам, а не ждёт кассу.
describe('a takeaway put through on a table tablet', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const takeaway = (tableId: string, note?: string) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId,
        orderType: 'TAKEAWAY',
        note,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

  const fromTable = (tableId: string, status = 200) =>
    request(server())
      .get('/orders/from-table')
      .query({ tableId })
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(status);

  it('stays off the table but remembers it and says so in the note', async () => {
    const created = await takeaway(world.assignedTableId, 'без лука');
    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: created.body.id } });

    expect(row.tableId).toBeNull();
    expect(row.fromTableId).toBe(world.assignedTableId);
    expect(row.note).toMatch(/^Со стола:? .+\nбез лука$/);
  });

  it('is on the page of the table it came from, and the waiter accepts it', async () => {
    const created = await takeaway(world.assignedTableId);

    const listed = await fromTable(world.assignedTableId);
    expect(listed.body.orders.map((o: { id: string }) => o.id)).toEqual([created.body.id]);

    await request(server())
      .post(`/orders/${created.body.id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.orderStatus).not.toBe('PENDING');
    expect(row.servedBy).toBe(world.waiterId);
  });

  it('is anybody’s to take when nobody holds the table', async () => {
    const created = await takeaway(world.otherTableId);

    await fromTable(world.otherTableId);
    await request(server())
      .post(`/orders/${created.body.id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
  });

  it('is not another waiter’s when the table is held by someone else', async () => {
    const other = await fixture.prisma.user.findFirstOrThrow({ where: { id: { not: world.waiterId } } });
    await fixture.prisma.waiterTableAssignment.create({
      data: { tableId: world.otherTableId, waiterId: other.id, assignedBy: other.id },
    });
    const created = await takeaway(world.otherTableId);

    await fromTable(world.otherTableId, 403);
    await request(server())
      .post(`/orders/${created.body.id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(403);
  });

  it('leaves a table order exactly as it was', async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.tableId).toBe(world.assignedTableId);
    expect(row.fromTableId).toBeNull();
    expect((await fromTable(world.assignedTableId)).body.orders).toEqual([]);
  });
});
