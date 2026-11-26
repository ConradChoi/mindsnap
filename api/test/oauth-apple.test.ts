import { exportPKCS8, exportSPKI, generateKeyPair, importSPKI, jwtVerify, decodeProtectedHeader } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppleProvider } from '../src/auth/oauth/apple.js';
import { FakeIdp } from './helpers/fake-idp.js';

const SERVICES_ID = 'io.ylia.mindsnap.web';
const TEAM_ID = 'TEAM123456';
const KEY_ID = 'KEY7654321';
const REDIRECT = 'https://api.test/v1/auth/oauth/apple/callback';
const NONCE = 'nonce-apple';
let idp: FakeIdp;
let apple: AppleProvider;
let publicPem: string;

beforeAll(async () => {
  idp = new FakeIdp();
  await idp.start();
  const kp = await generateKeyPair('ES256', { extractable: true });
  publicPem = await exportSPKI(kp.publicKey);
  // SSM values often carry literal "\n" instead of newlines; the provider must accept both
  const pem = (await exportPKCS8(kp.privateKey)).replace(/\n/g, '\\n');
  apple = new AppleProvider({
    servicesId: SERVICES_ID,
    teamId: TEAM_ID,
    keyId: KEY_ID,
    privateKeyPem: pem,
    tokenUrl: `${idp.base}/token`,
    revokeUrl: `${idp.base}/revoke`,
    jwksUrl: `${idp.base}/jwks`,
  });
});
afterAll(() => idp.stop());
beforeEach(() => {
  idp.requests = [];
});

const claims = (over: Record<string, unknown> = {}) => ({ iss: 'https://appleid.apple.com', aud: SERVICES_ID, sub: '001234.abcdef.0001', email: 'x@privaterelay.appleid.com', email_verified: 'true', nonce: NONCE, ...over });
async function replyWith(over: Record<string, unknown> = {}, opts: Parameters<FakeIdp['idToken']>[1] = {}, extra: Record<string, unknown> = { refresh_token: 'apple-rt' }) {
  idp.tokenReply = { status: 200, body: { access_token: 'at', id_token: await idp.idToken(claims(over) as never, opts), ...extra } };
}
const exchange = () => apple.exchange({ code: 'auth-code', nonce: NONCE, redirectUri: REDIRECT });

describe('AppleProvider', () => {
  it('builds the authorize url: name email scope, form_post', () => {
    const u = new URL(apple.authorizeUrl({ state: 'st', nonce: NONCE, redirectUri: REDIRECT }));
    expect(`${u.origin}${u.pathname}`).toBe('https://appleid.apple.com/auth/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: SERVICES_ID, redirect_uri: REDIRECT, response_type: 'code', response_mode: 'form_post', scope: 'name email', state: 'st', nonce: NONCE });
  });

  it('signs a fresh ES256 client secret: kid=keyId, iss=teamId, sub=servicesId, aud=apple, valid 5 minutes', async () => {
    const jwt = await apple.clientSecret();
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'ES256', kid: KEY_ID });
    const { payload } = await jwtVerify(jwt, await importSPKI(publicPem, 'ES256'), { issuer: TEAM_ID, subject: SERVICES_ID, audience: 'https://appleid.apple.com' });
    expect(payload.exp! - payload.iat!).toBe(300);
  });

  it('exchanges the code, returns the identity with the refresh token, and treats "true" as verified', async () => {
    await replyWith();
    expect(await exchange()).toEqual({ providerId: '001234.abcdef.0001', email: 'x@privaterelay.appleid.com', emailVerified: true, refreshToken: 'apple-rt' });
    const form = Object.fromEntries(idp.requests[0].form);
    expect(form).toMatchObject({ grant_type: 'authorization_code', code: 'auth-code', client_id: SERVICES_ID, redirect_uri: REDIRECT });
    expect(decodeProtectedHeader(form.client_secret)).toMatchObject({ alg: 'ES256', kid: KEY_ID });
  });

  it('handles a second login without email or refresh token', async () => {
    await replyWith({ email: undefined, email_verified: undefined }, {}, {});
    expect(await exchange()).toEqual({ providerId: '001234.abcdef.0001', email: null, emailVerified: false });
    await replyWith({ email_verified: 'false' });
    expect((await exchange()).emailVerified).toBe(false);
  });

  it('rejects a wrong audience', async () => {
    await replyWith({ aud: 'com.other.app' });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects a wrong nonce', async () => {
    await replyWith({ nonce: 'other' });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects an expired id_token', async () => {
    await replyWith({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 });
    await expect(exchange()).rejects.toThrow();
  });

  it('rejects a wrong issuer and an unknown signing key', async () => {
    await replyWith({ iss: 'https://accounts.google.com' });
    await expect(exchange()).rejects.toThrow();
    await replyWith({}, { foreignKey: true });
    await expect(exchange()).rejects.toThrow();
  });

  it('fails when the token endpoint answers an error', async () => {
    idp.tokenReply = { status: 400, body: { error: 'invalid_grant' } };
    await expect(exchange()).rejects.toThrow();
  });

  it('revokes a refresh token', async () => {
    idp.tokenReply = { status: 200, body: {} };
    await apple.revoke('rt-to-revoke');
    const form = Object.fromEntries(idp.requests[0].form);
    expect(idp.requests[0].path).toBe('/revoke');
    expect(form).toMatchObject({ client_id: SERVICES_ID, token: 'rt-to-revoke', token_type_hint: 'refresh_token' });
    expect(decodeProtectedHeader(form.client_secret)).toMatchObject({ alg: 'ES256', kid: KEY_ID });
    idp.tokenReply = { status: 400, body: { error: 'invalid_client' } };
    await expect(apple.revoke('rt')).rejects.toThrow();
  });
});
