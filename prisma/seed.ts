import { PrismaClient, RoleScope } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

// Same permission names as the remote backend's prisma/seed.ts (minus
// super_admin.manage_tenants, which is PLATFORM-only and meaningless on a
// single-branch local install) — kept byte-for-byte identical so nothing
// needs renaming once sync work starts. A few groups (delivery, promotions,
// gift_cards, customers, reports, audit) aren't wired to any local module
// yet — seeding them now costs nothing and keeps the Permission table's
// shape ready for when those modules land.
const PERMISSIONS: { name: string; groupName: string }[] = [
  { name: 'orders.create', groupName: 'orders' },
  { name: 'orders.view', groupName: 'orders' },
  { name: 'orders.cancel', groupName: 'orders' },
  { name: 'payments.capture', groupName: 'payments' },
  { name: 'payments.refund', groupName: 'payments' },
  { name: 'payments.void', groupName: 'payments' },
  { name: 'menu.view', groupName: 'menu' },
  { name: 'menu.manage', groupName: 'menu' },
  { name: 'tables.view', groupName: 'tables' },
  { name: 'tables.manage', groupName: 'tables' },
  { name: 'shifts.open', groupName: 'shifts' },
  { name: 'shifts.close', groupName: 'shifts' },
  { name: 'kitchen.view', groupName: 'kitchen' },
  { name: 'kitchen.update_status', groupName: 'kitchen' },
  { name: 'delivery.assign', groupName: 'delivery' },
  { name: 'delivery.update_status', groupName: 'delivery' },
  { name: 'promotions.manage', groupName: 'promotions' },
  { name: 'gift_cards.manage', groupName: 'gift_cards' },
  { name: 'customers.manage', groupName: 'customers' },
  { name: 'reports.view', groupName: 'reports' },
  { name: 'audit.view', groupName: 'audit' },
  { name: 'iam.manage_users', groupName: 'iam' },
];

// CASHIER/WAITER/KITCHEN match remote's role defaults exactly. BRANCH_ADMIN
// diverges deliberately: remote's BRANCH_ADMIN has no iam.manage_users
// because a COMPANY_OWNER/COMPANY_ADMIN sits above it — on a local install
// there is no one above the branch admin, so it gets every permission
// instead (the local install's top authority).
const ROLE_PERMISSIONS: Record<string, string[]> = {
  BRANCH_ADMIN: PERMISSIONS.map((p) => p.name),
  CASHIER: [
    'orders.create',
    'orders.view',
    'orders.cancel',
    'payments.capture',
    'shifts.open',
    'shifts.close',
    'menu.view',
    'customers.manage',
  ],
  WAITER: ['orders.create', 'orders.view', 'menu.view', 'tables.view'],
  KITCHEN: ['kitchen.view', 'kitchen.update_status', 'orders.view'],
};

async function main() {
  const tenant = await prisma.tenant.upsert({
    where: { id: '00000000-0000-0000-0000-000000000001' },
    update: {},
    create: {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Demo Cafe Co',
    },
  });

  const branch = await prisma.branch.upsert({
    where: { id: '00000000-0000-0000-0000-000000000002' },
    update: {},
    create: {
      id: '00000000-0000-0000-0000-000000000002',
      tenantId: tenant.id,
      name: 'Main Branch',
    },
  });

  const permissionRecords = await Promise.all(
    PERMISSIONS.map((p) =>
      prisma.permission.upsert({
        where: { name: p.name },
        update: {},
        create: { name: p.name, groupName: p.groupName, isSystem: true },
      }),
    ),
  );
  const permissionByName = new Map(permissionRecords.map((p) => [p.name, p]));

  for (const [roleName, permissionNames] of Object.entries(ROLE_PERMISSIONS)) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: { name: roleName, scope: RoleScope.BRANCH, isSystem: true },
    });

    for (const permissionName of permissionNames) {
      const permission = permissionByName.get(permissionName)!;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
        update: {},
        create: { roleId: role.id, permissionId: permission.id },
      });
    }
  }

  const branchAdminRole = await prisma.role.findUniqueOrThrow({
    where: { name: 'BRANCH_ADMIN' },
  });

  const passwordHash = await bcrypt.hash('changeme123', 10);
  const pinHash = await bcrypt.hash('1234', 10);

  const adminUser = await prisma.user.upsert({
    where: { phone: '+99312000001' },
    update: {},
    create: {
      tenantId: tenant.id,
      phone: '+99312000001',
      passwordHash,
      pinHash,
      username: 'Branch Admin',
      mustChangePin: false,
    },
  });

  await prisma.userRole.upsert({
    where: {
      userId_roleId_tenantId_branchId: {
        userId: adminUser.id,
        roleId: branchAdminRole.id,
        tenantId: tenant.id,
        branchId: branch.id,
      },
    },
    update: {},
    create: {
      userId: adminUser.id,
      roleId: branchAdminRole.id,
      tenantId: tenant.id,
      branchId: branch.id,
    },
  });

  // eslint-disable-next-line no-console
  console.log('Seeded:', {
    tenant: tenant.name,
    branch: branch.name,
    roles: Object.keys(ROLE_PERMISSIONS),
    adminLogin: { phone: adminUser.phone, password: 'changeme123', pin: '1234' },
  });
}

main()
  .catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
