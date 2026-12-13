import { randomUUID } from 'node:crypto';

import { PrismaClient } from '@prisma/client';
import { RequestContext } from '../src/common/types/request-context';

/// The smallest world an order test needs: one branch, one open shift, a hall
/// with two tables, a station, and a dish. Deliberately hand-built rather than
/// reusing prisma/seed.ts — that file is a demo fixture that keeps growing, and
/// a test that breaks when someone adds a promotion to it teaches nothing.
export interface TestWorld {
  tenantId: string;
  branchId: string;
  shiftId: string;
  waiterId: string;
  waiterCtx: RequestContext;
  cashierCtx: RequestContext;
  /// A cook at a screen station: kitchen permissions and nothing else, which
  /// is what makes it worth having — it proves the kitchen endpoints do not
  /// quietly need a cashier's rights.
  kitchenCtx: RequestContext;
  assignedTableId: string;
  otherTableId: string;
  dishId: string;
  categoryId: string;
  extraId: string;
  altDishId: string;
  comboId: string;
  comboSlotId: string;
  stationId: string;
  /// The door the branch's shelves are behind (card #138). Every storage
  /// place needs one, so the world hands out a ready one.
  warehouseId: string;
  /// The shelf the world's own delivery landed on, and the product on it.
  /// Both dishes' tech cards point at this product, and there is far more of
  /// it than any suite can sell.
  storagePlaceId: string;
  productId: string;
}

