import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Касса узнаёт гостя по телефону.
///
/// Кассир набирает номер, пока гость стоит перед ним. Всё, что филиал уже
/// знает про этот номер — имя и последний адрес доставки, — должно
/// подставиться само, иначе один человек заводится заново каждый раз, и в
/// CRM вместо постоянного гостя пять разных с опечатками.
///
/// И наоборот: закрытый счёт сам кладёт гостя в справочник филиала. Вести
/// справочник руками не будет никто.
describe('кого касса знает по номеру', () => {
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
  const as = (t: string) => (req: request.Test) => req.set('Authorization', `Bearer ${t}`);

  const lookup = async (phone: string) => {
    const res = await as(token)(
      request(server()).get(`/customers/lookup`).query({ phone }),
    ).expect(200);
    return res.body as {
      phone: string;
      name: string | null;
      address: string | null;
      ordersHere: number;
    }[];
  };

  /** Доставка от начала до закрытого счёта — так, как её проводит касса. */
  const delivery = async (guest: { name: string; phone: string; address: string }) => {
    const created = await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'DELIVERY',
        customerName: guest.name,
        customerPhone: guest.phone,
        deliveryAddress: guest.address,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const id = created.body.id as string;
    await as(token)(request(server()).post(`/orders/${id}/bill`)).expect(201);
    const { total } = await fixture.prisma.order.findUniqueOrThrow({ where: { id } });
    await as(token)(request(server()).post(`/orders/${id}/payments`))
      .send({ type: 'CASH', amount: Number(total) })
      .expect(201);
    await as(token)(request(server()).post(`/orders/${id}/close`)).expect(201);
    return { id, total: Number(total) };
  };

  it('по двум цифрам не ищет — по трём находит', async () => {
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });

    expect(await lookup('11')).toEqual([]);
    const hits = await lookup('112');
    expect(hits).toHaveLength(1);
    expect(hits[0].name).toBe('Мерджен');
  });

  it('подставляет имя и последний адрес прошлого заказа', async () => {
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Огузхан 7, кв 12' });

    const [hit] = await lookup('65112233');
    expect(hit.name).toBe('Мерджен');
    // Последний, а не первый: гость переехал, и курьеру нужен новый.
    expect(hit.address).toBe('Огузхан 7, кв 12');
    expect(hit.ordersHere).toBe(2);
  });

  it('заводит гостя в справочник сам, когда счёт закрыт', async () => {
    const { total } = await delivery({
      name: 'Мерджен',
      phone: '+99365112233',
      address: 'Гарашсызлык 15',
    });

    const guest = await fixture.prisma.customer.findFirstOrThrow({
      where: { branchId: world.branchId, phone: '+99365112233' },
    });
    expect(guest.fullName).toBe('Мерджен');
    expect(guest.visitsCount).toBe(1);
    expect(Number(guest.totalSpent)).toBeCloseTo(total, 2);
  });

  it('второй визит того же номера не заводит второго гостя', async () => {
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });

    const rows = await fixture.prisma.customer.findMany({
      where: { branchId: world.branchId, phone: '+99365112233' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].visitsCount).toBe(2);
  });

  it('не трогает имя, которое кто-то поправил руками', async () => {
    await delivery({ name: 'мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });
    await fixture.prisma.customer.updateMany({
      where: { branchId: world.branchId, phone: '+99365112233' },
      data: { fullName: 'Мерджен Ходжаев' },
    });

    await delivery({ name: 'мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });

    const guest = await fixture.prisma.customer.findFirstOrThrow({
      where: { branchId: world.branchId, phone: '+99365112233' },
    });
    expect(guest.fullName).toBe('Мерджен Ходжаев');
  });

  /// Номер приходил с двумя плюсами: шаблонная строка TypeScript съедала
  /// обратный слэш в `\D`, и SQL чистил букву «D» вместо нецифр.
  it('отдаёт номер в том виде, в каком его набирают', async () => {
    await delivery({ name: 'Мерджен', phone: '+99365112233', address: 'Гарашсызлык 15' });

    const [hit] = await lookup('112233');
    expect(hit.phone).toBe('+99365112233');
  });

  it('находит номер, записанный с пробелами и дефисами', async () => {
    const created = await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'TAKEAWAY',
        customerName: 'Айна',
        customerPhone: '+993 65 11-22-44',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    await as(token)(request(server()).post(`/orders/${created.body.id}/bill`)).expect(201);
    const { total } = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: created.body.id },
    });
    await as(token)(request(server()).post(`/orders/${created.body.id}/payments`))
      .send({ type: 'CASH', amount: Number(total) })
      .expect(201);
    // Навынос закрывается самой оплатой — закрывать его отдельно нечем.

    const [hit] = await lookup('112244');
    expect(hit.name).toBe('Айна');
  });

  it('знает гостя сайта, который в этом филиале ещё не ел', async () => {
    // app_customers приходит с сервера: его адрес и координаты — то, что
    // гость сам ввёл на сайте.
    await fixture.prisma.appCustomer.create({
      data: {
        phone: '+99365777888',
        name: 'Айна',
        lastAddress: 'Битарап Туркменистан 44',
        lastLat: 37.95,
        lastLng: 58.38,
      },
    });

    const [hit] = await lookup('777888');
    expect(hit.name).toBe('Айна');
    expect(hit.address).toBe('Битарап Туркменистан 44');
    // Визитов в этом филиале нет — и это честно показано.
    expect(hit.ordersHere).toBe(0);
  });

  it('отменённый заказ гостя не придумывает', async () => {
    const created = await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'DELIVERY',
        customerName: 'Случайный',
        customerPhone: '+99365999000',
        deliveryAddress: 'Куда-то',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    await as(token)(request(server()).post(`/orders/${created.body.id}/cancel`))
      .send({ reason: 'Гость передумал' })
      .expect(201);

    expect(await lookup('999000')).toEqual([]);
    expect(
      await fixture.prisma.customer.count({ where: { phone: '+99365999000' } }),
    ).toBe(0);
  });

  /// Раздел «Гости» на кассе: список филиала и ручное добавление.
  ///
  /// Список нужен не ради списка: по нему кассир находит того, кто звонит со
  /// второго номера, и правит имя, записанное с голоса с ошибкой.
  describe('раздел «Гости»', () => {
    const list = async (query: Record<string, string | number> = {}) => {
      const res = await as(token)(request(server()).get('/customers').query(query)).expect(200);
      return res.body as {
        items: {
          id: string;
          fullName: string;
          phone: string | null;
          address: string | null;
          birthday: string | null;
          visitsCount: number;
          totalSpent: number;
        }[];
        total: number;
      };
    };

    const add = (body: Record<string, unknown>) =>
      as(token)(request(server()).post('/customers')).send(body);

    it('показывает гостей филиала, крупных первыми', async () => {
      await delivery({ name: 'Мелкий', phone: '+99365000001', address: 'Азади 1' });
      await delivery({ name: 'Крупный', phone: '+99365000002', address: 'Азади 2' });
      await delivery({ name: 'Крупный', phone: '+99365000002', address: 'Азади 2' });

      const { items, total } = await list();

      expect(total).toBe(2);
      expect(items[0].fullName).toBe('Крупный');
      expect(items[0].totalSpent).toBeGreaterThan(items[1].totalSpent);
    });

    it('ищет и по имени, и по цифрам номера', async () => {
      await delivery({ name: 'Сельби Аннаева', phone: '+99365778899', address: 'Азади 3' });
      await delivery({ name: 'Другой человек', phone: '+99365111111', address: 'Азади 4' });

      expect((await list({ q: 'сельби' })).items).toHaveLength(1);
      expect((await list({ q: '7788' })).items[0].fullName).toBe('Сельби Аннаева');
      expect((await list({ q: 'никого' })).items).toHaveLength(0);
    });

    it('заводит гостя руками — и касса тут же его подсказывает', async () => {
      await add({ fullName: 'Бягуль', phone: '+99365223344', notes: 'Без лука' }).expect(201);

      const [hit] = await lookup('2233');
      expect(hit.name).toBe('Бягуль');
      expect(hit.ordersHere).toBe(0);
    });

    it('не заводит второго гостя на тот же номер', async () => {
      await add({ fullName: 'Первый', phone: '+99365445566' }).expect(201);

      const res = await add({ fullName: 'Второй', phone: '+99365445566' }).expect(409);

      expect(res.body.message).toContain('Первый');
    });

    it('даёт поправить имя, записанное с ошибкой', async () => {
      await delivery({ name: 'Гулщат', phone: '+99365667788', address: 'Азади 5' });
      const [guest] = (await list({ q: '6677' })).items;

      await as(token)(request(server()).patch(`/customers/${guest.id}`))
        .send({ fullName: 'Гульшат' })
        .expect(200);

      expect((await list({ q: 'Гульшат' })).items).toHaveLength(1);
    });


    it('запоминает адрес закрытой доставки, последняя выигрывает', async () => {
      await delivery({ name: 'Мерджен', phone: '+99365334455', address: 'Огузхан 7' });
      await delivery({ name: 'Мерджен', phone: '+99365334455', address: 'Азади 12, кв 3' });

      const [guest] = (await list({ q: '3344' })).items;
      expect(guest.address).toBe('Азади 12, кв 3');
    });

    it('«с собой» адрес гостя не трогает', async () => {
      await add({ fullName: 'Айна', phone: '+99365556677', address: 'Азади 12' }).expect(201);
      const created = await as(token)(request(server()).post('/orders'))
        .send({
          orderType: 'TAKEAWAY',
          customerName: 'Айна',
          customerPhone: '+99365556677',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      await as(token)(request(server()).post(`/orders/${created.body.id}/bill`)).expect(201);
      const { total } = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: created.body.id },
      });
      await as(token)(request(server()).post(`/orders/${created.body.id}/payments`))
        .send({ type: 'CASH', amount: Number(total) })
        .expect(201);

      const [guest] = (await list({ q: '5566' })).items;
      expect(guest.address).toBe('Азади 12');
      expect(guest.visitsCount).toBe(1);
    });

    it('адрес, вписанный руками, подсказывается в заказе', async () => {
      await add({
        fullName: 'Бягуль',
        phone: '+99365778800',
        address: 'Гарашсызлык 15, кв 7',
      }).expect(201);

      const [hit] = await lookup('7788');
      expect(hit.address).toBe('Гарашсызлык 15, кв 7');
      expect(hit.ordersHere).toBe(0);
    });

    it('день рождения ставится и снимается руками', async () => {
      await add({ fullName: 'Керим', phone: '+99365889900' }).expect(201);
      const [guest] = (await list({ q: '8899' })).items;

      await as(token)(request(server()).patch(`/customers/${guest.id}`))
        .send({ birthday: '1994-03-21' })
        .expect(200);
      expect((await list({ q: '8899' })).items[0].birthday).toBe('1994-03-21');

      await as(token)(request(server()).patch(`/customers/${guest.id}`))
        .send({ birthday: '' })
        .expect(200);
      expect((await list({ q: '8899' })).items[0].birthday).toBeNull();
    });

    it('не отдаёт гостей чужого филиала', async () => {
      await delivery({ name: 'Наш', phone: '+99365999000', address: 'Азади 6' });
      const mine = await fixture.prisma.branch.findUniqueOrThrow({
        where: { id: world.cashierCtx.branchId },
      });
      const other = await fixture.prisma.branch.create({
        data: { tenantId: mine.tenantId, name: 'Соседний филиал' },
      });
      await fixture.prisma.customer.create({
        data: { branchId: other.id, fullName: 'Чужой', phone: '+99365999111' },
      });

      const names = (await list()).items.map((c) => c.fullName);
      expect(names).toContain('Наш');
      expect(names).not.toContain('Чужой');
    });
  });

});
