import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { withService, type Tx } from '../db/context.js';

export type TokenPair = { accessToken: string; refreshToken: string; expiresAt: string };

// defaults match loadConfig (accessTtlSeconds 3600, refreshTtlDays 60); `now` is injectable for TTL tests
export type TokenOpts = { now?: () => Date; accessTtlSeconds?: number; refreshTtlDays?: number };

const DEFAULT_ACCESS_TTL_SECONDS = 3600;
const DEFAULT_REFRESH_TTL_DAYS = 60;
// last_used_at is only refreshed when stale, so reading a session does not write on every request
const LAST_USED_GRANULARITY_MS = 5 * 60_000;

const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

function expiries(opts: TokenOpts) {
  const now = (opts.now ?? (() => new Date()))();
  return {
    now,
    access: new Date(now.getTime() + (opts.accessTtlSeconds ?? DEFAULT_ACCESS_TTL_SECONDS) * 1000),
    refresh: new Date(now.getTime() + (opts.refreshTtlDays ?? DEFAULT_REFRESH_TTL_DAYS) * 86_400_000),
  };
}

export async function issueTokens(tx: Tx, userId: string, opts: TokenOpts = {}): Promise<TokenPair> {
  const e = expiries(opts);
  const accessToken = newToken();
  const refreshToken = newToken();
  await tx.query(
    `insert into auth.sessions (user_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, last_used_at)
     values ($1, $2, $3, $4, $5, $6, $6)`,
    [userId, sha256(accessToken), e.access, sha256(refreshToken), e.refresh, e.now],
  );
  return { accessToken, refreshToken, expiresAt: e.access.toISOString() };
}

// Rotation in place: the single UPDATE locks the row, so of two concurrent calls with the same refresh token only one matches;
// the old refresh and access hashes are overwritten and therefore invalid immediately.
export async function refreshTokens(pool: pg.Pool, refreshToken: string, opts: TokenOpts = {}): Promise<TokenPair | null> {
  const e = expiries(opts);
  const accessToken = newToken();
  const nextRefresh = newToken();
  const r = await withService(pool, (tx) =>
    tx.query(
      `update auth.sessions
          set access_hash = $2, access_expires_at = $3, refresh_hash = $4, refresh_expires_at = $5, last_used_at = $6
        where refresh_hash = $1 and refresh_expires_at > $6`,
      [sha256(refreshToken), sha256(accessToken), e.access, sha256(nextRefresh), e.refresh, e.now],
    ),
  );
  return r.rowCount === 0 ? null : { accessToken, refreshToken: nextRefresh, expiresAt: e.access.toISOString() };
}

export async function resolveAccess(pool: pg.Pool, accessToken: string, opts: Pick<TokenOpts, 'now'> = {}): Promise<string | null> {
  const now = (opts.now ?? (() => new Date()))();
  return withService(pool, async (tx) => {
    const r = await tx.query<{ id: string; user_id: string; last_used_at: Date }>(
      'select id, user_id, last_used_at from auth.sessions where access_hash = $1 and access_expires_at > $2',
      [sha256(accessToken), now],
    );
    if (r.rowCount === 0) return null;
    const s = r.rows[0];
    if (now.getTime() - s.last_used_at.getTime() > LAST_USED_GRANULARITY_MS) {
      await tx.query('update auth.sessions set last_used_at = $2 where id = $1', [s.id, now]);
    }
    return s.user_id;
  });
}

export async function revokeSession(pool: pg.Pool, accessToken: string): Promise<void> {
  await withService(pool, (tx) => tx.query('delete from auth.sessions where access_hash = $1', [sha256(accessToken)]));
}

export async function revokeAllSessionsIn(tx: Tx, userId: string): Promise<void> {
  await tx.query('delete from auth.sessions where user_id = $1', [userId]);
}

// keeps the session identified by `accessToken`, deletes the user's others
export async function revokeOtherSessionsIn(tx: Tx, userId: string, accessToken: string): Promise<void> {
  await tx.query('delete from auth.sessions where user_id = $1 and access_hash <> $2', [userId, sha256(accessToken)]);
}
