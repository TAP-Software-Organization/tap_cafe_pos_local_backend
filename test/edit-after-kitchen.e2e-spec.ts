import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A line could not be touched once the auto-printer moved the order to
/// SENT_TO_KITCHEN, which is within a minute of it being accepted — exactly
/// when a guest changes their mind. Changes are allowed there now, through a
/// cashier, with the kitchen told what the line became.
describe('changing a line after it reached the kitchen', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let cashierToken: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    cashierToken = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const server = () => fixture.app.getHttpServer();

  /// One line of three, accepted and printed.
  async function sentOrder(): Promise<{ id: string; itemId: string }> {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 3 }],
      })
      .expect(201);

    const id = created.body.id as string;
    await request(server())
      .post(`/orders/${id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(id);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true },
    });
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items[0].printedAt).not.toBeNull();
    return { id, itemId: order.items[0].id };
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { include: { extras: true } } },
    });

  const patch = (orderId: string, itemId: string, body: object, token: string) =>
    request(server())
      .patch(`/orders/${orderId}/items/${itemId}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  describe('quantity', () => {
    it('a cashier can take portions off', async () => {
      const { id, itemId } = await sentOrder();
      const before = await reload(id);

      await patch(id, itemId, { quantity: 1 }, cashierToken).expect(200);

      const after = await reload(id);
      expect(after.items[0].quantity).toBe(1);
      expect(Number(after.subtotal)).toBeLessThan(Number(before.subtotal));
    });

    it('asking for more is refused — that is a new line', async () => {
      // A cook holding paper for three and handed paper for five cannot tell
      // which two are still to make.
      const { id, itemId } = await sentOrder();
      const res = await patch(id, itemId, { quantity: 5 }, cashierToken).expect(400);
      expect(res.body.message).toContain('separate line');
    });

    it('the same quantity is not treated as an increase', async () => {
      const { id, itemId } = await sentOrder();
      await patch(id, itemId, { quantity: 3 }, cashierToken).expect(200);
    });
  });

  describe('composition', () => {
    it('a cashier can change the extras on a sent dish', async () => {
      const { id, itemId } = await sentOrder();

      await patch(id, itemId, { extraIds: [world.extraId] }, cashierToken).expect(200);

      const after = await reload(id);
      expect(after.items[0].extras).toHaveLength(1);
    });

    it('changing extras moves the price', async () => {
      const { id, itemId } = await sentOrder();
      const before = await reload(id);

      await patch(id, itemId, { extraIds: [world.extraId] }, cashierToken).expect(200);

      const after = await reload(id);
      expect(Number(after.items[0].unitPrice)).toBeGreaterThan(
        Number(before.items[0].unitPrice),
      );
      expect(Number(after.subtotal)).toBeGreaterThan(Number(before.subtotal));
    });
  });

  describe('who may', () => {
    it('a waiter may not change a line once the order is accepted', async () => {
      const { id, itemId } = await sentOrder();
      await patch(id, itemId, { quantity: 1 }, waiterToken).expect(403);
    });

    it('a waiter may still change their own order before accepting it', async () => {
      const created = await request(server())
        .post('/public/orders')
        .send({
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 3 }],
        })
        .expect(201);
      const order = await reload(created.body.id as string);

      await patch(order.id, order.items[0].id, { quantity: 2 }, waiterToken).expect(200);
    });
  });

  describe('lines that are out of play', () => {
    it('a cancelled line cannot be changed', async () => {
      const { id, itemId } = await sentOrder();
      await request(server())
        .post(`/orders/${id}/items/${itemId}/cancel`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ chargeGuest: false })
        .expect(201);

      const res = await patch(id, itemId, { quantity: 1 }, cashierToken).expect(400);
      expect(res.body.message).toContain('cancelled');
    });

    it('deleting a sent line is still refused — refusing it is the way', async () => {
      // Hard delete would lose the record of what the guest sent back.
      const { id, itemId } = await sentOrder();
      const res = await request(server())
        .delete(`/orders/${id}/items/${itemId}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(400);
      // И говорит, куда идти: отмена скажет кухне и спросит, кто платит.
      expect(res.body.message).toContain('cancel');
    });

    /// Блюдо, дописанное в заказ, который уже готовят, кухня ещё не видела:
    /// снять его — это снять лишнюю строку, а не отменить готовое.
    ///
    /// Раньше «живой заказ» запирал и такую строку: удалять позволялось,
    /// только пока заказ открыт, то есть ровно до того момента, когда это
    /// нужно. Строка, которую никто не готовит, висела в счёте до оплаты.
    it('a line the kitchen has not seen comes off a cooking order', async () => {
      const { id } = await sentOrder();
      const added = await request(server())
        .post(`/orders/${id}/items`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
        .expect(201);
      const fresh = (added.body.items as { id: string; printedAt: string | null }[]).find(
        (i) => i.printedAt === null,
      );
      expect(fresh).toBeDefined();

      await request(server())
        .delete(`/orders/${id}/items/${fresh!.id}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(200);

      const after = await reload(id);
      expect(after.items.map((i) => i.id)).not.toContain(fresh!.id);
    });
  });

  describe('the kitchen', () => {
    it('a changed line is not queued for a fresh ticket', async () => {
      // printedAt must survive the change: clearing it would make the
      // auto-printer treat the line as brand new and print all of it again.
      const { id, itemId } = await sentOrder();
      const printedBefore = (await reload(id)).items[0].printedAt;

      await patch(id, itemId, { quantity: 1 }, cashierToken).expect(200);

      const after = await reload(id);
      expect(after.items[0].printedAt).toEqual(printedBefore);

      await autoPrint.flush(id);
      expect((await reload(id)).items[0].printedAt).toEqual(printedBefore);
    });
  });

  describe('combo slots', () => {
    /// A combo, accepted and printed — the state where changing a slot used
    /// to be impossible.
    async function sentCombo(): Promise<{ id: string; itemId: string }> {
      const created = await request(server())
        .post('/orders')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [
            {
              itemType: 'COMBO',
              comboId: world.comboId,
              quantity: 1,
              comboSlotSelections: [
                {
                  comboSlotId: world.comboSlotId,
                  picks: [{ dishId: world.dishId }],
                },
              ],
            },
          ],
        })
        .expect(201);

      const id = created.body.id as string;
      await autoPrint.flush(id);
      const order = await fixture.prisma.order.findUniqueOrThrow({
        where: { id },
        include: { items: true },
      });
      expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
      return { id, itemId: order.items[0].id };
    }

    const slots = (id: string) =>
      fixture.prisma.orderItemComboSlot.findMany({
        where: { orderItem: { orderId: id } },
        include: { options: true },
      });

    it('a cashier can swap the dish in a slot after it was sent', async () => {
      const { id, itemId } = await sentCombo();

      await patch(
        id,
        itemId,
        {
          comboSlotSelections: [
            {
              comboSlotId: world.comboSlotId,
              picks: [{ dishId: world.altDishId }],
            },
          ],
        },
        cashierToken,
      ).expect(200);

      const after = await slots(id);
      expect(after).toHaveLength(1);
      expect(after[0].options.map((o) => o.dishId)).toEqual([world.altDishId]);
    });

    it('swapping to a dearer option moves the price', async () => {
      const { id, itemId } = await sentCombo();
      const before = await reload(id);

      await patch(
        id,
        itemId,
        {
          comboSlotSelections: [
            {
              comboSlotId: world.comboSlotId,
              picks: [{ dishId: world.altDishId }],
            },
          ],
        },
        cashierToken,
      ).expect(200);

      // The alternative carries a +2 priceDelta.
      const after = await reload(id);
      expect(Number(after.subtotal)).toBeCloseTo(Number(before.subtotal) + 2, 2);
    });

    it('a waiter may not swap a slot after acceptance', async () => {
      const { id, itemId } = await sentCombo();

      await patch(
        id,
        itemId,
        {
          comboSlotSelections: [
            {
              comboSlotId: world.comboSlotId,
              picks: [{ dishId: world.altDishId }],
            },
          ],
        },
        waiterToken,
      ).expect(403);
    });

    it('the old selection is replaced, not added to', async () => {
      // The snapshot rows are deleted and rebuilt; leaving both would put two
      // drinks in a one-drink slot.
      const { id, itemId } = await sentCombo();

      await patch(
        id,
        itemId,
        {
          comboSlotSelections: [
            {
              comboSlotId: world.comboSlotId,
              picks: [{ dishId: world.altDishId }],
            },
          ],
        },
        cashierToken,
      ).expect(200);

      const after = await slots(id);
      expect(after[0].options).toHaveLength(1);
    });
  });

  describe('a dish already on the table', () => {
    it('cannot be changed', async () => {
      // There is nothing left to change about a plate the guest is holding.
      const { id, itemId } = await sentOrder();
      await request(server())
        .patch(`/orders/${id}/items/${itemId}/served`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ served: true })
        .expect(200);

      const res = await patch(id, itemId, { quantity: 1 }, cashierToken).expect(400);
      expect(res.body.message).toContain('served');
    });

    it('can still be refused', async () => {
      // Refusing is not editing: a guest sends back what they were given.
      const { id, itemId } = await sentOrder();
      await request(server())
        .patch(`/orders/${id}/items/${itemId}/served`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ served: true })
        .expect(200);

      await request(server())
        .post(`/orders/${id}/items/${itemId}/cancel-request`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ reason: 'QUALITY' })
        .expect(201);
    });

    it('becomes changeable again if it is un-served', async () => {
      const { id, itemId } = await sentOrder();
      const served = (v: boolean) =>
        request(server())
          .patch(`/orders/${id}/items/${itemId}/served`)
          .set('Authorization', `Bearer ${waiterToken}`)
          .send({ served: v })
          .expect(200);

      await served(true);
      await patch(id, itemId, { quantity: 1 }, cashierToken).expect(400);
      await served(false);
      await patch(id, itemId, { quantity: 1 }, cashierToken).expect(200);
    });
  });
});
