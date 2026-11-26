import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GoogleProvider } from '../src/auth/oauth/google.js';
import { FakeIdp } from './helpers/fake-idp.js';

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const REDIRECT = 'https://api.test/v1/auth/oauth/google/callback';
const NONCE = 'nonce-abc';
let idp: FakeIdp;
let google: GoogleProvider;

beforeAll(async () => {
  idp = new FakeIdp();
  await idp.start();
  google = new GoogleProvider({ clientId: CLIENT_ID, clientSecret: 'secret-xyz', tokenUrl: `${idp.base}/token`, jwksUrl: `${idp.base}/jwks` });
});
afterAll(() => idp.stop());
beforeEach(() => {
  idp.requests = [];
});

const claims = (over: Record<string, unknown> = {}) => ({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'g-sub-1', email: 'a@example.com', email_verified: true, nonce: NONCE, ...over });
async function replyWith(over: Record<string, unknown> = {}, opts: Parameters<FakeIdp['idToken']>[1] = {}) {
  idp.tokenReply = { status: 200, body: { access_token: 'at', id_token: await idp.idToken(claims(over) as never, opts) } };
}
const exchange = () => google.exchange({ code: 'auth-code', nonce: NONCE, redirectUri: REDIRECT });

describe('GoogleProvider', () => {
  it('builds the authorize url: openid email profile, no offline access', () => {
    const u = new URL(google.authorizeUrl({ state: 'st', nonce: NONCE, redirectUri: REDIRECT }));
    expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', scope: 'openid email profile', state: 'st', nonce: NONCE });
    expect(u.searchParams.has('access_type')).toBe(false);
  });

  it('exchanges the code and returns the verified identity', async () => {
    await replyWith();
    expect(await exchange()).toEqual({ providerId: 'g-sub-1', email: 'a@example.com', emailVerified: true });
    const req = idp.requests[0];
    expect(req.path).toBe('/token');
    expect(Object.fromEntries(req.form)).toEqual({ grant_type: 'authorization_code', code: 'auth-code', client_id: CLIENT_ID, client_secret: 'secret-xyz', redirect_uri: REDIRECT });
  });

  it('accepts the issuer without scheme and a string email_verified', async () => {
    await replyWith({ iss: 'accounts.google.com', email_verified: 'true' });
    expect((await exchange()).emailVerified).toBe(true);
    await replyWith({ email_verified: false });
    expect((await exchange()).emailVerified).toBe(false);
    await replyWith({ email: undefined, email_verified: undefined });
    expect(await exchange()).toEqual({ providerId: 'g-sub-1', email: null, emailVerified: false });
  });

  it('rejects a wrong audience', async () => {
    await replyWith({ aud: 'someone-else' });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects a wrong nonce and a missing nonce', async () => {
    await replyWith({ nonce: 'other' });
    await expect(exchange()).rejects.toThrow();
    await replyWith({ nonce: undefined });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects an expired id_token', async () => {
    await replyWith({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects a wrong issuer and a token signed by an unknown key', async () => {
    await replyWith({ iss: 'https://evil.example' });
    await expect(exchange()).rejects.toThrow();
    await replyWith({}, { foreignKey: true });
    await expect(exchange()).rejects.toThrow();
  });

  it('fails when the token endpoint errors or omits id_token, without leaking the response', async () => {
    idp.tokenReply = { status: 400, body: { error: 'invalid_grant', error_description: 'secret-detail' } };
    const err = await exchange().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('secret-detail');
    idp.tokenReply = { status: 200, body: { access_token: 'at' } };
    await expect(exchange()).rejects.toThrow();
  });
});
