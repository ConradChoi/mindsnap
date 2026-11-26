import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withService } from '../src/db/context.js';
import { purgeExpiredAuth, purgeFailedAnalyses, purgeTrash } from '../src/jobs/daily.js';
import { startScheduler } from '../src/jobs/scheduler.js';
import { MemoryStorage, type Storage } from '../src/storage/storage.js';
import { createKicker } from '../src/sentiment/worker.js';
import { FakeAnalyzer } from '../src/sentiment/analyzer.js';
import { setupTestDb } from './helpers/db.js';
import { createUser } from './helpers/users.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
const U = '61111111-1111-4111-8111-111111111111';
const V = '62222222-2222-4222-8222-222222222222';
const DAY = 86_400_000;
const NOW = new Date('2026-06-15T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const logs: { level: string; obj: any; msg?: string }[] = [];
const log: any = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, (obj: unknown, msg?: string) => logs.push({ level: l, obj, msg })]));
const q = (sql: string, p: unknown[] = []) => t.adminPool.query(sql, p);

beforeAll(async () => {
  t = await setupTestDb();
  await createUser(t.pool, U, 'u@example.com');
  await createUser(t.pool, V, 'v@example.com');
});
afterAll(() => t.close());
beforeEach(async () => {
  logs.length = 0;
  for (const tbl of ['public.sentiment_analysis', 'public.snaps', 'public.mood_records', 'public.remember_today', 'public.personality_test_results', 'auth.sessions', 'auth.oauth_states', 'auth.auth_codes', 'auth.email_tokens', 'auth.rate_events']) {
    await q(`delete from ${tbl}`);
  }
});

const count = async (tbl: string) => Number((await q(`select count(*)::int as n from ${tbl}`)).rows[0].n);

describe('purgeExpiredAuth', () => {
  it('removes expired rows of every auth table and keeps live ones', async () => {
    const sess = (h: string, refresh: Date) => q('insert into auth.sessions (user_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at) values ($1, $2, $3, $4, $5)', [U, `a${h}`, ago(100), `r${h}`, refresh]);
    await sess('old', ago(1));
    await sess('live', new Date(NOW.getTime() + DAY));
    const st = (h: string, exp: Date) => q("insert into auth.oauth_states (state_hash, provider, client, code_challenge, nonce, expires_at) values ($1, 'google', 'web', 'c', 'n', $2)", [h, exp]);
    await st('s-old', ago(1));
    await st('s-live', new Date(NOW.getTime() + 60_000));
    const code = (h: string, exp: Date) => q('insert into auth.auth_codes (code_hash, user_id, code_challenge, expires_at) values ($1, $2, $3, $4)', [h, U, 'c', exp]);
    await code('c-old', ago(1));
    await code('c-live', new Date(NOW.getTime() + 60_000));
    const tok = (h: string, exp: Date) => q("insert into auth.email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, 'recovery', $3)", [h, U, exp]);
    await tok('t-old', ago(1));
    await tok('t-live', new Date(NOW.getTime() + 60_000));
    const ev = (age: number) => q("insert into auth.rate_events (bucket, key, created_at) values ('b', 'k', $1)", [new Date(NOW.getTime() - age)]);
    await ev(26 * 3600_000);
    await ev(3600_000);

    const r = await purgeExpiredAuth(t.pool, NOW);
    expect(r).toEqual({ sessions: 1, oauthStates: 1, authCodes: 1, emailTokens: 1, rateEvents: 1 });
    for (const tbl of ['auth.sessions', 'auth.oauth_states', 'auth.auth_codes', 'auth.email_tokens', 'auth.rate_events']) expect(await count(tbl)).toBe(1);
    expect((await q('select refresh_hash from auth.sessions')).rows[0].refresh_hash).toBe('rlive');
  });
});

