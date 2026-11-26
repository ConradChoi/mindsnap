import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withService } from '../src/db/context.js';
import { FakeAnalyzer, disabledAnalyzer } from '../src/sentiment/analyzer.js';
import { GoogleNlAnalyzer } from '../src/sentiment/google-nl.js';
import { processPending } from '../src/sentiment/worker.js';
import { makeApp } from './helpers/app.js';
import { setupTestDb } from './helpers/db.js';
import { createUser } from './helpers/users.js';
import { bearer } from './helpers/data.js';
import { issueTokens } from '../src/auth/tokens.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
const U = '51111111-1111-4111-8111-111111111111';
const V = '52222222-2222-4222-8222-222222222222';
const logs: { level: string; obj: unknown; msg?: string }[] = [];
const log: any = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, (obj: unknown, msg?: string) => logs.push({ level: l, obj, msg })]));

beforeAll(async () => {
  t = await setupTestDb();
  await createUser(t.pool, U, 'u@example.com');
  await createUser(t.pool, V, 'v@example.com');
});
afterAll(() => t.close());
beforeEach(async () => {
  logs.length = 0;
  await t.adminPool.query('delete from public.sentiment_analysis');
  await t.adminPool.query('delete from public.snaps');
  await t.adminPool.query('delete from public.mood_records');
  await t.adminPool.query('delete from public.remember_today');
  await t.adminPool.query('update public.profiles set sentiment_analysis_enabled = true');
});

const q = (sql: string, p: unknown[] = []) => withService(t.pool, (tx) => tx.query(sql, p));
const snap = async (userId: string, note: string | null) => (await q('insert into public.snaps (user_id, title, note) values ($1, $2, $3) returning id', [userId, 't', note])).rows[0].id as string;
const rows = async (userId = U) => (await q('select * from public.sentiment_analysis where user_id = $1 order by created_at', [userId])).rows;
const setEnabled = (userId: string, v: boolean) => q('update public.profiles set sentiment_analysis_enabled = $2 where id = $1', [userId, v]);

