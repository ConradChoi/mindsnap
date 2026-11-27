import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmailAccount, AccountExists } from '../scripts/create-email-account.js';
import { makeApp } from './helpers/app.js';
import { setupTestDb } from './helpers/db.js';

type Db = Awaited<ReturnType<typeof setupTestDb>>;
let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(() => db.close());

describe('create-email-account (store review account)', () => {
  it('creates a confirmed email account that can log in through the API', async () => {
    const id = await createEmailAccount(db.pool, { email: '  Review@Example.COM ', password: 'review-pass-1', displayName: '심사' });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const u = await db.adminPool.query('select email, email_confirmed_at, raw_user_meta_data from auth.users where id = $1', [id]);
    expect(u.rows[0].email).toBe('review@example.com');
    expect(u.rows[0].email_confirmed_at).not.toBeNull();
    expect(u.rows[0].raw_user_meta_data).toEqual({ display_name: '심사' });
    const ident = await db.adminPool.query('select provider, provider_id from auth.identities where user_id = $1', [id]);
    expect(ident.rows).toEqual([{ provider: 'email', provider_id: id }]);
    const prof = await db.adminPool.query('select count(*)::int as n from public.profiles where id = $1', [id]);
    expect(prof.rows[0].n).toBe(1);

    const app = makeApp({ pool: db.pool });
    try {
      const ok = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'review@example.com', password: 'review-pass-1' } });
      expect(ok.statusCode).toBe(200);
      const bad = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'review@example.com', password: 'wrong-pass-1' } });
      expect(bad.json().error.code).toBe('invalid_credentials');
    } finally {
      await app.close();
    }
  });

  it('refuses an address that already exists (case-insensitive) and changes nothing', async () => {
    const before = await db.adminPool.query('select count(*)::int as n from auth.users');
    await expect(createEmailAccount(db.pool, { email: 'REVIEW@example.com', password: 'another-pass' })).rejects.toBeInstanceOf(AccountExists);
    const after = await db.adminPool.query('select count(*)::int as n from auth.users');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('rejects malformed addresses and passwords outside 6..72 bytes', async () => {
    await expect(createEmailAccount(db.pool, { email: 'not-an-email', password: 'review-pass-1' })).rejects.toThrow(/email/);
    await expect(createEmailAccount(db.pool, { email: 'a@b.co', password: '12345' })).rejects.toThrow(/password/);
    await expect(createEmailAccount(db.pool, { email: 'a@b.co', password: 'ㄱ'.repeat(25) })).rejects.toThrow(/password/);
  });
});
