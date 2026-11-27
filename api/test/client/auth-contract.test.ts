import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/auth/passwords.js';
import { FakeProvider } from '../../src/auth/oauth/provider.js';
import { MemoryMailer } from '../../src/mail/mailer.js';
import { createApiClient, type ApiClient } from '../../../lib/api/client';
import { ApiError } from '../../../lib/api/errors';
import { challengeS256, createVerifier } from '../../../lib/api/pkce';
import { createMemorySessionStore } from '../../../lib/api/session';
import {
  changePassword,
  confirmPasswordReset,
  deleteAccountApi,
  exchangeCode,
  fetchMe,
  loginWithPassword,
  logout,
  oauthErrorMessage,
  oauthStartUrl,
  requestPasswordReset,
  updateDisplayName,
} from '../../../lib/api/auth-api';
import { injectFetch } from '../helpers/inject-fetch.js';
import { makeApp, testConfig } from '../helpers/app.js';
import { setupTestDb } from '../helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let app: FastifyInstance;
let mailer: MemoryMailer;
let google: FakeProvider;
let clock = new Date('2026-11-27T00:00:00Z');
let n = 0;
const PW = 'correct-horse';
const BASE = 'https://api.test';

beforeAll(async () => {
  t = await setupTestDb();
  mailer = new MemoryMailer();
  google = new FakeProvider('google');
  app = makeApp({ pool: t.pool, mailer, providers: { google, apple: new FakeProvider('apple') }, resetMinMs: 0, now: () => clock, config: testConfig({ apiOrigin: BASE }) });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.close();
});

async function member() {
  const email = `c${++n}@example.com`;
  const r = await t.adminPool.query('insert into auth.users (email, encrypted_password, email_confirmed_at) values ($1, $2, now()) returning id', [email, await hashPassword(PW)]);
  const id = r.rows[0].id as string;
  await t.adminPool.query('insert into auth.identities (user_id, provider, provider_id, email) values ($1, $2, $3, $4)', [id, 'email', `email-${id}`, email]);
  return { id, email };
}
const mkClient = (): ApiClient => createApiClient({ baseUrl: BASE, fetch: injectFetch(app), store: createMemorySessionStore() });

describe('auth api contract', () => {
  it('email login stores session', async () => {
    const u = await member();
    const c = mkClient();
    const s = await loginWithPassword(c, u.email, PW);
    expect(s.user.id).toBe(u.id);
    expect(c.store.get()?.accessToken).toBe(s.accessToken);

    const c2 = mkClient();
    const err = await loginWithPassword(c2, u.email, 'wrong-pass').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'invalid_credentials', message: '이메일 또는 비밀번호가 올바르지 않습니다.' });
    expect(c2.store.get()).toBeNull();
  });

  it('expired access refreshes', async () => {
    const u = await member();
    const c = mkClient();
    const s = await loginWithPassword(c, u.email, PW);
    clock = new Date(clock.getTime() + 2 * 3600_000);
    const me = await fetchMe(c);
    expect(me.id).toBe(u.id);
    expect(c.store.get()?.accessToken).not.toBe(s.accessToken);
    expect(c.store.get()?.user.id).toBe(u.id);
  });

  it('oauth pkce round trip', async () => {
    google.register('g-contract', { providerId: 'g-contract-sub', email: 'contract@example.com', emailVerified: true });
    const verifier = createVerifier();
    const url = oauthStartUrl(BASE, 'google', 'web', await challengeS256(verifier));
    expect(url).toBe(`${BASE}/v1/auth/oauth/google/start?client=web&code_challenge=${await challengeS256(verifier)}`);
    const f = injectFetch(app);
    const start = await f(url, { redirect: 'manual' });
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get('location') as string).searchParams.get('state') as string;
    const cb = await f(`${BASE}/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=g-contract`);
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get('location') as string);
    expect(loc.origin + loc.pathname).toBe('https://mindsnap.ylia.io/auth/callback');
    const code = loc.searchParams.get('code') as string;
    expect(code).toBeTruthy();

    const c = mkClient();
    const s = await exchangeCode(c, code, verifier);
    expect(s.user.providers).toContain('google');
    expect(c.store.get()?.user.email).toBe('contract@example.com');
    const again = await exchangeCode(mkClient(), code, verifier).catch((e) => e);
    expect(again).toMatchObject({ code: 'invalid_grant' });
  });

  it('oauthErrorMessage', () => {
    expect(oauthErrorMessage('email_in_use')).toBe('이미 다른 방법으로 가입된 이메일입니다. 처음 가입한 방법으로 로그인해 주세요.');
    expect(oauthErrorMessage('invalid_state')).toBe('로그인 시간이 지났습니다. 다시 시도해 주세요.');
    expect(oauthErrorMessage('whatever')).toBe('로그인 중 문제가 생겼습니다. 다시 시도해 주세요.');
    expect(oauthErrorMessage(null)).toBe('로그인 중 문제가 생겼습니다. 다시 시도해 주세요.');
  });

  it('logout revokes', async () => {
    const u = await member();
    const c = mkClient();
    const s = await loginWithPassword(c, u.email, PW);
    await logout(c);
    expect(c.store.get()).toBeNull();
    const r = await injectFetch(app)(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${s.accessToken}` } });
    expect(r.status).toBe(401);
  });

  it('logout clears store even when the server call fails', async () => {
    const store = createMemorySessionStore();
    store.set({ accessToken: 'a', refreshToken: 'r', expiresAt: '2030-01-01T00:00:00Z', user: { id: 'x', email: null, displayName: null, providers: [] } });
    const c = createApiClient({ baseUrl: BASE, fetch: (async () => { throw new TypeError('down'); }) as typeof fetch, store });
    await logout(c);
    expect(store.get()).toBeNull();
  });

  it('password reset', async () => {
    const u = await member();
    await requestPasswordReset(mkClient(), u.email);
    const m = mailer.sent.filter((x) => x.kind === 'password_reset' && x.to === u.email).at(-1) as { link: string };
    const token = new URL(m.link).searchParams.get('token') as string;
    await confirmPasswordReset(mkClient(), token, 'fresh-pass-1');
    const c = mkClient();
    expect((await loginWithPassword(c, u.email, 'fresh-pass-1')).user.id).toBe(u.id);
  });

  it('change password and display name', async () => {
    const u = await member();
    const c = mkClient();
    await loginWithPassword(c, u.email, PW);
    const bad = await changePassword(c, 'nope-nope', 'another-pw-1').catch((e) => e);
    expect(bad).toMatchObject({ code: 'invalid_credentials', field: 'currentPassword' });
    await changePassword(c, PW, 'another-pw-1');
    expect((await loginWithPassword(mkClient(), u.email, 'another-pw-1')).user.id).toBe(u.id);

    await updateDisplayName(c, '새닉네임');
    expect(c.store.get()?.user.displayName).toBe('새닉네임');
    clock = new Date(clock.getTime() + 60_000);
    const cool = await updateDisplayName(c, '또바꿈').catch((e) => e);
    expect(cool).toBeInstanceOf(ApiError);
    expect(cool.status).toBe(409);
    expect(cool.message).toBe('닉네임은 30일에 한 번만 바꿀 수 있습니다.');
  });

  it('delete account clears store', async () => {
    const u = await member();
    const c = mkClient();
    const s = await loginWithPassword(c, u.email, PW);
    await deleteAccountApi(c);
    expect(c.store.get()).toBeNull();
    const r = await injectFetch(app)(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${s.accessToken}` } });
    expect(r.status).toBe(401);
  });
});
