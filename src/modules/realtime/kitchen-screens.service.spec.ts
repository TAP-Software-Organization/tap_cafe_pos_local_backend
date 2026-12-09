import { KitchenScreensService } from './kitchen-screens.service';

/// Живой экран станции: сокет назвал станцию — бумага ей не нужна; экран
/// пропал — после короткой паузы снова бумага.
describe('KitchenScreensService', () => {
  const GRILL = '11111111-1111-4111-8111-111111111111';
  const BAR = '22222222-2222-4222-8222-222222222222';
  let screens: KitchenScreensService;
  let lost: string[];

  beforeEach(() => {
    jest.useFakeTimers();
    screens = new KitchenScreensService();
    screens.graceMs = 20_000;
    lost = [];
    screens.onLost((id) => lost.push(id));
  });
  afterEach(() => {
    screens.onModuleDestroy();
    jest.useRealTimers();
  });

  it('knows nothing about a station no screen named', () => {
    expect(screens.isLive(GRILL)).toBe(false);
  });

  it('marks a station live while its screen is connected', () => {
    screens.attach('s1', GRILL);
    expect(screens.isLive(GRILL)).toBe(true);
    expect(screens.isLive(BAR)).toBe(false);
  });

  it('keeps it live through a short drop, then lets it go', () => {
    screens.attach('s1', GRILL);
    screens.detach('s1');
    jest.advanceTimersByTime(19_000);
    expect(screens.isLive(GRILL)).toBe(true);
    expect(lost).toEqual([]);
    jest.advanceTimersByTime(2_000);
    expect(screens.isLive(GRILL)).toBe(false);
    expect(lost).toEqual([GRILL]);
  });

  it('does not lose a station whose screen came back in time', () => {
    screens.attach('s1', GRILL);
    screens.detach('s1');
    jest.advanceTimersByTime(5_000);
    screens.attach('s2', GRILL);
    jest.advanceTimersByTime(60_000);
    expect(screens.isLive(GRILL)).toBe(true);
    expect(lost).toEqual([]);
  });

  it('keeps a station with a second screen still on it', () => {
    screens.attach('s1', GRILL);
    screens.attach('s2', GRILL);
    screens.detach('s1');
    jest.advanceTimersByTime(60_000);
    expect(screens.isLive(GRILL)).toBe(true);
    expect(lost).toEqual([]);
  });

  it('moves with a screen switched to another station', () => {
    screens.attach('s1', GRILL);
    screens.attach('s1', BAR);
    expect(screens.isLive(BAR)).toBe(true);
    jest.advanceTimersByTime(60_000);
    expect(screens.isLive(GRILL)).toBe(false);
    expect(lost).toEqual([GRILL]);
  });

  it('a screen showing every station stands for none', () => {
    screens.attach('s1', GRILL);
    screens.attach('s1', null);
    jest.advanceTimersByTime(60_000);
    expect(screens.isLive(GRILL)).toBe(false);
    expect(lost).toEqual([GRILL]);
  });
});
