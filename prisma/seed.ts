import { PrismaClient, RoleScope } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

// ---------------------------------------------------------------------------
// Fixed ids so this script is safe to re-run against an already-seeded db —
// every entity below is "find by id, create if missing" rather than a plain
// create, so running `npm run seed` twice never duplicates or crashes.
// Not seeded at all: OtpCode/RefreshToken (session artifacts, not reference
// data). Image rows below point at real files under public/images/{folder}/
// {id}.svg, served statically (see main.ts) — real, viewable placeholder
// graphics generated locally, not fetched from the internet (this backend
// has no internet dependency by design).
// ---------------------------------------------------------------------------

// Middle groups fixed at `0000-4000-8000` (version nibble 4, variant nibble
// 8) so every id here is a spec-valid v4 UUID — class-validator's @IsUUID()
// rejects the all-zero form (e.g. 0000-0000-0000) whenever a seeded id is
// pasted into a request body (Swagger "try it out", a combo's dishId, ...),
// even though Postgres's uuid column happily stores any well-formed string
// regardless of version/variant bits.
const IDS = {
  tenant: '00000000-0000-4000-8000-000000000001',
  branch: '00000000-0000-4000-8000-000000000002',

  hallMain: '10000000-0000-4000-8000-000000000001',
  hallTerrace: '10000000-0000-4000-8000-000000000002',
  table1: '10000000-0000-4000-8000-000000000011',
  table2: '10000000-0000-4000-8000-000000000012',
  table3: '10000000-0000-4000-8000-000000000013',
  table4: '10000000-0000-4000-8000-000000000014',
  table5: '10000000-0000-4000-8000-000000000015',
  table6: '10000000-0000-4000-8000-000000000016',

  stationGrill: '20000000-0000-4000-8000-000000000001',
  stationBar: '20000000-0000-4000-8000-000000000002',

  catHotDrinks: '30000000-0000-4000-8000-000000000001',
  catColdDrinks: '30000000-0000-4000-8000-000000000002',
  catBreakfast: '30000000-0000-4000-8000-000000000003',
  catMains: '30000000-0000-4000-8000-000000000004',
  catDesserts: '30000000-0000-4000-8000-000000000005',

  extraShot: '31000000-0000-4000-8000-000000000001',
  extraOatMilk: '31000000-0000-4000-8000-000000000002',
  extraCheese: '31000000-0000-4000-8000-000000000003',
  extraSyrup: '31000000-0000-4000-8000-000000000004',

  dishCappuccino: '32000000-0000-4000-8000-000000000001',
  dishLatte: '32000000-0000-4000-8000-000000000002',
  dishIcedTea: '32000000-0000-4000-8000-000000000003',
  dishPancakes: '32000000-0000-4000-8000-000000000004',
  dishCheeseburger: '32000000-0000-4000-8000-000000000005',
  dishCaesarSalad: '32000000-0000-4000-8000-000000000006',
  dishChocolateCake: '32000000-0000-4000-8000-000000000007',

  comboBreakfast: '33000000-0000-4000-8000-000000000001',
  comboSlotDrink: '33000000-0000-4000-8000-000000000011',
  comboSlotMain: '33000000-0000-4000-8000-000000000012',

  imgCatHotDrinks: '34000000-0000-4000-8000-000000000001',
  imgCatColdDrinks: '34000000-0000-4000-8000-000000000002',
  imgCatBreakfast: '34000000-0000-4000-8000-000000000003',
  imgCatMains: '34000000-0000-4000-8000-000000000004',
  imgCatDesserts: '34000000-0000-4000-8000-000000000005',
  imgDishCappuccino: '34000000-0000-4000-8000-000000000006',
  imgDishLatte: '34000000-0000-4000-8000-000000000007',
  imgDishIcedTea: '34000000-0000-4000-8000-000000000008',
  imgDishPancakes: '34000000-0000-4000-8000-000000000009',
  imgDishCheeseburger: '34000000-0000-4000-8000-000000000010',
  imgDishCaesarSalad: '34000000-0000-4000-8000-000000000011',
  imgDishChocolateCake: '34000000-0000-4000-8000-000000000012',
  imgComboBreakfast: '34000000-0000-4000-8000-000000000013',

  shift1: '40000000-0000-4000-8000-000000000001',
  orderOpen: '41000000-0000-4000-8000-000000000001',
  orderPending: '41000000-0000-4000-8000-000000000002',
  orderClosed: '41000000-0000-4000-8000-000000000003',
  paymentClosed: '41000000-0000-4000-8000-000000000004',

  tableCall: '42000000-0000-4000-8000-000000000001',
} as const;

