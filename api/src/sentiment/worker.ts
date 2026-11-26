import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { withService, type Tx } from '../db/context.js';
import type { SentimentAnalyzer } from './analyzer.js';

type Log = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
type Claimed = { id: string; user_id: string; source_table: 'snap' | 'mood_record' | 'remember_today'; source_id: string };

const DEFAULT_LIMIT = 20;
const MAX_AGE = '7 days';
// a worker that died after claiming leaves claimed_at behind; after this the row is claimable again
const LEASE = '10 minutes';

// Same text rule as notify_analyze_sentiment() (supabase 0007 / db/02-schema.sql), evaluated at processing time.
const TEXT_SQL: Record<Claimed['source_table'], string> = {
  snap: 'select note as text from public.snaps where id = $1 and user_id = $2',
  mood_record: 'select note as text from public.mood_records where id = $1 and user_id = $2',
  remember_today: `select concat_ws(E'\\n',
      '기억에 남는 일: ' || memorable_event, '이유: ' || reason, '원인: ' || cause,
      '개선할 점: ' || improvement, '행동: ' || action, '요약: ' || summary) as text
    from public.remember_today where id = $1 and user_id = $2`,
};

const warnedDisabled = new WeakSet<SentimentAnalyzer>();

// Claim in a short transaction (lease via claimed_at), call the analyzer with no connection held, write the result
// in another short transaction. `for update skip locked` only guards the claim itself; the lease keeps other
// workers off the row while the network call runs.
export async function processPending(pool: pg.Pool, analyzer: SentimentAnalyzer, log: Log, opts: { limit?: number } = {}): Promise<number> {
  if (analyzer.disabled) {
    if (!warnedDisabled.has(analyzer)) {
      warnedDisabled.add(analyzer);
      log.warn('sentiment analysis disabled: no Google NL API key configured; pending rows are left untouched');
    }
    return 0;
  }
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), DEFAULT_LIMIT);
  const claimed = await withService(pool, (tx) =>
    tx.query<Claimed>(
      `update public.sentiment_analysis s set claimed_at = now()
       where s.id in (
         select id from public.sentiment_analysis
         where status = 'pending' and created_at > now() - interval '${MAX_AGE}'
           and (claimed_at is null or claimed_at < now() - interval '${LEASE}')
         order by created_at
         limit $1
         for update skip locked)
       returning s.id, s.user_id, s.source_table, s.source_id`,
      [limit],
    ),
  );
  let done = 0;
  for (const row of claimed.rows) {
    try {
      await processRow(pool, analyzer, log, row);
      done++;
    } catch (err) {
      // the row stays leased and is retried after LEASE; only ids are logged
      log.error({ err, userId: row.user_id, rowId: row.id }, 'sentiment row processing failed');
    }
  }
  return done;
}

// error_message is readable by the member (GET /v1/sentiment): never the analyzer's own message
const FAILED_MESSAGE = 'analysis failed';

// Consent + source check, shared by the pre-send check and the final write. `lock` takes FOR SHARE on the profile and the
// source row, so an opt-out or delete committing concurrently is either seen here or waits until our write is done.
async function currentText(tx: Tx, row: Claimed, lock: boolean): Promise<string | null> {
  const forShare = lock ? ' for share' : '';
  const p = await tx.query<{ enabled: boolean }>(`select sentiment_analysis_enabled as enabled from public.profiles where id = $1${forShare}`, [row.user_id]);
  if (p.rows[0]?.enabled === false) return null; // a missing profile counts as enabled, like the trigger
  const r = await tx.query<{ text: string | null }>(TEXT_SQL[row.source_table] + forShare, [row.source_id, row.user_id]);
  const t = r.rows[0]?.text;
  return t && t.trim() !== '' ? t : null;
}

const dropRow = (tx: Tx, id: string) => tx.query("delete from public.sentiment_analysis where id = $1 and status = 'pending'", [id]);

// Final write: consent and source are checked again in the same transaction, because the member may have opted out or
// deleted the record while the analyzer was running. Then nothing is stored and the row is dropped.
async function finish(pool: pg.Pool, row: Claimed, write: (tx: Tx) => Promise<unknown>): Promise<boolean> {
  return withService(pool, async (tx) => {
    if ((await currentText(tx, row, true)) === null) {
      await dropRow(tx, row.id);
      return false;
    }
    await write(tx);
    return true;
  });
}

async function processRow(pool: pg.Pool, analyzer: SentimentAnalyzer, log: Log, row: Claimed): Promise<void> {
  // 1) re-check consent and rebuild the text right before sending (short transaction)
  const text = await withService(pool, (tx) => currentText(tx, row, false));
  if (text === null) {
    // opted out, source deleted or text empty: nothing is sent and the row is dropped
    await withService(pool, (tx) => dropRow(tx, row.id));
    log.info({ userId: row.user_id, rowId: row.id }, 'sentiment row dropped (opted out, source gone or empty)');
    return;
  }
  // 2) network call, no DB connection held
  let result;
  try {
    result = await analyzer.analyze(text);
  } catch {
    const kept = await finish(pool, row, (tx) =>
      tx.query("update public.sentiment_analysis set status = 'failed', error_message = $2, claimed_at = null where id = $1 and status = 'pending'", [row.id, FAILED_MESSAGE]),
    );
    log.warn({ userId: row.user_id, rowId: row.id, kept }, 'sentiment analysis failed');
    return;
  }
  // 3) store (only if still consented and the source still exists)
  const stored = await finish(pool, row, (tx) =>
    tx.query(
      `update public.sentiment_analysis
       set status = 'completed', sentiment_score = $2, sentiment_magnitude = $3, entities = $4::jsonb, error_message = null, claimed_at = null
       where id = $1 and status = 'pending'`,
      [row.id, result.score, result.magnitude, JSON.stringify(result.entities)],
    ),
  );
  log.info({ userId: row.user_id, rowId: row.id }, stored ? 'sentiment analysis completed' : 'sentiment result discarded (opted out or source gone meanwhile)');
}

// Returns kickSentiment(): schedules one processPending run after the response (setImmediate). Calls made while a
// run is in progress collapse into a single follow-up run, so bursts never stack up. `drain()` resolves once every
// scheduled or running run has finished (graceful shutdown: drain before ending the pool).
export type Kicker = (() => void) & { drain(): Promise<void> };

export function createKicker(pool: pg.Pool, analyzer: SentimentAnalyzer, log: Log): Kicker {
  let running = false;
  let again = false;
  const scheduled = new Set<Promise<void>>();
  const run = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await processPending(pool, analyzer, log);
      } while (again);
    } catch (err) {
      log.error({ err }, 'sentiment kick failed');
    } finally {
      running = false;
    }
  };
  const kick = () => {
    const p: Promise<void> = new Promise<void>((resolve) => {
      setImmediate(() => void run().finally(resolve));
    }).finally(() => {
      scheduled.delete(p);
    });
    scheduled.add(p);
  };
  return Object.assign(kick, {
    async drain(): Promise<void> {
      while (scheduled.size > 0) await Promise.all([...scheduled]);
    },
  });
}
