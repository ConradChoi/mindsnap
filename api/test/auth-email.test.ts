import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/passwords.js';
import { MemoryMailer } from '../src/mail/mailer.js';
import { makeApp } from './helpers/app.js';
import { setupTestDb } from './helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let app: FastifyInstance;
let mailer: MemoryMailer;
let n = 0;
const PW = 'correct-horse';

beforeAll(async () => {
  t = await setupTestDb();
  mailer = new MemoryMailer();
  app = makeApp({ pool: t.pool, mailer, resetMinMs: 0 });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.close();
});

async function member(opts: { password?: string | null; provider?: string } = {}) {
  const email = `u${++n}@example.com`;
  const hash = opts.password === null ? null : await hashPassword(opts.password ?? PW);
  const r = await t.adminPool.query('insert into auth.users (email, encrypted_password, email_confirmed_at) values ($1, $2, now()) returning id', [email, hash]);
  const id = r.rows[0].id as string;
  await t.adminPool.query('insert into auth.identities (user_id, provider, provider_id, email) values ($1, $2, $3, $4)', [id, opts.provider ?? 'email', `${opts.provider ?? 'email'}-${id}`, email]);
  return { id, email };
}
const post = (url: string, payload: unknown, token?: string, ip?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: token ? { authorization: `Bearer ${token}` } : {}, remoteAddress: ip });
const login = async (email: string, password = PW, ip = '10.0.0.1') => post('/v1/auth/login', { email, password }, undefined, ip);
const resetToken = (to: string) => new URL((mailer.sent.filter((m) => m.kind === 'password_reset' && m.to === to).at(-1) as { link: string }).link).searchParams.get('token')!;

describe('login', () => {
  it('logs in a $2a$ member and returns tokens + user', async () => {
    const u = await member();
    const r = await login(u.email.toUpperCase());
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.accessToken).toBeTruthy();
    expect(b.refreshToken).toBeTruthy();
    expect(b.user).toMatchObject({ id: u.id, email: u.email, providers: ['email'] });
    const me = await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${b.accessToken}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: u.id, email: u.email, providers: ['email'] });
    expect(me.json()).toHaveProperty('displayName');
  });

  it('wrong password, unknown email and social-only account give the identical 400', async () => {
    const u = await member();
    const g = await member({ password: null, provider: 'google' });
    const a = await login(u.email, 'nope-nope');
    const b = await login('nobody@example.com');
    const c = await login(g.email);
    expect(a.statusCode).toBe(400);
    expect(a.json()).toMatchObject({ error: { code: 'invalid_credentials' } });
    expect(b.body).toBe(a.body);
    expect(c.body).toBe(a.body);
  });

  it('429 on the 11th attempt for one email; success releases its slot', async () => {
    const u = await member();
    for (let i = 0; i < 10; i++) expect((await login(u.email, 'bad-password', '10.0.1.1')).statusCode).toBe(400);
    const r = await login(u.email, PW, '10.0.1.2');
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ error: { code: 'rate_limited' } });
    const v = await member();
    for (let i = 0; i < 12; i++) expect((await login(v.email, PW, '10.0.1.3')).statusCode).toBe(200);
  });

  it('429 per IP after 20 failures', async () => {
    for (let i = 0; i < 20; i++) await login(`x${i}@example.com`, 'bad-password', '10.0.2.1');
    expect((await login('x99@example.com', 'bad-password', '10.0.2.1')).statusCode).toBe(429);
  });

  it('400 validation on malformed body', async () => {
    expect((await post('/v1/auth/login', { email: 1 })).statusCode).toBe(400);
  });
});

