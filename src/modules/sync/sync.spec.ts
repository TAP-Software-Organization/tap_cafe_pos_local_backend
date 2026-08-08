import { buildSyncConfig } from './sync.config';
import { fromWire, toWire, OutboxEntry } from './sync.types';

describe('sync wire encoding', () => {
  const entry: OutboxEntry = {
    id: 12345678901234567n, // > Number.MAX_SAFE_INTEGER to prove BigInt fidelity
    tableName: 'dishes',
    rowPk: '{"id": "abc"}',
    op: 'UPDATE',
    payload: { id: 'abc', price: '19.90', name_en: 'Plov' },
    rowVersion: 3,
    origin: 'local',
    occurredAt: new Date('2026-08-09T21:15:30.500Z'),
  };

  it('round-trips an entry through the wire without loss', () => {
    const back = fromWire(toWire(entry));
    expect(back.id).toBe(entry.id);
    expect(typeof back.id).toBe('bigint');
    expect(back.tableName).toBe('dishes');
    expect(back.op).toBe('UPDATE');
    expect(back.payload).toEqual(entry.payload);
    expect(back.rowVersion).toBe(3);
    expect(back.occurredAt.toISOString()).toBe(entry.occurredAt.toISOString());
  });

  it('encodes BigInt id and Date as JSON-safe strings', () => {
    const w = toWire(entry);
    expect(typeof w.id).toBe('string');
    expect(w.id).toBe('12345678901234567');
    expect(typeof w.occurredAt).toBe('string');
    expect(() => JSON.stringify(w)).not.toThrow();
  });

  it('preserves null payload for DELETE', () => {
    const del: OutboxEntry = { ...entry, op: 'DELETE', payload: null };
    expect(fromWire(toWire(del)).payload).toBeNull();
  });
});

describe('buildSyncConfig', () => {
  it('applies sane defaults (client role, local node)', () => {
    const c = buildSyncConfig({} as NodeJS.ProcessEnv);
    expect(c.role).toBe('client');
    expect(c.selfNode).toBe('local');
    expect(c.peerNode).toBe('remote');
    expect(c.enabled).toBe(true);
    expect(c.batchSize).toBe(200);
    expect(c.longPollSeconds).toBe(25);
  });

  it('honours env overrides and parses numerics', () => {
    const c = buildSyncConfig({
      SYNC_ROLE: 'server',
      SYNC_NODE: 'remote',
      SYNC_PEER: 'local',
      SYNC_ENABLED: 'false',
      REMOTE_SYNC_URL: 'https://api.example.com/api/',
      BRANCH_SYNC_TOKEN: 'tok',
      SYNC_BRANCH_ID: 'branch-1',
      SYNC_BATCH_SIZE: '50',
      SYNC_PUSH_INTERVAL_MS: '250',
    } as unknown as NodeJS.ProcessEnv);
    expect(c.role).toBe('server');
    expect(c.selfNode).toBe('remote');
    expect(c.peerNode).toBe('local');
    expect(c.enabled).toBe(false);
    expect(c.remoteUrl).toBe('https://api.example.com/api'); // trailing slash stripped
    expect(c.branchToken).toBe('tok');
    expect(c.branchId).toBe('branch-1');
    expect(c.batchSize).toBe(50);
    expect(c.pushIntervalMs).toBe(250);
  });
});