describe('purgeTrash', () => {
  const snap = async (userId: string, deleted: Date | null, image: string | null, audio: string | null) =>
    (await q('insert into public.snaps (user_id, title, image_path, audio_path, deleted_at) values ($1, $2, $3, $4, $5) returning id', [userId, 't', image, audio, deleted])).rows[0].id as string;
  const put = (s: MemoryStorage, k: string) => s.objects.set(k, { body: Buffer.from('x'), contentType: 'x/y' });

  it('hard-deletes snaps trashed 15 days ago with their files, keeps 13 days and live ones', async () => {
    const s = new MemoryStorage();
    const old = await snap(U, ago(15), `${U}/x/image.jpg`, `${U}/x/audio.m4a`);
    const recent = await snap(U, ago(13), `${U}/y/image.jpg`, null);
    const alive = await snap(U, null, `${U}/z/image.jpg`, null);
    for (const k of [`${U}/x/image.jpg`, `${U}/x/audio.m4a`, `${U}/y/image.jpg`, `${U}/z/image.jpg`]) put(s, k);
    await q("insert into public.sentiment_analysis (user_id, source_table, source_id, status) values ($1, 'snap', $2, 'completed')", [U, old]);

    expect(await purgeTrash(t.pool, s, log, NOW)).toBe(1);
    const left = (await q('select id from public.snaps')).rows.map((r) => r.id).sort();
    expect(left).toEqual([recent, alive].sort());
    expect([...s.objects.keys()].sort()).toEqual([`${U}/y/image.jpg`, `${U}/z/image.jpg`]);
    expect(await count('public.sentiment_analysis')).toBe(0);
  });

  it('purges mood_records, remember_today and personality results older than 14 days too', async () => {
    const s = new MemoryStorage();
    await q('insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2), ($1, 3, $3)', [U, ago(20), ago(2)]);
    await q("insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary, deleted_at) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's', $2), ($1, 3, 'e', 'r', 'c', 'i', 'a', 's', $3)", [U, ago(20), ago(2)]);
    await q("insert into public.personality_test_results (user_id, test_type, result_key, deleted_at) values ($1, 'shape', 'k', $2), ($1, 'shape', 'k', $3), ($1, 'shape', 'k', null)", [U, ago(20), ago(2)]);
    expect(await purgeTrash(t.pool, s, log, NOW)).toBe(3);
    expect(await count('public.mood_records')).toBe(1);
    expect(await count('public.remember_today')).toBe(1);
    expect(await count('public.personality_test_results')).toBe(2);
  });

  it('14-day boundary: exactly 14 days in the trash stays (still restorable), one second more is purged', async () => {
    const s = new MemoryStorage();
    const edge = new Date(NOW.getTime() - 14 * DAY);
    const over = new Date(edge.getTime() - 1000);
    await q('insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2), ($1, 3, $3)', [U, edge, over]);
    await q("insert into public.personality_test_results (user_id, test_type, result_key, deleted_at) values ($1, 'shape', 'k', $2), ($1, 'shape', 'k', $3)", [U, edge, over]);
    expect(await purgeTrash(t.pool, s, log, NOW)).toBe(2);
    expect((await q('select deleted_at from public.mood_records')).rows.map((r) => r.deleted_at.getTime())).toEqual([edge.getTime()]);
    expect((await q('select deleted_at from public.personality_test_results')).rows.map((r) => r.deleted_at.getTime())).toEqual([edge.getTime()]);
  });

  it('a row restored while its files were being deleted is not purged, and its analysis row survives', async () => {
    const mem = new MemoryStorage();
    const raced = await snap(U, ago(20), `${U}/r/image.jpg`, null);
    await q("insert into public.sentiment_analysis (user_id, source_table, source_id, status) values ($1, 'snap', $2, 'completed')", [U, raced]);
    const storage: Storage = {
      presignPut: mem.presignPut.bind(mem),
      presignGet: mem.presignGet.bind(mem),
      deletePrefix: mem.deletePrefix.bind(mem),
      list: mem.list.bind(mem),
      async delete(keys) {
        await q('update public.snaps set deleted_at = null where id = $1', [raced]); // the member restores it meanwhile
        return mem.delete(keys);
      },
    };
    expect(await purgeTrash(t.pool, storage, log, NOW)).toBe(0);
    expect(await count('public.snaps')).toBe(1);
    expect(await count('public.sentiment_analysis')).toBe(1);
  });

  it('keeps a row whose file deletion failed (retried next run) and still purges the others; logs ids only', async () => {
    const mem = new MemoryStorage();
    const bad = await snap(U, ago(20), `${U}/bad/image.jpg`, null);
    const good = await snap(V, ago(20), `${V}/good/image.jpg`, null);
    const storage: Storage = {
      presignPut: mem.presignPut.bind(mem),
      presignGet: mem.presignGet.bind(mem),
      deletePrefix: mem.deletePrefix.bind(mem),
      list: mem.list.bind(mem),
      async delete(keys) {
        if (keys.some((k) => k.includes('/bad/'))) throw new Error('boom secret-detail');
        return mem.delete(keys);
      },
    };
    expect(await purgeTrash(t.pool, storage, log, NOW)).toBe(1);
    expect((await q('select id from public.snaps')).rows.map((r) => r.id)).toEqual([bad]);
    const errs = logs.filter((l) => l.level === 'error');
    expect(errs).toHaveLength(1);
    expect(JSON.stringify(errs[0])).toContain(bad);
    expect(JSON.stringify(errs)).not.toContain('secret-detail');
    expect(JSON.stringify(errs)).not.toContain('bad/image');
    expect(JSON.stringify(errs)).not.toContain(good);
    // next run with a working store finishes it
    expect(await purgeTrash(t.pool, mem, log, NOW)).toBe(1);
    expect(await count('public.snaps')).toBe(0);
  });

  it('handles more rows than one batch', async () => {
    const s = new MemoryStorage();
    await q("insert into public.mood_records (user_id, mood_level, deleted_at) select $1, 3, $2 from generate_series(1, 450)", [U, ago(30)]);
    expect(await purgeTrash(t.pool, s, log, NOW)).toBe(450);
    expect(await count('public.mood_records')).toBe(0);
  });
});

