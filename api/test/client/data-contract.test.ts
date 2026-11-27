import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../../src/auth/passwords.js';
import { MemoryStorage } from '../../src/storage/storage.js';
import { createApiClient } from '../../../lib/api/client';
import { loginWithPassword } from '../../../lib/api/auth-api';
import { setApiForTests } from '../../../lib/api/instance';
import { createMemorySessionStore } from '../../../lib/api/session';
import {
  canChangeNickname,
  createMoodRecord,
  createPersonalityTestResult,
  createRememberToday,
  createSnap,
  deleteMoodRecord,
  deleteRememberToday,
  deleteSnap,
  getMoodRecord,
  getMoodRecords,
  getPersonalityTestContent,
  getPersonalityTestResultById,
  getPersonalityTestResults,
  getRememberToday,
  getSentimentAnalysisPreference,
  getSnap,
  getSnaps,
  getTrashItems,
  restoreTrashItem,
  updateSentimentAnalysisPreference,
  updateUserNickname,
} from '../../../lib/data-service';
import { injectFetch } from '../helpers/inject-fetch.js';
import { makeApp, testConfig } from '../helpers/app.js';
import { setupTestDb } from '../helpers/db.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
let app: FastifyInstance;
let storage: MemoryStorage;
let n = 0;
const PW = 'correct-horse';
const BASE = 'https://api.test';

type Call = { method: string; url: string; body?: unknown };
let apiCalls: Call[] = [];
let puts: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];

beforeAll(async () => {
  t = await setupTestDb();
  storage = new MemoryStorage();
  app = makeApp({ pool: t.pool, storage, config: testConfig({ apiOrigin: BASE }) });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.close();
});
afterEach(() => {
  setApiForTests(null);
  vi.unstubAllGlobals();
});

// signs a fresh user in and wires getApi() to the real app; PUTs to memory:// URLs go to a recording fake
async function member() {
  const email = `d${++n}@example.com`;
  const r = await t.adminPool.query('insert into auth.users (email, encrypted_password, email_confirmed_at) values ($1, $2, now()) returning id', [email, await hashPassword(PW)]);
  const id = r.rows[0].id as string;
  await t.adminPool.query('insert into auth.identities (user_id, provider, provider_id, email) values ($1, $2, $3, $4)', [id, 'email', `email-${id}`, email]);
  return { id, email };
}
async function useUser(u: { email: string }) {
  const inject = injectFetch(app);
  const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    apiCalls.push({ method: (init?.method ?? 'GET').toUpperCase(), url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    return inject(input, init);
  }) as typeof fetch;
  const client = createApiClient({ baseUrl: BASE, fetch: spy, store: createMemorySessionStore() });
  await loginWithPassword(client, u.email, PW);
  setApiForTests(client);
  apiCalls = [];
  puts = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    puts.push({ url: String(input), method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body });
    return new Response(null, { status: 200 });
  });
}