export async function buildWorld(prisma: PrismaClient): Promise<TestWorld> {
  const tenant = await prisma.tenant.create({
    data: { name: 'Test Tenant' },
  });
  const branch = await prisma.branch.create({
    data: { tenantId: tenant.id, name: 'Main', address: 'x' },
  });

  const waiterRole = await prisma.role.create({
    data: { name: 'WAITER', scope: 'BRANCH' },
  });
  const cashierRole = await prisma.role.create({
    data: { name: 'CASHIER', scope: 'BRANCH' },
  });

  // Both roles need every permission the order endpoints ask for; the tests
  // are about the role-specific rules layered on top, not about RBAC wiring.
  const permissionNames = [
    'orders.create',
    'orders.view',
    'orders.cancel',
    'payments.capture',
    'payments.void',
    'payments.refund',
    'tables.view',
    'tables.manage',
    'tables.set_status',
      'menu.view',
    'menu.manage',
    // The till's own menu switch, which the real seed gives a cashier too —
    // and which the kitchen deliberately does not get.
    'menu.set_active',
    'settings.manage',
    // Opening and closing a shift is a till action like any other; the
    // kitchen role below deliberately has neither, which is what makes the
    // permission check testable.
    'shifts.open',
    'shifts.close',
    'delivery.assign',
    'delivery.update_status',
    'iam.manage_users',
    // The store room is its own right now: menu.manage stopped opening it
    // (Rasul, 11 Dec 2026). The tests that walk stock hold it explicitly.
    'stock.view',
    'stock.move',
    'stock.manage',
    // Время стола (13 дек 2026): сеанс и его правка. На проде паузу кассиру
    // не дают, и тест на это живёт в своей спеке со своей ролью.
    'orders.table_time',
    'orders.table_time_fix',
  ];
  const kitchenPermissionNames = ['kitchen.view', 'kitchen.update_status'];
  const permissions = await Promise.all(
    permissionNames.map((name) =>
      prisma.permission.create({ data: { name, groupName: name.split('.')[0] } }),
    ),
  );
  for (const role of [waiterRole, cashierRole]) {
    await prisma.rolePermission.createMany({
      data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })),
    });
  }

  const kitchenRole = await prisma.role.create({
    data: { name: 'KITCHEN', scope: 'BRANCH' },
  });
  const kitchenPermissions = await Promise.all(
    kitchenPermissionNames.map((name) =>
      prisma.permission.create({ data: { name, groupName: 'kitchen' } }),
    ),
  );
  await prisma.rolePermission.createMany({
    data: kitchenPermissions.map((p) => ({ roleId: kitchenRole.id, permissionId: p.id })),
  });

  const waiter = await prisma.user.create({
    data: { tenantId: tenant.id, username: 'Waiter', phone: `+9931${Date.now() % 10000000}` },
  });
  const cashier = await prisma.user.create({
    data: { tenantId: tenant.id, username: 'Cashier', phone: `+9932${Date.now() % 10000000}` },
  });
  await prisma.userRole.create({
    data: { userId: waiter.id, roleId: waiterRole.id, branchId: branch.id },
  });
  await prisma.userRole.create({
    data: { userId: cashier.id, roleId: cashierRole.id, branchId: branch.id },
  });

  const cook = await prisma.user.create({
    data: { tenantId: tenant.id, username: 'Cook', phone: `+9934${Date.now() % 10000000}` },
  });
  await prisma.userRole.create({
    data: { userId: cook.id, roleId: kitchenRole.id, branchId: branch.id },
  });

  const hall = await prisma.hall.create({ data: { branchId: branch.id, name: 'Hall' } });
  const assigned = await prisma.diningTable.create({
    data: { hallId: hall.id, name: 'Table 1', maxPeople: 4 },
  });
  const other = await prisma.diningTable.create({
    data: { hallId: hall.id, name: 'Table 2', maxPeople: 2 },
  });
  await prisma.waiterTableAssignment.create({
    data: { tableId: assigned.id, waiterId: waiter.id, assignedBy: cashier.id },
  });

  // No printerIp: the auto-printer treats that as "nothing to print", which is
  // what lets these tests run without a printer on the network.
  const station = await prisma.kitchenStation.create({
    data: { branchId: branch.id, name: 'Bar' },
  });
  const category = await prisma.category.create({
    data: { branchId: branch.id, nameEn: 'Drinks', nameRu: 'Напитки', nameTm: 'Içgiler' },
  });
  // A dish may not be created without a tech card, and a card points at the
  // branch's own products — so the world needs a shelf with something on it
  // before it can have a menu at all. The delivery is deliberately huge:
  // availability is read from the ledger, and a world that runs out of milk
  // halfway through a suite would fail tests that are about something else.
  const warehouse = await prisma.warehouse.create({
    data: { tenantId: tenant.id, branchId: branch.id, nameEn: 'Warehouse', nameRu: 'Склад' },
  });
  const place = await prisma.storagePlace.create({
    data: {
      branchId: branch.id,
      warehouseId: warehouse.id,
      nameEn: 'Shelf',
      nameRu: 'Полка',
      // Deliberately not the branch's default. Half the stock specs make a
      // default of their own and then assert a deduction landed on it; the
      // ledger takes the default first and the oldest second, so a default
      // here would quietly win every one of those. Nothing else minds: the
      // ledger falls back to the only active place when no default is set.
      isDefault: false,
    },
  });
  const milk = await prisma.stockProduct.create({
    data: {
      branchId: branch.id,
      tenantId: tenant.id,
      nameEn: 'Milk',
      nameRu: 'Молоко',
      baseUnit: 'ML',
    },
  });
  await prisma.stockMovement.create({
    data: {
      id: randomUUID(),
      branchId: branch.id,
      storagePlaceId: place.id,
      productId: milk.id,
      qtyDelta: 1_000_000,
      valueDelta: 1000,
      reason: 'PURCHASE',
      sourceKind: 'PURCHASE_LINE',
      sourceId: randomUUID(),
      occurredAt: new Date(),
    },
  });

  const aDish = (data: Record<string, unknown>) =>
    makeDish(prisma, { branchId: branch.id, productId: milk.id }, data);

  const dish = await aDish({
    branchId: branch.id,
    nameEn: 'Latte',
    nameRu: 'Латте',
    nameTm: 'Latte',
    price: 10,
    kitchenStationId: station.id,
  });
  await prisma.dishCategory.create({ data: { dishId: dish.id, categoryId: category.id } });

  // One extra offered on the dish, so specs can change a line's composition.
  const extra = await prisma.extra.create({
    data: {
      branchId: branch.id,
      nameEn: 'Oat milk',
      nameRu: 'Овсяное молоко',
      nameTm: 'Süýt',
      priceDelta: 3,
    },
  });
  await prisma.dishExtra.create({ data: { dishId: dish.id, extraId: extra.id } });

  // A second dish, so a combo slot has something to switch between.
  const altDish = await aDish({
    branchId: branch.id,
    nameEn: 'Espresso',
    nameRu: 'Эспрессо',
    nameTm: 'Espresso',
    price: 8,
    kitchenStationId: station.id,
  });
  await prisma.dishCategory.create({
    data: { dishId: altDish.id, categoryId: category.id },
  });

  // One combo with one single-pick slot offering both dishes.
  const combo = await prisma.combo.create({
    data: {
      branchId: branch.id,
      nameEn: 'Morning set',
      nameRu: 'Утренний сет',
      nameTm: 'Ertirlik toplumy',
      basePrice: 12,
    },
  });
  const comboSlot = await prisma.comboSlot.create({
    data: { comboId: combo.id, nameEn: 'Drink', quantity: 1 },
  });
  await prisma.comboSlotOption.createMany({
    data: [
      { comboSlotId: comboSlot.id, dishId: dish.id, isDefault: true },
      { comboSlotId: comboSlot.id, dishId: altDish.id, priceDelta: 2 },
    ],
  });

  const shift = await prisma.shift.create({
    data: { branchId: branch.id, openedBy: cashier.id, openingCash: 0, status: 'OPEN' },
  });

  return {
    tenantId: tenant.id,
    branchId: branch.id,
    warehouseId: warehouse.id,
    shiftId: shift.id,
    waiterId: waiter.id,
    waiterCtx: {
      userId: waiter.id,
      tenantId: tenant.id,
      branchId: branch.id,
      roleId: waiterRole.id,
    },
    cashierCtx: {
      userId: cashier.id,
      tenantId: tenant.id,
      branchId: branch.id,
      roleId: cashierRole.id,
    },
    kitchenCtx: {
      userId: cook.id,
      tenantId: tenant.id,
      branchId: branch.id,
      roleId: kitchenRole.id,
    },
    assignedTableId: assigned.id,
    otherTableId: other.id,
    dishId: dish.id,
    categoryId: category.id,
    extraId: extra.id,
    altDishId: altDish.id,
    comboId: combo.id,
    comboSlotId: comboSlot.id,
    stationId: station.id,
    storagePlaceId: place.id,
    productId: milk.id,
  };
}

/**
 * A dish with a tech card, for a spec that builds its own rather than taking
 * the world's. A dish may not be created without one, and the world's own
 * product is the obvious thing to point at.
 *
 * Card first, dish second: a recipe line names its owner by id without a
 * foreign key — the owner may be a dish, a size, an extra or a product — so
 * the line can be written for a dish that is not there yet, and the dish then
 * arrives to a card that already exists. A transaction around the pair would
 * do as well, and is what the services use; here it would hold a lock across
 * the whole world build, and this suite's reset already fights TRUNCATE for
 * those.
 */
export async function makeDish(
  prisma: PrismaClient,
  shelf: Pick<TestWorld, 'branchId' | 'productId'>,
  data: Record<string, unknown>,
): Promise<{ id: string }> {
  const id = randomUUID();
  await prisma.stockRecipeLine.create({
    data: {
      branchId: shelf.branchId,
      ownerKind: 'DISH',
      ownerId: id,
      productId: shelf.productId,
      grossQty: 1,
    },
  });
  await prisma.dish.create({ data: { id, ...data } as never });
  return { id };
}
