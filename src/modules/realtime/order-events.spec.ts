import { changedItem } from './order-events.service';

/// A waiter with a Russian phone was told "Cappuccino is ready": the event
/// carried the English snapshot and nothing else.
describe('naming the dish an event is about', () => {
  it('carries every language the order captured', () => {
    expect(
      changedItem({
        nameSnapshot: 'Cappuccino',
        nameRuSnapshot: 'Капучино',
        nameTmSnapshot: 'Kapuçino',
      }),
    ).toEqual({
      changedItemName: 'Cappuccino',
      changedItemNameRu: 'Капучино',
      changedItemNameTm: 'Kapuçino',
    });
  });

  it('keeps the English name where it always was', () => {
    // Clients that already read `changedItemName` must not have to change.
    const named = changedItem({ nameSnapshot: 'Cappuccino' });

    expect(named.changedItemName).toBe('Cappuccino');
    expect(named.changedItemNameRu).toBeNull();
    expect(named.changedItemNameTm).toBeNull();
  });
});
