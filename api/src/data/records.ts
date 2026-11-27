import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withUser, type Tx } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';
import { authId, getRow, notFound, now, parse, restoreRow, setDeletedAt, UUID_RE, type Row } from './rows.js';
import { TRASH_RETENTION_DAYS } from './trash.js';

const tags = z.array(z.string().max(100)).max(50);
const note = z.string().max(10_000).nullable();
const mood = z.number().int().min(1).max(5);
const text = z.string().max(1000);
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(30) });

type Table = 'snaps' | 'mood_records' | 'remember_today';

// Per-app registry (stored on the FastifyInstance, never module-level): a hook registered on one app can only ever
// run for that app's requests, with that app's deps. Hooks run after the creating transaction has committed.
export type CreatedHook = (table: Table, row: Row, userId: string) => void | Promise<void>;
export function onRecordCreated(app: FastifyInstance, hook: CreatedHook): void {
  app.recordCreatedHooks.push(hook);
}
async function created(app: FastifyInstance, table: Table, row: Row, userId: string, req: FastifyRequest): Promise<void> {
  for (const h of app.recordCreatedHooks) {
    try {
      await h(table, row, userId);
    } catch (err) {
      req.log.error({ err }, 'record created hook failed');
    }
  }
}

// image_path / audio_path may only point inside the caller's own folder for this very snap
// (same layout as lib/storage.ts: <userId>/<snapId>/<image|audio>.<ext>).
export function pathOk(path: string, userId: string, snapId: string, kind: 'image' | 'audio'): boolean {
  const prefix = `${userId}/${snapId}/`;
  return path.startsWith(prefix) && new RegExp(`^${kind}\\.[a-z0-9]+$`).test(path.slice(prefix.length));
}

const snapFields = {
  title: z.string().min(1).max(200),
  note,
  tags,
  image_path: z.string().max(300).nullable(),
  audio_path: z.string().max(300).nullable(),
};
const createSnapBody = z
  .object({ id: z.string().regex(UUID_RE).optional(), title: snapFields.title, note: note.optional(), tags: tags.optional(), captured_at: z.string().datetime({ offset: true }).optional(), image_path: snapFields.image_path.optional(), audio_path: snapFields.audio_path.optional() })
  .strict();
const patchSnapBody = z.object({ title: snapFields.title.optional(), note: note.optional(), tags: tags.optional(), image_path: snapFields.image_path.optional(), audio_path: snapFields.audio_path.optional() }).strict();

const createMoodBody = z.object({ mood_level: mood, note: note.optional(), activities: tags.optional() }).strict();
const createRememberBody = z
  .object({
    mood_level: mood,
    memorable_event: text,
    reason: text,
    cause: text,
    improvement: text,
    action: text,
    summary: z.string().max(5000),
    selected_date: z.string().datetime({ offset: true }).nullable().optional(),
    with_notification: z.boolean().optional(),
  })
  .strict();
// the app only ever edits these two (updateRememberToday)
const patchRememberBody = z.object({ summary: z.string().max(5000).optional(), with_notification: z.boolean().optional() }).strict();

async function list(tx: Tx, table: Table, userId: string, limit: number): Promise<Row[]> {
  const r = await tx.query<{ row: Row }>(`select to_jsonb(t) as row from public.${table} t where t.user_id = $1 and t.deleted_at is null order by t.created_at desc limit $2`, [userId, limit]);
  return r.rows.map((x) => x.row);
}

// builds "col = $n" assignments for the keys the client actually sent
function assignments(values: Record<string, unknown>, firstParam: number): { set: string; params: unknown[] } {
  const keys = Object.keys(values).filter((k) => values[k] !== undefined);
  return { set: keys.map((k, i) => `${k} = $${firstParam + i}`).join(', '), params: keys.map((k) => values[k]) };
}