const PERMISSIONS: { name: string; groupName: string }[] = [
  { name: 'orders.create', groupName: 'orders' },
  { name: 'orders.view', groupName: 'orders' },
  { name: 'orders.cancel', groupName: 'orders' },
  { name: 'payments.capture', groupName: 'payments' },
  { name: 'payments.refund', groupName: 'payments' },
  { name: 'payments.void', groupName: 'payments' },
  { name: 'menu.view', groupName: 'menu' },
  { name: 'menu.manage', groupName: 'menu' },
  { name: 'menu.set_active', groupName: 'menu' },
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
    'menu.set_active',
    'customers.manage',
  ],
  WAITER: ['orders.create', 'orders.view', 'menu.view', 'tables.view'],
  KITCHEN: ['kitchen.view', 'kitchen.update_status', 'orders.view'],
};

const SEED_USERS = {
  BRANCH_ADMIN: { phone: '+99312000001', password: 'changeme123', pin: '1234', username: 'Branch Admin' },
  CASHIER: { phone: '+99312000002', pin: '2222', username: 'Cashier One' },
  WAITER: { phone: '+99312000003', pin: '3333', username: 'Waiter One' },
  KITCHEN: { phone: '+99312000004', pin: '4444', username: 'Kitchen One' },
} as const;

const SEED_EXTRA_WAITERS = [
  { phone: '+99312000005', pin: '5555', username: 'Waiter Two', tableIds: [IDS.table3] },
  { phone: '+99312000006', pin: '6666', username: 'Waiter Three', tableIds: [IDS.table5] },
  { phone: '+99312000007', pin: '7777', username: 'Waiter Four', tableIds: [IDS.table6] },
] as const;

/// find-by-id-or-create — every seeded entity below uses this instead of a
/// plain create, so re-running `npm run seed` against an already-seeded db
/// is a safe no-op rather than a unique-constraint crash.
async function ensure<T>(
  delegate: { findUnique: (args: unknown) => Promise<T | null>; create: (args: unknown) => Promise<T> },
  id: string,
  data: Record<string, unknown>,
): Promise<T> {
  const existing = await delegate.findUnique({ where: { id } });
  if (existing) return existing;
  return delegate.create({ data: { id, ...data } });
}

async function ensureDishCategory(dishId: string, categoryId: string) {
  await prisma.dishCategory.upsert({
    where: { dishId_categoryId: { dishId, categoryId } },
    update: {},
    create: { dishId, categoryId },
  });
}

