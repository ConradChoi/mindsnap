import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { RETENTION_SECONDS } from '../auth/rate-limit.js';
import { sweepAuthCodes, sweepOauthStates } from '../auth/sweep.js';
import { TRASH_RETENTION_DAYS } from '../data/trash.js';
import { withService } from '../db/context.js';
import type { Storage } from '../storage/storage.js';

type Log = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

const SWEEP_ALL = 100_000;
const BATCH = 200;
const FAILED_ANALYSIS_DAYS = 30;

export type AuthCleanupResult = { sessions: number; oauthStates: number; authCodes: number; emailTokens: number; rateEvents: number };

// 03:10 KST: rows that can no longer be used (expired sessions by refresh expiry, states, codes, email tokens, old rate events)
export async function purgeExpiredAuth(pool: pg.Pool, at: Date): Promise<AuthCleanupResult> {
  return withService(pool, async (tx) => ({
    sessions: (await tx.query('delete from auth.sessions where refresh_expires_at < $1', [at])).rowCount,
    oauthStates: await sweepOauthStates(tx, at, SWEEP_ALL),
    authCodes: await sweepAuthCodes(tx, at, SWEEP_ALL),
    emailTokens: (await tx.query('delete from auth.email_tokens where expires_at < $1', [at])).rowCount,
    rateEvents: (await tx.query('delete from auth.rate_events where created_at < $1::timestamptz - make_interval(secs => $2::int)', [at, RETENTION_SECONDS])).rowCount,
  }));
}

// table -> columns holding storage keys, and the sentiment_analysis.source_table value (null = no analysis rows)
const TRASH_TABLES: { table: string; fileColumns: string[]; source: string | null }[] = [
  { table: 'snaps', fileColumns: ['image_path', 'audio_path'], source: 'snap' },
  { table: 'mood_records', fileColumns: [], source: 'mood_record' },
  { table: 'remember_today', fileColumns: [], source: 'remember_today' },
  { table: 'personality_test_results', fileColumns: [], source: null },
];

// 03:20 KST: rows trashed more than 14 days ago are really deleted (privacy policy: kept 14 days), files first.
// Per row: delete its files, and only if that worked delete the row (and its analysis row). A row whose file deletion
// failed stays and is retried by the next run, so a file can never be left without a row that points at it. The error
// log carries ids only. Keyset paging by id guarantees a stuck row cannot loop the batch forever.
export async function purgeTrash(pool: pg.Pool, storage: Storage, log: Log, at: Date): Promise<number> {
  const cutoff = new Date(at.getTime() - TRASH_RETENTION_DAYS * 86_400_000);
  let purged = 0;
  for (const { table, fileColumns, source } of TRASH_TABLES) {
    let lastId = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const cols = ['id', 'user_id', ...fileColumns].join(', ');
      const batch = await withService(pool, (tx) =>
        tx.query<Record<string, string | null>>(`select ${cols} from public.${table} where deleted_at is not null and deleted_at < $1 and id > $2 order by id limit ${BATCH}`, [cutoff, lastId]),
      );
      if (batch.rows.length === 0) break;
      lastId = batch.rows[batch.rows.length - 1].id!;
      const ok: string[] = [];
      for (const row of batch.rows) {
        const keys = fileColumns.map((c) => row[c]).filter((k): k is string => !!k);
        try {
          if (keys.length > 0) await storage.delete(keys);
          ok.push(row.id!);
        } catch {
          log.error({ job: 'trash_purge', table, rowId: row.id, userId: row.user_id }, 'trash purge: file deletion failed, row kept for the next run');
        }
      }
      if (ok.length > 0) {
        purged += await withService(pool, async (tx) => {
          const del = await tx.query(`delete from public.${table} where id = any($1::uuid[]) and deleted_at < $2`, [ok, cutoff]);
          if (source) await tx.query('delete from public.sentiment_analysis where source_table = $1::public.sentiment_source_table and source_id = any($2::uuid[])', [source, ok]);
          return del.rowCount;
        });
      }
    }
  }
  return purged;
}

// 03:30 KST: analyses that failed and were never retried successfully
export async function purgeFailedAnalyses(pool: pg.Pool, at: Date): Promise<number> {
  const cutoff = new Date(at.getTime() - FAILED_ANALYSIS_DAYS * 86_400_000);
  const r = await withService(pool, (tx) => tx.query("delete from public.sentiment_analysis where status = 'failed' and created_at < $1", [cutoff]));
  return r.rowCount;
}
