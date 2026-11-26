export type ProviderName = 'google' | 'apple';
export const PROVIDER_NAMES: readonly ProviderName[] = ['google', 'apple'];

export type ProviderIdentity = { providerId: string; email: string | null; emailVerified: boolean; refreshToken?: string };

export interface OAuthProvider {
  name: ProviderName;
  /** true when the provider has no credentials configured (start answers 503) */
  disabled?: boolean;
  authorizeUrl(p: { state: string; nonce: string; redirectUri: string }): string;
  exchange(p: { code: string; nonce: string; redirectUri: string }): Promise<ProviderIdentity>;
  revoke?(refreshToken: string): Promise<void>;
}

// Messages are fixed strings (status codes at most): never provider response bodies, tokens or emails.
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

export const PROVIDER_TIMEOUT_MS = 10_000;

// POSTs a form and returns the parsed JSON; non-2xx, timeouts and non-JSON bodies become ProviderError.
export async function postForm(url: string, form: Record<string, string>, timeoutMs = PROVIDER_TIMEOUT_MS): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ProviderError('provider request failed');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new ProviderError(`provider answered ${res.status}`);
  }
  const text = await res.text();
  if (text === '') return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    throw new ProviderError('provider answered non-JSON');
  }
}

export function emailClaims(payload: Record<string, unknown>): { email: string | null; emailVerified: boolean } {
  const email = typeof payload.email === 'string' && payload.email !== '' ? payload.email : null;
  // Apple sends "true"/"false" strings, Google booleans
  const v = payload.email_verified;
  return { email, emailVerified: email !== null && (v === true || v === 'true') };
}

// Test double: `exchange` returns the identity registered for the code string, otherwise throws.
export class FakeProvider implements OAuthProvider {
  readonly disabled: boolean;
  readonly identities = new Map<string, ProviderIdentity>();
  readonly exchanges: { code: string; nonce: string; redirectUri: string }[] = [];
  readonly revoked: string[] = [];

  constructor(
    readonly name: ProviderName,
    opts: { disabled?: boolean } = {},
  ) {
    this.disabled = opts.disabled ?? false;
  }

  register(code: string, identity: ProviderIdentity): void {
    this.identities.set(code, identity);
  }

  authorizeUrl(p: { state: string; nonce: string; redirectUri: string }): string {
    const u = new URL(`https://fake-idp.test/${this.name}/authorize`);
    u.searchParams.set('state', p.state);
    u.searchParams.set('nonce', p.nonce);
    u.searchParams.set('redirect_uri', p.redirectUri);
    return u.toString();
  }

  async exchange(p: { code: string; nonce: string; redirectUri: string }): Promise<ProviderIdentity> {
    this.exchanges.push(p);
    const id = this.identities.get(p.code);
    if (!id) throw new ProviderError('unknown code');
    return { ...id };
  }

  async revoke(refreshToken: string): Promise<void> {
    this.revoked.push(refreshToken);
  }
}

// Stand-in used by production wiring when a provider has no credentials.
export function disabledProvider(name: ProviderName): OAuthProvider {
  const off = () => {
    throw new ProviderError(`${name} is not configured`);
  };
  return { name, disabled: true, authorizeUrl: off, exchange: async () => off() };
}