describe('refresh and logout', () => {
  it('rotates refresh tokens and logout revokes the access token', async () => {
    const u = await member();
    const b = (await login(u.email, PW, '10.0.3.1')).json();
    const r = await post('/v1/auth/refresh', { refreshToken: b.refreshToken });
    expect(r.statusCode).toBe(200);
    expect(r.json().refreshToken).not.toBe(b.refreshToken);
    expect((await post('/v1/auth/refresh', { refreshToken: b.refreshToken })).statusCode).toBe(401);
    const tok = r.json().accessToken;
    expect((await post('/v1/auth/logout', {}, tok)).statusCode).toBe(204);
    expect((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${tok}` } })).statusCode).toBe(401);
    expect((await post('/v1/auth/logout', {})).statusCode).toBe(401);
  });
});

describe('change password', () => {
  it('validates, rejects wrong/same, keeps current session, revokes others, mails', async () => {
    const u = await member();
    const s1 = (await login(u.email, PW, '10.0.4.1')).json();
    const s2 = (await login(u.email, PW, '10.0.4.1')).json();
    expect((await post('/v1/auth/password', { currentPassword: PW, newPassword: 'x' }, s1.accessToken)).json()).toMatchObject({ error: { code: 'validation' } });
    expect((await post('/v1/auth/password', { currentPassword: 'wrong-one', newPassword: 'brand-new-1' }, s1.accessToken)).json()).toMatchObject({ error: { code: 'invalid_credentials' } });
    expect((await post('/v1/auth/password', { currentPassword: PW, newPassword: PW }, s1.accessToken)).json()).toMatchObject({ error: { code: 'same_password' } });
    expect((await post('/v1/auth/password', { currentPassword: PW, newPassword: 'brand-new-1' })).statusCode).toBe(401);
    const before = mailer.sent.length;
    expect((await post('/v1/auth/password', { currentPassword: PW, newPassword: 'brand-new-1' }, s1.accessToken)).statusCode).toBe(204);
    expect((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${s1.accessToken}` } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${s2.accessToken}` } })).statusCode).toBe(401);
    expect(mailer.sent.slice(before)).toEqual([{ kind: 'password_changed', to: u.email }]);
    expect((await login(u.email, 'brand-new-1', '10.0.4.1')).statusCode).toBe(200);
    expect((await login(u.email, PW, '10.0.4.1')).statusCode).toBe(400);
  });
});

describe('password reset', () => {
  it('request: mail only for password accounts, always 202', async () => {
    const u = await member();
    const g = await member({ password: null, provider: 'google' });
    const before = mailer.sent.length;
    expect((await post('/v1/auth/password-reset/request', { email: u.email }, undefined, '10.0.5.1')).statusCode).toBe(202);
    expect(mailer.sent.length).toBe(before + 1);
    const m = mailer.sent.at(-1) as { link: string; to: string };
    expect(m.to).toBe(u.email);
    expect(m.link).toMatch(/^https:\/\/mindsnap\.ylia\.io\/login\?reset=true&token=[A-Za-z0-9_-]{20,}$/);
    expect((await post('/v1/auth/password-reset/request', { email: 'ghost@example.com' }, undefined, '10.0.5.1')).statusCode).toBe(202);
    expect((await post('/v1/auth/password-reset/request', { email: g.email }, undefined, '10.0.5.1')).statusCode).toBe(202);
    expect(mailer.sent.length).toBe(before + 1);
  });

  it('request: 429 after 5 per IP per hour', async () => {
    for (let i = 0; i < 5; i++) expect((await post('/v1/auth/password-reset/request', { email: `r${i}@example.com` }, undefined, '10.0.6.1')).statusCode).toBe(202);
    expect((await post('/v1/auth/password-reset/request', { email: 'r9@example.com' }, undefined, '10.0.6.1')).statusCode).toBe(429);
  });

  it('request: enforces the response time floor', async () => {
    const slow = makeApp({ pool: t.pool, mailer, resetMinMs: 400 });
    const t0 = Date.now();
    const r = await slow.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: 'ghost@example.com' }, remoteAddress: '10.0.7.1' });
    expect(r.statusCode).toBe(202);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(390);
    await slow.close();
  });

  it('confirm: sets password, one-time token, revokes all sessions, rejects bad input', async () => {
    const u = await member();
    const s = (await login(u.email, PW, '10.0.8.1')).json();
    await post('/v1/auth/password-reset/request', { email: u.email }, undefined, '10.0.8.2');
    const token = resetToken(u.email);
    expect((await post('/v1/auth/password-reset/confirm', { token, newPassword: 'x' })).json()).toMatchObject({ error: { code: 'validation' } });
    expect((await post('/v1/auth/password-reset/confirm', { token: 'A'.repeat(43), newPassword: 'fresh-pass-1' })).json()).toMatchObject({ error: { code: 'invalid_token' } });
    expect((await post('/v1/auth/password-reset/confirm', { token, newPassword: 'fresh-pass-1' })).statusCode).toBe(204);
    expect((await post('/v1/auth/password-reset/confirm', { token, newPassword: 'fresh-pass-2' })).json()).toMatchObject({ error: { code: 'invalid_token' } });
    expect((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${s.accessToken}` } })).statusCode).toBe(401);
    expect((await login(u.email, 'fresh-pass-1', '10.0.8.1')).statusCode).toBe(200);
    expect(mailer.sent.at(-1)).toEqual({ kind: 'password_changed', to: u.email });
  });

  it('confirm: concurrent double use succeeds once; token stored only hashed', async () => {
    const u = await member();
    await post('/v1/auth/password-reset/request', { email: u.email }, undefined, '10.0.10.1');
    const token = resetToken(u.email);
    const stored = await t.adminPool.query('select token_hash from auth.email_tokens where user_id = $1', [u.id]);
    expect(stored.rows.map((r) => r.token_hash)).not.toContain(token);
    const rs = await Promise.all([1, 2].map((i) => post('/v1/auth/password-reset/confirm', { token, newPassword: `fresh-pass-${i}` })));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([204, 400]);
  });

  it('request: 4th request for one address within an hour is silently dropped', async () => {
    const u = await member();
    const before = mailer.sent.length;
    for (let i = 0; i < 4; i++) expect((await post('/v1/auth/password-reset/request', { email: u.email }, undefined, `10.0.11.${i + 1}`)).statusCode).toBe(202);
    expect(mailer.sent.length).toBe(before + 3);
  });

  it('confirm: expired token is rejected', async () => {
    const u = await member();
    let now = new Date();
    const timed = makeApp({ pool: t.pool, mailer, resetMinMs: 0, now: () => now });
    await timed.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: u.email }, remoteAddress: '10.0.9.1' });
    const token = resetToken(u.email);
    now = new Date(now.getTime() + 61 * 60_000);
    const r = await timed.inject({ method: 'POST', url: '/v1/auth/password-reset/confirm', payload: { token, newPassword: 'fresh-pass-1' } });
    expect(r.json()).toMatchObject({ error: { code: 'invalid_token' } });
    await timed.close();
  });
});

describe('no email signup', () => {
  it('POST /v1/auth/signup is 404', async () => {
    expect((await post('/v1/auth/signup', { email: 'a@b.co', password: 'abcdefg' })).statusCode).toBe(404);
  });
});
