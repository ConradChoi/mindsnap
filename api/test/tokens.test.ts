import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { issueTokens, refreshTokens, resolveAccess, revokeAllSessionsIn, revokeSession } from '../src/auth/tokens.js';
import { withService } from '../src/db/context.js';
import { setupTestDb } from './helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let userId: string;
beforeAll(async () => {
  t = await setupTestDb();
  userId = (await t.adminPool.query("insert into auth.users (email) values ('a@example.com') returning id")).rows[0].id;
});
afterAll(() => t.close());

const T0 = new Date('2026-01-01T00:00:00Z');
const at = (secs: number) => () => new Date(T0.getTime() + secs * 1000);

describe('tokens', () => {
  it('issues a token that resolves to the user and expires after one hour', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId, { now: at(0) }));
    expect(pair.expiresAt).toBe('2026-01-01T01:00:00.000Z');
    expect(await resolveAccess(t.pool, pair.accessToken, { now: at(3599) })).toBe(userId);
    expect(await resolveAccess(t.pool, pair.accessToken, { now: at(3601) })).toBeNull();
    expect(await resolveAccess(t.pool, 'not-a-token')).toBeNull();
  });

  it('rotates: the old refresh token dies immediately, the old access token too', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId, { now: at(0) }));
    const next = await refreshTokens(t.pool, pair.refreshToken, { now: at(10) });
    expect(next).not.toBeNull();
    expect(await refreshTokens(t.pool, pair.refreshToken, { now: at(11) })).toBeNull();
    expect(await resolveAccess(t.pool, pair.accessToken, { now: at(11) })).toBeNull();
    expect(await resolveAccess(t.pool, next!.accessToken, { now: at(11) })).toBe(userId);
    expect(await refreshTokens(t.pool, next!.refreshToken, { now: at(12) })).not.toBeNull();
  });

  it('rejects an expired refresh token (60 days)', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId, { now: at(0) }));
    expect(await refreshTokens(t.pool, pair.refreshToken, { now: at(60 * 86400 + 1) })).toBeNull();
  });

  it('concurrent refresh with the same token succeeds once', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId));
    const r = await Promise.all([refreshTokens(t.pool, pair.refreshToken), refreshTokens(t.pool, pair.refreshToken)]);
    expect(r.filter((x) => x !== null)).toHaveLength(1);
  });

  it('stores no plaintext token', async () => {
    const pair = await withService(t.pool, (tx) => issueTokens(tx, userId));
    for (const [col, tok] of [['access_hash', pair.accessToken], ['refresh_hash', pair.refreshToken]]) {
      const r = await t.adminPool.query(`select count(*)::int as n from auth.sessions where ${col} = $1`, [tok]);
      expect(r.rows[0].n).toBe(0);
    }
  });

  it('revokes one session or all of a user', async () => {
    const a = await withService(t.pool, (tx) => issueTokens(tx, userId));
    const b = await withService(t.pool, (tx) => issueTokens(tx, userId));
    await revokeSession(t.pool, a.accessToken);
    expect(await resolveAccess(t.pool, a.accessToken)).toBeNull();
    expect(await resolveAccess(t.pool, b.accessToken)).toBe(userId);
    await withService(t.pool, (tx) => revokeAllSessionsIn(tx, userId));
    expect(await resolveAccess(t.pool, b.accessToken)).toBeNull();
  });

  it('authenticated role cannot read auth tables but can call auth.uid()', async () => {
    const { withUser } = await import('../src/db/context.js');
    await expect(withUser(t.pool, userId, (tx) => tx.query('select * from auth.sessions'))).rejects.toThrow(/permission denied/);
    const r = await withUser(t.pool, userId, (tx) => tx.query('select auth.uid() as uid'));
    expect(r.rows[0].uid).toBe(userId);
    const none = await withService(t.pool, (tx) => tx.query('select auth.uid() as uid'));
    expect(none.rows[0].uid).toBeNull();
  });
});

describe('passwords', () => {
  it('verifies $2a$ and $2b$ hashes and rejects others', async () => {
    const h = await hashPassword('pw-1234567');
    expect(await verifyPassword('pw-1234567', h)).toBe('ok');
    expect(await verifyPassword('wrong', h)).toBe('mismatch');
    const a = (await bcrypt.hash('x', 4)).replace(/^\$2b\$/, '$2a$');
    expect(a.startsWith('$2a$')).toBe(true);
    expect(await verifyPassword('x', a)).toBe('ok');
    expect(await verifyPassword('x', 'plain')).toBe('unsupported');
    expect(await verifyPassword('x', null)).toBe('unsupported');
  });
});
