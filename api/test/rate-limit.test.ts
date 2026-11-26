import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hit, rateKeyForIp, release, reserve } from '../src/auth/rate-limit.js';
import { setupTestDb } from './helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(() => t.close());

describe('rate limit', () => {
  it('allows up to the limit then blocks, per key', async () => {
    expect(await hit(t.pool, 'login', 'k1', 2, 60)).toBe(true);
    expect(await hit(t.pool, 'login', 'k1', 2, 60)).toBe(true);
    expect(await hit(t.pool, 'login', 'k1', 2, 60)).toBe(false);
    expect(await hit(t.pool, 'login', 'k2', 2, 60)).toBe(true);
  });

  it('release frees a reserved slot', async () => {
    const id = await reserve(t.pool, 'b', 'k', 1, 60);
    expect(id).not.toBeNull();
    expect(await reserve(t.pool, 'b', 'k', 1, 60)).toBeNull();
    await release(t.pool, id!);
    expect(await reserve(t.pool, 'b', 'k', 1, 60)).not.toBeNull();
  });

  it('groups IPv6 by /64 and unwraps IPv4-mapped addresses', () => {
    expect(rateKeyForIp('1.2.3.4')).toBe('1.2.3.4');
    expect(rateKeyForIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(rateKeyForIp('2001:db8:1:2:aaaa::1')).toBe(rateKeyForIp('2001:db8:1:2:bbbb::2'));
  });
});
