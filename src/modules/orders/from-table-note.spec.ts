import { fromTableNote } from './orders.service';

// Расул, 11 Dec 2026: заказ «с собой» или доставку пробили с планшета за
// столом — касса и официант видят, с какого.
describe('fromTableNote', () => {
  it('names the table by its number', () => {
    expect(fromTableNote('4')).toBe('Со стола 4');
    expect(fromTableNote('Стол 4')).toBe('Со стола 4');
  });
  it('keeps a named table readable', () => {
    expect(fromTableNote('VIP 1')).toBe('Со стола: VIP 1');
  });
  it('puts the guest note under it', () => {
    expect(fromTableNote('4', '  без лука ')).toBe('Со стола 4\nбез лука');
  });
  it('stays within the note limit', () => {
    expect(fromTableNote('4', 'x'.repeat(600)).length).toBe(500);
  });
});
