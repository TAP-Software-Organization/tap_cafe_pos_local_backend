import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The receipt printer is a field on the branch rather than a row of its own —
/// one counter, one printer. It is configured through settings, but it has to
/// hold to the same address rules as a station's printer: the backend opens a
/// socket to whatever is stored here, and an unopenable address is a bill that
/// silently never prints.
describe('the receipt printer', () => {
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

  const patch = (body: Record<string, unknown>) =>
    request(fixture.app.getHttpServer())
      .patch('/settings')
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const stored = () =>
    fixture.prisma.branch.findUniqueOrThrow({ where: { id: world.branchId } });

  it('takes an address and a port', async () => {
    await patch({ receiptPrinterIp: '192.168.2.111', receiptPrinterPort: 9100 }).expect(200);

    const branch = await stored();
    expect(branch.receiptPrinterIp).toBe('192.168.2.111');
    expect(branch.receiptPrinterPort).toBe(9100);
  });

  it('rejects an address no socket could open', async () => {
    await patch({ receiptPrinterIp: 'not-an-ip' }).expect(400);
    await patch({ receiptPrinterIp: '999.999.1.1' }).expect(400);
    await patch({ receiptPrinterIp: '192.168.2' }).expect(400);

    expect((await stored()).receiptPrinterIp).toBeNull();
  });

  it('holds the port to the TCP range', async () => {
    await patch({ receiptPrinterPort: 0 }).expect(400);
    await patch({ receiptPrinterPort: 70000 }).expect(400);
    await patch({ receiptPrinterPort: 65535 }).expect(200);
  });

  it('reads a blank address as "no printer", which is how the console removes it', async () => {
    await patch({ receiptPrinterIp: '192.168.2.111' }).expect(200);

    await patch({ receiptPrinterIp: '' }).expect(200);
    expect((await stored()).receiptPrinterIp).toBeNull();
  });

  it('trims an address typed with a stray space', async () => {
    await patch({ receiptPrinterIp: '  192.168.2.111  ' }).expect(200);
    expect((await stored()).receiptPrinterIp).toBe('192.168.2.111');
  });

  it('leaves the printer alone when another setting is changed', async () => {
    await patch({ receiptPrinterIp: '192.168.2.111' }).expect(200);

    await patch({ serviceTaxPercent: 10 }).expect(200);

    const branch = await stored();
    expect(branch.receiptPrinterIp).toBe('192.168.2.111');
    expect(branch.serviceTaxPercent).toBe(10);
  });
});
