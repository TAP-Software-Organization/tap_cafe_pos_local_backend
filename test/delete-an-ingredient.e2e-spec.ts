import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Расул, 17 дек 2026: «надо добавить возможность удалить ингредиент, чтобы
/// этого ингредиента вообще не было видно. Удаление возможно, только если
/// ингредиент нигде не используется».
///
/// Выключение (DELETE /stock/products/:id) оставляет строку: на неё смотрят
/// приходы, техкарты и накладные. А позиция, заведённая по ошибке и ни разу
/// не тронутая, истории не имеет — такую можно убрать совсем.
describe('удаление позиции склада', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  const server = () => fixture.app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
      })
    ).id;
  });

  const product = async (nameEn: string) =>
    (
      await request(server())
        .post('/stock/products')
        .set(auth())
        .send({ nameEn, baseUnit: 'G' })
        .expect(201)
    ).body.id as string;

  const forever = (id: string) =>
    request(server()).delete(`/stock/products/${id}/forever`).set(auth());

  const stillThere = async (id: string) =>
    (await fixture.prisma.stockProduct.findUnique({ where: { id } })) !== null;

  it('позиция, которой нигде нет, удаляется совсем', async () => {
    const id = await product('Опечатка');

    await forever(id).expect(200);

    expect(await stillThere(id)).toBe(false);
    // И из справочника она пропадает, а не прячется выключенной.
    const list = await request(server())
      .get('/stock/products')
      .query({ includeInactive: 'true' })
      .set(auth())
      .expect(200);
    expect((list.body as { id: string }[]).map((p) => p.id)).not.toContain(id);
  });

  it('единицы закупки уезжают вместе с ней', async () => {
    const id = await product('Мука');
    await request(server())
      .post(`/stock/products/${id}/units`)
      .set(auth())
      .send({ code: 'кг', factorToBase: 1000 })
      .expect(201);

    await forever(id).expect(200);

    expect(
      await fixture.prisma.stockProductUnit.count({ where: { productId: id } }),
    ).toBe(0);
  });

  it('позиция из техкарты не удаляется, и сказано где она стоит', async () => {
    const id = await product('Мясо');
    await request(server())
      .post('/stock/recipes')
      .set(auth())
      .send({
        ownerKind: 'DISH',
        ownerId: world.dishId,
        lines: [{ productId: id, grossQty: 100 }],
      })
      .expect(201);

    const res = await forever(id).expect(409);
    expect(res.body.message).toContain('техкартах');
    expect(await stillThere(id)).toBe(true);
  });

  it('позиция с движениями склада не удаляется', async () => {
    const id = await product('Рис');
    await fixture.prisma.stockMovement.create({
      data: {
        id: randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId: id,
        qtyDelta: 1000,
        valueDelta: 50,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: randomUUID(),
        occurredAt: new Date(),
      },
    });

    const res = await forever(id).expect(409);
    expect(res.body.message).toContain('движениях склада');
    expect(await stillThere(id)).toBe(true);
  });

  /// Даже если приход потом отменили: накладная о позиции помнит.
  it('позиция из накладной не удаляется', async () => {
    const id = await product('Масло');
    const invoice = await fixture.prisma.supplyInvoice.create({
      data: {
        branchId: world.branchId,
        storagePlaceId: placeId,
        receivedAt: new Date(),
        total: 50,
      },
    });
    await fixture.prisma.supplyInvoiceLine.create({
      data: {
        branchId: world.branchId,
        invoiceId: invoice.id,
        productId: id,
        enteredQty: 10,
        factorUsed: 1,
        baseQty: 10,
        unitPrice: 5,
        lineTotal: 50,
      },
    });

    const res = await forever(id).expect(409);
    expect(res.body.message).toContain('накладных');
  });

  it('чужой склад не трогаем', async () => {
    const id = await product('Соль');
    const other = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Второй', timezone: 'Asia/Ashgabat' },
    });
    const theirs = await fixture.prisma.stockProduct.create({
      data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Их соль', baseUnit: 'G' },
    });

    await forever(theirs.id).expect(404);
    expect(await stillThere(theirs.id)).toBe(true);
    // Своя при этом удаляется.
    await forever(id).expect(200);
  });
});