describe('purgeFailedAnalyses', () => {
  it('deletes failed rows older than 30 days and pending rows older than 7 days (never processed), nothing else', async () => {
    const row = (st: string, age: number) => q("insert into public.sentiment_analysis (user_id, source_table, source_id, status, created_at) values ($1, 'snap', gen_random_uuid(), $2, $3)", [U, st, ago(age)]);
    await row('failed', 31);
    await row('failed', 29);
    await row('completed', 90);
    await row('pending', 3);
    await row('pending', 8);
    await row('pending', 6.9);
    expect(await purgeFailedAnalyses(t.pool, NOW)).toEqual({ failed: 1, stalePending: 1 });
    expect((await q('select status from public.sentiment_analysis order by status')).rows.map((r) => r.status)).toEqual(['completed', 'failed', 'pending', 'pending']);
  });
});

describe('startScheduler', () => {
  const mk = (now: () => Date, extra: Partial<Parameters<typeof startScheduler>[0]> = {}) => {
    const kick = Object.assign(vi.fn(), { drain: async () => {} });
    const storage = new MemoryStorage();
    const s = startScheduler({ pool: t.pool, storage, kick, log, now, intervalMs: 3_600_000, ...extra });
    return { s, kick };
  };
  const kst = (hhmm: string) => new Date(`2026-06-15T${hhmm}:00+09:00`);

  it('kicks sentiment every tick and runs each daily job once per KST day after its slot', async () => {
    await q("insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2)", [U, ago(20)]);
    await q("insert into public.sentiment_analysis (user_id, source_table, source_id, status, created_at) values ($1, 'snap', gen_random_uuid(), 'failed', $2)", [U, ago(40)]);
    let clock = kst('03:05');
    const { s, kick } = mk(() => clock);
    await s.tick();
    expect(kick).toHaveBeenCalledTimes(1);
    expect(await count('public.mood_records')).toBe(1); // 03:20 slot not reached
    clock = kst('03:25');
    await s.tick();
    expect(kick).toHaveBeenCalledTimes(2);
    expect(await count('public.mood_records')).toBe(0);
    expect(await count('public.sentiment_analysis')).toBe(1); // 03:30 not yet
    clock = kst('03:31');
    await s.tick();
    expect(await count('public.sentiment_analysis')).toBe(0);
    const done = logs.filter((l) => l.msg === 'job done').map((l) => l.obj.job);
    expect(done).toEqual(['auth_cleanup', 'trash_purge', 'orphan_media_sweep', 'failed_analysis_purge']);
    logs.length = 0;
    await s.tick();
    expect(logs.filter((l) => l.msg === 'job done')).toHaveLength(0); // same day: not again
    clock = new Date(clock.getTime() + DAY);
    await s.tick();
    expect(logs.filter((l) => l.msg === 'job done')).toHaveLength(4);
    await s.drain();
    s.stop();
  });

  it('a catch-up after a restart inside the DB backup window (03:38-04:08 KST) waits until the window is over', async () => {
    await q("insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2)", [U, ago(20)]);
    let clock = kst('03:38');
    const { s, kick } = mk(() => clock);
    await s.tick();
    clock = kst('04:07');
    await s.tick();
    expect(kick).toHaveBeenCalledTimes(2); // sentiment kicks are light and keep running
    expect(logs.filter((l) => l.msg === 'job done')).toHaveLength(0);
    expect(await count('public.mood_records')).toBe(1);
    clock = kst('04:08');
    await s.tick();
    expect(logs.filter((l) => l.msg === 'job done').map((l) => l.obj.job)).toEqual(['auth_cleanup', 'trash_purge', 'orphan_media_sweep', 'failed_analysis_purge']);
    expect(await count('public.mood_records')).toBe(0);
    await s.drain();
    s.stop();
  });

  it('a job whose turn comes after the window opened (long previous job) is deferred too', async () => {
    const times = [kst('03:37'), kst('03:39')];
    let i = 0;
    const { s } = mk(() => times[Math.min(i++, times.length - 1)]!);
    await s.tick();
    // the first job started at 03:37; by the time the next one would start the clock says 03:39
    expect(logs.filter((l) => l.msg === 'job done').map((l) => l.obj.job)).toEqual(['auth_cleanup']);
    await s.drain();
    s.stop();
  });

  it('a failing job is logged without values and does not block the next one', async () => {
    const storage = new MemoryStorage();
    await q('insert into public.snaps (user_id, title, image_path, deleted_at) values ($1, $2, $3, $4)', [U, 't', `${U}/q/image.jpg`, ago(20)]);
    const bad = new Error('secret-detail');
    const { s } = mk(() => kst('04:10'), { pool: { connect: async () => { throw bad; } } as any, storage });
    await s.tick();
    const errs = logs.filter((l) => l.level === 'error');
    expect(errs.length).toBe(4);
    expect(JSON.stringify(errs)).not.toContain('secret-detail');
    await s.drain();
    s.stop();
  });

  it('stop halts the timer and drain waits for an in-flight tick and kick', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      let drained = false;
      const kick = Object.assign(vi.fn(), { drain: async () => { await new Promise<void>((r) => (release = r)); drained = true; } });
      const s = startScheduler({ pool: t.pool, storage: new MemoryStorage(), kick, log, now: () => kst('01:00'), intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(kick).toHaveBeenCalledTimes(1);
      s.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(kick).toHaveBeenCalledTimes(1);
      const d = s.drain();
      await vi.advanceTimersByTimeAsync(10);
      expect(drained).toBe(false);
      release();
      await d;
      expect(drained).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kicker drain', () => {
  it('drain waits for a scheduled run that is still analyzing', async () => {
    const sid = (await q("insert into public.snaps (user_id, title, note) values ($1, 't', 'hello') returning id", [U])).rows[0].id;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const analyzer = new FakeAnalyzer({ onCall: () => gate });
    const kick = createKicker(t.pool, analyzer, log);
    kick();
    let drained = false;
    const d = kick.drain().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 100));
    expect(analyzer.calls).toHaveLength(1);
    expect(drained).toBe(false);
    release();
    await d;
    expect((await q('select status from public.sentiment_analysis where source_id = $1', [sid])).rows[0].status).toBe('completed');
  });
});
