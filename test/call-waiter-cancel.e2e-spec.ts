import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A guest taking back a call for the waiter. The button that made it says
/// "cancel" for a minute afterwards, because the commonest reason to press
/// it twice is that nobody came — and the second commonest is that the
/// guest no longer needs anyone.
describe('taking back a call for the waiter', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
  });

  const server = () => fixture.app.getHttpServer();
  const call = () =>
    request(server()).post(`/tables/${world.assignedTableId}/call-waiter`);
  const cancel = () =>
    request(server()).delete(`/tables/${world.assignedTableId}/call-waiter`);
  const calls = () => fixture.prisma.tableCall.findMany();

  it('withdraws a call nobody has picked up', async () => {
    await call().expect(201);
    expect(await calls()).toHaveLength(1);

    const res = await cancel().expect(200);

    expect(res.body).toEqual({ cancelled: true, reason: null });
    // Deleted, not marked: a request taken back before anyone saw it did not
    // happen, and the row would only be noise in a count of how often guests
    // needed help.
    expect(await calls()).toHaveLength(0);
  });

  it('says someone is on the way once a waiter has taken it', async () => {
    await call().expect(201);
    const [pending] = await calls();
    await fixture.prisma.tableCall.update({
      where: { id: pending.id },
      data: { status: 'ACKNOWLEDGED' },
    });

    const res = await cancel().expect(200);

    expect(res.body).toEqual({ cancelled: false, reason: 'ON_THE_WAY' });
    // Still there: the waiter is already walking over, and deleting the
    // reason would send them to a table that has forgotten asking.
    expect(await calls()).toHaveLength(1);
  });

  it('says there was nothing to take back', async () => {
    const res = await cancel().expect(200);

    expect(res.body).toEqual({ cancelled: false, reason: 'NONE' });
  });

  it('lets the guest call again after taking one back', async () => {
    await call().expect(201);
    await cancel().expect(200);

    await call().expect(201);

    expect(await calls()).toHaveLength(1);
  });
});
