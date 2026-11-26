import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { RETENTION_SECONDS } from '../auth/rate-limit.js';
import { sweepAuthCodes, sweepOauthStates } from '../auth/sweep.js';
import { TRASH_RETENTION_DAYS } from '../data/trash.js';
import { withService } from '../db/context.js';
import type { Storage } from '../storage/storage.js';
import { UUID_RE } from '../data/rows.js';

type Log = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

const SWEEP_ALL = 100_000;
const BATCH = 200;
const FAILED_ANALYSIS_DAYS = 30;
const STALE_PENDING_DAYS = 7; // same as the worker's MAX_AGE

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
          // the deleted_at re-check skips a row restored since the select; only ids really deleted lose their analysis row
          const del = await tx.query<{ id: string }>(`delete from public.${table} where id = any($1::uuid[]) and deleted_at < $2 returning id`, [ok, cutoff]);
          const gone = del.rows.map((r) => r.id);
          if (source && gone.length > 0) await tx.query('delete from public.sentiment_analysis where source_table = $1::public.sentiment_source_table and source_id = any($2::uuid[])', [source, gone]);
          return gone.length;
        });
      }
    }
  }
  return purged;
}

const ORPHAN_MIN_AGE_MS = 24 * 3600_000;
// safety stop: a run that would delete more than this many objects AND this share of the bucket deletes nothing
// (protects against a wrong/empty database, where every folder would look orphaned)
const ORPHAN_MAX_DELETE = 100;
const ORPHAN_MAX_SHARE = 0.2;

type Folder = { keys: string[]; newest: number };

export type OrphanSweepResult = { listed: number; deleted: number };

// 03:25 KST: media nobody can reach any more.
//  - `<uid>/...` where uid is not in auth.users (late uploads after account deletion, leftovers of a failed delete)
//  - `<uid>/<snapId>/...` where no snap row with that id belongs to uid (Ruling R10: the app uploads before it inserts
//    the snap, so an abandoned create leaves files behind; also late uploads after the snap was purged)
// A folder is only removed when every object in it is older than 24h, so an upload whose snap is about to be created is
// never touched. Order: full listing, then the DB lookups, then deletes, so a listing or DB failure throws before
// anything is deleted. Keys outside these layouts are left alone. Logs carry counts only (no keys).
export async function sweepOrphanMedia(pool: pg.Pool, storage: Storage, log: Log, at: Date): Promise<OrphanSweepResult> {
  const cutoff = at.getTime() - ORPHAN_MIN_AGE_MS;
  const users = new Map<string, Folder>(); // uid -> whole user folder
  const snapFolders = new Map<string, Map<string, Folder>>(); // uid -> snapId -> folder
  const add = (f: Folder | undefined, key: string, t: number): Folder => {
    const folder = f ?? { keys: [], newest: 0 };
    folder.keys.push(key);
    folder.newest = Math.max(folder.newest, t);
    return folder;
  };
  let listed = 0;
  for await (const o of storage.list()) {
    listed++;
    const [uidRaw, snapRaw, ...rest] = o.key.split('/');
    if (snapRaw === undefined || !uidRaw || !UUID_RE.test(uidRaw)) continue; // only keys inside a `<uuid>/` folder
    const uid = uidRaw.toLowerCase();
    const t = o.lastModified.getTime();
    users.set(uid, add(users.get(uid), o.key, t));
    if (snapRaw && UUID_RE.test(snapRaw) && rest.length > 0) {
      const perUser = snapFolders.get(uid) ?? new Map<string, Folder>();
      perUser.set(snapRaw.toLowerCase(), add(perUser.get(snapRaw.toLowerCase()), o.key, t));
      snapFolders.set(uid, perUser);
    }
  }

  const { liveUsers, ownedSnaps } = await withService(pool, async (tx) => {
    const ids = [...users.keys()];
    const u = await tx.query<{ id: string }>('select id::text from auth.users where id = any($1::uuid[])', [ids]);
    const snapIds = [...new Set([...snapFolders.values()].flatMap((m) => [...m.keys()]))];
    const sn = await tx.query<{ id: string; user_id: string }>('select id::text, user_id::text from public.snaps where id = any($1::uuid[])', [snapIds]);
    return { liveUsers: new Set(u.rows.map((r) => r.id)), ownedSnaps: new Set(sn.rows.map((r) => `${r.user_id}/${r.id}`)) };
  });

  const doomed: Folder[] = [];
  for (const [uid, folder] of users) {
    if (!liveUsers.has(uid)) {
      if (folder.newest < cutoff) doomed.push(folder);
      continue;
    }
    for (const [snapId, sf] of snapFolders.get(uid) ?? []) {
      if (!ownedSnaps.has(`${uid}/${snapId}`) && sf.newest < cutoff) doomed.push(sf);
    }
  }
  const planned = doomed.reduce((n, f) => n + f.keys.length, 0);
  if (planned > ORPHAN_MAX_DELETE && planned > listed * ORPHAN_MAX_SHARE) {
    log.error({ job: 'orphan_media_sweep', listed, planned }, 'orphan media sweep refused: too many objects would be deleted, check the bucket/database pairing');
    return { listed, deleted: 0 };
  }
  let deleted = 0;
  let failedFolders = 0;
  for (const f of doomed) {
    try {
      await storage.delete(f.keys);
      deleted += f.keys.length;
    } catch {
      failedFolders++;
    }
  }
  if (failedFolders > 0) log.error({ job: 'orphan_media_sweep', failedFolders }, 'orphan media sweep: some folders could not be deleted, retried next run');
  return { listed, deleted };
}

// 03:30 KST: analyses that failed and were never retried successfully, and pending rows the worker will never pick up
// any more (it only claims rows younger than 7 days, e.g. while no API key was configured)
export async function purgeFailedAnalyses(pool: pg.Pool, at: Date): Promise<{ failed: number; stalePending: number }> {
  const failedCutoff = new Date(at.getTime() - FAILED_ANALYSIS_DAYS * 86_400_000);
  const pendingCutoff = new Date(at.getTime() - STALE_PENDING_DAYS * 86_400_000);
  return withService(pool, async (tx) => ({
    failed: (await tx.query("delete from public.sentiment_analysis where status = 'failed' and created_at < $1", [failedCutoff])).rowCount,
    stalePending: (await tx.query("delete from public.sentiment_analysis where status = 'pending' and created_at < $1", [pendingCutoff])).rowCount,
  }));
}
