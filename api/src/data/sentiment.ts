import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withUser } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { parse, UUID_RE, type Row } from './rows.js';

const query = z.object({
  sourceTable: z.enum(['snap', 'mood_record', 'remember_today']).optional(),
  sourceIds: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.string().regex(UUID_RE)).max(200))
    .optional(),
});

// Read-only: rows are written by the DB trigger and the analysis worker (never by clients).
// Same ordering/limit as getSentimentAnalysisForUser (created_at desc, 200).
export function registerSentimentRoutes(app: FastifyInstance): void {
  app.get('/v1/sentiment', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const q = parse(query, req.query, reply);
    if (!q) return reply;
    const r = await withUser(app.deps.pool, userId, (tx) =>
      tx.query<{ row: Row }>(
        `select to_jsonb(t) - 'claimed_at' as row from public.sentiment_analysis t
         where t.user_id = $1
           and ($2::public.sentiment_source_table is null or t.source_table = $2)
           and ($3::uuid[] is null or t.source_id = any($3))
         order by t.created_at desc limit 200`,
        [userId, q.sourceTable ?? null, q.sourceIds ? q.sourceIds.map((s) => s.toLowerCase()) : null],
      ),
    );
    return r.rows.map((x) => x.row);
  });
}
