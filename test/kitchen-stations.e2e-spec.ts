import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Stations are what routes a dish to a printer, so the console has to be able
/// to add and edit them without producing rows nothing downstream can use — a
/// blank name, two stations called the same thing, or an address no socket can
/// open.
describe('kitchen stations', () => {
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
  const auth = <T extends request.Test>(req: T): T =>
    req.set('Authorization', `Bearer ${token}`) as T;

  const create = (body: Record<string, unknown>) =>
    auth(api().post('/kitchen/stations')).send(body);
  const patch = (id: string, body: Record<string, unknown>) =>
    auth(api().patch(`/kitchen/stations/${id}`)).send(body);
  const list = () => auth(api().get('/kitchen/stations'));

  describe('creating', () => {
    it('takes a name on its own and defaults the rest', async () => {
      const res = await create({ name: 'Pizza' }).expect(201);

      expect(res.body).toMatchObject({
        name: 'Pizza',
        printerIp: null,
        printerPort: 9100,
        isActive: true,
      });
    });

    it('honours isActive, so a station can be added switched off', async () => {
      const res = await create({ name: 'Pizza', isActive: false }).expect(201);
      expect(res.body.isActive).toBe(false);
    });

    it('trims the name and rejects one that is only spaces', async () => {
      const res = await create({ name: '  Pizza  ' }).expect(201);
      expect(res.body.name).toBe('Pizza');

      await create({ name: '   ' }).expect(400);
    });

    it('refuses a second station with the same name, whatever the case', async () => {
      await create({ name: 'Pizza' }).expect(201);
      await create({ name: 'pizza' }).expect(409);
    });

    it('stores a blank address as null rather than an empty string', async () => {
      const res = await create({ name: 'Pizza', printerIp: '  ' }).expect(201);
      expect(res.body.printerIp).toBeNull();
    });

    it('rejects an address no socket could open', async () => {
      await create({ name: 'Pizza', printerIp: 'not-an-ip' }).expect(400);
      await create({ name: 'Pizza', printerIp: '999.999.1.1' }).expect(400);
    });

    it('holds the port to the TCP range', async () => {
      await create({ name: 'Pizza', printerPort: 0 }).expect(400);
      await create({ name: 'Pizza', printerPort: 70000 }).expect(400);
      await create({ name: 'Pizza', printerPort: 65535 }).expect(201);
    });
  });

  describe('editing', () => {
    let stationId: string;

    beforeEach(async () => {
      const res = await create({ name: 'Pizza' }).expect(201);
      stationId = res.body.id;
    });

    it('changes one field without disturbing the others', async () => {
      const res = await patch(stationId, { printerIp: '192.168.2.111' }).expect(200);
      expect(res.body).toMatchObject({
        name: 'Pizza',
        printerIp: '192.168.2.111',
        isActive: true,
      });
    });

    it('clears the printer when the address is emptied', async () => {
      await patch(stationId, { printerIp: '192.168.2.111' }).expect(200);
      const res = await patch(stationId, { printerIp: '' }).expect(200);
      expect(res.body.printerIp).toBeNull();
    });

    it('keeps its own name on a rename that changes nothing', async () => {
      await patch(stationId, { name: 'Pizza' }).expect(200);
    });

    it('refuses a rename onto another station', async () => {
      await create({ name: 'Grill' }).expect(201);
      await patch(stationId, { name: 'Grill' }).expect(409);
    });

    it('applies the same field rules as creating', async () => {
      await patch(stationId, { name: '  ' }).expect(400);
      await patch(stationId, { printerIp: '10.0.0' }).expect(400);
      await patch(stationId, { printerPort: 99999 }).expect(400);
    });

    it('answers a malformed id with a miss, not a crash', async () => {
      await patch('not-a-uuid', { name: 'x' }).expect(404);
      await auth(api().delete('/kitchen/stations/not-a-uuid')).expect(404);
    });

    it('will not touch another branch\'s station', async () => {
      const otherBranch = await fixture.prisma.branch.create({
        data: { tenantId: world.tenantId, name: 'Second', address: 'x' },
      });
      const other = await fixture.prisma.kitchenStation.create({
        data: { branchId: otherBranch.id, name: 'Elsewhere' },
      });

      await patch(other.id, { name: 'Mine now' }).expect(404);
      await auth(api().delete(`/kitchen/stations/${other.id}`)).expect(404);
      // ...and it stays out of this branch's list, name clash or not.
      const names = (await list().expect(200)).body.map((s: { name: string }) => s.name);
      expect(names).not.toContain('Elsewhere');
    });
  });

  describe('listing', () => {
    it('keeps a station in place after an edit', async () => {
      await create({ name: 'Alpha' }).expect(201);
      await create({ name: 'Beta' }).expect(201);
      const created = await create({ name: 'Gamma' }).expect(201);

      const before = (await list().expect(200)).body.map((s: { name: string }) => s.name);
      await patch(created.body.id, { printerIp: '192.168.2.111' }).expect(200);
      const after = (await list().expect(200)).body.map((s: { name: string }) => s.name);

      expect(after).toEqual(before);
    });

    it('reports how much of the menu each station carries', async () => {
      const res = await list().expect(200);
      const seeded = res.body.find((s: { id: string }) => s.id === world.stationId);
      expect(seeded.dishCount).toBeGreaterThan(0);

      const empty = await create({ name: 'Pizza' }).expect(201);
      const again = await list().expect(200);
      expect(again.body.find((s: { id: string }) => s.id === empty.body.id).dishCount).toBe(0);
    });
  });

  describe('deleting', () => {
    it('refuses while dishes still print here, and says how many', async () => {
      // A dish must have a station, so deleting one out from under its dishes
      // would leave them with nowhere to print.
      const res = await auth(
        api().delete(`/kitchen/stations/${world.stationId}`),
      ).expect(409);

      expect(res.body.message).toMatch(/still print here/);
      const dish = await fixture.prisma.dish.findUniqueOrThrow({
        where: { id: world.dishId },
      });
      expect(dish.kitchenStationId).toBe(world.stationId);
    });

    it('goes once its dishes have been moved elsewhere', async () => {
      const elsewhere = await create({ name: 'Pastry' }).expect(201);
      await fixture.prisma.dish.updateMany({
        where: { kitchenStationId: world.stationId },
        data: { kitchenStationId: elsewhere.body.id },
      });

      await auth(api().delete(`/kitchen/stations/${world.stationId}`)).expect(200);
    });

    it('frees the name for reuse', async () => {
      const res = await create({ name: 'Pizza' }).expect(201);
      await auth(api().delete(`/kitchen/stations/${res.body.id}`)).expect(200);
      await create({ name: 'Pizza' }).expect(201);
    });
  });
});
