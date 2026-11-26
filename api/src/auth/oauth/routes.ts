import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import formbody from '@fastify/formbody';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { withService, type Tx } from '../../db/context.js';
import { sendError } from '../../http/errors.js';
import { loadMe } from '../email-routes.js';
import { rateKeyForIp, reserve } from '../rate-limit.js';
import { sweepAuthCodes, sweepOauthStates } from '../sweep.js';
import { issueTokens } from '../tokens.js';
import { PROVIDER_NAMES, ProviderError, type ProviderIdentity, type ProviderName } from './provider.js';

const STATE_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
const START_LIMIT = 30;
const START_WINDOW_SECONDS = 600;
// expired rows are swept in small batches on the write paths (no scheduler needed)
const SWEEP_BATCH = 200;

type Client = 'web' | 'native';
type CallbackError = 'email_in_use' | 'invalid_state' | 'provider_error';

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');

// S256 challenge = base64url(sha256(verifier)) without padding: always 43 chars
const startQuery = z.object({ client: z.enum(['web', 'native']), code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const callbackInput = z.object({
  state: z.string().min(1).max(200).optional(),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
});
// RFC 7636: verifier is 43-128 unreserved characters
const tokenBody = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/), codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) });

const isProvider = (s: string): s is ProviderName => (PROVIDER_NAMES as readonly string[]).includes(s);

class EmailInUse extends Error {}

