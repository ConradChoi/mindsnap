import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeProvider } from '../src/auth/oauth/provider.js';
import { makeApp, testConfig } from './helpers/app.js';
import { setupTestDb } from './helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let app: FastifyInstance;
let google: FakeProvider;
let apple: FakeProvider;
let clock = new Date('2026-11-26T00:00:00Z');
let ipN = 0;

const WEB_CB = 'https://mindsnap.ylia.io/auth/callback';
const NATIVE_CB = 'io.ylia.mindsnap://auth-callback';

beforeAll(async () => {
  t = await setupTestDb();
  google = new FakeProvider('google');
  apple = new FakeProvider('apple');
  app = makeApp({ pool: t.pool, providers: { google, apple }, now: () => clock, config: testConfig({ apiOrigin: 'https://api.test' }) });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.close();
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function start(provider: 'google' | 'apple', client: 'web' | 'native' = 'web', challenge = pkce().challenge, ip = `10.1.0.${++ipN % 250}`) {
  const r = await app.inject({ method: 'GET', url: `/v1/auth/oauth/${provider}/start?client=${client}&code_challenge=${challenge}`, remoteAddress: ip });
  return r;
}
function stateOf(location: string): string {
  return new URL(location).searchParams.get('state')!;
}
async function callback(provider: 'google' | 'apple', state: string, code: string) {
  if (provider === 'apple') {
    return app.inject({
      method: 'POST',
      url: '/v1/auth/oauth/apple/callback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ state, code }).toString(),
    });
  }
  return app.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}` });
}
const token = (code: string, codeVerifier: string) => app.inject({ method: 'POST', url: '/v1/auth/token', payload: { code, codeVerifier } });

// full round trip; returns the callback redirect location and the PKCE verifier
async function signIn(provider: 'google' | 'apple', providerCode: string, client: 'web' | 'native' = 'web') {
  const p = pkce();
  const s = await start(provider, client, p.challenge);
  expect(s.statusCode).toBe(302);
  const cb = await callback(provider, stateOf(s.headers.location as string), providerCode);
  expect(cb.statusCode).toBe(302);
  const loc = new URL(cb.headers.location as string);
  return { location: cb.headers.location as string, code: loc.searchParams.get('code'), error: loc.searchParams.get('error'), verifier: p.verifier };
}

const count = async (sql: string, params: unknown[] = []) => Number((await t.adminPool.query(sql, params)).rows[0].n);
const userCount = () => count('select count(*) as n from auth.users');

describe('GET /v1/auth/oauth/:provider/start', () => {
  it('redirects to the provider with fresh state and nonce, stores the state hashed for 10 minutes', async () => {
    const { challenge } = pkce();
    const r = await start('google', 'web', challenge);
    expect(r.statusCode).toBe(302);
    const loc = new URL(r.headers.location as string);
    const state = loc.searchParams.get('state')!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(loc.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(loc.searchParams.get('redirect_uri')).toBe('https://api.test/v1/auth/oauth/google/callback');
    const row = (await t.adminPool.query('select * from auth.oauth_states where state_hash = $1', [createHash('sha256').update(state).digest('hex')])).rows[0];
    expect(row).toMatchObject({ provider: 'google', client: 'web', code_challenge: challenge, nonce: loc.searchParams.get('nonce') });
    expect(new Date(row.expires_at).getTime() - clock.getTime()).toBe(10 * 60_000);
    const again = await start('google', 'web', challenge);
    expect(stateOf(again.headers.location as string)).not.toBe(state);
  });

  it('rejects a bad client, a missing or malformed code_challenge, and an unknown provider', async () => {
    const ok = pkce().challenge;
    expect((await app.inject({ method: 'GET', url: `/v1/auth/oauth/google/start?client=desktop&code_challenge=${ok}` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/oauth/google/start?client=web' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/oauth/google/start?client=web&code_challenge=short' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/v1/auth/oauth/kakao/start?client=web&code_challenge=${ok}` })).statusCode).toBe(404);
  });

  it('limits one IP to 30 starts per 10 minutes', async () => {
    const ip = '10.9.9.9';
    for (let i = 0; i < 30; i++) expect((await start('google', 'web', pkce().challenge, ip)).statusCode).toBe(302);
    const r = await start('google', 'web', pkce().challenge, ip);
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe('rate_limited');
  });

  it('answers 503 when the provider is not configured', async () => {
    const off = makeApp({ pool: t.pool, providers: { google, apple: new FakeProvider('apple', { disabled: true }) } });
    const r = await off.inject({ method: 'GET', url: `/v1/auth/oauth/apple/start?client=web&code_challenge=${pkce().challenge}`, remoteAddress: '10.8.0.1' });
    expect(r.statusCode).toBe(503);
    await off.close();
  });
});