describe('data service contract', () => {
  it('create snap with image', async () => {
    const u = await member();
    await useUser(u);
    const blob = new Blob(['abc'], { type: '' });
    const snap = await createSnap({ userId: u.id, title: 'hello', note: 'n', tags: ['x'], imageFile: blob });

    const uploadReq = apiCalls.find((c) => c.url.endsWith('/v1/media/upload-url'))!;
    expect(uploadReq.body).toMatchObject({ kind: 'image', contentType: 'image/jpeg', size: 3 });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.method).toBe('PUT');
    expect(puts[0]!.headers['content-type']).toBe('image/jpeg');
    expect(puts[0]!.headers['content-length']).toBeUndefined();
    expect(puts[0]!.url).toContain(`memory://put/${u.id}/${snap.id}/image.jpg`);

    const row = (await t.adminPool.query('select image_path from public.snaps where id = $1', [snap.id])).rows[0];
    expect(row.image_path).toBe(`${u.id}/${snap.id}/image.jpg`);
    expect(snap.imageUrl).toBeTruthy();
    const log = await t.adminPool.query("select details from public.activity_log where user_id = $1 and action = 'create_snap'", [u.id]);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0].details).toMatchObject({ snapId: snap.id, hasImage: true, hasAudio: false });
  });

  it('audio MIME with codecs parameter is normalised in both requests', async () => {
    const u = await member();
    await useUser(u);
    const snap = await createSnap({ userId: u.id, title: 'a', audioFile: new Blob(['abc'], { type: 'Audio/WebM;codecs=opus' }) });
    const uploadReq = apiCalls.find((c) => c.url.endsWith('/v1/media/upload-url'))!;
    expect(uploadReq.body).toMatchObject({ kind: 'audio', contentType: 'audio/webm' });
    expect(puts[0]!.headers['content-type']).toBe('audio/webm');
    const row = (await t.adminPool.query('select audio_path from public.snaps where id = $1', [snap.id])).rows[0];
    expect(row.audio_path).toBe(`${u.id}/${snap.id}/audio.webm`);
  });

  it('audio/aac saves with .aac', async () => {
    const u = await member();
    await useUser(u);
    const snap = await createSnap({ userId: u.id, title: 'a', audioFile: new Blob(['abc'], { type: 'audio/aac' }) });
    const row = (await t.adminPool.query('select audio_path from public.snaps where id = $1', [snap.id])).rows[0];
    expect(row.audio_path).toBe(`${u.id}/${snap.id}/audio.aac`);
  });

  it('upload failure throws', async () => {
    const u = await member();
    await useUser(u);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }));
    await expect(createSnap({ userId: u.id, title: 't', imageFile: new Blob(['a'], { type: 'image/png' }) })).rejects.toThrow('파일 업로드에 실패했습니다.');
  });

  it('lists map rows', async () => {
    const u = await member();
    await useUser(u);
    await createSnap({ userId: u.id, title: 's' });
    await createMoodRecord({ userId: u.id, mood: 3, note: 'm' });
    await createRememberToday({ userId: u.id, mood: 4, memorableEvent: 'e', reason: 'r', cause: 'c', improvement: 'i', action: 'a', summary: 'sum', withNotification: false });
    const [snaps, moods, rems] = [await getSnaps(u.id, 1000), await getMoodRecords(u.id, 1000), await getRememberToday(u.id, 1000)];
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.createdAt).toBeInstanceOf(Date);
    expect(moods).toHaveLength(1);
    expect(moods[0]!.createdAt).toBeInstanceOf(Date);
    expect(rems).toHaveLength(1);
    expect(rems[0]!.createdAt).toBeInstanceOf(Date);
    expect(apiCalls.some((c) => c.url.includes('/v1/snaps?limit=1000'))).toBe(true);
    expect((await getMoodRecord(moods[0]!.id))?.id).toBe(moods[0]!.id);
  });

  it('signed urls batched', async () => {
    const u = await member();
    await useUser(u);
    for (let i = 0; i < 30; i++) await createSnap({ userId: u.id, title: `s${i}`, imageFile: new Blob(['a'], { type: 'image/png' }), audioFile: i < 25 ? new Blob(['b'], { type: 'audio/webm' }) : null });
    apiCalls = [];
    const snaps = await getSnaps(u.id, 100);
    expect(snaps).toHaveLength(30);
    expect(snaps.every((s) => !!s.imageUrl)).toBe(true);
    const signed = apiCalls.filter((c) => c.url.endsWith('/v1/media/signed-urls'));
    expect(signed).toHaveLength(2); // 55 paths -> 50 + 5
    expect((signed[0]!.body as { paths: string[] }).paths).toHaveLength(50);
  });

  it('trash and restore', async () => {
    const u = await member();
    await useUser(u);
    const snap = await createSnap({ userId: u.id, title: 'gone' });
    const mood = await createMoodRecord({ userId: u.id, mood: 2 });
    const rem = await createRememberToday({ userId: u.id, mood: 4, memorableEvent: 'e', reason: 'r', cause: 'c', improvement: 'i', action: 'a', summary: 'sum', withNotification: false });
    await deleteSnap(snap.id, u.id);
    await deleteMoodRecord(mood.id, u.id);
    await deleteRememberToday(rem.id, u.id);
    expect(await getSnaps(u.id)).toHaveLength(0);
    const trash = await getTrashItems(u.id);
    expect(trash.map((x) => x.type).sort()).toEqual(['mood', 'remember', 'snap']);
    expect(trash[0]!.deletedAt).toBeInstanceOf(Date);
    for (const item of trash) await restoreTrashItem(item.type, item.id, u.id);
    expect(await getSnaps(u.id)).toHaveLength(1);
    expect(await getMoodRecords(u.id)).toHaveLength(1);
    expect(await getRememberToday(u.id)).toHaveLength(1);
    expect(await getTrashItems(u.id)).toHaveLength(0);
  });

  it("other user's id", async () => {
    const a = await member();
    await useUser(a);
    const snap = await createSnap({ userId: a.id, title: 'mine' });
    const b = await member();
    await useUser(b);
    expect(await getSnap(snap.id)).toBeNull();
  });

  it('nickname cooldown', async () => {
    const u = await member();
    await useUser(u);
    expect((await canChangeNickname(u.id)).canChange).toBe(true);
    const first = await updateUserNickname(u.id, '새닉네임');
    expect(first.success).toBe(true);
    const c = await canChangeNickname(u.id);
    expect(c).toMatchObject({ canChange: false, daysRemaining: 30 });
    const second = await updateUserNickname(u.id, '또바꿈');
    expect(second.success).toBe(false);
    expect(second.error).toContain('30일');
  });

  it('sentiment preference', async () => {
    const u = await member();
    await useUser(u);
    expect(await getSentimentAnalysisPreference(u.id)).toBe(true);
    await updateSentimentAnalysisPreference(u.id, false);
    expect(await getSentimentAnalysisPreference(u.id)).toBe(false);
  });

  it('personality', async () => {
    const u = await member();
    await useUser(u);
    await t.adminPool.query(`insert into public.personality_test_content (test_type, content_key, content) values ('shape', 'circle', '{"title":"c"}') on conflict do nothing`);
    const content = await getPersonalityTestContent('shape');
    expect(content.circle).toEqual({ title: 'c' });
    const res = await createPersonalityTestResult({ userId: u.id, testType: 'shape', input: { a: 1 }, resultKey: 'circle' });
    expect(res.createdAt).toBeInstanceOf(Date);
    expect((await getPersonalityTestResultById(res.id))?.resultKey).toBe('circle');
    expect(await getPersonalityTestResults(u.id, 'shape')).toHaveLength(1);
    expect(await getPersonalityTestResultById('00000000-0000-4000-8000-000000000000')).toBeNull();
  });
});
