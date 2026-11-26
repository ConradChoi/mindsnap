import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll } from 'vitest';
import { issueTokens } from '../../src/auth/tokens.js';
import { withService } from '../../src/db/context.js';
import type { AppDeps } from '../../src/app.js';
import { makeApp } from './app.js';
import { setupTestDb } from './db.js';

export const A = '41111111-1111-4111-8111-111111111111';
export const B = '42222222-2222-4222-8222-222222222222';

// tests move the clock by weeks: sessions must outlive that
const LONG = 400 * 86_400;

export type Ctx = { t: Awaited<ReturnType<typeof setupTestDb>>; app: FastifyInstance; tokenA: string; tokenB: string; clock: { now: Date } };

// Fresh DB + app with two users (A and B, profiles created by the signup trigger) and a controllable clock.
export function useDataApp(overrides: Partial<AppDeps> = {}): Ctx {
  const ctx = { clock: { now: new Date() } } as Ctx;
  beforeAll(async () => {
    ctx.t = await setupTestDb();
    for (const [id, email] of [[A, 'a@example.com'], [B, 'b@example.com']]) await ctx.t.adminPool.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
    ctx.app = makeApp({ pool: ctx.t.pool, now: () => ctx.clock.now, ...overrides });
    await ctx.app.ready();
    ctx.tokenA = (await withService(ctx.t.pool, (tx) => issueTokens(tx, A, { accessTtlSeconds: LONG }))).accessToken;
    ctx.tokenB = (await withService(ctx.t.pool, (tx) => issueTokens(tx, B, { accessTtlSeconds: LONG }))).accessToken;
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.t.close();
  });
  return ctx;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
