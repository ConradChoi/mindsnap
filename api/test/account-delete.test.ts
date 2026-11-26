import { describe, expect, it } from 'vitest';
import { FakeProvider } from '../src/auth/oauth/provider.js';
import { issueTokens } from '../src/auth/tokens.js';
import { withService } from '../src/db/context.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const storage = new MemoryStorage();
const apple = new FakeProvider('apple');
const google = new FakeProvider('google');
const lines: string[] = [];
const c = useDataApp({ storage, providers: { google, apple }, logger: { level: 'info', stream: { write: (m) => void lines.push(m) } } });

const TABLES = ['profiles:id', 'snaps:user_id', 'mood_records:user_id', 'remember_today:user_id', 'activity_log:user_id', 'personality_test_results:user_id', 'sentiment_analysis:user_id'];
const del = (token: string | null) => c.app.inject({ method: 'DELETE', url: '/v1/account', headers: token ? bearer(token) : {} });
const count = async (table: string, col: string, id: string) =>
  Number((await c.t.adminPool.query(`select count(*)::int as n from public.${table} where ${col} = $1`, [id])).rows[0].n);
const tokenFor = async (id: string) => (await withService(c.t.pool, (tx) => issueTokens(tx, id, { accessTtlSeconds: 86400 }))).accessToken;

async function seed(id: string): Promise<void> {
  const q = (s: string, p: unknown[] = [id]) => c.t.adminPool.query(s, p);
  const snap = (await q("insert into public.snaps (user_id, title, note) values ($1, 't', 'hello') returning id")).rows[0].id;
  await q("insert into public.mood_records (user_id, mood_level, note) values ($1, 3, 'n')");
  await q("insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's')");
  await q("insert into public.activity_log (user_id, action, category) values ($1, 'x', 'y')");
  await q("insert into public.personality_test_results (user_id, test_type, result_key) values ($1, 'shape', 'k')");
  storage.objects.set(`${id}/${snap}/image.jpg`, { body: Buffer.from('x'), contentType: 'image/jpeg' });
  storage.objects.set(`${id}/${snap}/audio.m4a`, { body: Buffer.from('x'), contentType: 'audio/mp4' });
}

describe('DELETE /v1/account', () => {
  it('needs a token', async () => {
    expect((await del(null)).statusCode).toBe(401);
  });

  it('removes every row, session and file of the caller and leaves others alone', async () => {
    await seed(A);
    await seed(B);
    // sentiment rows exist for both (created by the snap triggers)
    expect(await count('sentiment_analysis', 'user_id', A)).toBeGreaterThan(0);
    const r = await del(c.tokenA);
    expect(r.statusCode).toBe(204);
    expect(r.body).toBe('');
    for (const t of TABLES) {
      const [table, col] = t.split(':');
      expect(await count(table!, col!, A), table).toBe(0);
      expect(await count(table!, col!, B), table).toBeGreaterThan(0);
    }
    expect((await c.t.adminPool.query('select count(*)::int n from auth.users where id = $1', [A])).rows[0].n).toBe(0);
    expect((await c.t.adminPool.query('select count(*)::int n from auth.sessions where user_id = $1', [A])).rows[0].n).toBe(0);
    expect([...storage.objects.keys()].filter((k) => k.startsWith(`${A}/`))).toHaveLength(0);
    expect([...storage.objects.keys()].filter((k) => k.startsWith(`${B}/`))).toHaveLength(2);
    expect((await c.t.adminPool.query('select count(*)::int n from auth.sessions where user_id = $1', [B])).rows[0].n).toBeGreaterThan(0);
    // the old token no longer works, and a repeated delete is 401
    expect((await del(c.tokenA)).statusCode).toBe(401);
    expect((await c.app.inject({ method: 'GET', url: '/v1/me', headers: bearer(c.tokenA) })).statusCode).toBe(401);
  });

  it('revokes the Apple refresh token once and logs no secrets', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    await c.t.adminPool.query('insert into auth.users (id, email) values ($1, $2)', [id, 'apple-user@example.com']);
    await c.t.adminPool.query("insert into auth.identities (user_id, provider, provider_id, provider_refresh_token) values ($1, 'apple', 'apple-sub-1', 'APPLE-RT-SECRET')", [id]);
    await c.t.adminPool.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'google', 'g-sub-1')", [id]);
    const token = await tokenFor(id);
    expect((await del(token)).statusCode).toBe(204);
    expect(apple.revoked).toEqual(['APPLE-RT-SECRET']);
    expect(google.revoked).toEqual([]);
    expect((await c.t.adminPool.query('select count(*)::int n from auth.identities where user_id = $1', [id])).rows[0].n).toBe(0);
    expect(lines.join('')).not.toMatch(/APPLE-RT-SECRET|apple-user@example\.com/);
  });

  it('still deletes the account when S3 and the Apple revoke both fail, and logs the user id only', async () => {
    const id = '45555555-5555-4555-8555-555555555555';
    await c.t.adminPool.query('insert into auth.users (id, email) values ($1, $2)', [id, 'fail-user@example.com']);
    await c.t.adminPool.query("insert into auth.identities (user_id, provider, provider_id, provider_refresh_token) values ($1, 'apple', 'apple-sub-2', 'APPLE-RT-2')", [id]);
    await c.t.adminPool.query("insert into public.snaps (user_id, title) values ($1, 't')", [id]);
    const token = await tokenFor(id);
    const origPrefix = storage.deletePrefix.bind(storage);
    const origRevoke = apple.revoke.bind(apple);
    storage.deletePrefix = async () => {
      throw new Error('s3 down');
    };
    apple.revoke = async () => {
      throw new Error('apple down');
    };
    lines.length = 0;
    try {
      expect((await del(token)).statusCode).toBe(204);
    } finally {
      storage.deletePrefix = origPrefix;
      apple.revoke = origRevoke;
    }
    expect(await count('snaps', 'user_id', id)).toBe(0);
    expect((await c.t.adminPool.query('select count(*)::int n from auth.sessions where user_id = $1', [id])).rows[0].n).toBe(0);
    expect((await del(token)).statusCode).toBe(401);
    const log = lines.join('');
    expect(log).toContain(id);
    expect(log).toMatch(/leftover|remain/i);
    expect(log).not.toMatch(/APPLE-RT-2|fail-user@example\.com|Bearer/);
  });

  it('does not fail while the sentiment worker holds rows of the user', async () => {
    const id = '46666666-6666-4666-8666-666666666666';
    await c.t.adminPool.query('insert into auth.users (id, email) values ($1, $2)', [id, 'w@example.com']);
    await c.t.adminPool.query("insert into public.snaps (user_id, title, note) values ($1, 't', 'text')", [id]);
    await c.t.adminPool.query("update public.sentiment_analysis set claimed_at = now() where user_id = $1", [id]);
    const token = await tokenFor(id);
    expect((await del(token)).statusCode).toBe(204);
    expect(await count('sentiment_analysis', 'user_id', id)).toBe(0);
  });

  it('answers 401 (not 500) when two requests for the same member race', async () => {
    const id = '47777777-7777-4777-8777-777777777777';
    await c.t.adminPool.query('insert into auth.users (id, email) values ($1, $2)', [id, 'race@example.com']);
    const token = await tokenFor(id);
    const codes = (await Promise.all([del(token), del(token)])).map((r) => r.statusCode).sort();
    expect(codes[0]).toBe(204);
    expect(codes[1]).toBe(401);
  });
});
