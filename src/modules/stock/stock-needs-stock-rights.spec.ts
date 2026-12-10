import 'reflect-metadata';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { StockController } from './stock.controller';
import { StockCatalogController } from './stock-catalog.controller';
import { OfflineReportsController } from '../reports/offline-reports.controller';

/// Rasul, 11 Dec 2026: a branch admin edits the menu but does not see the
/// store room — menu.manage no longer opens any stock route on the box.
describe('the store room needs stock rights', () => {
  for (const ctl of [StockController, StockCatalogController, OfflineReportsController]) {
    it(`${ctl.name} never lets menu.manage into stock`, () => {
      const leaky = Object.getOwnPropertyNames(ctl.prototype)
        .map((m) => ({ m, need: [Reflect.getMetadata(PERMISSION_KEY, (ctl.prototype as any)[m]) ?? []].flat() }))
        .filter((r) => r.need.some((p: string) => p.startsWith('stock.')) && r.need.includes('menu.manage'))
        .map((r) => r.m);
      expect(leaky).toEqual([]);
    });
  }
});
