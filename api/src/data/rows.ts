import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Tx } from '../db/context.js';
import { requireUser } from '../http/auth.js';
import { sendError } from '../http/errors.js';

// Rows go to the client exactly as the DB column names/values: to_jsonb(t) with the session in UTC,
// so timestamps look like 2026-11-26T01:02:03.456+00:00 (same shape as the Supabase Row types in lib/mappers.ts).
export type Row = Record<string, unknown>;

export type OwnedTable = 'snaps' | 'mood_records' | 'remember_today' | 'personality_test_results' | 'profiles' | 'sentiment_analysis' | 'activity_log';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function now(req: FastifyRequest): Date {
  return req.server.deps.now?.() ?? new Date();
}

// Bearer guard + path id check; a malformed id is "not found" (never reaches Postgres).
export function authId(req: FastifyRequest, reply: FastifyReply): { userId: string; id: string } | null {
  const userId = requireUser(req, reply);
  if (!userId) return null;
  const id = (req.params as { id?: string }).id ?? '';
  if (!UUID_RE.test(id)) {
    sendError(reply, 'not_found', '찾을 수 없습니다.');
    return null;
  }
  return { userId, id: id.toLowerCase() };
}

// zod parse; on failure sends 400 validation with the first offending field and returns null.
export function parse<S extends z.ZodType>(schema: S, value: unknown, reply: FastifyReply): z.infer<S> | null {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  const first = r.error.issues[0];
  sendError(reply, 'validation', '입력값이 올바르지 않습니다.', first?.path.join('.') || undefined);
  return null;
}

export const notFound = (reply: FastifyReply) => sendError(reply, 'not_found', '찾을 수 없습니다.');

export async function getRow(tx: Tx, table: OwnedTable, id: string): Promise<Row | null> {
  const r = await tx.query<{ row: Row }>(`select to_jsonb(t) as row from public.${table} t where t.id = $1`, [id]);
  return r.rows[0]?.row ?? null;
}

// Row-level security hides other users' rows, so "not mine" and "missing" are the same 0-row result.
export async function setDeletedAt(tx: Tx, table: 'snaps' | 'mood_records' | 'remember_today', id: string, at: Date): Promise<boolean> {
  // deleting an already deleted row is a miss: it must not push the 14-day trash window forward
  const r = await tx.query(`update public.${table} set deleted_at = $2 where id = $1 and deleted_at is null`, [id, at]);
  return r.rowCount > 0;
}

// Restore only what the trash list still shows (deleted_at >= cutoff, same boundary as GET /v1/trash): a row past the
// 14-day window is waiting for the purge and answers 404. Restoring a live row stays a harmless no-op success.
export async function restoreRow(tx: Tx, table: 'snaps' | 'mood_records' | 'remember_today', id: string, cutoff: Date): Promise<boolean> {
  const r = await tx.query(`update public.${table} set deleted_at = null where id = $1 and (deleted_at is null or deleted_at >= $2)`, [id, cutoff]);
  return r.rowCount > 0;
}
