/// Rebuilds the menu for a demo, leaving the room itself alone.
///
/// Wipes orders and everything that hangs off a dish — extras, combos,
/// promotions — and puts a full cafe menu in their place. Tenant, branch,
/// staff, halls, tables, waiter assignments, kitchen stations and the open
/// shift are untouched: those are the parts a demo is set up around.
///
///   npx ts-node prisma/demo-menu.ts
import { randomUUID } from 'node:crypto';

import { PrismaClient } from '@prisma/client';
import { INGREDIENTS } from './dish-ingredients';

const prisma = new PrismaClient();

/// Deliberately unused: the stock pictures under public/images did not suit
/// the menu, so nothing carries an image. The files are still on disk and the
/// ids below still resolve, so putting them back is a one-line change.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const UNUSED_IMAGE = {
  cappuccino: '34000000-0000-4000-8000-000000000006',
  latte: '34000000-0000-4000-8000-000000000007',
  icedTea: '34000000-0000-4000-8000-000000000008',
  pancakes: '34000000-0000-4000-8000-000000000009',
  burger: '34000000-0000-4000-8000-000000000010',
  caesar: '34000000-0000-4000-8000-000000000011',
  chocolateCake: '34000000-0000-4000-8000-000000000012',
  combo: '34000000-0000-4000-8000-000000000013',
} as const;

interface DishSeed {
  key: string;
  en: string;
  ru: string;
  tm: string;
  price: number;
  category: string;
  station: 'Bar' | 'Grill';
  isNew?: boolean;
  extras?: string[];
}

