import {
  BOX_COMMAND_KINDS,
  BOX_COMMAND_PERMISSION,
  BoxCommandShapeError,
  NEW_TILL_KINDS_SINCE,
  boxKnowsCommand,
  checkBoxCommand,
  commandMinVersion,
  kindsForBox,
  versionAtLeast,
} from './box-command-kinds';

/** Заказ целиком из кабинета (бокс 1.1.23): форма команд и какой бокс их знает. */
const id = '6f1c2b1e-4a1d-4c2b-9f00-1a2b3c4d5e6f';
const id2 = '7f1c2b1e-4a1d-4c2b-9f00-1a2b3c4d5e6f';
const id3 = '8f1c2b1e-4a1d-4c2b-9f00-1a2b3c4d5e6f';

describe('команды «как на кассе»: форма и версии', () => {
  it('у каждой команды есть право бокса', () => {
    for (const k of BOX_COMMAND_KINDS) expect(BOX_COMMAND_PERMISSION[k]?.length).toBeGreaterThan(0);
  });

  it('новый заказ: строки как у кассы, лишнее отброшено, стол только у зала', () => {
    const c = checkBoxCommand('order.create', {
      orderType: 'TAKEAWAY',
      tableId: id,
      customerName: ' Мерген ',
      items: [{ itemType: 'DISH', dishId: id2, quantity: 2, variantId: id3, extraIds: [id, id], note: ' острее ', junk: 1 }],
    });
    expect(c).toEqual({
      kind: 'order.create',
      orderId: null,
      payload: { orderType: 'TAKEAWAY', customerName: 'Мерген', items: [{ itemType: 'DISH', dishId: id2, quantity: 2, variantId: id3, extraIds: [id], note: 'острее' }] },
    });
    expect(() => checkBoxCommand('order.create', { orderType: 'DINE_IN', items: [{ itemType: 'DISH', dishId: id }] })).toThrow(/tableId/);
    expect(() => checkBoxCommand('order.create', { orderType: 'DELIVERY', items: [{ itemType: 'DISH', dishId: id }] })).toThrow(/deliveryAddress/);
    expect(() => checkBoxCommand('order.create', { orderType: 'TAKEAWAY', items: [] })).toThrow(BoxCommandShapeError);
    expect(() => checkBoxCommand('order.create', { orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: id, quantity: 0 }] })).toThrow(/quantity/);
  });

  it('комбо: выбор в слотах через picks', () => {
    const c = checkBoxCommand('order.add_items', {
      orderId: id,
      items: [{ itemType: 'COMBO', comboId: id2, comboSlotSelections: [{ comboSlotId: id3, picks: [{ dishId: id, extraIds: [] }] }] }],
    });
    expect(c.payload.items).toEqual([{ itemType: 'COMBO', comboId: id2, comboSlotSelections: [{ comboSlotId: id3, picks: [{ dishId: id, extraIds: [] }] }] }]);
  });

  it('оплата: тип, сумма, сдача только у наличных, карта — цифры', () => {
    expect(checkBoxCommand('payment.capture', { orderId: id, type: 'CASH', amount: 12.345, givenAmount: 20 }).payload).toEqual({ orderId: id, type: 'CASH', amount: 12.35, givenAmount: 20 });
    expect(checkBoxCommand('payment.capture', { orderId: id, type: 'CARD', amount: 8, givenAmount: 20, cardLastFour: '4242' }).payload).toEqual({ orderId: id, type: 'CARD', amount: 8, cardLastFour: '4242' });
    expect(() => checkBoxCommand('payment.capture', { orderId: id, type: 'CASH', amount: 10, givenAmount: 5 })).toThrow(/givenAmount/);
    expect(() => checkBoxCommand('payment.capture', { orderId: id, type: 'CASH', amount: 0 })).toThrow(/amount/);
    expect(() => checkBoxCommand('payment.capture', { orderId: id, type: 'GOLD', amount: 1 })).toThrow(/type/);
  });

  it('правка данных: пустая строка — «сотри», null у цены поездки — «по прайсу», пусто — отказ', () => {
    expect(checkBoxCommand('order.details', { orderId: id, note: '', deliveryFee: null }).payload).toEqual({ orderId: id, note: '', deliveryFee: null });
    expect(() => checkBoxCommand('order.details', { orderId: id })).toThrow(/nothing/);
    expect(() => checkBoxCommand('order.merge', { orderId: id, targetOrderId: id })).toThrow(/itself/);
    expect(checkBoxCommand('order.split', { orderId: id, lines: [{ itemId: id2, quantity: 1 }] }).payload).toEqual({ orderId: id, lines: [{ itemId: id2, quantity: 1 }] });
  });

  it('новые виды — только боксу 1.1.23+; старые виды знает любой бокс с командами', () => {
    expect(versionAtLeast('1.1.23', '1.1.23')).toBe(true);
    expect(versionAtLeast('1.1.22', '1.1.23')).toBe(false);
    expect(versionAtLeast('1.2.0', '1.1.23')).toBe(true);
    expect(versionAtLeast(null, '1.1.23')).toBe(false);
    expect(commandMinVersion({ kind: 'payment.capture' })).toBe(NEW_TILL_KINDS_SINCE);
    expect(commandMinVersion({ kind: 'order.cancel' })).toBeNull();
    // Счёт на часть строк старый бокс напечатал бы целиком — ему нельзя.
    expect(commandMinVersion({ kind: 'order.print_bill', payload: { orderId: id, lines: [] } })).toBe(NEW_TILL_KINDS_SINCE);
    expect(commandMinVersion({ kind: 'order.print_bill', payload: { orderId: id } })).toBeNull();
    expect(boxKnowsCommand('1.1.22', { kind: 'order.create' })).toBe(false);
    expect(boxKnowsCommand('1.1.22', { kind: 'order.cancel' })).toBe(true);
    expect(kindsForBox('1.1.20')).not.toContain('order.create');
    expect(kindsForBox('1.1.23')).toEqual([...BOX_COMMAND_KINDS]);
  });
});
