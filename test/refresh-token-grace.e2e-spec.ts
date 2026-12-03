import { createHash, randomBytes } from 'crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Официант вышел из зоны Wi-Fi посреди обновления токена.
///
/// Токен был строго одноразовым: сервер удалял строку в тот же миг, как
/// находил её. Ответ при этом мог не доехать — и не доезжает ровно тогда,
/// когда телефон теряет сеть в середине запроса. На телефоне оставался
/// токен, которого на сервере уже нет; вернувшись к Wi-Fi, приложение
/// предъявляло его, получало 401 и чистило сессию. Официант входил PIN-ом
/// заново, хотя его никто не разлогинивал.
describe('обновление токена переживает потерянный ответ', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  const branchEnv = process.env.SYNC_BRANCH_ID;
  const configEnv = process.env.SYNC_CONFIG_PATH;
  afterAll(() => {
    process.env.SYNC_BRANCH_ID = branchEnv;
    process.env.SYNC_CONFIG_PATH = configEnv;
  });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    // Выдача пары спрашивает, за каким филиалом закреплена коробка. На
    // машине разработчика рядом лежит настоящий sync-config.json, и без
    // этого тест спрашивал бы про чужой филиал: /auth/refresh отвечал бы
    // «нет роли в этом филиале», и проверять было бы нечего. Уводим путь в
    // никуда, чтобы ответ дало env, и называем филиал мира.
    process.env.SYNC_CONFIG_PATH = '/nonexistent/sync-config.json';
    process.env.SYNC_BRANCH_ID = world.branchId;
    // Выдача требует, чтобы у роли была сеть: без неё она отвечает «нет
    // роли в этом филиале». Фикстура сеть у ролей не проставляет — она
    // раздаёт токены напрямую и этой дорогой не ходит.
    await fixture.prisma.userRole.updateMany({
      where: { userId: world.waiterId },
      data: { tenantId: world.tenantId },
    });
  });

  const server = () => fixture.app.getHttpServer();

  /// То, что лежит на телефоне после входа: сырой токен и строка под него.
  ///
  /// Через `/auth/pin-login` не идём: PIN у официанта в фикстуре не заведён,
  /// а проверяем мы здесь не вход, а обмен. Хэш считается ровно так же, как
  /// его считает сервис.
  const signIn = async () => {
    const raw = randomBytes(32).toString('hex');
    await fixture.prisma.refreshToken.create({
      data: {
        userId: world.waiterId,
        tokenHash: createHash('sha256').update(raw).digest('hex'),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });
    return { refreshToken: raw };
  };

  const refresh = (refreshToken: string) =>
    request(server()).post('/auth/refresh').send({ refreshToken });

  it('тот же токен принимают второй раз — ответ мог не доехать', async () => {
    const first = await signIn();

    const good = await refresh(first.refreshToken).expect(201);
    expect(good.body.accessToken).toBeTruthy();

    // Вот этот запрос и есть «вернулся к Wi-Fi»: телефон не получил ответа
    // выше и предъявляет тот же токен снова.
    const again = await refresh(first.refreshToken).expect(201);
    expect(again.body.accessToken).toBeTruthy();
    expect(again.body.refreshToken).toBeTruthy();
    // Пара выдана новая, а не повторена.
    expect(again.body.refreshToken).not.toBe(first.refreshToken);
  });

  it('выданной парой можно работать', async () => {
    const first = await signIn();
    const next = await refresh(first.refreshToken).expect(201);

    await request(server())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${next.body.accessToken}`)
      .expect(200);
  });

  it('заменённый токен живёт запасом, а не вторым сроком', async () => {
    const first = await signIn();
    const before = await fixture.prisma.refreshToken.findFirst({
      where: { userId: world.waiterId },
      orderBy: { createdAt: 'desc' },
    });

    await refresh(first.refreshToken).expect(201);

    const after = await fixture.prisma.refreshToken.findUnique({
      where: { id: before!.id },
    });
    expect(after).not.toBeNull();
    expect(after!.replacedAt).not.toBeNull();
    // Срок ужали, а не продлили: иначе каждая выдача оставляла бы строку на
    // тридцать дней, а телефон обновляется раз в пятнадцать минут.
    expect(after!.expiresAt.getTime()).toBeLessThan(before!.expiresAt.getTime());
  });

  it('просроченный токен по-прежнему не пускают', async () => {
    const first = await signIn();
    await fixture.prisma.refreshToken.updateMany({
      where: { userId: world.waiterId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    await refresh(first.refreshToken).expect(401);
  });

  it('выдуманный токен не пускают', async () => {
    await refresh('нет такого токена').expect(401);
  });
});
