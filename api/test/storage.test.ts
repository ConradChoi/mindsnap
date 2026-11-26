import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathOk } from '../src/data/records.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { createS3Client, S3Storage } from '../src/storage/s3.js';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const call = (url: string, token: string | null, payload?: unknown) =>
  c.app.inject({ method: 'POST', url, headers: token ? bearer(token) : {}, payload: payload as any });
const MB = 1024 * 1024;

async function snapOf(user: string): Promise<string> {
  return (await c.t.adminPool.query('insert into public.snaps (user_id, title) values ($1, $2) returning id', [user, 't'])).rows[0].id;
}

describe('POST /v1/media/upload-url', () => {
  it('needs a token', async () => {
    expect((await call('/v1/media/upload-url', null, {})).statusCode).toBe(401);
  });

  it('issues a signed PUT for an own snap with path in the snap layout', async () => {
    const id = await snapOf(A);
    const r = await call('/v1/media/upload-url', c.tokenA, { snapId: id, kind: 'image', contentType: 'image/jpeg', size: 1234 });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.path).toBe(`${A}/${id}/image.jpg`);
    expect(typeof b.url).toBe('string');
    expect(b.headers).toEqual({ 'Content-Type': 'image/jpeg', 'Content-Length': '1234' });
    // the snap path rule from Task 6 accepts what we hand out
    expect(pathOk(b.path, A, id, 'image')).toBe(true);
    const au = await call('/v1/media/upload-url', c.tokenA, { snapId: id, kind: 'audio', contentType: 'audio/mp4', size: 20 * MB });
    expect(au.statusCode).toBe(200);
    expect(au.json().path).toBe(`${A}/${id}/audio.m4a`);
  });

  it('rejects an 11MB photo, svg, mismatched kind, zero size and unknown fields with 400', async () => {
    const id = await snapOf(A);
    const bad = async (o: object) => (await call('/v1/media/upload-url', c.tokenA, { snapId: id, kind: 'image', contentType: 'image/png', size: 10, ...o })).statusCode;
    expect(await bad({ size: 11 * MB })).toBe(400);
    expect(await bad({ size: 10 * MB + 1 })).toBe(400);
    expect(await bad({ contentType: 'image/svg+xml' })).toBe(400);
    expect(await bad({ contentType: 'audio/mpeg' })).toBe(400);
    expect(await bad({ kind: 'audio', contentType: 'image/png' })).toBe(400);
    expect(await bad({ kind: 'audio', contentType: 'audio/wav', size: 20 * MB + 1 })).toBe(400);
    expect(await bad({ size: 0 })).toBe(400);
    expect(await bad({ size: 1.5 })).toBe(400);
    expect(await bad({ snapId: 'not-a-uuid' })).toBe(400);
    expect(await bad({ extra: 1 })).toBe(400);
  });

  it("answers 404 for another user's snap id", async () => {
    const idB = await snapOf(B);
    const body = { kind: 'image', contentType: 'image/png', size: 10 };
    expect((await call('/v1/media/upload-url', c.tokenA, { snapId: idB, ...body })).statusCode).toBe(404);
  });

  // Ruling R10: the app uploads first and inserts the snap afterwards (createSnap), so the row need not exist yet
  it('issues a signed PUT for a snap id that has no row yet, and the snap can then be created with that path', async () => {
    const id = '43333333-3333-4333-8333-33333333AAAA';
    const r = await call('/v1/media/upload-url', c.tokenA, { snapId: id, kind: 'image', contentType: 'image/png', size: 10 });
    expect(r.statusCode).toBe(200);
    const path = r.json().path;
    expect(path).toBe(`${A}/${id.toLowerCase()}/image.png`);
    const created = await call('/v1/snaps', c.tokenA, { id, title: 't', image_path: path });
    expect(created.statusCode).toBe(201);
    expect(created.json().image_path).toBe(path);
  });
});

