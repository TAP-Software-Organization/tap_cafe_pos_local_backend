import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The unauthenticated tablet endpoints have no token to take a branch from,
/// so they resolve one themselves. That used to be `findFirst` with no order:
/// fine on a database with one branch, and silently wrong on one with two —
/// Postgres may return either row, so the tablet could be handed the empty
/// catalog of a branch nobody works at while the till, working from its token,
/// showed a full menu.
describe('the branch the public endpoints serve', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    delete process.env.LOCAL_BRANCH_ID;
    delete process.env.SYNC_BRANCH_ID;
  });

  afterEach(() => {
    delete process.env.LOCAL_BRANCH_ID;
    delete process.env.SYNC_BRANCH_ID;
  });

  const catalog = () => request(fixture.app.getHttpServer()).get('/public/menu/catalog');

  const secondBranch = () =>
    fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Second', address: 'x' },
    });

  it('serves the only branch when there is only one', async () => {
    const res = await catalog().expect(200);
    expect(res.body.categories.length).toBeGreaterThan(0);
  });

  it('serves the branch it was told to, not whichever comes first', async () => {
    await secondBranch();
    process.env.LOCAL_BRANCH_ID = world.branchId;

    const res = await catalog().expect(200);

    expect(res.body.categories.length).toBeGreaterThan(0);
  });

  it('says so instead of guessing when there are several', async () => {
    // The old behaviour picked one and answered 200 with an empty catalog,
    // which reads as "this cafe has no menu" rather than "ask me properly".
    await secondBranch();

    const res = await catalog().expect(503);

    expect(res.body.message).toContain('LOCAL_BRANCH_ID');
  });

  it('refuses a configured branch that is not in this database', async () => {
    process.env.LOCAL_BRANCH_ID = '00000000-0000-4000-8000-0000000000ff';

    await catalog().expect(503);
  });

  /// У кафе два цвета, и планшету нужны оба сразу: акцент красит кнопки, а
  /// второй — фон, линии и текст вокруг них. Порознь они и расходятся: зелёная
  /// кнопка приезжала бы на сером зале, который кафе не выбирало.
  it('отдаёт оба цвета кафе — и акцент, и второй', async () => {
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { themeColor: '#14532D', secondColor: '#3B2A20' },
    });

    const res = await catalog().expect(200);
    expect(res.body.appearance).toMatchObject({ accent: '#14532D', second: '#3B2A20' });

    const appearance = await request(fixture.app.getHttpServer()).get('/public/appearance').expect(200);
    expect(appearance.body).toMatchObject({ accent: '#14532D', second: '#3B2A20' });
  });

  /// Кафе, второго цвета не выбравшее, должно выглядеть ровно как раньше —
  /// поле есть, значение пустое, и планшет красит нарисованными тонами.
  it('у кафе без второго цвета он пустой, а не отсутствует', async () => {
    const res = await catalog().expect(200);
    expect(res.body.appearance.second).toBeNull();
  });

  it('applies to halls and tables too, not just the menu', async () => {
    await secondBranch();
    process.env.LOCAL_BRANCH_ID = world.branchId;

    const halls = await request(fixture.app.getHttpServer())
      .get('/public/halls')
      .expect(200);

    expect(halls.body.length).toBeGreaterThan(0);
  });
});
