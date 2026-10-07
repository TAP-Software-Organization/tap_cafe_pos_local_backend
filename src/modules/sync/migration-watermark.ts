/// How far this database is migrated, said in one migration name.
///
/// The remote maps every synced column to the migration that adds it and
/// strips the ones a box has not reached yet (its `box-schema.ts`), so this
/// single name decides what the box is sent.
///
/// The newest *applied* name is a different question, and the wrong one. Two
/// developers write migrations in parallel branches, so their names interleave:
/// a box can hold `20261003090000_branch_tiktok` while
/// `20261002100000_public_number_allocator` is still unmerged. Answering with
/// the later name tells the remote this box has columns it has never seen, and
/// apply dies with 42703 — the very failure the header exists to prevent.
///
/// So the answer is a watermark: the newest migration with nothing missing in
/// front of it. A box behind in the middle is reported as behind, the remote
/// strips more than it strictly must, and the box misses a column instead of
/// jamming on one. That is the direction to be wrong in.
export interface MigrationWatermarkSource {
  /// Names recorded as applied in `_prisma_migrations` — finished, not rolled
  /// back. Order does not matter.
  applied: string[];
  /// Names this build ships in `prisma/migrations`. Empty when the folder
  /// could not be read at all.
  expected: string[];
}

export function migrationWatermark(source: MigrationWatermarkSource): string | null {
  // Nothing to compare against: a build without its migration folder cannot
  // know whether it has holes, so it claims nothing and the remote treats it
  // as an un-migrated box. That costs it the new columns; guessing would cost
  // it the whole outbox.
  if (source.expected.length === 0) return null;

  const applied = new Set(source.applied);
  // Prisma names begin with a UTC timestamp, so sorting the names puts them in
  // intended order however the filesystem listed them or the box applied them.
  const expected = [...source.expected].sort();

  let watermark: string | null = null;
  for (const name of expected) {
    // The first hole ends it. Whatever is applied past this point was meant to
    // land after a migration this box does not have, so it cannot be vouched
    // for — and anything applied but not shipped is ignored for the same
    // reason, which leaves the box under-reported rather than over-reported.
    if (!applied.has(name)) break;
    watermark = name;
  }
  return watermark;
}
