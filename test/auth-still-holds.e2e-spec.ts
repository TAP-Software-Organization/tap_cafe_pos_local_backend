import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A signed token is a claim, not a fact.
///
/// It used to be enough on its own: the database was never asked whether the
/// person it names still exists, is still employed, or ever belonged here.
/// For the fifteen minutes an access token lives that made a sacked cashier's
/// tablet a working till — and on 8 October a tablet walked straight into a
/// different restaurant's console, without being asked to log in, because the
/// box had been re-bound under it and the token said nothing about that.
describe('a token the database no longer agrees with', () => {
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

  /// Any guarded endpoint will do; this one only reads.
  const asMe = () =>
    request(fixture.app.getHttpServer())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${token}`);

  it('lets a cashier who is still a cashier through', async () => {
    await asMe().expect(200);
  });

  it('turns away an account that has been deleted', async () => {
    // What a re-bind to another restaurant looks like from a tablet that
    // never noticed: the wipe took this person with it.
    //
    // A user of their own, because the seeded cashier opened the shift and
    // assigned the waiters — deleting them means chasing foreign keys, which
    // is beside the point being made here.
    const temp = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, username: 'Temp', phone: '+99312000777' },
    });
    await fixture.prisma.userRole.create({
      data: {
        userId: temp.id,
        roleId: world.cashierCtx.roleId,
        branchId: world.branchId,
      },
    });
    const theirToken = fixture.tokenFor({ ...world.cashierCtx, userId: temp.id });
    const theirs = () =>
      request(fixture.app.getHttpServer())
        .get('/tables/floor-plan')
        .set('Authorization', `Bearer ${theirToken}`);
    await theirs().expect(200);

    await fixture.prisma.user.delete({ where: { id: temp.id } });

    const res = await theirs().expect(401);
    expect(res.body.message).toContain('no longer exists');
  });

  it('turns away an account that has been switched off', async () => {
    // Someone leaves and is deactivated rather than deleted, which is what
    // actually happens when a cashier is let go.
    await fixture.prisma.user.update({
      where: { id: world.cashierCtx.userId },
      data: { isActive: false },
    });

    const res = await asMe().expect(401);
    expect(res.body.message).toContain('switched off');
  });

  it('turns away a role that has been taken away', async () => {
    await fixture.prisma.userRole.updateMany({
      where: { userId: world.cashierCtx.userId },
      data: { isActive: false },
    });

    const res = await asMe().expect(401);
    expect(res.body.message).toContain('no longer allowed');
  });

  it('turns away a token minted for a branch this box does not serve', async () => {
    // The 8 October case exactly: the box is re-bound, and a tablet still
    // holds a token naming the cafe that used to be here.
    const elsewhere = fixture.tokenFor({
      ...world.cashierCtx,
      branchId: '00000000-0000-4000-8000-000000000002',
    });

    await request(fixture.app.getHttpServer())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${elsewhere}`)
      .expect(401);
  });

  it('turns away a token for another company', async () => {
    const otherTenant = fixture.tokenFor({ ...world.cashierCtx, tenantId: world.branchId });

    await request(fixture.app.getHttpServer())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${otherTenant}`)
      .expect(401);
  });

  it('keeps a company-wide role working in this branch', async () => {
    // A role granted for the whole company, not one branch — an owner moving
    // between their cafes must not be locked out by this.
    // A company-scope assignment is a null branch *and* a tenant — null on
    // both is neither, which is what the seeded world happens to write and
    // what PermissionGuard rightly refuses.
    await fixture.prisma.userRole.updateMany({
      where: { userId: world.cashierCtx.userId },
      data: { branchId: null, tenantId: world.tenantId },
    });

    await asMe().expect(200);
  });

  it('still refuses a token that was never signed by this box', async () => {
    await request(fixture.app.getHttpServer())
      .get('/tables/floor-plan')
      .set('Authorization', 'Bearer not.a.token')
      .expect(401);
  });
});
