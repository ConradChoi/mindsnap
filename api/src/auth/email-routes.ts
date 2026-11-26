import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { withService, type Tx } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { normalizeEmail, rateKeyForIp, release, reserve } from './rate-limit.js';
import { issueTokens, refreshTokens, revokeAllSessionsIn, revokeOtherSessionsIn, revokeSession } from './tokens.js';

const FIFTEEN_MIN = 15 * 60;
const RESET_TOKEN_TTL_MS = 3600_000;
const RESET_MIN_MS = 400;
let dummy: Promise<string> | undefined;
const dummyHash = () => (dummy ??= hashPassword('mindsnap-dummy-password'));

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
// bcrypt only reads the first 72 bytes: longer passwords would silently share a hash
const newPassword = z.string().min(6).refine((s) => Buffer.byteLength(s) <= 72);
const loginBody = z.object({ email: z.string().max(254), password: z.string().min(1).max(1024) });
const changeBody = z.object({ currentPassword: z.string().min(1).max(1024), newPassword });
const resetRequestBody = z.object({ email: z.string().email().max(254) });
const resetConfirmBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/), newPassword });
const refreshBody = z.object({ refreshToken: z.string().min(1).max(200) });

export type MeUser = { id: string; email: string | null; displayName: string | null; providers: string[] };

export async function loadMe(tx: Tx, userId: string): Promise<MeUser | null> {
  const u = await tx.query<{ email: string | null }>('select email from auth.users where id = $1', [userId]);
  if (u.rowCount === 0) return null;
  const p = await tx.query<{ display_name: string | null }>('select display_name from public.profiles where id = $1', [userId]);
  const ids = await tx.query<{ provider: string }>('select distinct provider from auth.identities where user_id = $1 order by provider', [userId]);
  return { id: userId, email: u.rows[0].email, displayName: p.rows[0]?.display_name ?? null, providers: ids.rows.map((r) => r.provider) };
}

function badInput(reply: FastifyReply, err: z.ZodError, messages: Record<string, string> = {}): FastifyReply {
  const field = String(err.issues[0]?.path[0] ?? '') || undefined;
  return sendError(reply, 'validation', (field && messages[field]) || '입력값이 올바르지 않습니다.', field);
}
const PW_MSG = { newPassword: '비밀번호는 6자 이상 72바이트 이하로 입력해 주세요.' };

