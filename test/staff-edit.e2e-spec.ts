import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Everything about a staff member, from the till (8 Dec 2026).
///
/// Rasul: «изменить пароль/пин-код, номер, имя и другую инфо спокойно везде».
/// The till already changed name, phone, role, PIN and access; this adds the
/// password, and fixes who may do it: a branch admin hires a cook or a cashier
/// without holding the kitchen's or the till's permissions, but nobody hands
/// out — or resets the PIN of — a staff manager who holds more than they do.
describe('editing staff on the till', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let admin: string;
  let adminId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  async function role(name: string, permissionNames: string[]): Promise<string> {
    const r = await fixture.prisma.role.create({ data: { name, scope: 'BRANCH' } });
    for (const permissionName of permissionNames) {
      const permission = await fixture.prisma.permission.upsert({
        where: { name: permissionName },
        update: {},
        create: { name: permissionName, groupName: permissionName.split('.')[0] },
      });
      await fixture.prisma.rolePermission.create({ data: { roleId: r.id, permissionId: permission.id } });
    }
    return r.id;
  }

  async function person(roleId: string, phone: string): Promise<{ id: string; token: string }> {
    const user = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, phone, username: phone, pinHash: await bcrypt.hash('1111', 4) },
    });
    await fixture.prisma.userRole.create({
      data: { userId: user.id, roleId, tenantId: world.tenantId, branchId: world.branchId },
    });
    const token = fixture.tokenFor({
      userId: user.id,
      tenantId: world.tenantId,
      branchId: world.branchId,
      roleId,
    });
    return { id: user.id, token };
  }

  const patch = (token: string, userId: string, body: object) =>
    request(fixture.app.getHttpServer())
      .patch(`/staff/${userId}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  let cookRole: string;
  let adminRole: string;

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    // A branch admin as the cloud seeds one: runs the branch and its staff,
    // takes no orders and no payments.
    adminRole = await role('ADMIN_LIKE', ['iam.manage_users', 'menu.manage', 'reports.view']);
    cookRole = await role('COOK_LIKE', ['kitchen.view', 'kitchen.update_status', 'orders.view']);
    ({ id: adminId, token: admin } = await person(adminRole, '+99361000001'));
  });

  it('a branch admin hires a cook without holding the kitchen permissions', async () => {
    await request(fixture.app.getHttpServer())
      .post('/staff/invite')
      .set('Authorization', `Bearer ${admin}`)
      .send({ phone: '+99361000002', username: 'Aman', roleId: cookRole, initialPin: '4321' })
      .expect(201);
  });

  it('but not a staff manager who holds more than they do', async () => {
    const owner = await role('OWNER_LIKE', ['iam.manage_users', 'menu.manage', 'reports.view', 'payments.void']);
    await request(fixture.app.getHttpServer())
      .post('/staff/invite')
      .set('Authorization', `Bearer ${admin}`)
      .send({ phone: '+99361000002', roleId: owner, initialPin: '4321' })
      .expect(403);
  });

  it('changes name, phone, PIN and password in one go, and the change is queued for the cloud', async () => {
    const cook = await person(cookRole, '+99361000003');

    const res = await patch(admin, cook.id, {
      username: 'Merdan',
      phone: '+99361000004',
      newPin: '9876',
      newPassword: 'kitchen-door-7',
    }).expect(200);

    expect(res.body).toMatchObject({ username: 'Merdan', phone: '+99361000004', hasPin: true, hasPassword: true, mustChangePin: true });
    const row = await fixture.prisma.user.findUniqueOrThrow({ where: { id: cook.id } });
    expect(await bcrypt.compare('9876', row.pinHash!)).toBe(true);
    expect(await bcrypt.compare('kitchen-door-7', row.passwordHash!)).toBe(true);

    // The users row syncs: the cloud and the cabinet get the same edit.
    const queued = await fixture.prisma.$queryRawUnsafe<{ phone: string }[]>(
      `SELECT payload->>'phone' AS phone FROM sync_outbox
        WHERE table_name = 'users' AND row_pk::jsonb->>'id' = $1 ORDER BY id DESC LIMIT 1`,
      cook.id,
    );
    expect(queued[0]?.phone).toBe('+99361000004');
  });

  it('refuses a short password', async () => {
    const cook = await person(cookRole, '+99361000003');
    await patch(admin, cook.id, { newPassword: 'short' }).expect(400);
  });

  it('refuses a phone another account has', async () => {
    const cook = await person(cookRole, '+99361000003');
    await patch(admin, cook.id, { phone: '+99361000001' }).expect(409);
  });

  it('a cashier given the staff permission cannot reset the admin\'s PIN', async () => {
    const cashierRole = await role('CASHIER_LIKE', ['iam.manage_users', 'orders.create']);
    const cashier = await person(cashierRole, '+99361000005');
    await patch(cashier.token, adminId, { newPin: '0000' }).expect(403);
    // A name is not a way in, so it may be fixed by anyone who manages staff.
    await patch(cashier.token, adminId, { username: 'Gulya' }).expect(200);
  });

  it('lists who has a password', async () => {
    await fixture.prisma.user.update({ where: { id: adminId }, data: { passwordHash: await bcrypt.hash('x'.repeat(8), 4) } });
    const res = await request(fixture.app.getHttpServer())
      .get('/staff')
      .set('Authorization', `Bearer ${admin}`)
      .expect(200);
    const me = res.body.find((m: { id: string }) => m.id === adminId);
    expect(me).toMatchObject({ hasPassword: true, hasPin: true });
  });
});
