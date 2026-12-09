import { generatedExpenseId, untouchedGenerated } from './recurring';

/**
 * The cloud asserts the same vectors (apps/gateway/src/modules/sync/
 * accounting-sync.spec.ts): a recurring month generated on the box and in the
 * cloud must be one row, so its id must come out the same on both sides.
 */
describe('recurring month id (shared with the cloud)', () => {
  const T = '11111111-2222-4333-8444-555555555555';
  it('fixed vectors', () => {
    expect(generatedExpenseId(T, '2026-12')).toBe('c336d360-f4d9-3e84-9f7a-a97fae0a70f9');
    expect(generatedExpenseId(T.toUpperCase(), '2026-12-01')).toBe('c336d360-f4d9-3e84-9f7a-a97fae0a70f9');
    expect(generatedExpenseId(T, '2027-01-01')).toBe('efae1400-33fb-3d70-93d7-3562f165a9c4');
  });
  it('untouched = generated, not edited, not deleted', () => {
    expect(untouchedGenerated({ template_id: T, updated_by: null, deleted_at: null })).toBe(true);
    expect(untouchedGenerated({ template_id: T, updated_by: 'u', deleted_at: null })).toBe(false);
    expect(untouchedGenerated({ template_id: T, updated_by: null, deleted_at: '2026-12-01' })).toBe(false);
    expect(untouchedGenerated({ template_id: null, updated_by: null, deleted_at: null })).toBe(false);
  });
});