async function main() {
  // -------------------------------------------------------------------
  // IAM: tenant, branch, roles, permissions, one user per role
  // -------------------------------------------------------------------

  const tenant = await prisma.tenant.upsert({
    where: { id: IDS.tenant },
    update: {},
    create: { id: IDS.tenant, name: 'Demo Cafe Co' },
  });

  const branch = await prisma.branch.upsert({
    where: { id: IDS.branch },
    update: {},
    create: { id: IDS.branch, tenantId: tenant.id, name: 'Main Branch' },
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

  // Drop legacy stoplist permission if a previous seed created it.
  const legacyStoplist = await prisma.permission.findUnique({ where: { name: 'menu.stoplist' } });
  if (legacyStoplist) {
    await prisma.rolePermission.deleteMany({ where: { permissionId: legacyStoplist.id } });
    await prisma.userPermissionOverride.deleteMany({ where: { permissionId: legacyStoplist.id } });
    await prisma.permission.delete({ where: { id: legacyStoplist.id } });
  }

  const roleByName = new Map<string, { id: string }>();
  for (const [roleName, permissionNames] of Object.entries(ROLE_PERMISSIONS)) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: { name: roleName, scope: RoleScope.BRANCH, isSystem: true },
    });
    roleByName.set(roleName, role);

    for (const permissionName of permissionNames) {
      const permission = permissionByName.get(permissionName)!;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
        update: {},
        create: { roleId: role.id, permissionId: permission.id },
      });
    }
  }

  const userByRole = new Map<string, { id: string }>();
  for (const [roleName, seed] of Object.entries(SEED_USERS)) {
    const user = await prisma.user.upsert({
      where: { phone: seed.phone },
      update: {},
      create: {
        tenantId: tenant.id,
        phone: seed.phone,
        passwordHash: 'password' in seed ? await bcrypt.hash(seed.password, 10) : undefined,
        pinHash: await bcrypt.hash(seed.pin, 10),
        username: seed.username,
        mustChangePin: false,
      },
    });
    userByRole.set(roleName, user);

    await prisma.userRole.upsert({
      where: {
        userId_roleId_tenantId_branchId: {
          userId: user.id,
          roleId: roleByName.get(roleName)!.id,
          tenantId: tenant.id,
          branchId: branch.id,
        },
      },
      update: {},
      create: {
        userId: user.id,
        roleId: roleByName.get(roleName)!.id,
        tenantId: tenant.id,
        branchId: branch.id,
      },
    });
  }
  const admin = userByRole.get('BRANCH_ADMIN')!;
  const cashier = userByRole.get('CASHIER')!;
  const waiter = userByRole.get('WAITER')!;
  const waiterRoleId = roleByName.get('WAITER')!.id;

  const extraWaiters: { id: string; phone: string; pin: string; username: string }[] = [];
  for (const seed of SEED_EXTRA_WAITERS) {
    const user = await prisma.user.upsert({
      where: { phone: seed.phone },
      update: { username: seed.username },
      create: {
        tenantId: tenant.id,
        phone: seed.phone,
        pinHash: await bcrypt.hash(seed.pin, 10),
        username: seed.username,
        mustChangePin: false,
      },
    });
    extraWaiters.push({ id: user.id, phone: seed.phone, pin: seed.pin, username: seed.username });

    await prisma.userRole.upsert({
      where: {
        userId_roleId_tenantId_branchId: {
          userId: user.id,
          roleId: waiterRoleId,
          tenantId: tenant.id,
          branchId: branch.id,
        },
      },
      update: {},
      create: {
        userId: user.id,
        roleId: waiterRoleId,
        tenantId: tenant.id,
        branchId: branch.id,
      },
    });
  }

  // One example override, demonstrating the feature: this waiter can also
  // capture payments (normally a CASHIER-only permission) at this branch.
  const paymentsCapture = permissionByName.get('payments.capture')!;
  await prisma.userPermissionOverride.upsert({
    where: {
      userId_branchId_permissionId: {
        userId: waiter.id,
        branchId: branch.id,
        permissionId: paymentsCapture.id,
      },
    },
    update: {},
    create: {
      userId: waiter.id,
      branchId: branch.id,
      permissionId: paymentsCapture.id,
      isGranted: true,
      grantedBy: admin.id,
    },
  });

  // -------------------------------------------------------------------
  // Location: halls, tables (Table 4 merged into Table 1), waiter assignment
  // -------------------------------------------------------------------

  const hallMain = await ensure(prisma.hall, IDS.hallMain, { branchId: branch.id, name: 'Main Hall' });
  const hallTerrace = await ensure(prisma.hall, IDS.hallTerrace, { branchId: branch.id, name: 'Terrace' });

  const table1 = await ensure(prisma.diningTable, IDS.table1, { hallId: hallMain.id, name: 'Table 1', maxPeople: 4 });
  await ensure(prisma.diningTable, IDS.table2, { hallId: hallMain.id, name: 'Table 2', maxPeople: 2 });
  await ensure(prisma.diningTable, IDS.table3, { hallId: hallMain.id, name: 'Table 3', maxPeople: 4 });
  // Merged into Table 1 for a bigger party — see parentTableId.
  await ensure(prisma.diningTable, IDS.table4, {
    hallId: hallMain.id,
    name: 'Table 4',
    parentTableId: table1.id,
    maxPeople: 4,
  });
  const table5 = await ensure(prisma.diningTable, IDS.table5, { hallId: hallTerrace.id, name: 'Table 5', maxPeople: 6 });
  await ensure(prisma.diningTable, IDS.table6, { hallId: hallTerrace.id, name: 'Table 6', maxPeople: 2 });

  await prisma.waiterTableAssignment.upsert({
    where: { tableId_waiterId: { tableId: IDS.table1, waiterId: waiter.id } },
    update: {},
    create: { tableId: IDS.table1, waiterId: waiter.id, assignedBy: admin.id },
  });
  await prisma.waiterTableAssignment.upsert({
    where: { tableId_waiterId: { tableId: IDS.table2, waiterId: waiter.id } },
    update: {},
    create: { tableId: IDS.table2, waiterId: waiter.id, assignedBy: admin.id },
  });
  for (const extra of extraWaiters) {
    const seed = SEED_EXTRA_WAITERS.find((w) => w.phone === extra.phone)!;
    for (const tableId of seed.tableIds) {
      await prisma.waiterTableAssignment.upsert({
        where: { tableId_waiterId: { tableId, waiterId: extra.id } },
        update: {},
        create: { tableId, waiterId: extra.id, assignedBy: admin.id },
      });
    }
  }

  await ensure(prisma.tableCall, IDS.tableCall, {
    tableId: IDS.table1,
    branchId: branch.id,
    status: 'PENDING',
  });

  // -------------------------------------------------------------------
  // Kitchen stations
  // -------------------------------------------------------------------

  const stationGrill = await ensure(prisma.kitchenStation, IDS.stationGrill, {
    branchId: branch.id,
    name: 'Grill',
    printerIp: '192.168.1.50',
  });
  const stationBar = await ensure(prisma.kitchenStation, IDS.stationBar, {
    branchId: branch.id,
    name: 'Bar',
    printerIp: '192.168.1.51',
  });

  // -------------------------------------------------------------------
  // Images — metadata rows only (see header comment), one per category,
  // dish, and combo below, so every imageId in the seeded catalog resolves.
  // -------------------------------------------------------------------

  // ext must match the real file actually sitting under public/images/{folderName}/{id}.{ext}
  // — 'svg' is a placeholder (see gen_seed_images, not checked in here) for
  // whichever items don't have a real photo yet.
  const image = (id: string, folderName: string, ext: string) => ensure(prisma.image, id, { folderName, ext });

  const imgCatHotDrinks = await image(IDS.imgCatHotDrinks, 'categories', 'svg');
  const imgCatColdDrinks = await image(IDS.imgCatColdDrinks, 'categories', 'svg');
  const imgCatBreakfast = await image(IDS.imgCatBreakfast, 'categories', 'svg');
  const imgCatMains = await image(IDS.imgCatMains, 'categories', 'svg');
  const imgCatDesserts = await image(IDS.imgCatDesserts, 'categories', 'svg');
  const imgDishCappuccino = await image(IDS.imgDishCappuccino, 'dishes', 'png');
  const imgDishLatte = await image(IDS.imgDishLatte, 'dishes', 'png');
  const imgDishIcedTea = await image(IDS.imgDishIcedTea, 'dishes', 'png');
  const imgDishPancakes = await image(IDS.imgDishPancakes, 'dishes', 'svg');
  const imgDishCheeseburger = await image(IDS.imgDishCheeseburger, 'dishes', 'svg');
  const imgDishCaesarSalad = await image(IDS.imgDishCaesarSalad, 'dishes', 'webp');
  const imgDishChocolateCake = await image(IDS.imgDishChocolateCake, 'dishes', 'svg');
  const imgComboBreakfast = await image(IDS.imgComboBreakfast, 'combos', 'jpg');

  // -------------------------------------------------------------------
  // Menu: categories, extras, dishes (+ dish-extra links), combo
  // -------------------------------------------------------------------

  const catHotDrinks = await ensure(prisma.category, IDS.catHotDrinks, {
    branchId: branch.id,
    imageId: imgCatHotDrinks.id,
    nameEn: 'Hot Drinks',
    nameRu: 'Горячие напитки',
    nameTm: 'Yssy içgiler',
    sortOrder: 1,
  });
  const catColdDrinks = await ensure(prisma.category, IDS.catColdDrinks, {
    branchId: branch.id,
    imageId: imgCatColdDrinks.id,
    nameEn: 'Cold Drinks',
    nameRu: 'Холодные напитки',
    nameTm: 'Sowuk içgiler',
    sortOrder: 2,
  });
  const catBreakfast = await ensure(prisma.category, IDS.catBreakfast, {
    branchId: branch.id,
    imageId: imgCatBreakfast.id,
    nameEn: 'Breakfast',
    nameRu: 'Завтрак',
    nameTm: 'Ertirlik',
    sortOrder: 3,
  });
  const catMains = await ensure(prisma.category, IDS.catMains, {
    branchId: branch.id,
    imageId: imgCatMains.id,
    nameEn: 'Mains',
    nameRu: 'Основные блюда',
    nameTm: 'Esasy tagamlar',
    sortOrder: 4,
  });
  await ensure(prisma.category, IDS.catDesserts, {
    branchId: branch.id,
    imageId: imgCatDesserts.id,
    nameEn: 'Desserts',
    nameRu: 'Десерты',
    nameTm: 'Süýjülikler',
    sortOrder: 5,
  });

  const extraShot = await ensure(prisma.extra, IDS.extraShot, {
    branchId: branch.id,
    nameEn: 'Extra Shot',
    nameRu: 'Доп. эспрессо',
    nameTm: 'Goşmaça espresso',
    priceDelta: 5,
  });
  const extraOatMilk = await ensure(prisma.extra, IDS.extraOatMilk, {
    branchId: branch.id,
    nameEn: 'Oat Milk',
    nameRu: 'Овсяное молоко',
    nameTm: 'Owurt süýdi',
    priceDelta: 3,
  });
  const extraCheese = await ensure(prisma.extra, IDS.extraCheese, {
    branchId: branch.id,
    nameEn: 'Extra Cheese',
    nameRu: 'Доп. сыр',
    nameTm: 'Goşmaça peýnir',
    priceDelta: 8,
  });
  const extraSyrup = await ensure(prisma.extra, IDS.extraSyrup, {
    branchId: branch.id,
    nameEn: 'Maple Syrup',
    nameRu: 'Кленовый сироп',
    nameTm: 'Klen siropy',
    priceDelta: 4,
  });

  const dishCappuccino = await ensure(prisma.dish, IDS.dishCappuccino, {
    branchId: branch.id,
    kitchenStationId: stationBar.id,
    imageId: imgDishCappuccino.id,
    nameEn: 'Cappuccino',
    nameRu: 'Капучино',
    nameTm: 'Kapuçino',
    descriptionEn: 'Espresso with steamed milk foam',
    price: 25,
    dishCategories: { create: [{ categoryId: catHotDrinks.id }] },
    dishesExtras: { create: [{ extraId: extraShot.id }, { extraId: extraOatMilk.id }] },
  });
  await ensureDishCategory(dishCappuccino.id, catHotDrinks.id);
  const dishLatte = await ensure(prisma.dish, IDS.dishLatte, {
    branchId: branch.id,
    kitchenStationId: stationBar.id,
    imageId: imgDishLatte.id,
    nameEn: 'Latte',
    nameRu: 'Латте',
    nameTm: 'Latte',
    price: 28,
    dishCategories: { create: [{ categoryId: catHotDrinks.id }] },
    dishesExtras: { create: [{ extraId: extraShot.id }, { extraId: extraOatMilk.id }] },
  });
  await ensureDishCategory(dishLatte.id, catHotDrinks.id);
  const dishIcedTea = await ensure(prisma.dish, IDS.dishIcedTea, {
    branchId: branch.id,
    kitchenStationId: stationBar.id,
    imageId: imgDishIcedTea.id,
    nameEn: 'Iced Tea',
    nameRu: 'Холодный чай',
    nameTm: 'Sowuk çaý',
    price: 18,
    dishCategories: { create: [{ categoryId: catColdDrinks.id }] },
  });
  await ensureDishCategory(dishIcedTea.id, catColdDrinks.id);
  const dishPancakes = await ensure(prisma.dish, IDS.dishPancakes, {
    branchId: branch.id,
    kitchenStationId: stationGrill.id,
    imageId: imgDishPancakes.id,
    nameEn: 'Pancakes',
    nameRu: 'Блины',
    nameTm: 'Pankeýk',
    price: 22,
    dishCategories: { create: [{ categoryId: catBreakfast.id }] },
    dishesExtras: { create: [{ extraId: extraSyrup.id }] },
  });
  await ensureDishCategory(dishPancakes.id, catBreakfast.id);
  // ensure() skips nested creates when the dish already exists — keep the
  // syrup link idempotent across re-seeds.
  await prisma.dishExtra.upsert({
    where: { dishId_extraId: { dishId: dishPancakes.id, extraId: extraSyrup.id } },
    update: {},
    create: { dishId: dishPancakes.id, extraId: extraSyrup.id },
  });
  const dishCheeseburger = await ensure(prisma.dish, IDS.dishCheeseburger, {
    branchId: branch.id,
    kitchenStationId: stationGrill.id,
    imageId: imgDishCheeseburger.id,
    nameEn: 'Cheeseburger',
    nameRu: 'Чизбургер',
    nameTm: 'Çizburger',
    price: 45,
    dishCategories: { create: [{ categoryId: catMains.id }] },
    dishesExtras: { create: [{ extraId: extraCheese.id }] },
  });
  await ensureDishCategory(dishCheeseburger.id, catMains.id);
  const dishCaesarSalad = await ensure(prisma.dish, IDS.dishCaesarSalad, {
    branchId: branch.id,
    kitchenStationId: stationGrill.id,
    imageId: imgDishCaesarSalad.id,
    nameEn: 'Caesar Salad',
    nameRu: 'Салат Цезарь',
    nameTm: 'Sezar salaty',
    price: 35,
    dishCategories: { create: [{ categoryId: catMains.id }] },
  });
  await ensureDishCategory(dishCaesarSalad.id, catMains.id);
  const dishChocolateCake = await ensure(prisma.dish, IDS.dishChocolateCake, {
    branchId: branch.id,
    imageId: imgDishChocolateCake.id,
    nameEn: 'Chocolate Cake',
    nameRu: 'Шоколадный торт',
    nameTm: 'Şokolad torty',
    price: 20,
    dishCategories: { create: [{ categoryId: IDS.catDesserts }] },
  });
  await ensureDishCategory(dishChocolateCake.id, IDS.catDesserts);

  // Attached to both Breakfast and Mains — demonstrates a combo belonging
  // to several categories at once.
  const comboBreakfast = await ensure(prisma.combo, IDS.comboBreakfast, {
    branchId: branch.id,
    imageId: imgComboBreakfast.id,
    nameEn: 'Breakfast Combo',
    nameRu: 'Завтрак-комбо',
    nameTm: 'Ertirlik combo',
    descriptionEn: 'A drink and a main, together for less',
    basePrice: 35,
    comboCategories: { create: [{ categoryId: catBreakfast.id }, { categoryId: catMains.id }] },
    slots: {
      create: [
        {
          id: IDS.comboSlotDrink,
          nameEn: 'Drink',
          nameRu: 'Напиток',
          nameTm: 'Içgi',
          sortOrder: 1,
          options: {
            create: [
              { dishId: dishCappuccino.id, isDefault: true },
              { dishId: dishLatte.id, priceDelta: 3 },
              { dishId: dishIcedTea.id },
            ],
          },
        },
        {
          id: IDS.comboSlotMain,
          nameEn: 'Main',
          nameRu: 'Основное блюдо',
          nameTm: 'Esasy tagam',
          sortOrder: 2,
          options: {
            create: [
              { dishId: dishPancakes.id, isDefault: true },
              { dishId: dishCheeseburger.id, priceDelta: 10 },
            ],
          },
        },
      ],
    },
  });

  // -------------------------------------------------------------------
  // Operations: one open shift, three orders spanning the lifecycle
  // -------------------------------------------------------------------

  const shift = await ensure(prisma.shift, IDS.shift1, {
    branchId: branch.id,
    openedBy: admin.id,
    openingCash: 500,
    status: 'OPEN',
  });

  // OPEN — waiter is actively building this one up, at an assigned table.
  await ensure(prisma.order, IDS.orderOpen, {
    tenantId: tenant.id,
    branchId: branch.id,
    shiftId: shift.id,
    tableId: table1.id,
    orderNumber: 1,
    orderType: 'DINE_IN',
    orderStatus: 'OPEN',
    guestsCount: 2,
    createdBy: waiter.id,
    subtotal: 74,
    total: 74,
    items: {
      create: [
        {
          itemType: 'DISH',
          dishId: dishCappuccino.id,
          kitchenStationId: stationBar.id,
          nameSnapshot: dishCappuccino.nameEn,
          priceSnapshot: dishCappuccino.price,
          imageIdSnapshot: dishCappuccino.imageId,
          quantity: 1,
          unitPrice: 30,
          totalPrice: 30,
          extras: { create: [{ extraId: extraShot.id, nameSnapshot: extraShot.nameEn, priceDelta: extraShot.priceDelta }] },
        },
        {
          itemType: 'DISH',
          dishId: dishPancakes.id,
          kitchenStationId: stationGrill.id,
          nameSnapshot: dishPancakes.nameEn,
          priceSnapshot: dishPancakes.price,
          imageIdSnapshot: dishPancakes.imageId,
          quantity: 2,
          unitPrice: 22,
          totalPrice: 44,
        },
      ],
    },
  });

  // PENDING — simulates a customer submission from the table tablet:
  // createdBy is null, same as the real public-order flow.
  await ensure(prisma.order, IDS.orderPending, {
    tenantId: tenant.id,
    branchId: branch.id,
    shiftId: shift.id,
    tableId: table5.id,
    orderNumber: 2,
    orderType: 'DINE_IN',
    orderStatus: 'PENDING',
    customerName: 'Walk-in',
    createdBy: null,
    subtotal: 35,
    total: 35,
    items: {
      create: [
        {
          itemType: 'COMBO',
          comboId: comboBreakfast.id,
          nameSnapshot: comboBreakfast.nameEn,
          priceSnapshot: comboBreakfast.basePrice,
          imageIdSnapshot: comboBreakfast.imageId,
          quantity: 1,
          unitPrice: 35,
          totalPrice: 35,
          comboSlots: {
            create: [
              {
                comboSlotId: IDS.comboSlotDrink,
                nameSnapshot: 'Drink',
                options: { create: [{ dishId: dishCappuccino.id, nameSnapshot: dishCappuccino.nameEn, pick: 1 }] },
              },
              {
                comboSlotId: IDS.comboSlotMain,
                nameSnapshot: 'Main',
                options: { create: [{ dishId: dishPancakes.id, nameSnapshot: dishPancakes.nameEn, pick: 1 }] },
              },
            ],
          },
        },
      ],
    },
  });

  // PAID + CLOSED — a completed sale with its captured payment, showing the
  // full history a receipt/reporting screen would read.
  const closedOrder = await ensure(prisma.order, IDS.orderClosed, {
    tenantId: tenant.id,
    branchId: branch.id,
    shiftId: shift.id,
    tableId: IDS.table2,
    orderNumber: 3,
    orderType: 'DINE_IN',
    orderStatus: 'CLOSED',
    createdBy: cashier.id,
    subtotal: 56,
    total: 56,
    amountPaid: 56,
    paidAt: new Date(),
    closedAt: new Date(),
    items: {
      create: [
        {
          itemType: 'DISH',
          dishId: dishIcedTea.id,
          kitchenStationId: stationBar.id,
          nameSnapshot: dishIcedTea.nameEn,
          priceSnapshot: dishIcedTea.price,
          imageIdSnapshot: dishIcedTea.imageId,
          quantity: 2,
          unitPrice: 18,
          totalPrice: 36,
        },
        {
          itemType: 'DISH',
          dishId: dishChocolateCake.id,
          nameSnapshot: dishChocolateCake.nameEn,
          priceSnapshot: dishChocolateCake.price,
          imageIdSnapshot: dishChocolateCake.imageId,
          quantity: 1,
          unitPrice: 20,
          totalPrice: 20,
        },
      ],
    },
  });

  await ensure(prisma.orderPayment, IDS.paymentClosed, {
    orderId: closedOrder.id,
    branchId: branch.id,
    shiftId: shift.id,
    type: 'CASH',
    amount: 56,
    givenAmount: 60,
    changeAmount: 4,
    status: 'CAPTURED',
    createdBy: cashier.id,
    capturedAt: new Date(),
  });

  // eslint-disable-next-line no-console
  console.log('Seeded:', {
    tenant: tenant.name,
    branch: branch.name,
    roles: Object.keys(ROLE_PERMISSIONS),
    logins: Object.fromEntries(
      Object.entries(SEED_USERS).map(([role, u]) => [
        role,
        'password' in u ? { phone: u.phone, password: u.password, pin: u.pin } : { phone: u.phone, pin: u.pin },
      ]),
    ),
    extraWaiters: extraWaiters.map((w) => ({ phone: w.phone, pin: w.pin, username: w.username })),
    halls: 2,
    tables: 6,
    kitchenStations: 2,
    categories: 5,
    extras: 4,
    dishes: 7,
    combos: 1,
    images: 13,
    shift: 'OPEN',
    orders: { open: 1, pending: 1, closed: 1 },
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