/// Prices are in manat, in the range the branch already used (8–95).
const DISHES: DishSeed[] = [
  // Hot drinks — all off the bar.
  { key: 'espresso', en: 'Espresso', ru: 'Эспрессо', tm: 'Espresso', price: 15, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'americano', en: 'Americano', ru: 'Американо', tm: 'Amerikano', price: 18, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'cappuccino', en: 'Cappuccino', ru: 'Капучино', tm: 'Kapuçino', price: 25, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'latte', en: 'Latte', ru: 'Латте', tm: 'Latte', price: 28, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'flatWhite', en: 'Flat White', ru: 'Флэт уайт', tm: 'Flat White', price: 30, category: 'Hot Drinks', station: 'Bar', isNew: true, extras: ['shot', 'oat'] },
  { key: 'hotChocolate', en: 'Hot Chocolate', ru: 'Горячий шоколад', tm: 'Gyzgyn şokolad', price: 26, category: 'Hot Drinks', station: 'Bar' },
  { key: 'blackTea', en: 'Black Tea', ru: 'Чёрный чай', tm: 'Gara çaý', price: 12, category: 'Hot Drinks', station: 'Bar' },
  { key: 'greenTea', en: 'Green Tea', ru: 'Зелёный чай', tm: 'Gök çaý', price: 12, category: 'Hot Drinks', station: 'Bar' },

  // Cold drinks.
  { key: 'icedLatte', en: 'Iced Latte', ru: 'Айс латте', tm: 'Buzly latte', price: 30, category: 'Cold Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'icedTea', en: 'Iced Tea', ru: 'Холодный чай', tm: 'Sowuk çaý', price: 18, category: 'Cold Drinks', station: 'Bar' },
  { key: 'orangeJuice', en: 'Fresh Orange Juice', ru: 'Апельсиновый фреш', tm: 'Apelsin freşi', price: 32, category: 'Cold Drinks', station: 'Bar', isNew: true },
  { key: 'lemonade', en: 'Lemonade', ru: 'Лимонад', tm: 'Limonad', price: 22, category: 'Cold Drinks', station: 'Bar' },
  { key: 'water', en: 'Mineral Water', ru: 'Минеральная вода', tm: 'Mineral suw', price: 8, category: 'Cold Drinks', station: 'Bar' },

  // Breakfast — off the grill.
  { key: 'pancakes', en: 'Pancakes', ru: 'Панкейки', tm: 'Pankeýk', price: 22, category: 'Breakfast', station: 'Grill' },
  { key: 'scrambledEggs', en: 'Scrambled Eggs', ru: 'Яичница-болтунья', tm: 'Omlet', price: 24, category: 'Breakfast', station: 'Grill', extras: ['bacon'] },
  { key: 'avocadoToast', en: 'Avocado Toast', ru: 'Тост с авокадо', tm: 'Awokadoly tost', price: 34, category: 'Breakfast', station: 'Grill', isNew: true, extras: ['bacon'] },
  { key: 'syrniki', en: 'Syrniki', ru: 'Сырники', tm: 'Syrnik', price: 26, category: 'Breakfast', station: 'Grill' },

  // Mains.
  { key: 'cheeseburger', en: 'Cheeseburger', ru: 'Чизбургер', tm: 'Çizburger', price: 45, category: 'Mains', station: 'Grill', extras: ['cheese', 'bacon'] },
  { key: 'caesar', en: 'Caesar Salad', ru: 'Салат Цезарь', tm: 'Sezar salaty', price: 35, category: 'Mains', station: 'Grill' },
  { key: 'grilledChicken', en: 'Grilled Chicken', ru: 'Курица гриль', tm: 'Gril towuk', price: 52, category: 'Mains', station: 'Grill', extras: ['vegetables'] },
  { key: 'beefSteak', en: 'Beef Steak', ru: 'Стейк из говядины', tm: 'Sygyr steýk', price: 95, category: 'Mains', station: 'Grill', extras: ['vegetables'] },
  { key: 'pizza', en: 'Margherita Pizza', ru: 'Пицца Маргарита', tm: 'Margarita picca', price: 48, category: 'Mains', station: 'Grill', extras: ['cheese'] },
  { key: 'kebab', en: 'Lamb Kebab', ru: 'Шашлык из баранины', tm: 'Goýun kebaby', price: 65, category: 'Mains', station: 'Grill', extras: ['vegetables'] },

  // Desserts come off the bar counter, so they land on a ticket like anything
  // else — a dish routed nowhere never reaches the kitchen at all.
  { key: 'chocolateCake', en: 'Chocolate Cake', ru: 'Шоколадный торт', tm: 'Şokolad tort', price: 20, category: 'Desserts', station: 'Bar' },
  { key: 'cheesecake', en: 'Cheesecake', ru: 'Чизкейк', tm: 'Çizkeýk', price: 28, category: 'Desserts', station: 'Bar' },
  { key: 'tiramisu', en: 'Tiramisu', ru: 'Тирамису', tm: 'Tiramisu', price: 32, category: 'Desserts', station: 'Bar', isNew: true },
  { key: 'iceCream', en: 'Ice Cream', ru: 'Мороженое', tm: 'Doňdurma', price: 15, category: 'Desserts', station: 'Bar' },
  { key: 'macchiato', en: 'Macchiato', ru: 'Макиато', tm: 'Makiato', price: 22, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'mocha', en: 'Mocha', ru: 'Мокко', tm: 'Mokko', price: 32, category: 'Hot Drinks', station: 'Bar', extras: ['shot', 'syrup', 'oat'] },
  { key: 'herbalTea', en: 'Herbal Tea', ru: 'Травяной чай', tm: 'Ot çaýy', price: 14, category: 'Hot Drinks', station: 'Bar' },
  { key: 'icedAmericano', en: 'Iced Americano', ru: 'Айс американо', tm: 'Buzly amerikano', price: 24, category: 'Cold Drinks', station: 'Bar', extras: ['shot', 'syrup'] },
  { key: 'milkshake', en: 'Milkshake', ru: 'Молочный коктейль', tm: 'Süýtli kokteýl', price: 35, category: 'Cold Drinks', station: 'Bar', isNew: true },
  { key: 'appleJuice', en: 'Apple Juice', ru: 'Яблочный сок', tm: 'Alma şiresi', price: 20, category: 'Cold Drinks', station: 'Bar' },
  { key: 'smoothie', en: 'Berry Smoothie', ru: 'Ягодный смузи', tm: 'Miweli smuzi', price: 38, category: 'Cold Drinks', station: 'Bar', isNew: true },
  { key: 'omelette', en: 'Cheese Omelette', ru: 'Омлет с сыром', tm: 'Peýnirli omlet', price: 28, category: 'Breakfast', station: 'Grill', extras: ['cheese', 'bacon'] },
  { key: 'granola', en: 'Granola Bowl', ru: 'Гранола с йогуртом', tm: 'Granola', price: 30, category: 'Breakfast', station: 'Grill' },
  { key: 'porridge', en: 'Oat Porridge', ru: 'Овсяная каша', tm: 'Süle bulamagy', price: 18, category: 'Breakfast', station: 'Grill' },
  { key: 'clubSandwich', en: 'Club Sandwich', ru: 'Клаб-сэндвич', tm: 'Klub sendwiç', price: 42, category: 'Mains', station: 'Grill', extras: ['cheese', 'bacon'] },
  { key: 'carbonara', en: 'Pasta Carbonara', ru: 'Паста карбонара', tm: 'Karbonara makaron', price: 55, category: 'Mains', station: 'Grill', extras: ['cheese'] },
  { key: 'salmon', en: 'Grilled Salmon', ru: 'Лосось на гриле', tm: 'Gril losos', price: 88, category: 'Mains', station: 'Grill', isNew: true, extras: ['vegetables'] },
  { key: 'greekSalad', en: 'Greek Salad', ru: 'Греческий салат', tm: 'Grek salaty', price: 32, category: 'Mains', station: 'Grill' },
  { key: 'lagman', en: 'Lagman', ru: 'Лагман', tm: 'Lagman', price: 45, category: 'Mains', station: 'Grill' },
  { key: 'plov', en: 'Plov', ru: 'Плов', tm: 'Palow', price: 40, category: 'Mains', station: 'Grill' },
  { key: 'napoleon', en: 'Napoleon Cake', ru: 'Наполеон', tm: 'Napoleon torty', price: 26, category: 'Desserts', station: 'Bar' },
  { key: 'medovik', en: 'Honey Cake', ru: 'Медовик', tm: 'Bally tort', price: 26, category: 'Desserts', station: 'Bar' },
  { key: 'brownie', en: 'Chocolate Brownie', ru: 'Брауни', tm: 'Brauni', price: 24, category: 'Desserts', station: 'Bar', isNew: true },
  { key: 'fruitPlate', en: 'Fruit Plate', ru: 'Фруктовая тарелка', tm: 'Miwe tabagy', price: 45, category: 'Desserts', station: 'Bar' },
];

const EXTRAS = [
  { key: 'shot', en: 'Extra Shot', ru: 'Двойная порция', tm: 'Goşmaça şot', price: 6 },
  { key: 'syrup', en: 'Syrup', ru: 'Сироп', tm: 'Sirop', price: 4 },
  { key: 'oat', en: 'Oat Milk', ru: 'Овсяное молоко', tm: 'Süle süýdi', price: 5 },
  { key: 'cheese', en: 'Extra Cheese', ru: 'Дополнительный сыр', tm: 'Goşmaça peýnir', price: 8 },
  { key: 'bacon', en: 'Bacon', ru: 'Бекон', tm: 'Bekon', price: 12 },
  { key: 'vegetables', en: 'Grilled Vegetables', ru: 'Овощи гриль', tm: 'Gril gök önüm', price: 10 },
  { key: 'caramel', en: 'Caramel', ru: 'Карамель', tm: 'Karamel', price: 5 },
  { key: 'whipped', en: 'Whipped Cream', ru: 'Взбитые сливки', tm: 'Kremli köpük', price: 6 },
  { key: 'egg', en: 'Fried Egg', ru: 'Яйцо', tm: 'Gowrulan ýumurtga', price: 7 },
  { key: 'mushrooms', en: 'Mushrooms', ru: 'Грибы', tm: 'Kömelek', price: 9 },
  { key: 'jalapeno', en: 'Jalapeño', ru: 'Халапеньо', tm: 'Halapenýo', price: 5 },
  { key: 'fries', en: 'Side of Fries', ru: 'Картофель фри', tm: 'Fri kartoşka', price: 14 },
];

async function main(): Promise<void> {
  const branch = await prisma.branch.findFirstOrThrow();
  const stations = await prisma.kitchenStation.findMany({ where: { branchId: branch.id } });
  const stationId = (name: 'Bar' | 'Grill') => {
    const found = stations.find((s) => s.name === name);
    if (!found) throw new Error(`Kitchen station "${name}" is missing — is this the right branch?`);
    return found.id;
  };

  const categories = await prisma.category.findMany({ where: { branchId: branch.id } });
  const categoryId = (nameEn: string) => {
    const found = categories.find((c) => c.nameEn === nameEn);
    if (!found) throw new Error(`Category "${nameEn}" is missing`);
    return found.id;
  };

  await prisma.$transaction(async (tx) => {
    // Orders first: order items point at dishes, and leaving them behind would
    // give the demo a history of things no longer on the menu.
    await tx.order.deleteMany({});
    // Promotion targets cascade from dishes, which would leave item-scope
    // promotions with nothing to apply to — invalid by the engine's own rules.
    await tx.promotion.deleteMany({});
    await tx.combo.deleteMany({});
    await tx.extra.deleteMany({});
    await tx.dish.deleteMany({});

    // No orders means no occupied tables, and numbering starts fresh.
    await tx.diningTable.updateMany({ data: { status: 'FREE' } });
    await tx.shift.updateMany({ data: { lastOrderNumber: 0 } });
  });

  const extraIds = new Map<string, string>();
  for (const extra of EXTRAS) {
    const row = await prisma.extra.create({
      data: {
        branchId: branch.id,
        nameEn: extra.en,
        nameRu: extra.ru,
        nameTm: extra.tm,
        priceDelta: extra.price,
      },
    });
    extraIds.set(extra.key, row.id);
  }

  // A demo pantry. No dish may exist without a tech card, and a card points
  // at the branch's own products — so a menu needs a shelf before it can be
  // written. These are demo cards, not recipes anyone cooked from: enough
  // that every dish takes something off the shelf, which is what the rule is
  // about. The deliveries are large so nothing in a demo ever reads as out.
  const PANTRY = [
    { key: 'Bar', en: 'Milk', ru: 'Молоко', tm: 'Süýt', unit: 'ML' as const },
    { key: 'Grill', en: 'Meat', ru: 'Мясо', tm: 'Et', unit: 'G' as const },
  ];
  const place =
    (await prisma.storagePlace.findFirst({ where: { branchId: branch.id, isActive: true } })) ??
    (await prisma.storagePlace.create({
      data: {
        branchId: branch.id,
        warehouseId: (await prisma.warehouse.findFirstOrThrow({ where: { branchId: branch.id } }))
          .id,
        nameEn: 'Shelf',
        nameRu: 'Полка',
        nameTm: 'Tekje',
        isDefault: true,
      },
    }));
  const pantryId = new Map<string, string>();
  for (const item of PANTRY) {
    const row =
      (await prisma.stockProduct.findFirst({
        where: { branchId: branch.id, nameEn: item.en },
      })) ??
      (await prisma.stockProduct.create({
        data: {
          branchId: branch.id,
          tenantId: branch.tenantId,
          nameEn: item.en,
          nameRu: item.ru,
          nameTm: item.tm,
          baseUnit: item.unit,
        },
      }));
    pantryId.set(item.key, row.id);
    await prisma.stockMovement.create({
      data: {
        id: randomUUID(),
        branchId: branch.id,
        storagePlaceId: place.id,
        productId: row.id,
        qtyDelta: 1_000_000,
        valueDelta: 1000,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: randomUUID(),
        occurredAt: new Date(),
      },
    });
  }

  const dishIds = new Map<string, string>();
  for (const dish of DISHES) {
    // The card goes down first: a recipe line names its owner by id without a
    // foreign key, so it can be written for a dish that is not there yet, and
    // the dish then arrives to a card that already exists.
    const dishId = randomUUID();
    await prisma.stockRecipeLine.create({
      data: {
        branchId: branch.id,
        ownerKind: 'DISH',
        ownerId: dishId,
        productId: pantryId.get(dish.station)!,
        grossQty: 100,
      },
    });
    const row = await prisma.dish.create({
      data: {
        id: dishId,
        branchId: branch.id,
        nameEn: dish.en,
        nameRu: dish.ru,
        nameTm: dish.tm,
        // Kept next door rather than on DishSeed: the same table backfills a
        // menu that is already live, where this file must not be run.
        ingredientsEn: INGREDIENTS[dish.en]?.en,
        ingredientsRu: INGREDIENTS[dish.en]?.ru,
        ingredientsTm: INGREDIENTS[dish.en]?.tm,
        price: dish.price,
        kitchenStationId: stationId(dish.station),
        isNew: dish.isNew ?? false,
        dishCategories: {
          create: [{ categoryId: categoryId(dish.category) }],
        },
        dishesExtras: {
          create: (dish.extras ?? []).map((key) => ({ extraId: extraIds.get(key)! })),
        },
      },
    });
    dishIds.set(dish.key, row.id);
  }

  const breakfastCombo = await prisma.combo.create({
    data: {
      branchId: branch.id,
      nameEn: 'Breakfast Set',
      nameRu: 'Завтрак',
      nameTm: 'Ertirlik toplumy',
      descriptionEn: 'A breakfast dish and a drink',
      descriptionRu: 'Блюдо на завтрак и напиток',
      descriptionTm: 'Ertirlik tagamy we içgi',
      basePrice: 55,
      comboCategories: { create: [{ categoryId: categoryId('Breakfast') }] },
      slots: {
        create: [
          {
            nameEn: 'Dish',
            nameRu: 'Блюдо',
            nameTm: 'Tagam',
            sortOrder: 0,
            options: {
              create: [
                { dishId: dishIds.get('pancakes')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('scrambledEggs')!, sortOrder: 1 },
                { dishId: dishIds.get('syrniki')!, priceDelta: 4, sortOrder: 2 },
              ],
            },
          },
          {
            nameEn: 'Drink',
            nameRu: 'Напиток',
            nameTm: 'Içgi',
            sortOrder: 1,
            options: {
              create: [
                { dishId: dishIds.get('americano')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('blackTea')!, sortOrder: 1 },
                { dishId: dishIds.get('cappuccino')!, priceDelta: 7, sortOrder: 2 },
              ],
            },
          },
        ],
      },
    },
  });

  const lunchCombo = await prisma.combo.create({
    data: {
      branchId: branch.id,
      nameEn: 'Business Lunch',
      nameRu: 'Бизнес-ланч',
      nameTm: 'Iş nahary',
      descriptionEn: 'A main, a drink and a dessert',
      descriptionRu: 'Основное блюдо, напиток и десерт',
      descriptionTm: 'Esasy tagam, içgi we süýjülik',
      basePrice: 85,
      comboCategories: { create: [{ categoryId: categoryId('Mains') }] },
      slots: {
        create: [
          {
            nameEn: 'Main',
            nameRu: 'Основное',
            nameTm: 'Esasy',
            sortOrder: 0,
            options: {
              create: [
                { dishId: dishIds.get('cheeseburger')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('grilledChicken')!, priceDelta: 7, sortOrder: 1 },
                { dishId: dishIds.get('pizza')!, priceDelta: 3, sortOrder: 2 },
              ],
            },
          },
          {
            nameEn: 'Drink',
            nameRu: 'Напиток',
            nameTm: 'Içgi',
            sortOrder: 1,
            options: {
              create: [
                { dishId: dishIds.get('lemonade')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('icedTea')!, sortOrder: 1 },
              ],
            },
          },
          {
            nameEn: 'Dessert',
            nameRu: 'Десерт',
            nameTm: 'Süýjülik',
            sortOrder: 2,
            options: {
              create: [
                { dishId: dishIds.get('iceCream')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('chocolateCake')!, priceDelta: 5, sortOrder: 1 },
              ],
            },
          },
        ],
      },
    },
  });

  const dinnerCombo = await prisma.combo.create({
    data: {
      branchId: branch.id,
      nameEn: 'Dinner for Two',
      nameRu: 'Ужин на двоих',
      nameTm: 'Iki adama agşamlyk',
      descriptionEn: 'Two mains, two drinks and a dessert to share',
      descriptionRu: 'Два основных, два напитка и десерт',
      descriptionTm: 'Iki esasy tagam, iki içgi we süýjülik',
      basePrice: 180,
      comboCategories: { create: [{ categoryId: categoryId('Mains') }] },
      slots: {
        create: [
          {
            nameEn: 'Mains',
            nameRu: 'Основные',
            nameTm: 'Esasy tagamlar',
            sortOrder: 0,
            quantity: 2,
            minSelection: 1,
            maxSelection: 2,
            options: {
              create: [
                { dishId: dishIds.get('beefSteak')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('salmon')!, sortOrder: 1 },
                { dishId: dishIds.get('kebab')!, priceDelta: -10, sortOrder: 2 },
              ],
            },
          },
          {
            nameEn: 'Drinks',
            nameRu: 'Напитки',
            nameTm: 'Içgiler',
            sortOrder: 1,
            quantity: 2,
            minSelection: 1,
            maxSelection: 2,
            options: {
              create: [
                { dishId: dishIds.get('lemonade')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('orangeJuice')!, priceDelta: 8, sortOrder: 1 },
              ],
            },
          },
          {
            nameEn: 'Dessert',
            nameRu: 'Десерт',
            nameTm: 'Süýjülik',
            sortOrder: 2,
            options: {
              create: [
                { dishId: dishIds.get('tiramisu')!, isDefault: true, sortOrder: 0 },
                { dishId: dishIds.get('fruitPlate')!, priceDelta: 10, sortOrder: 1 },
              ],
            },
          },
        ],
      },
    },
  });

  // A fuller floor: existing halls and tables are left exactly as they are —
  // waiters are already assigned to them — and anything missing is added.
  const waiters = await prisma.user.findMany({
    where: { userRoles: { some: { role: { name: 'WAITER' } } } },
    orderBy: { createdAt: 'asc' },
  });
  const halls = await prisma.hall.findMany({ where: { branchId: branch.id } });
  const hallByName = new Map(halls.map((h) => [h.name, h.id]));

  for (const name of ['Main Hall', 'Terrace', 'VIP Room', 'Summer Garden']) {
    if (!hallByName.has(name)) {
      const created = await prisma.hall.create({ data: { branchId: branch.id, name } });
      hallByName.set(name, created.id);
    }
  }

  const floorPlan: { hall: string; tables: { name: string; seats: number }[] }[] = [
    { hall: 'Main Hall', tables: [
      { name: 'Table 1', seats: 4 }, { name: 'Table 2', seats: 2 },
      { name: 'Table 3', seats: 4 }, { name: 'Table 4', seats: 6 },
      { name: 'Table 7', seats: 2 }, { name: 'Table 8', seats: 4 },
    ] },
    { hall: 'Terrace', tables: [
      { name: 'Table 5', seats: 6 }, { name: 'Table 6', seats: 2 },
      { name: 'Table 9', seats: 4 }, { name: 'Table 10', seats: 4 },
    ] },
    { hall: 'VIP Room', tables: [
      { name: 'VIP 1', seats: 8 }, { name: 'VIP 2', seats: 10 },
    ] },
    { hall: 'Summer Garden', tables: [
      { name: 'Garden 1', seats: 4 }, { name: 'Garden 2', seats: 4 },
      { name: 'Garden 3', seats: 6 },
    ] },
  ];

  let assignedCount = 0;
  for (const { hall, tables } of floorPlan) {
    const hallId = hallByName.get(hall)!;
    for (const [index, table] of tables.entries()) {
      const existing = await prisma.diningTable.findFirst({ where: { name: table.name } });
      const row =
        existing ??
        (await prisma.diningTable.create({
          data: { hallId, name: table.name, maxPeople: table.seats },
        }));

      // Every table belongs to somebody, so the "my tables" filter and the
      // waiter's own history have something to show on each account.
      if (waiters.length > 0) {
        const waiter = waiters[(assignedCount + index) % waiters.length];
        await prisma.waiterTableAssignment.upsert({
          where: { tableId_waiterId: { tableId: row.id, waiterId: waiter.id } },
          update: {},
          create: { tableId: row.id, waiterId: waiter.id, assignedBy: waiters[0].id },
        });
      }
    }
    assignedCount += tables.length;
  }

  // Three promotions, one of each shape the engine supports, so the feature has
  // something to show rather than an empty screen.
  await prisma.promotion.create({
    data: {
      branchId: branch.id,
      nameEn: 'Happy Hour Coffee',
      nameRu: 'Кофе по акции',
      nameTm: 'Arzanladylan kofe',
      type: 'PERCENT_OFF',
      scope: 'ITEMS',
      percent: 20,
      daysOfWeek: [1, 2, 3, 4, 5],
      timeFromMinutes: 15 * 60,
      timeToMinutes: 18 * 60,
      priority: 10,
      targets: { create: [{ role: 'APPLIES', categoryId: categoryId('Hot Drinks') }] },
    },
  });

  await prisma.promotion.create({
    data: {
      branchId: branch.id,
      nameEn: 'Big Order Discount',
      nameRu: 'Скидка на большой заказ',
      nameTm: 'Uly sargyda arzanladyş',
      type: 'FIXED_OFF',
      scope: 'ORDER',
      amount: 15,
      minOrderAmount: 150,
      priority: 5,
    },
  });

  await prisma.promotion.create({
    data: {
      branchId: branch.id,
      nameEn: 'Third Coffee Free',
      nameRu: 'Третий кофе в подарок',
      nameTm: 'Üçünji kofe sowgat',
      type: 'BUY_X_GET_Y',
      scope: 'ITEMS',
      priority: 20,
      targets: {
        create: [
          // BUY counts how many must be *in the order*, and the reward is
          // drawn from those same cups — so "third one free" is BUY 3, not
          // BUY 2. With 2 it would hand one over free and the guest would pay
          // for a single coffee.
          { role: 'BUY', dishId: dishIds.get('americano')!, quantity: 3 },
          { role: 'GET', dishId: dishIds.get('americano')!, quantity: 1, discountPercent: 100 },
        ],
      },
    },
  });

  // eslint-disable-next-line no-console
  console.log('Demo menu ready:', {
    categories: categories.length,
    dishes: DISHES.length,
    extras: EXTRAS.length,
    combos: [breakfastCombo.nameEn, lunchCombo.nameEn, dinnerCombo.nameEn],
    halls: await prisma.hall.count({ where: { branchId: branch.id } }),
    promotions: 3,
    orders: await prisma.order.count(),
    tables: await prisma.diningTable.count(),
    staff: await prisma.user.count(),
  });
}

main()
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
