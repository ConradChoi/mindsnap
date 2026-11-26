import { createRemoteJWKSet, jwtVerify } from 'jose';
import { emailClaims, postForm, ProviderError, type OAuthProvider, type ProviderIdentity } from './provider.js';

export type GoogleOptions = {
  clientId: string;
  clientSecret: string;
  authUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
};

const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

export class GoogleProvider implements OAuthProvider {
  readonly name = 'google' as const;
  private readonly authUrl: string;
  private readonly tokenUrl: string;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly opts: GoogleOptions) {
    this.authUrl = opts.authUrl ?? 'https://accounts.google.com/o/oauth2/v2/auth';
    this.tokenUrl = opts.tokenUrl ?? 'https://oauth2.googleapis.com/token';
    this.jwks = createRemoteJWKSet(new URL(opts.jwksUrl ?? 'https://www.googleapis.com/oauth2/v3/certs'));
  }

  // no access_type=offline: we only need the identity, not long-lived Google API access
  authorizeUrl(p: { state: string; nonce: string; redirectUri: string }): string {
    const u = new URL(this.authUrl);
    u.searchParams.set('client_id', this.opts.clientId);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'openid email profile');
    u.searchParams.set('state', p.state);
    u.searchParams.set('nonce', p.nonce);
    return u.toString();
  }

  async exchange(p: { code: string; nonce: string; redirectUri: string }): Promise<ProviderIdentity> {
    const body = await postForm(this.tokenUrl, {
      grant_type: 'authorization_code',
      code: p.code,
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      redirect_uri: p.redirectUri,
    });
    if (typeof body.id_token !== 'string') throw new ProviderError('google token response has no id_token');
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(body.id_token, this.jwks, { audience: this.opts.clientId, issuer: ISSUERS }));
    } catch {
      throw new ProviderError('google id_token rejected');
    }
    if (payload.nonce !== p.nonce) throw new ProviderError('google id_token nonce mismatch');
    if (typeof payload.sub !== 'string' || payload.sub === '') throw new ProviderError('google id_token has no sub');
    return { providerId: payload.sub, ...emailClaims(payload) };
  }
}
