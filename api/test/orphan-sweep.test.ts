import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepOrphanMedia } from '../src/jobs/daily.js';
import { MemoryStorage, type Storage } from '../src/storage/storage.js';
import { setupTestDb } from './helpers/db.js';
import { createUser } from './helpers/users.js';

let t: Awaited<ReturnType<typeof setupTestDb>>;
const U = '71111111-1111-4111-8111-111111111111';
const V = '72222222-2222-4222-8222-222222222222';
const GONE = '7fffffff-ffff-4fff-8fff-ffffffffffff'; // never in auth.users
const S1 = '73333333-3333-4333-8333-333333333333';
const S2 = '74444444-4444-4444-8444-444444444444';
const S3 = '75555555-5555-4555-8555-555555555555';
const HOUR = 3_600_000;
const NOW = new Date('2026-06-15T18:25:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);
const logs: { level: string; obj: any; msg?: string }[] = [];
const log: any = Object.fromEntries(['info', 'warn', 'error'].map((l) => [l, (obj: unknown, msg?: string) => logs.push({ level: l, obj, msg })]));
const q = (sql: string, p: unknown[] = []) => t.adminPool.query(sql, p);
const put = (s: MemoryStorage, key: string, age: number) => s.objects.set(key, { body: Buffer.from('x'), contentType: 'x/y', lastModified: hoursAgo(age) });
const keys = (s: MemoryStorage) => [...s.objects.keys()].sort();

beforeAll(async () => {
  t = await setupTestDb();
  await createUser(t.pool, U, 'u@example.com');
  await createUser(t.pool, V, 'v@example.com');
});
afterAll(() => t.close());
beforeEach(async () => {
  logs.length = 0;
  await q('delete from public.snaps');
});

describe('sweepOrphanMedia', () => {
  it('deletes folders of users that no longer exist and snap folders without a snap row once all their files are older than 24h', async () => {
    const s = new MemoryStorage();
    await q('insert into public.snaps (id, user_id, title, image_path) values ($1, $2, $3, $4)', [S1, U, 't', `${U}/${S1}/image.jpg`]);
    await q('insert into public.snaps (id, user_id, title, deleted_at) values ($1, $2, $3, $4)', [S3, U, 't', hoursAgo(100)]); // trashed rows still own their files
    put(s, `${U}/${S1}/image.jpg`, 100); // live snap: kept
    put(s, `${U}/${S3}/audio.m4a`, 100); // trashed snap: kept (trash purge owns it)
    put(s, `${U}/${S2}/image.jpg`, 25); // never-created snap, old: swept
    put(s, `${U}/${S2}/audio.m4a`, 30);
    put(s, `${V}/${S2}/image.jpg`, 1); // never-created snap, fresh (app may still insert): kept
    put(s, `${V}/${S1}/image.jpg`, 48); // S1 belongs to U, so V's folder for that id is an orphan: swept
    put(s, `${GONE}/${S1}/image.jpg`, 48); // user deleted: swept
    put(s, `${GONE}/x.txt`, 48);
    put(s, `${U}/.emptyFolderPlaceholder`, 100); // not the snap layout under a live user: left alone
    put(s, 'not-a-user/file.jpg', 100); // not a user folder at all: left alone

    const r = await sweepOrphanMedia(t.pool, s, log, NOW);
    expect(r).toEqual({ listed: 10, deleted: 5 });
    expect(keys(s)).toEqual([`${U}/${S1}/image.jpg`, `${U}/${S3}/audio.m4a`, `${U}/.emptyFolderPlaceholder`, `${V}/${S2}/image.jpg`, 'not-a-user/file.jpg'].sort());
    expect(JSON.stringify(logs)).not.toContain('example.com');
  });

  it('keeps a whole folder while any file in it is younger than 24h (user folder or snap folder)', async () => {
    const s = new MemoryStorage();
    put(s, `${U}/${S2}/image.jpg`, 50);
    put(s, `${U}/${S2}/audio.m4a`, 23);
    put(s, `${GONE}/${S1}/image.jpg`, 50);
    put(s, `${GONE}/${S2}/image.jpg`, 2);
    expect(await sweepOrphanMedia(t.pool, s, log, NOW)).toEqual({ listed: 4, deleted: 0 });
    expect(s.objects.size).toBe(4);
  });

  it('deletes nothing when listing fails part way', async () => {
    const mem = new MemoryStorage();
    put(mem, `${GONE}/${S1}/image.jpg`, 50);
    const deleted: string[] = [];
    const storage: Storage = {
      presignPut: mem.presignPut.bind(mem),
      presignGet: mem.presignGet.bind(mem),
      deletePrefix: mem.deletePrefix.bind(mem),
      async delete(k) {
        deleted.push(...k);
      },
      async *list() {
        yield { key: `${GONE}/${S1}/image.jpg`, lastModified: hoursAgo(50) };
        throw new Error('list denied secret-detail');
      },
    };
    await expect(sweepOrphanMedia(t.pool, storage, log, NOW)).rejects.toThrow();
    expect(deleted).toEqual([]);
  });

  it('deletes nothing when the DB lookup fails', async () => {
    const s = new MemoryStorage();
    put(s, `${GONE}/${S1}/image.jpg`, 50);
    const broken = { connect: async () => { throw new Error('db down'); } } as any;
    await expect(sweepOrphanMedia(broken, s, log, NOW)).rejects.toThrow();
    expect(s.objects.size).toBe(1);
  });

  it('refuses to delete a large share of the bucket (wrong DB / empty auth.users safety stop)', async () => {
    const s = new MemoryStorage();
    for (let i = 0; i < 150; i++) put(s, `${GONE}/${S1}/f${i}.jpg`, 50);
    for (let i = 0; i < 10; i++) put(s, `${U}/${S1}/f${i}.jpg`, 50);
    await q('insert into public.snaps (id, user_id, title) values ($1, $2, $3)', [S1, U, 't']);
    const r = await sweepOrphanMedia(t.pool, s, log, NOW);
    expect(r).toEqual({ listed: 160, deleted: 0 });
    expect(s.objects.size).toBe(160);
    expect(logs.some((l) => l.level === 'error' && /refused/.test(l.msg ?? ''))).toBe(true);
  });

  it('a failed delete batch is logged with counts only and the run goes on', async () => {
    const mem = new MemoryStorage();
    put(mem, `${GONE}/${S1}/image.jpg`, 50);
    put(mem, `${U}/${S2}/image.jpg`, 50);
    const storage: Storage = {
      presignPut: mem.presignPut.bind(mem),
      presignGet: mem.presignGet.bind(mem),
      deletePrefix: mem.deletePrefix.bind(mem),
      list: mem.list.bind(mem),
      async delete(k) {
        if (k.some((x) => x.startsWith(GONE))) throw new Error('boom secret-detail');
        return mem.delete(k);
      },
    };
    expect(await sweepOrphanMedia(t.pool, storage, log, NOW)).toEqual({ listed: 2, deleted: 1 });
    expect(keys(mem)).toEqual([`${GONE}/${S1}/image.jpg`]);
    const errs = logs.filter((l) => l.level === 'error');
    expect(errs).toHaveLength(1);
    expect(JSON.stringify(errs)).not.toContain('secret-detail');
    expect(JSON.stringify(errs)).not.toContain('image.jpg');
  });
});
