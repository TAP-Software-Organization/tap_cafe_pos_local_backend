import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What a cashier is answering is the room, not the archive.
///
/// The list came back newest first and nothing else, so an order settled a
/// minute ago sat above one from an hour ago that is still open and still
/// has people at the table. Live ones first now, then the finished ones,
/// each newest first within its own half.
dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

describe('the order list, live ones first', () => {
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

  const api = () => request(fixture.app.getHttpServer());

  /// An order of [status], created [minutesAgo] minutes ago.
  const order = (number: number, status: string, minutesAgo: number) =>
    fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: number,
        orderType: 'TAKEAWAY',
        orderStatus: status as never,
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
      },
    });

  /// The order numbers the list comes back in.
  const listed = async (query = '') => {
    const res = await api()
      .get(`/orders${query}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return (res.body.items as any[]).map((o) => o.orderNumber);
  };

  it('puts what is still running above what is finished with', async () => {
    await order(1, 'CLOSED', 1); // settled a minute ago
    await order(2, 'OPEN', 60); // still open, an hour old

    expect(await listed()).toEqual([2, 1]);
  });

  it('keeps each half newest first', async () => {
    await order(1, 'OPEN', 30);
    await order(2, 'OPEN', 10);
    await order(3, 'CLOSED', 40);
    await order(4, 'CANCELLED', 20);

    expect(await listed()).toEqual([2, 1, 4, 3]);
  });

  it('counts a cancelled order as finished with, like a closed one', async () => {
    await order(1, 'CANCELLED', 1);
    await order(2, 'SENT_TO_KITCHEN', 90);

    expect(await listed()).toEqual([2, 1]);
  });

  it('treats every working status as live', async () => {
    await order(1, 'CLOSED', 1);
    await order(2, 'PENDING', 50);
    await order(3, 'COOKING', 40);
    await order(4, 'READY', 30);

    // Newest of the live ones first: #4 is the most recent of the three.
    expect(await listed()).toEqual([4, 3, 2, 1]);
  });

  it('carries the order across page boundaries', async () => {
    // The point of sorting in the query rather than on the page: a live
    // order must not be stranded behind the settled ones on page two.
    await order(1, 'CLOSED', 10);
    await order(2, 'CLOSED', 20);
    await order(3, 'OPEN', 30);

    expect(await listed('?page=1&limit=2')).toEqual([3, 1]);
    expect(await listed('?page=2&limit=2')).toEqual([2]);
  });

  it('still answers a page that asks for one status only', async () => {
    await order(1, 'CLOSED', 10);
    await order(2, 'OPEN', 20);

    // The split is AND-ed onto the filter rather than replacing it, so a
    // named status is still honoured.
    expect(await listed('?status=CLOSED')).toEqual([1]);
    expect(await listed('?live=true')).toEqual([2]);
  });

  it('reports the same total it always did', async () => {
    await order(1, 'CLOSED', 10);
    await order(2, 'OPEN', 20);

    const res = await api()
      .get('/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body.total).toBe(2);
  });

  /// Экран стола и списки по типу — про сегодня, а не про всю историю кафе.
  ///
  /// На столе 4 лежали октябрьские отменённые счета, под живым заказом и
  /// над ничем. За старым счётом ходят в «Все заказы»; на столе он мешает.
  describe('доделанные — только сегодняшние', () => {
    /// Сколько минут назад была полночь по часам филиала — так её находит
    /// сервер. Не по часам машины, где идёт тест: CI живёт в UTC, и с 19:00
    /// до 24:00 UTC в Ашхабаде уже завтра — тесты падали каждый вечер.
    let tz = 'Asia/Ashgabat';
    beforeEach(async () => {
      const branch = await fixture.prisma.branch.findUnique({
        where: { id: world.branchId },
        select: { timezone: true },
      });
      tz = branch?.timezone || 'Asia/Ashgabat';
    });
    const sinceMidnight = () => {
      const now = dayjs().tz(tz);
      return now.diff(now.startOf('day'), 'minute') + 1;
    };

    it('вчерашний закрытый под «Закрытыми» не идёт, сегодняшний идёт', async () => {
      await order(1, 'CLOSED', sinceMidnight() + 60);
      await order(2, 'CLOSED', 10);

      expect(await listed('?settledToday=true&status=CLOSED')).toEqual([2]);
    });

    it('рабочий список доделанных не показывает вовсе (8 дек 2026)', async () => {
      // Кассиры открывали закрытый счёт вместо живого.
      await order(1, 'CLOSED', 5);
      await order(2, 'CANCELLED', 3);
      await order(3, 'OPEN', 10);
      await order(4, 'DELIVERED', 7); // доставлен, но не оплачен — живой

      expect(await listed('?settledToday=true')).toEqual([4, 3]);
      expect(await listed('?settledToday=true&orderType=TAKEAWAY')).toEqual([4, 3]);
    });

    it('отменённые сегодня доступны под своим статусом', async () => {
      await order(1, 'CANCELLED', 5);
      await order(2, 'OPEN', 10);

      expect(await listed('?settledToday=true&status=CANCELLED')).toEqual([1]);
    });

    it('вчерашний живой остаётся: за столом ещё сидят', async () => {
      // Счёт, открытый вчера вечером, закрывают сегодня — и закрывают с
      // этого самого экрана. Пропади он отсюда, закрыть было бы нечем.
      await order(1, 'OPEN', sinceMidnight() + 180);
      await order(2, 'CLOSED', sinceMidnight() + 60);

      expect(await listed('?settledToday=true')).toEqual([1]);
    });

    it('без флага видно всё: это и есть «Все заказы»', async () => {
      await order(1, 'CLOSED', sinceMidnight() + 60);
      await order(2, 'CLOSED', 10);

      expect(await listed()).toEqual([2, 1]);
    });

    it('счёт называет то, что в списке, а не то, что в базе', async () => {
      // Иначе «найдено 3» под списком из одного — ответ на вопрос, которого
      // никто не задавал.
      await order(1, 'CLOSED', sinceMidnight() + 60);
      await order(2, 'CLOSED', sinceMidnight() + 120);
      await order(3, 'OPEN', 10);

      const res = await api()
        .get('/orders?settledToday=true')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(res.body.total).toBe(1);
      expect(res.body.items).toHaveLength(1);
    });

    it('с датами — это вопрос про историю, доделанные приходят', async () => {
      await order(1, 'CLOSED', 5);
      await order(2, 'OPEN', 120);
      const from = new Date(Date.now() - 24 * 3600_000).toISOString();

      expect(await listed(`?settledToday=true&dateFrom=${from}`)).toEqual([2, 1]);
    });
  });
});
