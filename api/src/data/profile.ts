import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withUser } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';
import { getRow, notFound, now, parse } from './rows.js';

export const NICKNAME_COOLDOWN_DAYS = 30;
const DAY_MS = 86_400_000;

const nicknameBody = z.object({ displayName: z.string().trim().min(2).max(10) }).strict();
const prefBody = z.object({ enabled: z.boolean() }).strict();

export function registerProfileRoutes(app: FastifyInstance): void {
  const pool = () => app.deps.pool;

  app.get('/v1/profile', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const row = await withUser(pool(), userId, (tx) => getRow(tx, 'profiles', userId));
    return row ?? notFound(reply);
  });

  app.patch('/v1/profile', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const body = parse(nicknameBody, req.body, reply);
    if (!body) return reply;
    const at = now(req);
    const out = await withUser(pool(), userId, async (tx) => {
      const cur = await tx.query<{ last_nickname_change: Date | null }>('select last_nickname_change from public.profiles where id = $1 for update', [userId]);
      if (cur.rowCount === 0) return { kind: 'missing' as const };
      const last = cur.rows[0].last_nickname_change;
      if (last) {
        // same rule as the app's canChangeNickname: whole days since the last change, 30 or more allows it
        const since = Math.floor((at.getTime() - last.getTime()) / DAY_MS);
        if (since < NICKNAME_COOLDOWN_DAYS) return { kind: 'cooldown' as const, daysRemaining: NICKNAME_COOLDOWN_DAYS - since };
      }
      await tx.query('update public.profiles set display_name = $2, last_nickname_change = $3 where id = $1', [userId, body.displayName, at]);
      return { kind: 'ok' as const, row: await getRow(tx, 'profiles', userId) };
    });
    if (out.kind === 'missing') return notFound(reply);
    if (out.kind === 'cooldown') return sendError(reply, 'conflict', '닉네임은 30일에 한 번만 바꿀 수 있습니다.', undefined, { code: 'nickname_cooldown', daysRemaining: out.daysRemaining });
    return out.row;
  });

  const getPref = async (req: any, reply: any) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const r = await withUser(pool(), userId, (tx) => tx.query<{ e: boolean }>('select sentiment_analysis_enabled as e from public.profiles where id = $1', [userId]));
    // a missing profile counts as enabled (same as the app and the DB trigger)
    return { enabled: r.rows[0]?.e ?? true };
  };
  app.get('/v1/profile/sentiment-preference', getPref);

  app.put('/v1/profile/sentiment-preference', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const body = parse(prefBody, req.body, reply);
    if (!body) return reply;
    const r = await withUser(pool(), userId, (tx) => tx.query('update public.profiles set sentiment_analysis_enabled = $2 where id = $1', [userId, body.enabled]));
    if (r.rowCount === 0) return notFound(reply);
    return { enabled: body.enabled };
  });
}