describe('callback + token exchange', () => {
  it('creates a new google member with one identity and one profile, then exchanges the code for tokens', async () => {
    google.register('g-new', { providerId: 'g-sub-1', email: 'New.User@Example.com', emailVerified: true });
    const before = await userCount();
    const r = await signIn('google', 'g-new');
    expect(r.location.startsWith(`${WEB_CB}?code=`)).toBe(true);
    expect(r.error).toBeNull();
    expect(await userCount()).toBe(before + 1);
    const u = (await t.adminPool.query("select u.* from auth.users u join auth.identities i on i.user_id = u.id where i.provider = 'google' and i.provider_id = 'g-sub-1'")).rows;
    expect(u).toHaveLength(1);
    expect(u[0].email).toBe('New.User@Example.com');
    expect(u[0].email_confirmed_at).not.toBeNull();
    expect(u[0].encrypted_password).toBeNull();
    expect(await count('select count(*) as n from auth.identities where user_id = $1', [u[0].id])).toBe(1);
    expect(await count('select count(*) as n from public.profiles where id = $1', [u[0].id])).toBe(1);
    // the provider saw the nonce minted at start and the same redirect uri
    const ex = google.exchanges.at(-1)!;
    expect(ex.redirectUri).toBe('https://api.test/v1/auth/oauth/google/callback');
    expect(ex.nonce).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    const tok = await token(r.code!, r.verifier);
    expect(tok.statusCode).toBe(200);
    const body = tok.json();
    expect(body.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(body.expiresAt).getTime()).toBe(clock.getTime() + 3600_000);
    expect(body.user).toEqual({ id: u[0].id, email: 'New.User@Example.com', displayName: null, providers: ['google'] });
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${body.accessToken}` } });
    expect(me.json().id).toBe(u[0].id);
  });

  it('does not store an unverified provider email on the member (no squatting), and it does not block anyone', async () => {
    google.register('g-unverified', { providerId: 'g-sub-unv', email: 'unv@example.com', emailVerified: false });
    const r = await signIn('google', 'g-unverified');
    expect(r.error).toBeNull();
    const u = (await t.adminPool.query("select u.email, u.email_confirmed_at from auth.users u join auth.identities i on i.user_id = u.id where i.provider_id = 'g-sub-unv'")).rows[0];
    expect(u).toEqual({ email: null, email_confirmed_at: null });
    expect(await count("select count(*) as n from auth.users where lower(email) = 'unv@example.com'")).toBe(0);
    // a later member who really owns the address is not refused
    apple.register('a-owner-unv', { providerId: 'a-sub-unv', email: 'UNV@example.com', emailVerified: true });
    expect((await signIn('apple', 'a-owner-unv')).error).toBeNull();
    // and an unverified claim of an existing member's address is not refused either (it is simply not stored)
    google.register('g-unverified-2', { providerId: 'g-sub-unv-2', email: 'unv@example.com', emailVerified: false });
    expect((await signIn('google', 'g-unverified-2')).error).toBeNull();
    expect(await count("select count(*) as n from auth.users where lower(email) = 'unv@example.com'")).toBe(1);
  });

  it('returns the same member for the same providerId and updates last_sign_in_at', async () => {
    google.register('g-1', { providerId: 'g-sub-2', email: 'twice@example.com', emailVerified: true });
    const a = await signIn('google', 'g-1');
    const first = (await token(a.code!, a.verifier)).json().user.id;
    clock = new Date(clock.getTime() + 60_000);
    const before = await userCount();
    const b = await signIn('google', 'g-1');
    expect((await token(b.code!, b.verifier)).json().user.id).toBe(first);
    expect(await userCount()).toBe(before);
    const ident = (await t.adminPool.query("select last_sign_in_at from auth.identities where provider = 'google' and provider_id = 'g-sub-2'")).rows[0];
    expect(new Date(ident.last_sign_in_at).getTime()).toBe(clock.getTime());
  });

  it('refuses a new provider identity whose email already belongs to another member (email_in_use, no auto-link)', async () => {
    google.register('g-owner', { providerId: 'g-sub-3', email: 'shared@example.com', emailVerified: true });
    const owner = await signIn('google', 'g-owner');
    expect(owner.error).toBeNull();
    apple.register('a-intruder', { providerId: 'a-sub-3', email: 'SHARED@example.com', emailVerified: true });
    const users = await userCount();
    const idents = await count('select count(*) as n from auth.identities');
    const r = await signIn('apple', 'a-intruder');
    expect(r.location).toBe(`${WEB_CB}?error=email_in_use`);
    expect(r.code).toBeNull();
    expect(await userCount()).toBe(users);
    expect(await count('select count(*) as n from auth.identities')).toBe(idents);
  });

  it('logs a returning apple member in when apple omits the email, and keeps the newest refresh token', async () => {
    apple.register('a-first', { providerId: 'a-sub-4', email: 'relay@privaterelay.appleid.com', emailVerified: true, refreshToken: 'apple-rt-1' });
    const a = await signIn('apple', 'a-first');
    const id = (await token(a.code!, a.verifier)).json().user.id;
    apple.register('a-second', { providerId: 'a-sub-4', email: null, emailVerified: false });
    const b = await signIn('apple', 'a-second');
    expect(b.error).toBeNull();
    expect((await token(b.code!, b.verifier)).json().user.id).toBe(id);
    const rt = async () => (await t.adminPool.query("select provider_refresh_token from auth.identities where provider = 'apple' and provider_id = 'a-sub-4'")).rows[0].provider_refresh_token;
    expect(await rt()).toBe('apple-rt-1'); // no new token: kept
    apple.register('a-third', { providerId: 'a-sub-4', email: null, emailVerified: false, refreshToken: 'apple-rt-2' });
    await signIn('apple', 'a-third');
    expect(await rt()).toBe('apple-rt-2');
    const u = (await t.adminPool.query('select email from auth.users where id = $1', [id])).rows[0];
    expect(u.email).toBe('relay@privaterelay.appleid.com');
  });

  it('creates a member without email when a first-time identity has none', async () => {
    apple.register('a-noemail', { providerId: 'a-sub-5', email: null, emailVerified: false });
    const r = await signIn('apple', 'a-noemail');
    expect(r.error).toBeNull();
    expect((await token(r.code!, r.verifier)).json().user.email).toBeNull();
  });

  it('redirects with error=invalid_state for an unknown state and creates nothing', async () => {
    google.register('g-x', { providerId: 'g-sub-x', email: 'x@example.com', emailVerified: true });
    const users = await userCount();
    const r = await callback('google', randomBytes(32).toString('base64url'), 'g-x');
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`${WEB_CB}?error=invalid_state`);
    expect(await userCount()).toBe(users);
    const missing = await app.inject({ method: 'GET', url: '/v1/auth/oauth/google/callback?code=g-x' });
    expect(missing.headers.location).toBe(`${WEB_CB}?error=invalid_state`);
  });

  it('redirects with error=invalid_state for an expired state (to the client it was started for)', async () => {
    google.register('g-late', { providerId: 'g-sub-late', email: 'late@example.com', emailVerified: true });
    const s = await start('google', 'native');
    clock = new Date(clock.getTime() + 10 * 60_000 + 1000);
    const r = await callback('google', stateOf(s.headers.location as string), 'g-late');
    expect(r.headers.location).toBe(`${NATIVE_CB}?error=invalid_state`);
    expect(await count("select count(*) as n from auth.identities where provider_id = 'g-sub-late'")).toBe(0);
  });

  it('consumes the state: replaying the same callback fails', async () => {
    google.register('g-replay', { providerId: 'g-sub-replay', email: 'replay@example.com', emailVerified: true });
    const s = await start('google');
    const state = stateOf(s.headers.location as string);
    expect(new URL((await callback('google', state, 'g-replay')).headers.location as string).searchParams.get('code')).toBeTruthy();
    expect((await callback('google', state, 'g-replay')).headers.location).toBe(`${WEB_CB}?error=invalid_state`);
  });

  it('rejects a state started for another provider', async () => {
    apple.register('a-cross', { providerId: 'a-sub-cross', email: 'cross@example.com', emailVerified: true });
    const s = await start('google');
    const r = await callback('apple', stateOf(s.headers.location as string), 'a-cross');
    expect(r.headers.location).toBe(`${WEB_CB}?error=invalid_state`);
  });

  it('redirects with error=provider_error when the exchange fails or the provider sent an error', async () => {
    const s = await start('google');
    const r = await callback('google', stateOf(s.headers.location as string), 'never-registered');
    expect(r.headers.location).toBe(`${WEB_CB}?error=provider_error`);
    const s2 = await start('google', 'native');
    const denied = await app.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${stateOf(s2.headers.location as string)}&error=access_denied` });
    expect(denied.headers.location).toBe(`${NATIVE_CB}?error=provider_error`);
  });

  it('redirects with error=provider_error (not a 500 JSON) when anything unexpected fails after the state was consumed; logs no message', async () => {
    const lines: string[] = [];
    const g = new FakeProvider('google');
    // Postgres rejects a NUL byte in text: the user insert fails inside the transaction
    g.register('g-db-fail', { providerId: 'g-sub-dbfail', email: 'nul\u0000secret@example.com', emailVerified: true });
    const boom = new FakeProvider('google');
    boom.exchange = async () => {
      throw new Error('unexpected secret-detail');
    };
    for (const [prov, code] of [[g, 'g-db-fail'], [boom, 'any']] as const) {
      const logged = makeApp({ pool: t.pool, providers: { google: prov, apple }, logger: { level: 'info', stream: { write: (m) => void lines.push(m) } } });
      const s = await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/start?client=native&code_challenge=${pkce().challenge}`, remoteAddress: '10.8.0.1' });
      const cb = await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${stateOf(s.headers.location as string)}&code=${code}` });
      await logged.close();
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toBe(`${NATIVE_CB}?error=provider_error`);
    }
    const all = lines.join('\n');
    expect(all).not.toContain('secret');
    expect(all).toContain('"reason":"unexpected"');
    expect(await count("select count(*) as n from auth.identities where provider_id = 'g-sub-dbfail'")).toBe(0);
  });

  it('logs the ProviderError reason (a fixed string) for a failed exchange', async () => {
    const lines: string[] = [];
    const logged = makeApp({ pool: t.pool, providers: { google: new FakeProvider('google'), apple }, logger: { level: 'info', stream: { write: (m) => void lines.push(m) } } });
    const s = await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/start?client=web&code_challenge=${pkce().challenge}`, remoteAddress: '10.8.0.2' });
    await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${stateOf(s.headers.location as string)}&code=nope` });
    await logged.close();
    expect(lines.join('\n')).toContain('"reason":"unknown code"');
  });

  it('sends native clients to the app deep link', async () => {
    google.register('g-native', { providerId: 'g-sub-native', email: 'native@example.com', emailVerified: true });
    const r = await signIn('google', 'g-native', 'native');
    expect(r.location.startsWith(`${NATIVE_CB}?code=`)).toBe(true);
    expect((await token(r.code!, r.verifier)).statusCode).toBe(200);
  });

  it('rejects a wrong code_verifier with 400 invalid_grant and burns the code', async () => {
    google.register('g-pkce', { providerId: 'g-sub-pkce', email: 'pkce@example.com', emailVerified: true });
    const r = await signIn('google', 'g-pkce');
    const bad = await token(r.code!, pkce().verifier);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_grant');
    expect((await token(r.code!, r.verifier)).statusCode).toBe(400);
  });

  it('accepts a code only once', async () => {
    google.register('g-once', { providerId: 'g-sub-once', email: 'once@example.com', emailVerified: true });
    const r = await signIn('google', 'g-once');
    expect((await token(r.code!, r.verifier)).statusCode).toBe(200);
    const again = await token(r.code!, r.verifier);
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('invalid_grant');
  });

  it('rejects an expired code (2 minutes) and malformed bodies', async () => {
    google.register('g-exp', { providerId: 'g-sub-exp', email: 'exp@example.com', emailVerified: true });
    const r = await signIn('google', 'g-exp');
    clock = new Date(clock.getTime() + 2 * 60_000 + 1000);
    expect((await token(r.code!, r.verifier)).json().error.code).toBe('invalid_grant');
    expect((await token('nope', r.verifier)).json().error.code).toBe('invalid_grant');
    expect((await app.inject({ method: 'POST', url: '/v1/auth/token', payload: {} })).json().error.code).toBe('invalid_grant');
  });
});

describe('logging', () => {
  it('never logs the callback query (provider code, state) or the issued app code', async () => {
    const lines: string[] = [];
    const g = new FakeProvider('google');
    g.register('g-log-code', { providerId: 'g-sub-log', email: 'log@example.com', emailVerified: true });
    const logged = makeApp({ pool: t.pool, providers: { google: g, apple }, logger: { level: 'info', stream: { write: (m) => void lines.push(m) } } });
    const s = await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/start?client=web&code_challenge=${pkce().challenge}`, remoteAddress: '10.7.0.1' });
    const state = stateOf(s.headers.location as string);
    const cb = await logged.inject({ method: 'GET', url: `/v1/auth/oauth/google/callback?state=${state}&code=g-log-code` });
    const appCode = new URL(cb.headers.location as string).searchParams.get('code')!;
    await logged.close();
    const all = lines.join('\n');
    expect(all).toContain('/v1/auth/oauth/google/callback');
    for (const secret of [state, 'g-log-code', appCode, 'log@example.com']) expect(all).not.toContain(secret);
  });
});