export function registerRecordRoutes(app: FastifyInstance): void {
  const pool = () => app.deps.pool;

  function crud(base: string, table: Table): void {
    app.get(base, async (req, reply) => {
      const userId = requireUser(req, reply);
      if (!userId) return reply;
      const q = parse(listQuery, req.query, reply);
      if (!q) return reply;
      return withUser(pool(), userId, (tx) => list(tx, table, userId, q.limit));
    });

    app.get(`${base}/:id`, async (req, reply) => {
      const a = authId(req, reply);
      if (!a) return reply;
      const row = await withUser(pool(), a.userId, (tx) => getRow(tx, table, a.id));
      return row ?? notFound(reply);
    });

    app.delete(`${base}/:id`, async (req, reply) => {
      const a = authId(req, reply);
      if (!a) return reply;
      const ok = await withUser(pool(), a.userId, (tx) => setDeletedAt(tx, table, a.id, now(req)));
      return ok ? reply.code(204).send() : notFound(reply);
    });

    app.post(`${base}/:id/restore`, async (req, reply) => {
      const a = authId(req, reply);
      if (!a) return reply;
      const cutoff = new Date(now(req).getTime() - TRASH_RETENTION_DAYS * 86_400_000);
      const ok = await withUser(pool(), a.userId, (tx) => restoreRow(tx, table, a.id, cutoff));
      return ok ? reply.code(204).send() : notFound(reply);
    });
  }

  // ---- snaps ----
  crud('/v1/snaps', 'snaps');

  const badPath = (reply: FastifyReply, field: string) => sendError(reply, 'validation', '파일 경로가 올바르지 않습니다.', field);

  app.post('/v1/snaps', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const b = parse(createSnapBody, req.body, reply);
    if (!b) return reply;
    // the client picks the id up front so it can upload media under <userId>/<snapId>/ first (as createSnap does);
    // POST /v1/media/upload-url does not need this row to exist yet (Ruling R10)
    const id = (b.id ?? randomUUID()).toLowerCase();
    if (b.image_path && !pathOk(b.image_path, userId, id, 'image')) return badPath(reply, 'image_path');
    if (b.audio_path && !pathOk(b.audio_path, userId, id, 'audio')) return badPath(reply, 'audio_path');
    const row = await withUser(pool(), userId, async (tx) => {
      const r = await tx.query<{ row: Row }>(
        `insert into public.snaps (id, user_id, title, note, image_path, audio_path, tags, captured_at)
         values ($1, $2, $3, $4, $5, $6, $7, coalesce($8::timestamptz, $9))
         returning to_jsonb(snaps) as row`,
        [id, userId, b.title, b.note ?? null, b.image_path ?? null, b.audio_path ?? null, b.tags ?? [], b.captured_at ?? null, now(req)],
      );
      return r.rows[0].row;
    }).catch((err: { code?: string }) => {
      if (err.code === '23505') return null; // id already taken (maybe by another user: never reveal which)
      throw err;
    });
    if (!row) return sendError(reply, 'conflict', '이미 사용 중인 id 입니다.');
    await created(app, 'snaps', row, userId, req);
    return reply.code(201).send(row);
  });

  app.patch('/v1/snaps/:id', async (req, reply) => {
    const a = authId(req, reply);
    if (!a) return reply;
    const b = parse(patchSnapBody, req.body, reply);
    if (!b) return reply;
    if (b.image_path && !pathOk(b.image_path, a.userId, a.id, 'image')) return badPath(reply, 'image_path');
    if (b.audio_path && !pathOk(b.audio_path, a.userId, a.id, 'audio')) return badPath(reply, 'audio_path');
    const { set, params } = assignments(b, 2);
    if (!set) return sendError(reply, 'validation', '바꿀 내용이 없습니다.');
    const row = await withUser(pool(), a.userId, async (tx) => {
      const r = await tx.query(`update public.snaps set ${set} where id = $1`, [a.id, ...params]);
      return r.rowCount > 0 ? getRow(tx, 'snaps', a.id) : null;
    });
    return row ?? notFound(reply);
  });

  // ---- mood records (no PATCH in the app) ----
  crud('/v1/mood-records', 'mood_records');
  app.post('/v1/mood-records', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const b = parse(createMoodBody, req.body, reply);
    if (!b) return reply;
    const row = await withUser(pool(), userId, async (tx) => {
      const r = await tx.query<{ row: Row }>(
        'insert into public.mood_records (user_id, mood_level, note, activities, created_at) values ($1, $2, $3, $4, $5) returning to_jsonb(mood_records) as row',
        [userId, b.mood_level, b.note ?? null, b.activities ?? [], now(req)],
      );
      return r.rows[0].row;
    });
    await created(app, 'mood_records', row, userId, req);
    return reply.code(201).send(row);
  });

  // ---- remember today ----
  crud('/v1/remember-today', 'remember_today');
  app.post('/v1/remember-today', async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return reply;
    const b = parse(createRememberBody, req.body, reply);
    if (!b) return reply;
    const row = await withUser(pool(), userId, async (tx) => {
      const r = await tx.query<{ row: Row }>(
        `insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary, selected_date, with_notification, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning to_jsonb(remember_today) as row`,
        [userId, b.mood_level, b.memorable_event, b.reason, b.cause, b.improvement, b.action, b.summary, b.selected_date ?? null, b.with_notification ?? false, now(req)],
      );
      return r.rows[0].row;
    });
    await created(app, 'remember_today', row, userId, req);
    return reply.code(201).send(row);
  });

  app.patch('/v1/remember-today/:id', async (req, reply) => {
    const a = authId(req, reply);
    if (!a) return reply;
    const b = parse(patchRememberBody, req.body, reply);
    if (!b) return reply;
    const { set, params } = assignments(b, 2);
    if (!set) return sendError(reply, 'validation', '바꿀 내용이 없습니다.');
    const row = await withUser(pool(), a.userId, async (tx) => {
      const r = await tx.query(`update public.remember_today set ${set} where id = $1`, [a.id, ...params]);
      return r.rowCount > 0 ? getRow(tx, 'remember_today', a.id) : null;
    });
    return row ?? notFound(reply);
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    recordCreatedHooks: CreatedHook[];
  }
}
