import request from 'supertest';
import { AppFixture } from './app-fixture';
import { FakePrinter, decodeCp866 } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Portions — Small / Medium / Large (card #106).
///
/// A dish sold in sizes is not one price. The size is a row of its own with a
/// delta on the dish's price, and once a dish has any, ordering it without one
/// is not a thing the kitchen can make: "a pizza" tells the cook nothing, and
/// the line would be charged at the small price whatever came out of the oven.
/// So the rule is the backend's, not the screen's — the waiter app, the till,
/// the guest tablet and a replayed request all meet the same one.
describe('a dish sold in portions', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  /// This spec makes dishes, and a dish needs a tech card pointing at a
  /// product of its own branch.
  let ingredientId: string;
  let token: string;

  beforeAll(async () => {
    await fixture.start();
    await printer.start();
  });
  afterAll(async () => {
    await printer.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    printer.reset();
    world = await buildWorld(fixture.prisma);
    ingredientId = await fixture.anIngredient(world.cashierCtx);
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { receiptPrinterIp: '127.0.0.1', receiptPrinterPort: printer.port },
    });
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });
  });

  /// Printing is best-effort and fired off the request; give the socket a
  /// moment to land.
  const printedText = async () => {
    for (let i = 0; i < 50 && printer.received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return decodeCp866(Buffer.concat(printer.received)).split('\n');
  };

  const server = () => fixture.app.getHttpServer();
  const auth = <T extends request.Test>(req: T): T =>
    req.set('Authorization', `Bearer ${token}`) as T;

  const newDish = (body: Record<string, unknown> = {}) => ({
    // Every dish needs a tech card; the world keeps one ingredient for it.
    recipe: [{ productId: ingredientId, grossQty: 100 }],
    nameEn: 'Pizza',
    nameRu: 'Пицца',
    nameTm: 'Pizza',
    price: 80,
    categoryIds: [world.categoryId],
    kitchenStationId: world.stationId,
    ...body,
  });

  const create = (body: Record<string, unknown> = {}) =>
    auth(request(server()).post('/menu/dishes')).send(newDish(body));

  const patch = (id: string, body: Record<string, unknown>) =>
    auth(request(server()).patch(`/menu/dishes/${id}`)).send(body);

  const threeSizes = [
    { nameEn: 'Small', nameRu: 'Маленькая', nameTm: 'Kiçi' },
    { nameEn: 'Medium', nameRu: 'Средняя', nameTm: 'Orta', priceDelta: 20 },
    { nameEn: 'Large', nameRu: 'Большая', nameTm: 'Uly', priceDelta: 40 },
  ];

  /// A pizza with its three sizes, and the id of each.
  async function pizza(variants = threeSizes) {
    const res = await create({ variants }).expect(201);
    return {
      id: res.body.id as string,
      sizes: res.body.variants as {
        id: string;
        nameEn: string;
        nameRu: string | null;
        nameTm: string | null;
        priceDelta: number;
        sortOrder: number;
      }[],
    };
  }

  function orderWith(item: Record<string, unknown>) {
    return auth(request(server()).post('/orders')).send({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      items: [item],
    });
  }

  describe('keeping the portions', () => {
    it('stores the sizes a dish is created with, in the order they were sent', async () => {
      const { sizes } = await pizza();

      expect(sizes.map((v) => [v.nameEn, v.priceDelta, v.sortOrder])).toEqual([
        ['Small', 0, 0],
        ['Medium', 20, 1],
        ['Large', 40, 2],
      ]);
    });

    it('leaves a dish nobody sized without portions at all', async () => {
      const res = await create().expect(201);

      expect(res.body.variants).toEqual([]);
    });

    it('shows them in the catalog the till reads', async () => {
      await pizza();

      const res = await auth(request(server()).get('/menu/catalog')).expect(200);

      const dishes = res.body.categories.flatMap((c: any) => c.dishes);
      const found = dishes.find((d: any) => d.nameEn === 'Pizza');
      expect(found.variants.map((v: any) => v.nameEn)).toEqual(['Small', 'Medium', 'Large']);
    });

    it('replaces the whole list on an update, like extras and categories', async () => {
      const { id } = await pizza();

      const res = await patch(id, {
        variants: [{ nameEn: '30 cm' }, { nameEn: '40 cm', priceDelta: 25 }],
      }).expect(200);

      expect(res.body.variants.map((v: any) => v.nameEn)).toEqual(['30 cm', '40 cm']);
      expect(await fixture.prisma.dishVariant.count({ where: { dishId: id } })).toBe(2);
    });

    it('takes every portion away when the list is sent empty', async () => {
      const { id } = await pizza();

      const res = await patch(id, { variants: [] }).expect(200);

      expect(res.body.variants).toEqual([]);
    });

    it('leaves them alone when the field is not in the request', async () => {
      const { id } = await pizza();

      await patch(id, { nameRu: 'Пицца Маргарита' }).expect(200);

      expect(await fixture.prisma.dishVariant.count({ where: { dishId: id } })).toBe(3);
    });

    it('refuses a portion with no name, and one priced below zero', async () => {
      await create({ variants: [{ priceDelta: 10 }] }).expect(400);
      await create({ variants: [{ nameEn: 'Large', priceDelta: -5 }] }).expect(400);
    });
  });

  describe('ordering one', () => {
    it('charges the dish price plus that size, and keeps its name on the line', async () => {
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;

      const res = await orderWith({
        itemType: 'DISH',
        dishId: id,
        variantId: large.id,
        quantity: 2,
      }).expect(201);

      const line = res.body.items[0];
      expect(line.variantName).toBe('Large');
      expect(line.variantNameRu).toBe('Большая');
      expect(line.variantNameTm).toBe('Uly');
      expect(Number(line.unitPrice)).toBe(120);
      expect(Number(line.totalPrice)).toBe(240);
      expect(Number(line.variantPriceDelta)).toBe(40);
    });

    it('charges the dish price for the size that adds nothing', async () => {
      const { id, sizes } = await pizza();
      const small = sizes.find((v) => v.nameEn === 'Small')!;

      const res = await orderWith({ itemType: 'DISH', dishId: id, variantId: small.id }).expect(201);

      expect(Number(res.body.items[0].unitPrice)).toBe(80);
    });

    it('refuses the line when the dish has sizes and none was chosen', async () => {
      const { id } = await pizza();

      const res = await orderWith({ itemType: 'DISH', dishId: id }).expect(400);

      expect(res.body.message).toMatch(/portions/i);
    });

    it('refuses a size that belongs to another dish', async () => {
      const { sizes } = await pizza();
      const other = await create({
        nameEn: 'Lahmajun',
        variants: [{ nameEn: 'One size' }],
      }).expect(201);

      const res = await orderWith({
        itemType: 'DISH',
        dishId: other.body.id,
        variantId: sizes[0].id,
      }).expect(400);

      expect(res.body.message).toMatch(/does not belong/i);
    });

    it('refuses a size on a dish that is not sold in any', async () => {
      const plain = await create({ nameEn: 'Tea' }).expect(201);
      const { sizes } = await pizza();

      await orderWith({ itemType: 'DISH', dishId: plain.body.id, variantId: sizes[0].id }).expect(400);
    });

    it('still takes a dish that has no sizes, with no size named', async () => {
      const plain = await create({ nameEn: 'Tea', price: 10 }).expect(201);

      const res = await orderWith({ itemType: 'DISH', dishId: plain.body.id }).expect(201);

      expect(res.body.items[0].variantName).toBeNull();
      expect(Number(res.body.items[0].unitPrice)).toBe(10);
    });

    it('keeps the size the guest was sold even after it is renamed', async () => {
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);

      await patch(id, { variants: [{ nameEn: 'XL', priceDelta: 60 }] }).expect(200);

      const line = await fixture.prisma.orderItem.findFirstOrThrow({
        where: { orderId: order.body.id },
      });
      expect(line.variantName).toBe('Large');
      expect(Number(line.variantPriceDelta)).toBe(40);
      expect(Number(line.unitPrice)).toBe(120);
    });

    it('quotes a basket at the same price it charges', async () => {
      const { id, sizes } = await pizza();
      const medium = sizes.find((v) => v.nameEn === 'Medium')!;

      const res = await auth(request(server()).post('/orders/quote'))
        .send({ items: [{ itemType: 'DISH', dishId: id, variantId: medium.id, quantity: 1 }] })
        .expect(201);

      expect(Number(res.body.subtotal)).toBe(100);
    });
  });

  describe('what the kitchen is told', () => {
    it('names the size on the ticket line, so the cook knows which pizza', async () => {
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);
      await auth(request(server()).post(`/orders/${order.body.id}/send-to-kitchen`)).expect(201);

      const kitchen = fixture.tokenFor(world.kitchenCtx);
      const res = await request(server())
        .get('/kitchen/queue')
        .set('Authorization', `Bearer ${kitchen}`)
        .expect(200);

      const line = res.body[0].items[0];
      expect(line.variantName).toBe('Large');
    });

    it('prints the size in the station language, not in the one it was typed in', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { language: 'ru' },
      });
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);

      await auth(request(server()).post(`/orders/${order.body.id}/send-to-kitchen`)).expect(201);

      const text = await printedText();
      expect(text.some((l) => l.includes('Пицца (Большая)'))).toBe(true);
    });

    it('prints the size on the paper ticket, next to the dish', async () => {
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);

      await auth(request(server()).post(`/orders/${order.body.id}/send-to-kitchen`)).expect(201);

      const text = await printedText();
      expect(text.some((l) => l.includes('Pizza (Large)'))).toBe(true);
    });
  });

  describe('what the guest is charged for', () => {
    it('names the size on the bill, so the price on it adds up', async () => {
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);

      await auth(request(server()).post(`/orders/${order.body.id}/bill`)).expect(201);

      const text = await printedText();
      const line = text.find((l) => l.includes('Pizza'));
      expect(line).toContain('(Large)');
    });

    it('names the size on the bill in the receipt printer language', async () => {
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { receiptPrinterLanguage: 'ru' },
      });
      const { id, sizes } = await pizza();
      const large = sizes.find((v) => v.nameEn === 'Large')!;
      const order = await orderWith({ itemType: 'DISH', dishId: id, variantId: large.id }).expect(201);

      await auth(request(server()).post(`/orders/${order.body.id}/bill`)).expect(201);

      const text = await printedText();
      expect(text.some((l) => l.includes('(Большая)'))).toBe(true);
    });

    it('falls back to the base name where the cafe left a language blank', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { language: 'tm' },
      });
      const res = await create({ variants: [{ nameEn: '30 cm' }] }).expect(201);
      const only = res.body.variants[0];
      const order = await orderWith({
        itemType: 'DISH',
        dishId: res.body.id,
        variantId: only.id,
      }).expect(201);

      await auth(request(server()).post(`/orders/${order.body.id}/send-to-kitchen`)).expect(201);

      const text = await printedText();
      expect(text.some((l) => l.includes('(30 cm)'))).toBe(true);
    });
  });
});
