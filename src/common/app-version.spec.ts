import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { appVersion, fromPackageJson } from './app-version';

const ours = require('../../package.json') as { version: string };

describe('the version the box reports', () => {
  it('is read from package.json, not from npm', () => {
    // A box under systemd runs `node dist/main` with no npm around it.
    const saved = process.env.npm_package_version;
    delete process.env.npm_package_version;
    try {
      expect(fromPackageJson(__dirname)).toBe(ours.version);
    } finally {
      if (saved !== undefined) process.env.npm_package_version = saved;
    }
  });

  it('is 1.1.0 or later on this branch — the server gates courier pickup amounts on it', () => {
    const [major, minor] = (appVersion() ?? '0.0.0').split('.').map(Number);
    expect(major > 1 || (major === 1 && minor >= 1)).toBe(true);
  });

  it('finds it from deep inside a build directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'box-version-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'cafe-pos-local-backend', version: '9.8.7' }),
    );
    const deep = join(root, 'dist', 'common');
    mkdirSync(deep, { recursive: true });

    expect(fromPackageJson(deep)).toBe('9.8.7');
  });

  it('does not take another package.json for ours', () => {
    const root = mkdtempSync(join(tmpdir(), 'box-version-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'something-else', version: '5.0.0' }));

    expect(fromPackageJson(root)).toBeNull();
  });
});
