/// What is in each dish of the demo menu, in the three languages the console
/// speaks.
///
/// Written from the dish names, not from a kitchen's recipe cards: this is
/// plausible filling so the guest tablet and the waiter app have something to
/// show, and a real branch is expected to correct it. Keyed by `nameEn`, which
/// is what both the seed and the live rows already agree on.
///
/// Shared by `demo-menu.ts` (a fresh menu carries them) and
/// `backfill-ingredients.ts` (an existing menu gets them without losing its
/// orders).
export interface DishIngredients {
  en: string;
  ru: string;
  tm: string;
}

export const INGREDIENTS: Record<string, DishIngredients> = {
  // ------------------------------------------------------------ hot drinks
  Espresso: {
    en: 'ground coffee, water',
    ru: 'молотый кофе, вода',
    tm: 'üwelen kofe, suw',
  },
  Americano: {
    en: 'espresso, hot water',
    ru: 'эспрессо, горячая вода',
    tm: 'espresso, gyzgyn suw',
  },
  Cappuccino: {
    en: 'espresso, milk, milk foam',
    ru: 'эспрессо, молоко, молочная пена',
    tm: 'espresso, süýt, süýt köpügi',
  },
  Latte: {
    en: 'espresso, steamed milk',
    ru: 'эспрессо, молоко',
    tm: 'espresso, süýt',
  },
  'Flat White': {
    en: 'double espresso, steamed milk',
    ru: 'двойной эспрессо, молоко',
    tm: 'goşa espresso, süýt',
  },
  Macchiato: {
    en: 'espresso, a dash of milk foam',
    ru: 'эспрессо, капля молочной пены',
    tm: 'espresso, azajyk süýt köpügi',
  },
  Mocha: {
    en: 'espresso, milk, chocolate, whipped cream',
    ru: 'эспрессо, молоко, шоколад, взбитые сливки',
    tm: 'espresso, süýt, şokolad, çalnan gaýmak',
  },
  'Hot Chocolate': {
    en: 'milk, dark chocolate, cocoa, sugar',
    ru: 'молоко, тёмный шоколад, какао, сахар',
    tm: 'süýt, gara şokolad, kakao, şeker',
  },
  'Black Tea': {
    en: 'loose black tea leaves',
    ru: 'листовой чёрный чай',
    tm: 'gara çaý ýapragy',
  },
  'Green Tea': {
    en: 'loose green tea leaves',
    ru: 'листовой зелёный чай',
    tm: 'gök çaý ýapragy',
  },
  'Herbal Tea': {
    en: 'chamomile, mint, thyme',
    ru: 'ромашка, мята, чабрец',
    tm: 'romaşka, narpyz, keýik oty',
  },

  // ----------------------------------------------------------- cold drinks
  'Iced Latte': {
    en: 'espresso, cold milk, ice',
    ru: 'эспрессо, холодное молоко, лёд',
    tm: 'espresso, sowuk süýt, buz',
  },
  'Iced Americano': {
    en: 'espresso, cold water, ice',
    ru: 'эспрессо, холодная вода, лёд',
    tm: 'espresso, sowuk suw, buz',
  },
  'Iced Tea': {
    en: 'black tea, lemon, sugar, ice',
    ru: 'чёрный чай, лимон, сахар, лёд',
    tm: 'gara çaý, limon, şeker, buz',
  },
  'Fresh Orange Juice': {
    en: 'freshly squeezed oranges',
    ru: 'свежевыжатые апельсины',
    tm: 'täze sykylan apelsin',
  },
  'Apple Juice': {
    en: 'apples',
    ru: 'яблоки',
    tm: 'alma',
  },
  Lemonade: {
    en: 'lemon juice, water, sugar syrup, mint, ice',
    ru: 'лимонный сок, вода, сахарный сироп, мята, лёд',
    tm: 'limon şiresi, suw, şeker siropy, narpyz, buz',
  },
  Milkshake: {
    en: 'milk, ice cream, syrup',
    ru: 'молоко, мороженое, сироп',
    tm: 'süýt, doňdurma, sirop',
  },
  'Berry Smoothie': {
    en: 'strawberry, raspberry, banana, yogurt',
    ru: 'клубника, малина, банан, йогурт',
    tm: 'ýertudana, malina, banan, ýogurt',
  },
  'Mineral Water': {
    en: 'natural mineral water',
    ru: 'природная минеральная вода',
    tm: 'tebigy mineral suw',
  },

  // ------------------------------------------------------------- breakfast
  Pancakes: {
    en: 'flour, milk, eggs, sugar, butter',
    ru: 'мука, молоко, яйца, сахар, сливочное масло',
    tm: 'un, süýt, ýumurtga, şeker, mesge',
  },
  'Scrambled Eggs': {
    en: 'eggs, cream, butter, salt',
    ru: 'яйца, сливки, сливочное масло, соль',
    tm: 'ýumurtga, gaýmak, mesge, duz',
  },
  'Cheese Omelette': {
    en: 'eggs, cheese, milk, butter',
    ru: 'яйца, сыр, молоко, сливочное масло',
    tm: 'ýumurtga, peýnir, süýt, mesge',
  },
  'Avocado Toast': {
    en: 'sourdough bread, avocado, lemon, olive oil, salt',
    ru: 'хлеб на закваске, авокадо, лимон, оливковое масло, соль',
    tm: 'turşadylan çörek, awokado, limon, zeýtun ýagy, duz',
  },
  Syrniki: {
    en: 'cottage cheese, eggs, flour, sugar, sour cream',
    ru: 'творог, яйца, мука, сахар, сметана',
    tm: 'süzme, ýumurtga, un, şeker, gaýmak',
  },
  'Granola Bowl': {
    en: 'granola, yogurt, honey, berries',
    ru: 'гранола, йогурт, мёд, ягоды',
    tm: 'granola, ýogurt, bal, ir-iýmişler',
  },
  'Oat Porridge': {
    en: 'rolled oats, milk, butter, sugar',
    ru: 'овсяные хлопья, молоко, сливочное масло, сахар',
    tm: 'süle ýarmasy, süýt, mesge, şeker',
  },

  // ----------------------------------------------------------------- mains
  Cheeseburger: {
    en: 'bun, beef patty, cheddar, tomato, lettuce, sauce',
    ru: 'булочка, говяжья котлета, чеддер, помидор, салат, соус',
    tm: 'bulka, sygyr kotleti, çedder peýniri, pomidor, ýaşyl salat, sous',
  },
  'Club Sandwich': {
    en: 'toast bread, chicken, bacon, egg, tomato, lettuce',
    ru: 'тостовый хлеб, курица, бекон, яйцо, помидор, салат',
    tm: 'tost çöregi, towuk, bekon, ýumurtga, pomidor, ýaşyl salat',
  },
  'Caesar Salad': {
    en: 'romaine, chicken, parmesan, croutons, caesar dressing',
    ru: 'салат романо, курица, пармезан, сухарики, соус цезарь',
    tm: 'romano salaty, towuk, parmezan, gury çörek, sezar sousy',
  },
  'Greek Salad': {
    en: 'tomatoes, cucumbers, red onion, feta, olives, olive oil',
    ru: 'помидоры, огурцы, красный лук, фета, оливки, оливковое масло',
    tm: 'pomidor, hyýar, gyzyl sogan, feta peýniri, zeýtun, zeýtun ýagy',
  },
  'Grilled Chicken': {
    en: 'chicken fillet, garlic, lemon, olive oil, spices',
    ru: 'куриное филе, чеснок, лимон, оливковое масло, специи',
    tm: 'towuk filesi, sarymsak, limon, zeýtun ýagy, hoşboý ysly otlar',
  },
  'Beef Steak': {
    en: 'beef tenderloin, salt, black pepper, butter, garlic',
    ru: 'говяжья вырезка, соль, чёрный перец, сливочное масло, чеснок',
    tm: 'sygyr eti, duz, gara burç, mesge, sarymsak',
  },
  'Grilled Salmon': {
    en: 'salmon fillet, lemon, olive oil, rosemary',
    ru: 'филе лосося, лимон, оливковое масло, розмарин',
    tm: 'losos filesi, limon, zeýtun ýagy, rozmarin',
  },
  'Lamb Kebab': {
    en: 'lamb, onion, spices',
    ru: 'баранина, лук, специи',
    tm: 'goýun eti, sogan, hoşboý ysly otlar',
  },
  'Margherita Pizza': {
    en: 'dough, tomato sauce, mozzarella, basil',
    ru: 'тесто, томатный соус, моцарелла, базилик',
    tm: 'hamyr, pomidor sousy, mosarella, reýhan',
  },
  'Pasta Carbonara': {
    en: 'spaghetti, bacon, eggs, parmesan, black pepper',
    ru: 'спагетти, бекон, яйца, пармезан, чёрный перец',
    tm: 'spagetti, bekon, ýumurtga, parmezan, gara burç',
  },
  Lagman: {
    en: 'noodles, beef, bell pepper, onion, tomatoes, garlic',
    ru: 'лапша, говядина, болгарский перец, лук, помидоры, чеснок',
    tm: 'lagman, sygyr eti, bulgar burçy, sogan, pomidor, sarymsak',
  },
  Plov: {
    en: 'rice, lamb, carrot, onion, cumin',
    ru: 'рис, баранина, морковь, лук, зира',
    tm: 'tüwi, goýun eti, käşir, sogan, zire',
  },

  // -------------------------------------------------------------- desserts
  'Chocolate Cake': {
    en: 'chocolate sponge, cocoa, cream, sugar',
    ru: 'шоколадные коржи, какао, сливки, сахар',
    tm: 'şokoladly kökeler, kakao, gaýmak, şeker',
  },
  Cheesecake: {
    en: 'cream cheese, biscuit base, eggs, sugar, vanilla',
    ru: 'сливочный сыр, песочная основа, яйца, сахар, ваниль',
    tm: 'krem peýnir, kökeli esas, ýumurtga, şeker, wanil',
  },
  Tiramisu: {
    en: 'mascarpone, ladyfingers, coffee, eggs, cocoa',
    ru: 'маскарпоне, савоярди, кофе, яйца, какао',
    tm: 'maskarpone, sawoýardi, kofe, ýumurtga, kakao',
  },
  'Napoleon Cake': {
    en: 'puff pastry, custard, butter, sugar',
    ru: 'слоёное тесто, заварной крем, сливочное масло, сахар',
    tm: 'gatlakly hamyr, krem, mesge, şeker',
  },
  'Honey Cake': {
    en: 'honey, flour, eggs, sour cream frosting, sugar',
    ru: 'мёд, мука, яйца, сметанный крем, сахар',
    tm: 'bal, un, ýumurtga, gaýmakly krem, şeker',
  },
  'Chocolate Brownie': {
    en: 'dark chocolate, butter, eggs, sugar, flour',
    ru: 'тёмный шоколад, сливочное масло, яйца, сахар, мука',
    tm: 'gara şokolad, mesge, ýumurtga, şeker, un',
  },
  'Ice Cream': {
    en: 'milk, cream, sugar, vanilla',
    ru: 'молоко, сливки, сахар, ваниль',
    tm: 'süýt, gaýmak, şeker, wanil',
  },
  'Fruit Plate': {
    en: 'seasonal fruit, berries, mint',
    ru: 'сезонные фрукты, ягоды, мята',
    tm: 'möwsümleýin miweler, ir-iýmişler, narpyz',
  },
};
