import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What the kitchen finished, and pulling one back.
///
/// A ticket leaves the pass the moment the order is handed over, and that
/// used to be the last anyone saw of it: a cook who finished the wrong dish,
/// or dropped it on the way, had nothing to point at.
describe('what the kitchen finished', () => {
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
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${token}`);
  const cook = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${kitchenToken}`);

  const done = async () => {
    const res = await cook(request(server()).get('/kitchen/done')).expect(200);
    return res.body as { id: string; servedAt: string | null }[];
  };
  const onThePass = async () => {
    const res = await cook(request(server()).get('/kitchen/queue')).expect(200);
    return (res.body as { id: string }[]).map((t) => t.id);
  };

  /// An order cooked, carried over, and done with. A table holds one live
  /// order at a time, so two tickets need two tables.
  const handedOver = async (tableId?: string) => {
    const created = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: tableId ?? world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const order = created.body as { id: string; items: { id: string }[] };
    await auth(
      request(server()).post(`/orders/${order.id}/send-to-kitchen`),
    ).expect(201);
    for (const item of order.items) {
      await cook(request(server()).patch(`/kitchen/items/${item.id}/status`))
        .send({ status: 'READY' })
        .expect(200);
      await auth(
        request(server()).patch(`/orders/${order.id}/items/${item.id}/served`),
      )
        .send({ served: true })
        .expect(200);
    }
    return order;
  };

  it('shows nothing while the food is still on the pass', async () => {
    const created = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    await auth(
      request(server()).post(`/orders/${created.body.id}/send-to-kitchen`),
    ).expect(201);

    expect(await done()).toHaveLength(0);
    expect(await onThePass()).toContain(created.body.id as string);
  });

  it('lists a ticket once the floor has carried it away', async () => {
    const order = await handedOver();

    const finished = await done();

    expect(finished.map((t) => t.id)).toEqual([order.id]);
    expect(finished[0].servedAt).not.toBeNull();
    // And it is off the pass, which is why it needed a list of its own.
    expect(await onThePass()).not.toContain(order.id);
  });

  it('puts the newest first — the mistake a cook looks for is the last one', async () => {
    const first = await handedOver();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await handedOver(world.otherTableId);

    expect((await done()).map((t) => t.id)).toEqual([second.id, first.id]);
  });

  it('takes a limit, because a quiet screen should not pull a whole shift', async () => {
    await handedOver();
    await handedOver(world.otherTableId);

    const res = await cook(
      request(server()).get('/kitchen/done').query({ limit: 1 }),
    ).expect(200);

    expect(res.body).toHaveLength(1);
  });

  describe('recalling one', () => {
    it('brings the ticket back to the pass', async () => {
      const order = await handedOver();

      await cook(
        request(server()).patch(
          `/kitchen/items/${order.items[0].id}/status`,
        ),
      )
        .send({ status: 'COOKING' })
        .expect(200);

      expect(await onThePass()).toContain(order.id);
      expect((await done()).map((t) => t.id)).not.toContain(order.id);
    });

    it('undoes the handover, because the guest is waiting again', async () => {
      const order = await handedOver();
      expect(
        (await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } }))
          .servedAt,
      ).not.toBeNull();

      await cook(
        request(server()).patch(`/kitchen/items/${order.items[0].id}/status`),
      )
        .send({ status: 'COOKING' })
        .expect(200);

      const after = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: order.id },
        include: { items: true },
      });
      expect(after.servedAt).toBeNull();
      expect(after.orderStatus).not.toBe('SERVED');
      expect(after.items[0].served).toBe(false);
    });

    it('leaves a paid takeaway paid', async () => {
      // The kitchen remaking a dish is not a refund. The money is the
      // cashier's and the status says so.
      const created = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'TAKEAWAY',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      const order = created.body as {
        id: string;
        total: string;
        items: { id: string }[];
      };
      await auth(
        request(server()).post(`/orders/${order.id}/send-to-kitchen`),
      ).expect(201);
      await cook(
        request(server()).patch(`/kitchen/items/${order.items[0].id}/status`),
      )
        .send({ status: 'READY' })
        .expect(200);
      await auth(request(server()).post(`/orders/${order.id}/payments`))
        .send({ amount: Number(order.total), type: 'CASH' })
        .expect(201);
      // A paid takeaway is handed over the counter, not ticked off line by
      // line — that is the till's own button, and it knows the bill is
      // already closed.
      await auth(request(server()).post(`/orders/${order.id}/served`)).expect(
        201,
      );

      await cook(
        request(server()).patch(`/kitchen/items/${order.items[0].id}/status`),
      )
        .send({ status: 'COOKING' })
        .expect(200);

      const after = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      expect(after.orderStatus).toBe('CLOSED');
      expect(after.servedAt).toBeNull();
      expect(await onThePass()).toContain(order.id);
    });
  });
});
