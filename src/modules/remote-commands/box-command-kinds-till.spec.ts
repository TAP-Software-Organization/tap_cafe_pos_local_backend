import {
  BOX_COMMAND_KINDS,
  DEBT_TRANSFER_SINCE,
  BOX_COMMAND_PERMISSION,
  BoxCommandShapeError,
  NEEDS_OPEN_SHIFT,
  NEW_TILL_KINDS_SINCE,
  ORDER_FEE_TYPE_SINCE,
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
    expect(kindsForBox('1.1.23')).toContain('payment.capture');
    expect(kindsForBox('1.1.23')).not.toContain('cash.create');
    expect(kindsForBox('1.1.24')).toContain('debt.repay');
    expect(kindsForBox('1.1.27')).not.toContain('cash.transfer');
    expect(kindsForBox('1.1.35')).toEqual([...BOX_COMMAND_KINDS]);
  });

  describe('бокс 1.1.35: переводы между кассами', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    it('перевод называет хотя бы одну кассу и не идёт в себя же', () => {
      expect(checkBoxCommand('cash.transfer', { toDeskId: id, amount: 10.005, comment: ' выручка ' })).toMatchObject({
        orderId: null,
        payload: { toDeskId: id, amount: 10.01, comment: 'выручка' },
      });
      expect(() => checkBoxCommand('cash.transfer', { amount: 10 })).toThrow(/cash desk/);
      expect(() => checkBoxCommand('cash.transfer', { fromDeskId: id, toDeskId: id, amount: 10 })).toThrow(/somewhere else/);
      expect(checkBoxCommand('cash.transfer_accept', { transferId: id }).payload).toEqual({ transferId: id });
      expect(() => checkBoxCommand('cash.transfer_reject', {})).toThrow(/transferId/);
      expect(checkBoxCommand('cash.create', { type: 'EXPENSE', amount: 5, comment: 'x', cashDeskId: id }).payload).toMatchObject({ cashDeskId: id });
    });
  });

  describe('бокс 1.1.24: деньги ящика, смена, возвраты, долги, столы', () => {
    const ok = (kind: string, payload: Record<string, unknown>) => checkBoxCommand(kind, payload);
    const bad = (kind: string, payload: Record<string, unknown>) => () => checkBoxCommand(kind, payload);
    const id = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';

    it('деньги ящика: аванс называет сотрудника, категория только у расхода', () => {
      expect(ok('cash.create', { type: 'EXPENSE', amount: 12.345, comment: ' хлеб ', categoryId: id })).toMatchObject({
        orderId: null,
        payload: { type: 'EXPENSE', amount: 12.35, comment: 'хлеб', categoryId: id },
      });
      expect(ok('cash.create', { type: 'CASH_IN', amount: 5, comment: 'размен', categoryId: id }).payload).not.toHaveProperty('categoryId');
      expect(bad('cash.create', { type: 'SALARY_ADVANCE', amount: 5, comment: 'x' })).toThrow(/staffId/);
      expect(bad('cash.create', { type: 'BONUS', amount: 5, comment: 'x' })).toThrow(/type/);
      expect(bad('cash.create', { type: 'EXPENSE', amount: 0, comment: 'x' })).toThrow(/amount/);
      expect(bad('cash.reverse', { movementId: id })).toThrow(/comment/);
    });

    it('смена, возврат, бронь, долг, столы', () => {
      expect(ok('shift.close', { closingCash: 100, countedCard: 50 }).payload).toEqual({ closingCash: 100, countedCard: 50 });
      expect(bad('shift.open', {})).toThrow(/openingCash/);
      expect(ok('payment.refund', { orderId: id, paymentId: id2, reason: 'остыло' }).orderId).toBe(id);
      expect(bad('payment.refund', { orderId: id, paymentId: id2 })).toThrow(/reason/);
      expect(ok('order.courier_returned', { orderId: id, notTaken: true }).payload).toEqual({ orderId: id, notTaken: true });
      expect(ok('order.booking_fee', { orderId: id, bookingFee: 0 }).payload).toEqual({ orderId: id, bookingFee: 0 });
      expect(bad('debt.repay', { debtId: id, type: 'GOLD', amount: 1 })).toThrow(/type/);
      expect(bad('table.join', { tableId: id, tableIds: [id] })).toThrow(/itself/);
      expect(ok('table.split', { tableId: id }).payload).toEqual({ tableId: id });
    });

    it('новые виды — только боксу 1.1.24+; права — как у маршрутов кассы', () => {
      expect(boxKnowsCommand('1.1.23', { kind: 'cash.create' })).toBe(false);
      expect(boxKnowsCommand('1.1.24', { kind: 'cash.create' })).toBe(true);
      expect(BOX_COMMAND_PERMISSION['cash.create']).toEqual(['accounting.till_cash']);
      expect(BOX_COMMAND_PERMISSION['shift.close']).toEqual(['shifts.close']);
      expect(BOX_COMMAND_PERMISSION['payment.refund']).toEqual(['payments.refund']);
      expect(NEEDS_OPEN_SHIFT.has('cash.create')).toBe(true);
      expect(NEEDS_OPEN_SHIFT.has('shift.open')).toBe(false);
    });
  });

  describe('бокс 1.1.27: перенести долг, отвязать долг', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';

    it('перенос: долг, на кого (гость или сотрудник из справочника), причина обязательна', () => {
      expect(checkBoxCommand('debt.transfer', { debtId: id, debtorKind: 'STAFF', debtorId: id2, reason: ' до зарплаты ', junk: 1 })).toEqual({
        kind: 'debt.transfer',
        orderId: null,
        payload: { debtId: id, debtorKind: 'STAFF', debtorId: id2, reason: 'до зарплаты' },
      });
      expect(() => checkBoxCommand('debt.transfer', { debtId: id, debtorKind: 'STAFF', debtorId: id2 })).toThrow(/reason/);
      expect(() => checkBoxCommand('debt.transfer', { debtId: id, debtorKind: 'CUSTOMER', reason: 'x' })).toThrow(/debtorId/);
      expect(() => checkBoxCommand('debt.transfer', { debtId: id, debtorKind: 'NOBODY', debtorId: id2, reason: 'x' })).toThrow(/debtorKind/);
      expect(() => checkBoxCommand('debt.transfer', { debtId: id, debtorKind: 'STAFF', debtorId: id2, reason: 'x'.repeat(251) })).toThrow(/250/);
    });

    it('отвязка: долг и причина', () => {
      expect(checkBoxCommand('debt.unlink', { debtId: id, reason: 'не его' }).payload).toEqual({ debtId: id, reason: 'не его' });
      expect(() => checkBoxCommand('debt.unlink', { debtId: id, reason: '  ' })).toThrow(/reason/);
      expect(() => checkBoxCommand('debt.unlink', { reason: 'x' })).toThrow(/debtId/);
    });

    it('только боксу 1.1.27+; право — orders.debt, как «в долг»; смена не нужна', () => {
      for (const kind of ['debt.transfer', 'debt.unlink']) {
        expect(commandMinVersion({ kind })).toBe(DEBT_TRANSFER_SINCE);
        expect(boxKnowsCommand('1.1.26', { kind })).toBe(false);
        expect(boxKnowsCommand('1.1.27', { kind })).toBe(true);
        expect(BOX_COMMAND_PERMISSION[kind as 'debt.unlink']).toEqual(['orders.debt']);
        expect(NEEDS_OPEN_SHIFT.has(kind as 'debt.unlink')).toBe(false);
      }
      expect(kindsForBox('1.1.25')).not.toContain('debt.transfer');
    });
  });
});

