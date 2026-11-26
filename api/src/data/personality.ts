import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withUser } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { authId, getRow, notFound, now, parse, type Row } from './rows.js';

const testType = z.enum(['shape', 'enneagram', 'life_cycle']);
const createBody = z.object({ test_type: testType, input: z.record(z.string(), z.unknown()).default({}), result_key: z.string().min(1).max(200) }).strict();

export function registerPersonalityRoutes(app: FastifyInstance): void {
  const pool = () => app.deps.pool;

  // flat map content_key -> content, like getPersonalityTestContent
  app.get('/v1/personality-content/:testType', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const t = parse(z.object({ testType }), req.params, reply);
    if (!t) return reply;
    const r = await withUser(pool(), userId, (tx) => tx.query<{ content_key: string; content: unknown }>('select content_key, content from public.personality_test_content where test_type = $1', [t.testType]));
    const out: Record<string, unknown> = {};
    for (const row of r.rows) out[row.content_key] = row.content;
    return out;
  });

  app.post('/v1/personality-results', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const b = parse(createBody, req.body, reply);
    if (!b) return reply;
    const row = await withUser(pool(), userId, async (tx) => {
      const r = await tx.query<{ row: Row }>(
        'insert into public.personality_test_results (user_id, test_type, input, result_key, created_at) values ($1, $2, $3::jsonb, $4, $5) returning to_jsonb(personality_test_results) as row',
        [userId, b.test_type, JSON.stringify(b.input), b.result_key, now(req)],
      );
      return r.rows[0].row;
    });
    return reply.code(201).send(row);
  });

  app.get('/v1/personality-results', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const q = parse(z.object({ testType: testType.optional() }), req.query, reply);
    if (!q) return reply;
    const r = await withUser(pool(), userId, (tx) =>
      tx.query<{ row: Row }>(
        `select to_jsonb(t) as row from public.personality_test_results t
         where t.user_id = $1 and t.deleted_at is null and ($2::text is null or t.test_type = $2)
         order by t.created_at desc`,
        [userId, q.testType ?? null],
      ),
    );
    return r.rows.map((x) => x.row);
  });

  app.get('/v1/personality-results/:id', async (req, reply) => {
    const a = authId(req, reply);
    if (!a) return reply;
    const row = await withUser(pool(), a.userId, (tx) => getRow(tx, 'personality_test_results', a.id));
    return row ?? notFound(reply);
  });
}
