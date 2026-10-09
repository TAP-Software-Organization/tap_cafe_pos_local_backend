import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { unbindThisBox } from './unbind-on-seed';

/// Seeding a box drops whatever branch it was bound to.
///
/// A machine with a freshly seeded database still carrying a live branch
/// token pushed the seed's demo tenant and branch over a real cafe's rows on
/// the server, on 8 October. The seed has always been documented as "empty
/// boxes only"; this is what makes that true.
describe('seeding a box that was bound to a cafe', () => {
  const boundBox = (): string => {
    const path = join(mkdtempSync(join(tmpdir(), 'seed-unbind-')), 'sync-config.json');
    writeFileSync(
      path,
      JSON.stringify({ branchId: 'b-1', branchToken: 'live-token', branchName: 'Mado' }),
      'utf8',
    );
    return path;
  };

  const said: string[] = [];
  beforeEach(() => {
    said.length = 0;
  });
  const say = (m: string) => said.push(m);

  it('takes the binding away, so nothing is pushed as that cafe', async () => {
    const path = boundBox();

    unbindThisBox(path, say);

    expect(existsSync(path)).toBe(false);
  });

  it('keeps it beside, because the way back must not be thrown away', async () => {
    // A seed run on the wrong machine is a mistake to recover from, not to
    // punish: that token is the only thing that can rebind it to its branch.
    const path = boundBox();

    const kept = unbindThisBox(path, say);

    expect(kept).toBe(`${path}.before-seed`);
    expect(JSON.parse(readFileSync(kept!, 'utf8')).branchToken).toBe('live-token');
  });

  it('says so out loud, because nobody reads a silent script', async () => {
    unbindThisBox(boundBox(), say);

    expect(said).toHaveLength(1);
    expect(said[0]).toContain('provision the box again');
  });

  it('has nothing to do on a box that was never bound', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'seed-unbind-')), 'sync-config.json');

    expect(unbindThisBox(path, say)).toBeNull();
    expect(said).toHaveLength(0);
  });
});
