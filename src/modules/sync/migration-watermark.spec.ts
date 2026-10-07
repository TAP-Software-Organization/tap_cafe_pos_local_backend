import { migrationWatermark } from './migration-watermark';

describe('migrationWatermark', () => {
  it('a fully migrated box reports its newest migration', () => {
    expect(
      migrationWatermark({
        expected: ['20260101090000_a', '20260102090000_b', '20260103090000_c'],
        applied: ['20260101090000_a', '20260102090000_b', '20260103090000_c'],
      }),
    ).toBe('20260103090000_c');
  });

  it('stops in front of a hole instead of claiming the newest applied', () => {
    // The real shape of the bug, from PR #1 + #2 on this repo: the allocator
    // is named 20261002100000 and `branches.tiktok` 20261003090000, in two
    // different pull requests. A box that took one and not the other holds the
    // later name with the earlier one missing. Answering 1003 would tell the
    // remote to send columns from 1002 that this box has never seen.
    expect(
      migrationWatermark({
        expected: [
          '20261002090000_schema_batch_3',
          '20261002100000_public_number_allocator',
          '20261003090000_branch_tiktok',
        ],
        applied: ['20261002090000_schema_batch_3', '20261003090000_branch_tiktok'],
      }),
    ).toBe('20261002090000_schema_batch_3');
  });

  it('sorts by name, not by how the filesystem or the box listed them', () => {
    // readdir order is not sorted, and migrations are applied in whatever
    // order they were merged. Neither says anything about intended order.
    expect(
      migrationWatermark({
        expected: ['20260103090000_c', '20260101090000_a', '20260102090000_b'],
        applied: ['20260102090000_b', '20260103090000_c', '20260101090000_a'],
      }),
    ).toBe('20260103090000_c');
  });

  it('a box that has applied nothing reports nothing', () => {
    expect(
      migrationWatermark({ expected: ['20260101090000_a'], applied: [] }),
    ).toBeNull();
  });

  it('ignores migrations applied but not shipped, rather than counting them', () => {
    // A box running an older build than its database. Under-reporting costs it
    // columns; over-reporting costs it the outbox.
    expect(
      migrationWatermark({
        expected: ['20260101090000_a'],
        applied: ['20260101090000_a', '20260109090000_from_a_newer_build'],
      }),
    ).toBe('20260101090000_a');
  });

  it('claims nothing when there is no migration folder to compare against', () => {
    // Without the shipped list a hole is undetectable, so the honest answer is
    // silence: the remote then treats this box as un-migrated and holds every
    // new column back. The caller says so in the log, because a box quietly
    // missing new columns looks exactly like a broken feature.
    expect(
      migrationWatermark({ expected: [], applied: ['20260103090000_c'] }),
    ).toBeNull();
  });
});