describe('trigger rules (Review Focus 4)', () => {
  it('opted-out user saving a note creates no row, and re-enabling later does not send past records', async () => {
    await setEnabled(U, false);
    await snap(U, 'private');
    expect(await rows()).toEqual([]);
    await setEnabled(U, true);
    const fake = new FakeAnalyzer();
    expect(await processPending(t.pool, fake, log)).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it('a photo-only snap (no text) creates no row', async () => {
    await snap(U, null);
    await snap(U, '   ');
    expect(await rows()).toEqual([]);
  });
});

describe('processPending', () => {
  it('completed: stores score, magnitude and entities', async () => {
    const id = await snap(U, 'so happy');
    const fake = new FakeAnalyzer({ score: 0.8, magnitude: 1.5, entities: [{ name: 'x', type: 'OTHER', salience: 0.4 }] });
    expect(await processPending(t.pool, fake, log)).toBe(1);
    expect(fake.calls).toEqual(['so happy']);
    const [r] = await rows();
    expect(r).toMatchObject({ source_id: id, source_table: 'snap', status: 'completed', error_message: null });
    expect(r.sentiment_score).toBeCloseTo(0.8);
    expect(r.sentiment_magnitude).toBeCloseTo(1.5);
    expect(r.entities).toEqual([{ name: 'x', type: 'OTHER', salience: 0.4 }]);
  });

  it('builds the remember_today text with the same rule as the trigger migration', async () => {
    await q(
      `insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary)
       values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's')`,
      [U],
    );
    await q("insert into public.mood_records (user_id, mood_level, note) values ($1, 2, 'mood note')", [U]);
    const fake = new FakeAnalyzer();
    expect(await processPending(t.pool, fake, log)).toBe(2);
    expect(fake.calls.sort()).toEqual(['mood note', '기억에 남는 일: e\n이유: r\n원인: c\n개선할 점: i\n행동: a\n요약: s'].sort());
  });

  it('analyzer throws: failed with a fixed error_message, original record untouched', async () => {
    const id = await snap(U, 'will fail');
    const fake = new FakeAnalyzer({ throws: new Error('x'.repeat(300)) });
    expect(await processPending(t.pool, fake, log)).toBe(1);
    const [r] = await rows();
    expect(r.status).toBe('failed');
    // members can read error_message: a fixed text, never the analyzer's message
    expect(r.error_message).toBe('analysis failed');
    expect((await q('select note, deleted_at from public.snaps where id = $1', [id])).rows).toEqual([{ note: 'will fail', deleted_at: null }]);
    // a failed row is not retried
    expect(await processPending(t.pool, new FakeAnalyzer(), log)).toBe(0);
  });

  it('opt-out while the analyzer is running: the result is not stored, the row is deleted', async () => {
    await snap(U, 'changed my mind');
    const fake = new FakeAnalyzer({ score: 0.5, magnitude: 1, onCall: async () => void (await setEnabled(U, false)) });
    await processPending(t.pool, fake, log);
    expect(fake.calls).toEqual(['changed my mind']);
    expect(await rows()).toEqual([]);
  });

  it('source deleted while the analyzer is running: the result is not stored, the row is deleted', async () => {
    const id = await snap(U, 'bye');
    const fake = new FakeAnalyzer({ score: 0.5, onCall: async () => void (await q('delete from public.snaps where id = $1', [id])) });
    await processPending(t.pool, fake, log);
    expect(await rows()).toEqual([]);
  });

  it('opt-out while a failing analysis runs: no failed row is kept either', async () => {
    await snap(U, 'x');
    const fake = new FakeAnalyzer({ throws: new Error('boom'), onCall: async () => void (await setEnabled(U, false)) });
    await processPending(t.pool, fake, log);
    expect(await rows()).toEqual([]);
  });

  it('no documentSentiment from the analyzer: score and magnitude are stored as null, not 0', async () => {
    await snap(U, 'neutral?');
    await processPending(t.pool, new FakeAnalyzer({ score: null, magnitude: null }), log);
    const [r] = await rows();
    expect(r).toMatchObject({ status: 'completed', sentiment_score: null, sentiment_magnitude: null });
  });

  it('opt-out just before processing: analyzer never called, row deleted', async () => {
    await snap(U, 'secret');
    await setEnabled(U, false);
    const fake = new FakeAnalyzer();
    await processPending(t.pool, fake, log);
    expect(fake.calls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('source record deleted: row deleted, nothing sent', async () => {
    const id = await snap(U, 'gone');
    await q('delete from public.snaps where id = $1', [id]);
    const fake = new FakeAnalyzer();
    await processPending(t.pool, fake, log);
    expect(fake.calls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('source note blanked after the trigger: row deleted, nothing sent', async () => {
    const id = await snap(U, 'x');
    await q("update public.snaps set note = '  ' where id = $1", [id]);
    const fake = new FakeAnalyzer();
    await processPending(t.pool, fake, log);
    expect(fake.calls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('ignores rows older than 7 days and takes at most 20 per call', async () => {
    const old = await snap(U, 'old');
    await t.adminPool.query("update public.sentiment_analysis set created_at = now() - interval '8 days' where source_id = $1", [old]);
    for (let i = 0; i < 25; i++) await snap(U, `n${i}`);
    const fake = new FakeAnalyzer();
    expect(await processPending(t.pool, fake, log)).toBe(20);
    expect(fake.calls).not.toContain('old');
    expect(await processPending(t.pool, fake, log, { limit: 3 })).toBe(3);
    expect(await processPending(t.pool, fake, log)).toBe(2);
    expect((await rows()).filter((r) => r.status === 'pending').length).toBe(1); // the 8-day-old one
  });

  it('two concurrent calls call the analyzer once per row', async () => {
    for (let i = 0; i < 4; i++) await snap(U, `c${i}`);
    const fake = new FakeAnalyzer({ delayMs: 80 });
    const [a, b] = await Promise.all([processPending(t.pool, fake, log), processPending(t.pool, fake, log)]);
    expect(a + b).toBe(4);
    expect([...fake.calls].sort()).toEqual(['c0', 'c1', 'c2', 'c3']);
    expect((await rows()).every((r) => r.status === 'completed')).toBe(true);
  });

  it('holds no DB connection while the analyzer is running', async () => {
    await snap(U, 'slow');
    let busyDuringCall = -1;
    const fake = new FakeAnalyzer({ onCall: async () => { busyDuringCall = t.pool.totalCount - t.pool.idleCount; } });
    await processPending(t.pool, fake, log);
    expect(busyDuringCall).toBe(0);
  });

  it('a stale claim (crashed worker) is picked up again, a fresh claim is not', async () => {
    const id = await snap(U, 'claimed');
    await t.adminPool.query("update public.sentiment_analysis set claimed_at = now() where source_id = $1", [id]);
    const fake = new FakeAnalyzer();
    expect(await processPending(t.pool, fake, log)).toBe(0);
    await t.adminPool.query("update public.sentiment_analysis set claimed_at = now() - interval '1 hour' where source_id = $1", [id]);
    expect(await processPending(t.pool, fake, log)).toBe(1);
  });

  it('disabled analyzer (no API key): no-op, one warning, rows stay pending', async () => {
    await snap(U, 'a');
    const d = disabledAnalyzer();
    expect(await processPending(t.pool, d, log)).toBe(0);
    expect(await processPending(t.pool, d, log)).toBe(0);
    expect(logs.filter((l) => l.level === 'warn').length).toBe(1);
    expect((await rows())[0].status).toBe('pending');
  });

  it('logs only ids, never the text', async () => {
    await snap(U, 'TOP-SECRET-TEXT');
    const id = (await rows())[0].id;
    await processPending(t.pool, new FakeAnalyzer({ throws: new Error('boom') }), log);
    const s = JSON.stringify(logs);
    expect(s).not.toContain('TOP-SECRET-TEXT');
    expect(s).toContain(U);
    expect(s).toContain(id);
  });

  it('the read API does not expose claimed_at', async () => {
    await snap(U, 'a');
    const app = makeApp({ pool: t.pool });
    await app.ready();
    const tok = (await withService(t.pool, (tx) => issueTokens(tx, U, { accessTtlSeconds: 3600 }))).accessToken;
    const r = await app.inject({ url: '/v1/sentiment', headers: bearer(tok) });
    expect(r.json()[0]).not.toHaveProperty('claimed_at');
    await app.close();
  });
});

describe('kick from the create routes (per-app wiring)', () => {
  const waitFor = async (cond: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('timeout');
  };
  const token = async (id: string) => (await withService(t.pool, (tx) => issueTokens(tx, id, { accessTtlSeconds: 3600 }))).accessToken;

  it('creating a record processes it in the background, only with this app\'s analyzer', async () => {
    const fa = new FakeAnalyzer({ score: 0.1 });
    const fb = new FakeAnalyzer();
    const appA = makeApp({ pool: t.pool, analyzer: fa });
    const appB = makeApp({ pool: t.pool, analyzer: fb });
    await Promise.all([appA.ready(), appB.ready()]);
    const res = await appA.inject({ method: 'POST', url: '/v1/snaps', headers: bearer(await token(U)), payload: { title: 't', note: 'kick me' } });
    expect(res.statusCode).toBe(201);
    await waitFor(async () => (await rows())[0]?.status === 'completed');
    expect(fa.calls).toEqual(['kick me']);
    expect(fb.calls).toEqual([]);
    await Promise.all([appA.close(), appB.close()]);
  });

  it('an opted-out user creating a record triggers no analysis', async () => {
    await setEnabled(V, false);
    const fa = new FakeAnalyzer();
    const app = makeApp({ pool: t.pool, analyzer: fa });
    await app.ready();
    const tk = await token(V);
    for (const [url, payload] of [['/v1/snaps', { title: 't', note: 'n' }], ['/v1/mood-records', { mood_level: 3, note: 'n' }]] as const) {
      expect((await app.inject({ method: 'POST', url, headers: bearer(tk), payload })).statusCode).toBe(201);
    }
    await new Promise((r) => setTimeout(r, 150));
    expect(fa.calls).toEqual([]);
    expect(await rows(V)).toEqual([]);
    await app.close();
  });
});

describe('GoogleNlAnalyzer (injected fetch)', () => {
  const body = { documentSentiment: { score: -0.3, magnitude: 0.9 }, entities: [{ name: 'Seoul', type: 'LOCATION', salience: 0.7, mentions: [{}], metadata: {} }] };
  const okFetch = (captured: { url?: string; init?: any }): typeof fetch =>
    (async (url: any, init: any) => {
      captured.url = String(url);
      captured.init = init;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

  it('posts annotateText with the key in a header and maps the result', async () => {
    const cap: { url?: string; init?: any } = {};
    const out = await new GoogleNlAnalyzer('KEY123', okFetch(cap)).analyze('hello');
    expect(cap.url).toBe('https://language.googleapis.com/v1/documents:annotateText');
    expect(cap.url).not.toContain('KEY123');
    expect(cap.init.method).toBe('POST');
    expect(cap.init.headers['X-Goog-Api-Key']).toBe('KEY123');
    expect(JSON.parse(cap.init.body)).toEqual({
      document: { type: 'PLAIN_TEXT', content: 'hello', language: 'ko' },
      features: { extractDocumentSentiment: true, extractEntities: true },
      encodingType: 'UTF8',
    });
    expect(out).toEqual({ score: -0.3, magnitude: 0.9, entities: [{ name: 'Seoul', type: 'LOCATION', salience: 0.7 }] });
  });

  it('maps a missing documentSentiment to null, and a missing score inside it (proto3 omits 0) to 0', async () => {
    const reply = (b: unknown) => (async () => new Response(JSON.stringify(b), { status: 200 })) as typeof fetch;
    expect(await new GoogleNlAnalyzer('K', reply({ entities: [] })).analyze('x')).toEqual({ score: null, magnitude: null, entities: [] });
    expect(await new GoogleNlAnalyzer('K', reply({ documentSentiment: { magnitude: 0.4 } })).analyze('x')).toEqual({ score: 0, magnitude: 0.4, entities: [] });
  });

  it('http error and network error produce messages without the key or url', async () => {
    const bad = (async () => new Response('nope KEY123', { status: 429 })) as typeof fetch;
    await expect(new GoogleNlAnalyzer('KEY123', bad).analyze('x')).rejects.toThrow('Google API error (status 429)');
    const net = (async () => { throw new Error('getaddrinfo https://language.googleapis.com/?key=KEY123'); }) as typeof fetch;
    const err = await new GoogleNlAnalyzer('KEY123', net).analyze('x').catch((e) => e as Error);
    expect(err.message).not.toContain('KEY123');
  });
});
