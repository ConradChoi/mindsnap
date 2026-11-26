import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withUser } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';
import { parse } from './rows.js';

const MAX_DETAILS_BYTES = 8192;
const body = z
  .object({ action: z.string().min(1).max(100), category: z.string().min(1).max(100), details: z.record(z.string(), z.unknown()).optional(), sessionId: z.string().max(200).optional() })
  .strict();

// Best-effort client activity log (logUserActivity). user_agent comes from the request header, never from the body.
export function registerActivityRoutes(app: FastifyInstance): void {
  app.post('/v1/activity-log', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const b = parse(body, req.body, reply);
    if (!b) return reply;
    const details = JSON.stringify(b.details ?? {});
    if (Buffer.byteLength(details) > MAX_DETAILS_BYTES) return sendError(reply, 'validation', '내용이 너무 큽니다.', 'details');
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 500) : null;
    await withUser(app.deps.pool, userId, (tx) =>
      tx.query('insert into public.activity_log (user_id, action, category, details, user_agent, session_id) values ($1, $2, $3, $4::jsonb, $5, $6)', [userId, b.action, b.category, details, ua, b.sessionId ?? null]),
    );
    return reply.code(204).send();
  });
}