describe('кому идёт доставка на заказе (12 дек 2026, бокс 1.1.39)', () => {
  it('order.details берёт deliveryFeeToCafe да/нет и шлёт только боксу 1.1.39+', () => {
    const on = checkBoxCommand('order.details', { orderId: id, deliveryFeeToCafe: true });
    expect(on.payload).toEqual({ orderId: id, deliveryFeeToCafe: true });
    expect(checkBoxCommand('order.details', { orderId: id, deliveryFeeToCafe: false }).payload).toEqual({ orderId: id, deliveryFeeToCafe: false });
    expect(() => checkBoxCommand('order.details', { orderId: id, deliveryFeeToCafe: 'yes' })).toThrow(/true or false/);
    expect(commandMinVersion(on)).toBe(ORDER_FEE_TYPE_SINCE);
    expect(boxKnowsCommand('1.1.38', on)).toBe(false);
    expect(boxKnowsCommand('1.1.39', on)).toBe(true);
  });

  it('без поля — команда та же, что и была, и её знает старый бокс', () => {
    const c = checkBoxCommand('order.details', { orderId: id, note: 'x' });
    expect(c.payload).not.toHaveProperty('deliveryFeeToCafe');
    expect(commandMinVersion(c)).toBe(NEW_TILL_KINDS_SINCE);
    expect(boxKnowsCommand('1.1.38', c)).toBe(true);
  });

  it('order.create: поле только у доставки', () => {
    const items = [{ itemType: 'DISH', dishId: id2, quantity: 1 }];
    const d = checkBoxCommand('order.create', { orderType: 'DELIVERY', deliveryAddress: 'Mir 7', deliveryFeeToCafe: true, items });
    expect(d.payload).toMatchObject({ orderType: 'DELIVERY', deliveryFeeToCafe: true });
    expect(commandMinVersion(d)).toBe(ORDER_FEE_TYPE_SINCE);
    const t = checkBoxCommand('order.create', { orderType: 'TAKEAWAY', deliveryFeeToCafe: true, items });
    expect(t.payload).not.toHaveProperty('deliveryFeeToCafe');
    expect(commandMinVersion(t)).toBe(NEW_TILL_KINDS_SINCE);
  });
});
