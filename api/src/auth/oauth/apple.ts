import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type KeyLike } from 'jose';
import { emailClaims, postForm, ProviderError, type OAuthProvider, type ProviderIdentity } from './provider.js';

export type AppleOptions = {
  servicesId: string;
  teamId: string;
  keyId: string;
  privateKeyPem: string;
  authUrl?: string;
  tokenUrl?: string;
  revokeUrl?: string;
  jwksUrl?: string;
};

const APPLE_ISSUER = 'https://appleid.apple.com';
const CLIENT_SECRET_TTL_SECONDS = 300;

export class AppleProvider implements OAuthProvider {
  readonly name = 'apple' as const;
  private readonly authUrl: string;
  private readonly tokenUrl: string;
  private readonly revokeUrl: string;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private key: Promise<KeyLike> | undefined;

  constructor(private readonly opts: AppleOptions) {
    this.authUrl = opts.authUrl ?? 'https://appleid.apple.com/auth/authorize';
    this.tokenUrl = opts.tokenUrl ?? 'https://appleid.apple.com/auth/token';
    this.revokeUrl = opts.revokeUrl ?? 'https://appleid.apple.com/auth/revoke';
    this.jwks = createRemoteJWKSet(new URL(opts.jwksUrl ?? 'https://appleid.apple.com/auth/keys'));
  }

  authorizeUrl(p: { state: string; nonce: string; redirectUri: string }): string {
    const u = new URL(this.authUrl);
    u.searchParams.set('client_id', this.opts.servicesId);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('response_mode', 'form_post');
    u.searchParams.set('scope', 'name email');
    u.searchParams.set('state', p.state);
    u.searchParams.set('nonce', p.nonce);
    return u.toString();
  }

  // A new ES256 JWT for every request (valid 5 minutes) — nothing long-lived to cache or leak.
  async clientSecret(): Promise<string> {
    // SSM / env values may carry literal "\n" sequences instead of newlines
    this.key ??= importPKCS8(this.opts.privateKeyPem.replace(/\\n/g, '\n'), 'ES256');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: this.opts.keyId })
      .setIssuer(this.opts.teamId)
      .setSubject(this.opts.servicesId)
      .setAudience(APPLE_ISSUER)
      .setIssuedAt(now)
      .setExpirationTime(now + CLIENT_SECRET_TTL_SECONDS)
      .sign(await this.key);
  }

  async exchange(p: { code: string; nonce: string; redirectUri: string }): Promise<ProviderIdentity> {
    const body = await postForm(this.tokenUrl, {
      grant_type: 'authorization_code',
      code: p.code,
      client_id: this.opts.servicesId,
      client_secret: await this.clientSecret(),
      redirect_uri: p.redirectUri,
    });
    if (typeof body.id_token !== 'string') throw new ProviderError('apple token response has no id_token');
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(body.id_token, this.jwks, { audience: this.opts.servicesId, issuer: APPLE_ISSUER }));
    } catch {
      throw new ProviderError('apple id_token rejected');
    }
    if (payload.nonce !== p.nonce) throw new ProviderError('apple id_token nonce mismatch');
    if (typeof payload.sub !== 'string' || payload.sub === '') throw new ProviderError('apple id_token has no sub');
    const out: ProviderIdentity = { providerId: payload.sub, ...emailClaims(payload) };
    if (typeof body.refresh_token === 'string' && body.refresh_token !== '') out.refreshToken = body.refresh_token;
    return out;
  }

  async revoke(refreshToken: string): Promise<void> {
    await postForm(this.revokeUrl, {
      client_id: this.opts.servicesId,
      client_secret: await this.clientSecret(),
      token: refreshToken,
      token_type_hint: 'refresh_token',
    });
  }
}
