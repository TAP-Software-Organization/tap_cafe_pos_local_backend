import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Which room the table is in.
///
/// The ticket carried `tableName` and nothing else, and table names are not
/// unique across halls — two rooms may each have a table 1. A cook reading
/// "1" could not tell the terrace from the main hall.
describe('the hall on a kitchen ticket', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchenToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const orderAtTable = async (tableId: string) => {
    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const id = created.body.id as string;
    await request(server())
      .post(`/orders/${id}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    return id;
  };

  const queue = async () => {
    const res = await request(server())
      .get('/kitchen/queue')
      .set('Authorization', `Bearer ${kitchenToken}`)
      .expect(200);
    return res.body as { tableName: string | null; hallName: string | null }[];
  };

  /// A second room, with a table of the same name as the first room's.
  const secondHall = async () => {
    const hall = await fixture.prisma.hall.create({
      data: { branchId: world.branchId, name: 'Терраса' },
    });
    const table = await fixture.prisma.diningTable.create({
      data: { hallId: hall.id, name: 'Table 1', maxPeople: 2 },
    });
    return table.id;
  };

  it('is left off while the cafe has one room', async () => {
    await orderAtTable(world.assignedTableId);

    const [ticket] = await queue();
    expect(ticket.tableName).toBe('Table 1');
    // Stamping the only hall's name on every ticket tells nobody anything.
    expect(ticket.hallName).toBeNull();
  });

  it('says which room once there are two', async () => {
    const terraceTable = await secondHall();
    await orderAtTable(terraceTable);

    const [ticket] = await queue();
    expect(ticket.tableName).toBe('Table 1');
    expect(ticket.hallName).toBe('Терраса');
  });

  it('tells two tables of the same name apart', async () => {
    const terraceTable = await secondHall();
    await orderAtTable(world.assignedTableId);
    await orderAtTable(terraceTable);

    const tickets = await queue();
    expect(tickets).toHaveLength(2);
    expect(tickets.map((t) => t.hallName).sort()).toEqual(['Hall', 'Терраса']);
    // Same name, different rooms — which is the whole point.
    expect(new Set(tickets.map((t) => t.tableName)).size).toBe(1);
  });

  it('says nothing about a hall for an order with no table', async () => {
    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    await request(server())
      .post(`/orders/${created.body.id}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const [ticket] = await queue();
    expect(ticket.tableName).toBeNull();
    expect(ticket.hallName).toBeNull();
  });
});
