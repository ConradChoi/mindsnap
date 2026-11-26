import type { FastifyInstance } from 'fastify';
import { withUser } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { now, type Row } from './rows.js';

export const TRASH_RETENTION_DAYS = 14;

// Trash = soft-deleted rows whose deleted_at is within the last 14 days, newest deletion first.
// Restore goes through POST /v1/<snaps|mood-records|remember-today>/:id/restore.
export function registerTrashRoutes(app: FastifyInstance): void {
  app.get('/v1/trash', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const cutoff = new Date(now(req).getTime() - TRASH_RETENTION_DAYS * 86_400_000);
    return withUser(app.deps.pool, userId, async (tx) => {
      const pick = async (table: string): Promise<Row[]> =>
        (
          await tx.query<{ row: Row }>(`select to_jsonb(t) as row from public.${table} t where t.user_id = $1 and t.deleted_at is not null and t.deleted_at >= $2 order by t.deleted_at desc`, [userId, cutoff])
        ).rows.map((r) => r.row);
      return { snaps: await pick('snaps'), moodRecords: await pick('mood_records'), rememberToday: await pick('remember_today') };
    });
  });
}
