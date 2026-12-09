import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Расул, 10 Dec 2026: the box blocked a device that asked it often — a
/// kitchen screen polling its queue, a till refreshing — and that looked like
/// «нет связи с сервером». The box serves its own hall; only logging in is
/// limited, against guessing a PIN.
describe('the box does not block its own devices', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let kitchenToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());
  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  it('answers 250 requests in a row from one device', async () => {
    const server = fixture.app.getHttpServer();
    for (let i = 0; i < 250; i++) {
      const res = await request(server).get('/kitchen/queue').set('Authorization', `Bearer ${kitchenToken}`);
      expect(res.status).toBe(200);
    }
  });

  it('still limits PIN guessing', async () => {
    const server = fixture.app.getHttpServer();
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) {
      const res = await request(server).post('/auth/pin-login').send({ phone: '+99360000000', pin: '0000' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses).toContain(429);
  });
});