export function registerOAuthRoutes(app: FastifyInstance): void {
  const { pool, config } = app.deps;
  const now = () => (app.deps.now ?? (() => new Date()))();
  const tokenOpts = () => ({ now: app.deps.now, accessTtlSeconds: config.accessTtlSeconds, refreshTtlDays: config.refreshTtlDays });
  const redirectUri = (p: ProviderName) => `${config.apiOrigin}/v1/auth/oauth/${p}/callback`;
  const target = (client: Client) => (client === 'native' ? config.nativeRedirect : `${config.webOrigin}/auth/callback`);

  const redirect = (reply: FastifyReply, client: Client, param: { code: string } | { error: CallbackError }) => {
    const [k, v] = 'code' in param ? ['code', param.code] : ['error', param.error];
    return reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(`${target(client)}?${k}=${encodeURIComponent(v)}`, 302);
  };

  app.get<{ Params: { provider: string } }>('/v1/auth/oauth/:provider/start', async (req, reply) => {
    const name = req.params.provider;
    if (!isProvider(name)) return sendError(reply, 'not_found', '요청한 경로를 찾을 수 없습니다.');
    const provider = app.deps.providers[name];
    const q = startQuery.safeParse(req.query);
    if (!q.success) return sendError(reply, 'validation', '입력값이 올바르지 않습니다.', String(q.error.issues[0]?.path[0] ?? '') || undefined);
    if (provider.disabled) return sendError(reply, 'unavailable', '지금은 이 방법으로 로그인할 수 없습니다.');
    if ((await reserve(pool, 'oauth-start', rateKeyForIp(req.ip), START_LIMIT, START_WINDOW_SECONDS)) === null) {
      return sendError(reply, 'rate_limited', '시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    }
    const state = newSecret();
    const nonce = newSecret();
    const at = now();
    await withService(pool, async (tx) => {
      await sweepOauthStates(tx, at, SWEEP_BATCH);
      await tx.query('insert into auth.oauth_states (state_hash, provider, client, code_challenge, nonce, expires_at) values ($1, $2, $3, $4, $5, $6)', [
        sha256hex(state),
        name,
        q.data.client,
        q.data.code_challenge,
        nonce,
        new Date(at.getTime() + STATE_TTL_MS),
      ]);
    });
    return reply.header('cache-control', 'no-store').redirect(provider.authorizeUrl({ state, nonce, redirectUri: redirectUri(name) }), 302);
  });

  // Apple posts the callback (response_mode=form_post); form parsing is scoped to this route only.
  app.register(async (scope) => {
    await scope.register(formbody, { bodyLimit: 16_384 });
    scope.route<{ Params: { provider: string } }>({
      method: ['GET', 'POST'],
      url: '/v1/auth/oauth/:provider/callback',
      handler: async (req, reply) => {
        const name = req.params.provider;
        if (!isProvider(name)) return sendError(reply, 'not_found', '요청한 경로를 찾을 수 없습니다.');
        const parsed = callbackInput.safeParse(req.method === 'POST' ? req.body : req.query);
        const input = parsed.success ? parsed.data : {};
        // without a known state we cannot tell web from native: the web page is the safe default
        if (!input.state) return redirect(reply, 'web', { error: 'invalid_state' });

        const at = now();
        const consumed = await withService(pool, (tx) =>
          tx.query<{ provider: string; client: Client; code_challenge: string | null; nonce: string | null; expires_at: Date }>(
            'delete from auth.oauth_states where state_hash = $1 returning provider, client, code_challenge, nonce, expires_at',
            [sha256hex(input.state!)],
          ),
        );
        const st = consumed.rows[0];
        if (!st) return redirect(reply, 'web', { error: 'invalid_state' });
        if (st.provider !== name || st.expires_at.getTime() <= at.getTime() || !st.nonce || !st.code_challenge) {
          return redirect(reply, st.client, { error: 'invalid_state' });
        }
        if (input.error || !input.code) {
          req.log.info({ provider: name, providerError: input.error ? 'sent' : 'no code' }, 'oauth callback without code');
          return redirect(reply, st.client, { error: 'provider_error' });
        }

        let identity: ProviderIdentity;
        try {
          identity = await app.deps.providers[name].exchange({ code: input.code, nonce: st.nonce, redirectUri: redirectUri(name) });
        } catch (err) {
          req.log.warn({ provider: name, ...failure(err) }, 'oauth exchange failed');
          return redirect(reply, st.client, { error: 'provider_error' });
        }

        try {
          const code = newSecret();
          const userId = await withService(pool, async (tx) => {
            const uid = await findOrCreateUser(tx, name, identity, now());
            const t = now();
            await sweepAuthCodes(tx, t, SWEEP_BATCH);
            await tx.query('insert into auth.auth_codes (code_hash, user_id, code_challenge, expires_at) values ($1, $2, $3, $4)', [
              sha256hex(code),
              uid,
              st.code_challenge,
              new Date(t.getTime() + CODE_TTL_MS),
            ]);
            return uid;
          });
          req.log.info({ provider: name, userId }, 'oauth sign-in');
          return redirect(reply, st.client, { code });
        } catch (err) {
          if (err instanceof EmailInUse || isEmailUniqueViolation(err)) {
            req.log.info({ provider: name }, 'oauth sign-in refused: email belongs to another member');
            return redirect(reply, st.client, { error: 'email_in_use' });
          }
          // the state is already consumed: a JSON 500 would strand a native user in the browser, so send them back to the
          // app/web page with provider_error (they simply start again)
          req.log.error({ provider: name, ...failure(err) }, 'oauth sign-in failed');
          return redirect(reply, st.client, { error: 'provider_error' });
        }
      },
    });
  });

  app.post('/v1/auth/token', async (req, reply) => {
    const invalid = () => sendError(reply, 'invalid_grant', '로그인 코드가 올바르지 않거나 만료됐습니다. 다시 로그인해 주세요.');
    const body = tokenBody.safeParse(req.body);
    if (!body.success) return invalid();
    const at = now();
    const out = await withService(pool, async (tx) => {
      // marking the code used before the verifier check burns it on a wrong verifier too (no second guess)
      const r = await tx.query<{ user_id: string; code_challenge: string | null }>(
        'update auth.auth_codes set used_at = $2 where code_hash = $1 and used_at is null and expires_at > $2 returning user_id, code_challenge',
        [sha256hex(body.data.code), at],
      );
      const row = r.rows[0];
      if (!row || !row.code_challenge || !challengeMatches(body.data.codeVerifier, row.code_challenge)) return null;
      return { tokens: await issueTokens(tx, row.user_id, tokenOpts()), me: await loadMe(tx, row.user_id) };
    });
    if (!out || !out.me) return invalid();
    return { ...out.tokens, user: out.me };
  });
}

// Lookup is by (provider, provider_id) only. Email is never used to link: an email already owned by another
// member refuses the sign-in (account-takeover guard).
async function findOrCreateUser(tx: Tx, provider: ProviderName, id: ProviderIdentity, at: Date): Promise<string> {
  // serialises concurrent first sign-ins of the same identity
  await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`oauth:${provider}:${id.providerId}`]);
  const found = await tx.query<{ user_id: string }>(
    `update auth.identities set last_sign_in_at = $3, provider_refresh_token = coalesce($4, provider_refresh_token)
      where provider = $1 and provider_id = $2 returning user_id`,
    [provider, id.providerId, at, id.refreshToken ?? null],
  );
  if (found.rows[0]) return found.rows[0].user_id;

  // An address the provider has not verified is not stored on the member: otherwise anyone could claim someone else's
  // address first and lock the real owner out (users_email_lower_key). The identity row keeps the provider's claim.
  const email = id.email !== null && id.emailVerified ? id.email : null;
  if (email !== null) {
    const taken = await tx.query('select 1 from auth.users where lower(email) = lower($1)', [email]);
    if (taken.rowCount > 0) throw new EmailInUse();
  }
  const u = await tx.query<{ id: string }>('insert into auth.users (email, email_confirmed_at, created_at, updated_at) values ($1, $2, $3, $3) returning id', [
    email,
    email !== null ? at : null,
    at,
  ]);
  const userId = u.rows[0].id;
  await tx.query(
    `insert into auth.identities (user_id, provider, provider_id, email, provider_refresh_token, created_at, last_sign_in_at)
     values ($1, $2, $3, $4, $5, $6, $6)`,
    [userId, provider, id.providerId, id.email, id.refreshToken ?? null, at],
  );
  return userId;
}

// ProviderError messages are fixed strings by contract; anything else (DB, bugs) may carry values, so only a SQLSTATE goes out
function failure(err: unknown): { reason: string; code?: string } {
  if (err instanceof ProviderError) return { reason: err.message };
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { reason: 'unexpected', code } : { reason: 'unexpected' };
}

function challengeMatches(verifier: string, challenge: string): boolean {
  const a = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

// a concurrent sign-in with the same email from another provider loses the race on users_email_lower_key
function isEmailUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' && e.constraint === 'users_email_lower_key';
}
