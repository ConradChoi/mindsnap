import type pg from 'pg';
import type { Storage } from '../storage/storage.js';
import { purgeExpiredAuth, purgeFailedAnalyses, purgeTrash, sweepOrphanMedia } from './daily.js';

export type SchedulerLog = { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
export type Kick = (() => void) & { drain(): Promise<void> };

const KST_OFFSET_MS = 9 * 3600_000;

// ylia-pg-01 backup window in KST minutes of the day: [03:38, 04:08)
export const BACKUP_WINDOW = { start: 3 * 60 + 38, end: 4 * 60 + 8 } as const;

// Daily slots in KST, all before the ylia-pg-01 backup window (03:38-04:08).
export const DAILY_JOBS = [
  { name: 'auth_cleanup', minuteOfDay: 3 * 60 + 10 },
  { name: 'trash_purge', minuteOfDay: 3 * 60 + 20 },
  { name: 'orphan_media_sweep', minuteOfDay: 3 * 60 + 25 },
  { name: 'failed_analysis_purge', minuteOfDay: 3 * 60 + 30 },
] as const;

type Opts = { pool: pg.Pool; storage: Storage; kick: Kick; log: SchedulerLog; now?: () => Date; intervalMs?: number };

// Every tick (default 60 s): kick the sentiment runner (the same non-overlapping runner the record routes use, so there is never
// a second concurrent worker), then run each daily job once per KST day once its slot has passed. A restart after a slot
// catches up once (the jobs are idempotent), but never inside the backup window: it waits until 04:08. A job failure is logged by name/code only and does not stop the other jobs.
export function startScheduler(opts: Opts): { stop(): void; tick(): Promise<void>; drain(): Promise<void> } {
  const { pool, storage, kick, log } = opts;
  const now = opts.now ?? (() => new Date());
  const doneOn = new Map<string, string>();
  let inflight: Promise<void> | null = null;
  let stopped = false;

  async function runJob(name: (typeof DAILY_JOBS)[number]['name'], at: Date): Promise<object> {
    switch (name) {
      case 'auth_cleanup':
        return purgeExpiredAuth(pool, at);
      case 'trash_purge':
        return { purged: await purgeTrash(pool, storage, log, at) };
      case 'orphan_media_sweep':
        return sweepOrphanMedia(pool, storage, log, at);
      case 'failed_analysis_purge':
        return purgeFailedAnalyses(pool, at);
    }
  }

  async function runDaily(): Promise<void> {
    for (const { name, minuteOfDay: slot } of DAILY_JOBS) {
      // the clock is read per job: a long earlier job can push a later one into the backup window
      const at = now();
      const kst = new Date(at.getTime() + KST_OFFSET_MS);
      const date = kst.toISOString().slice(0, 10);
      const minuteOfDay = kst.getUTCHours() * 60 + kst.getUTCMinutes();
      if (minuteOfDay < slot || doneOn.get(name) === date) continue;
      // a catch-up (restart after the slot, or a job delayed by the one before it) never starts during the DB backup;
      // it is not marked done, so the first tick after the window runs it
      if (minuteOfDay >= BACKUP_WINDOW.start && minuteOfDay < BACKUP_WINDOW.end) continue;
      try {
        const result = await runJob(name, at);
        doneOn.set(name, date);
        log.info({ job: name, ...result }, 'job done');
      } catch (err) {
        const e = err as { name?: unknown; code?: unknown };
        log.error({ job: name, errName: String(e?.name ?? 'Error'), code: e?.code }, 'job failed');
      }
    }
  }

  function tick(): Promise<void> {
    if (!stopped) kick();
    if (inflight) return inflight; // a long daily run must not overlap itself
    inflight = runDaily().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  const timer = setInterval(() => void tick(), opts.intervalMs ?? 60_000);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    tick,
    async drain() {
      await inflight;
      await kick.drain();
    },
  };
}