export function registerEmailAuthRoutes(app: FastifyInstance): void {
  const { pool, config } = app.deps;
  const now = () => (app.deps.now ?? (() => new Date()))();
  const tokenOpts = () => ({ now: app.deps.now, accessTtlSeconds: config.accessTtlSeconds, refreshTtlDays: config.refreshTtlDays });
  const sendMail = async (msg: Parameters<typeof app.deps.mailer.send>[0], userId: string) => {
    try {
      await app.deps.mailer.send(msg);
    } catch {
      app.log.error({ userId, kind: msg.kind }, 'mail send failed'); // never log the address
    }
  };

  app.post('/v1/auth/login', async (req, reply) => {
    const body = loginBody.safeParse(req.body);
    if (!body.success) return badInput(reply, body.error);
    const email = normalizeEmail(body.data.email);
    const tooMany = () => sendError(reply, 'rate_limited', '시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    const ipSlot = await reserve(pool, 'login-ip', rateKeyForIp(req.ip), 20, FIFTEEN_MIN);
    if (ipSlot === null) return tooMany();
    const emailSlot = await reserve(pool, 'login-email', email, 10, FIFTEEN_MIN);
    if (emailSlot === null) return tooMany();

    const found = await withService(pool, (tx) => tx.query<{ id: string; encrypted_password: string | null }>('select id, encrypted_password from auth.users where lower(email) = $1', [email]));
    const user = found.rows[0];
    const check = await verifyPassword(body.data.password, user?.encrypted_password ?? null);
    if (check === 'unsupported') await verifyPassword(body.data.password, await dummyHash()); // keep timing alike
    if (!user || check !== 'ok') return sendError(reply, 'invalid_credentials', '이메일 또는 비밀번호가 올바르지 않습니다.');

    const out = await withService(pool, async (tx) => ({ tokens: await issueTokens(tx, user.id, tokenOpts()), me: await loadMe(tx, user.id) }));
    await release(pool, emailSlot);
    return { ...out.tokens, user: out.me };
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    if (!requireUser(req, reply)) return reply;
    await revokeSession(pool, bearer(req.headers.authorization));
    return reply.code(204).send();
  });

  app.post('/v1/auth/refresh', async (req, reply) => {
    const body = refreshBody.safeParse(req.body);
    if (!body.success) return sendError(reply, 'unauthenticated', '다시 로그인해 주세요.');
    const pair = await refreshTokens(pool, body.data.refreshToken, tokenOpts());
    if (!pair) return sendError(reply, 'unauthenticated', '다시 로그인해 주세요.');
    return pair;
  });

  app.post('/v1/auth/password', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const body = changeBody.safeParse(req.body);
    if (!body.success) return badInput(reply, body.error, PW_MSG);
    // the session token is guessable only through the current-password check, so cap tries per user
    const slot = await reserve(pool, 'pw-change', userId, 10, FIFTEEN_MIN);
    if (slot === null) return sendError(reply, 'rate_limited', '시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    const row = await withService(pool, (tx) => tx.query<{ email: string | null; encrypted_password: string | null }>('select email, encrypted_password from auth.users where id = $1', [userId]));
    if (row.rowCount === 0) return sendError(reply, 'unauthenticated', '로그인이 필요합니다.');
    const { email, encrypted_password: current } = row.rows[0];
    if ((await verifyPassword(body.data.currentPassword, current)) !== 'ok') return sendError(reply, 'invalid_credentials', '현재 비밀번호가 올바르지 않습니다.', 'currentPassword');
    await release(pool, slot);
    if ((await verifyPassword(body.data.newPassword, current)) === 'ok') return sendError(reply, 'same_password', '현재 비밀번호와 다른 비밀번호를 입력해 주세요.', 'newPassword');
    const hash = await hashPassword(body.data.newPassword);
    const token = bearer(req.headers.authorization);
    await withService(pool, async (tx) => {
      await tx.query('update auth.users set encrypted_password = $2, updated_at = $3 where id = $1', [userId, hash, now()]);
      await revokeOtherSessionsIn(tx, userId, token);
      await tx.query('update auth.email_tokens set used_at = $2 where user_id = $1 and used_at is null', [userId, now()]);
    });
    if (email) await sendMail({ kind: 'password_changed', to: email }, userId);
    return reply.code(204).send();
  });

  app.post('/v1/auth/password-reset/request', async (req, reply) => {
    const body = resetRequestBody.safeParse(req.body);
    if (!body.success) return badInput(reply, body.error);
    const email = normalizeEmail(body.data.email);
    if ((await reserve(pool, 'reset-ip', rateKeyForIp(req.ip), 5, 3600)) === null) return sendError(reply, 'rate_limited', '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    const floor = new Promise<void>((r) => setTimeout(r, app.deps.resetMinMs ?? RESET_MIN_MS));
    const work = (async () => {
      const found = await withService(pool, (tx) => tx.query<{ id: string }>('select id from auth.users where lower(email) = $1 and encrypted_password is not null', [email]));
      if (found.rowCount === 0) return;
      // mail-bombing guard: silently drop requests beyond 3/hour per address
      if ((await reserve(pool, 'reset-email', email, 3, 3600)) === null) return;
      const token = randomBytes(32).toString('base64url');
      const at = now();
      await withService(pool, async (tx) => {
        await tx.query('update auth.email_tokens set used_at = $2 where user_id = $1 and used_at is null', [found.rows[0].id, at]);
        await tx.query("insert into auth.email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, 'recovery', $3)", [sha256(token), found.rows[0].id, new Date(at.getTime() + RESET_TOKEN_TTL_MS)]);
      });
      // not awaited: a slow SES call must not make existing accounts distinguishable by response time
      void sendMail({ kind: 'password_reset', to: email, link: `${config.webOrigin}/login?reset=true&token=${token}` }, found.rows[0].id);
    })().catch((err) => req.log.error(err));
    await Promise.all([work, floor]);
    return reply.code(202).send({ ok: true });
  });

  app.post('/v1/auth/password-reset/confirm', async (req, reply) => {
    const body = resetConfirmBody.safeParse(req.body);
    if (!body.success) {
      const bad = body.error.issues[0]?.path[0] === 'token';
      return bad ? sendError(reply, 'invalid_token', '링크가 올바르지 않거나 만료됐습니다.') : badInput(reply, body.error, PW_MSG);
    }
    const th = sha256(body.data.token);
    const usable = await withService(pool, (tx) => tx.query("select 1 from auth.email_tokens where token_hash = $1 and purpose = 'recovery' and used_at is null and expires_at > $2", [th, now()]));
    if (usable.rowCount === 0) return sendError(reply, 'invalid_token', '링크가 올바르지 않거나 만료됐습니다.'); // before the bcrypt cost
    const hash = await hashPassword(body.data.newPassword);
    const done = await withService(pool, async (tx) => {
      const used = await tx.query<{ user_id: string }>(
        "update auth.email_tokens set used_at = $2 where token_hash = $1 and purpose = 'recovery' and used_at is null and expires_at > $2 returning user_id",
        [th, now()],
      );
      if (used.rowCount === 0) return null; // lost a race with another use
      const u = await tx.query<{ email: string | null }>('update auth.users set encrypted_password = $2, updated_at = $3 where id = $1 returning email', [used.rows[0].user_id, hash, now()]);
      await revokeAllSessionsIn(tx, used.rows[0].user_id);
      await tx.query('update auth.email_tokens set used_at = $2 where user_id = $1 and used_at is null', [used.rows[0].user_id, now()]);
      return { userId: used.rows[0].user_id, email: u.rows[0]?.email ?? null };
    });
    if (!done) return sendError(reply, 'invalid_token', '링크가 올바르지 않거나 만료됐습니다.');
    if (done.email) await sendMail({ kind: 'password_changed', to: done.email }, done.userId);
    return reply.code(204).send();
  });

  app.get('/v1/me', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const me = await withService(pool, (tx) => loadMe(tx, userId));
    if (!me) return sendError(reply, 'unauthenticated', '로그인이 필요합니다.');
    return me;
  });
}

function bearer(header: string | undefined): string {
  return (header ?? '').replace(/^Bearer /, '');
}