describe('POST /v1/media/signed-urls', () => {
  const own = (n: string) => `${A}/43333333-3333-4333-8333-333333333333/${n}`;
  it('signs own paths', async () => {
    const r = await call('/v1/media/signed-urls', c.tokenA, { paths: [own('image.jpg'), own('audio.m4a')] });
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json().urls).sort()).toEqual([own('audio.m4a'), own('image.jpg')]);
  });
  it('403 when any path is not own, 400 on shape problems', async () => {
    const forbidden = async (paths: string[]) => (await call('/v1/media/signed-urls', c.tokenA, { paths })).statusCode;
    expect(await forbidden([own('image.jpg'), `${B}/43333333-3333-4333-8333-333333333333/image.jpg`])).toBe(403);
    expect(await forbidden([`${A}/../${B}/x/image.jpg`])).toBe(403);
    expect(await forbidden([`${A}/../image.jpg`])).toBe(403);
    expect(await forbidden([`${A}/43333333-3333-4333-8333-333333333333/../image.jpg`])).toBe(403);
    expect(await forbidden([`${A}/x/image.jpg`.replace('/x/', '/a b/')])).toBe(403);
    expect(await forbidden([`${A}x/y/image.jpg`])).toBe(403);
    expect(await forbidden([own('image.jpg') + '/more'])).toBe(403);
    expect(await forbidden([`${A}/`])).toBe(403);
    expect((await call('/v1/media/signed-urls', c.tokenA, { paths: [] })).statusCode).toBe(400);
    expect((await call('/v1/media/signed-urls', c.tokenA, { paths: Array.from({ length: 51 }, () => own('image.jpg')) })).statusCode).toBe(400);
    expect((await call('/v1/media/signed-urls', c.tokenA, { paths: Array.from({ length: 50 }, () => own('image.jpg')) })).statusCode).toBe(200);
    expect((await call('/v1/media/signed-urls', c.tokenA, { paths: [1] })).statusCode).toBe(400);
  });
});

describe('POST /v1/media/delete', () => {
  it('deletes own paths with 204 and refuses foreign ones without deleting anything', async () => {
    const st = (c.app.deps.storage as MemoryStorage);
    const mine = `${A}/43333333-3333-4333-8333-333333333333/image.jpg`;
    const theirs = `${B}/43333333-3333-4333-8333-333333333333/image.jpg`;
    st.objects.set(mine, { body: Buffer.alloc(1), contentType: 'image/jpeg' });
    st.objects.set(theirs, { body: Buffer.alloc(1), contentType: 'image/jpeg' });
    expect((await call('/v1/media/delete', c.tokenA, { paths: [mine, theirs] })).statusCode).toBe(403);
    expect(st.objects.has(mine)).toBe(true);
    const r = await call('/v1/media/delete', c.tokenA, { paths: [mine] });
    expect(r.statusCode).toBe(204);
    expect(st.objects.has(mine)).toBe(false);
    expect(st.objects.has(theirs)).toBe(true);
  });
});

describe('S3Storage (offline signing, fake credentials)', () => {
  const s3 = new S3Storage('test-bucket', 'ap-northeast-2', createS3Client('ap-northeast-2', { accessKeyId: 'AKIAFAKEFAKEFAKEFAKE', secretAccessKey: 'fakefakefakefakefakefakefakefakefakefake' }));
  it('presignPut signs content-length and content-type', async () => {
    const u = new URL(await s3.presignPut(`${A}/s/image.jpg`, 'image/jpeg', 1234, 300));
    const signed = (u.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
    expect(signed).toContain('content-length');
    expect(signed).toContain('content-type');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.pathname).toContain(`${A}/s/image.jpg`);
  });
  it('presignGet signs a GET with the given ttl', async () => {
    const u = new URL(await s3.presignGet(`${A}/s/image.jpg`, 3600));
    expect(u.searchParams.get('X-Amz-Expires')).toBe('3600');
  });
  const noChecksum = (u: URL) => [...u.searchParams.keys()].filter((k) => /checksum/i.test(k));
  afterEach(() => vi.unstubAllEnvs());
  it('presigned PUT carries no checksum params (factory client)', async () => {
    expect(noChecksum(new URL(await s3.presignPut(`${A}/s/image.jpg`, 'image/jpeg', 1234, 300)))).toEqual([]);
  });
  it('presigned PUT carries no checksum params with the production default client', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAFAKEFAKEFAKEFAKE');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'fakefakefakefakefakefakefakefakefakefake');
    const prod = new S3Storage('test-bucket', 'ap-northeast-2');
    const u = new URL(await prod.presignPut(`${A}/s/image.jpg`, 'image/jpeg', 1234, 300));
    expect(noChecksum(u)).toEqual([]);
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
  });
  it('deletePrefix only accepts <uuid>/', async () => {
    for (const bad of ['', 'a', 'a/', A, `${A}/x/`, `${A.slice(0, 35)}/`, `${A}/..`]) await expect(s3.deletePrefix(bad)).rejects.toThrow();
  });
});

