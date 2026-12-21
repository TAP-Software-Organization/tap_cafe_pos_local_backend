import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateBranchSettingsDto } from './dto/update-settings.dto';

/** #170, ревью P3: PATCH /settings { delayPercent: null } не должен дойти до NOT NULL колонки. */
describe('delay percent in PATCH /settings', () => {
  const check = (body: unknown) => {
    const dto = plainToInstance(UpdateBranchSettingsDto, body);
    return { dto, errors: validateSync(dto).filter((e) => e.property === 'delayPercent') };
  };

  it('null switches it off', () => {
    const { dto, errors } = check({ delayPercent: null });
    expect(errors).toEqual([]);
    expect(dto.delayPercent).toBe(0);
  });

  it('takes 0–300 and refuses the rest', () => {
    expect(check({ delayPercent: 50 }).errors).toEqual([]);
    expect(check({ delayPercent: 301 }).errors).not.toEqual([]);
    expect(check({ delayPercent: -5 }).errors).not.toEqual([]);
    expect(check({}).dto.delayPercent).toBeUndefined();
  });
});