describe('MemoryStorage', () => {
  it('deletePrefix removes only matching keys and returns the count', async () => {
    const m = new MemoryStorage();
    for (const k of [`${A}/a/image.jpg`, `${A}/b/audio.m4a`, `${B}/a/image.jpg`]) m.objects.set(k, { body: Buffer.alloc(0), contentType: 'x' });
    for (const bad of ['', 'u', 'u1/', A, `${A}/x/`]) await expect(m.deletePrefix(bad)).rejects.toThrow();
    expect(m.objects.size).toBe(3);
    expect(await m.deletePrefix(`${A}/`)).toBe(2);
    expect([...m.objects.keys()]).toEqual([`${B}/a/image.jpg`]);
    await m.delete([`${B}/a/image.jpg`, 'nope']);
    expect(m.objects.size).toBe(0);
  });
});

describe('Storage.list', () => {
  const collect = async (it: AsyncIterable<{ key: string; lastModified: Date }>) => {
    const out: { key: string; lastModified: Date }[] = [];
    for await (const o of it) out.push(o);
    return out;
  };

  it('MemoryStorage lists keys in key order with lastModified, optionally under a prefix', async () => {
    const m = new MemoryStorage();
    const t1 = new Date('2026-01-01T00:00:00Z');
    m.objects.set(`${B}/a/image.jpg`, { body: Buffer.alloc(0), contentType: 'x', lastModified: t1 });
    m.objects.set(`${A}/a/image.jpg`, { body: Buffer.alloc(0), contentType: 'x', lastModified: t1 });
    m.objects.set(`${A}/b/audio.m4a`, { body: Buffer.alloc(0), contentType: 'x' }); // no time given: counts as just written
    const all = await collect(m.list());
    expect(all.map((o) => o.key)).toEqual([`${A}/a/image.jpg`, `${A}/b/audio.m4a`, `${B}/a/image.jpg`].sort());
    expect(all.find((o) => o.key === `${A}/a/image.jpg`)!.lastModified).toEqual(t1);
    expect(all.find((o) => o.key === `${A}/b/audio.m4a`)!.lastModified.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await collect(m.list(`${B}/`))).map((o) => o.key)).toEqual([`${B}/a/image.jpg`]);
  });

  it('S3Storage pages through ListObjectsV2 with the continuation token', async () => {
    const t1 = new Date('2026-01-01T00:00:00Z');
    const sent: any[] = [];
    const pages = [
      { Contents: [{ Key: 'k1', LastModified: t1 }, { Key: 'k2', LastModified: t1 }], IsTruncated: true, NextContinuationToken: 'tok' },
      { Contents: [{ Key: 'k3' }], IsTruncated: false },
    ];
    const client = { send: async (cmd: any) => (sent.push(cmd.input), pages[sent.length - 1]) } as any;
    const s = new S3Storage('test-bucket', 'ap-northeast-2', client);
    const out = await collect(s.list('pre/'));
    expect(out.map((o) => o.key)).toEqual(['k1', 'k2', 'k3']);
    expect(out[0]!.lastModified).toEqual(t1);
    expect(out[2]!.lastModified.getTime()).toBeGreaterThan(Date.now() - 60_000); // missing time: treated as new (never swept)
    expect(sent).toEqual([
      { Bucket: 'test-bucket', Prefix: 'pre/', ContinuationToken: undefined },
      { Bucket: 'test-bucket', Prefix: 'pre/', ContinuationToken: 'tok' },
    ]);
  });

  it('S3Storage list propagates a listing error', async () => {
    const client = { send: async () => { throw new Error('denied'); } } as any;
    await expect(collect(new S3Storage('b', 'ap-northeast-2', client).list())).rejects.toThrow('denied');
  });
});
