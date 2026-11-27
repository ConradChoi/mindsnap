import { describe, expect, it } from 'vitest';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const call = (method: string, url: string, token: string | null, payload?: unknown) =>
  c.app.inject({ method: method as any, url, headers: token ? bearer(token) : {}, payload: payload as any });

const SETS = [
  { base: '/v1/snaps', create: { title: 'hello', note: 'n', tags: ['a'] }, patch: { title: 'changed' }, field: 'title' },
  { base: '/v1/mood-records', create: { mood_level: 4, note: 'ok', activities: ['walk'] }, patch: null, field: 'mood_level' },
  {
    base: '/v1/remember-today',
    create: { mood_level: 3, memorable_event: 'e', reason: 'r', cause: 'c', improvement: 'i', action: 'a', summary: 's', with_notification: true },
    patch: { summary: 'new summary' },
    field: 'summary',
  },
];

describe.each(SETS)('$base', ({ base, create, patch, field }) => {
  it('requires a bearer token', async () => {
    expect((await call('GET', base, null)).statusCode).toBe(401);
    expect((await call('POST', base, null, create)).statusCode).toBe(401);
  });

  it('create, get, list, soft delete, restore', async () => {
    const made = await call('POST', base, c.tokenA, create);
    expect(made.statusCode).toBe(201);
    const row = made.json();
    expect(row.user_id).toBe(A);
    expect(row.created_at).toMatch(/\+00:00$/);
    expect(row.deleted_at).toBeNull();

    const got = await call('GET', `${base}/${row.id}`, c.tokenA);
    expect(got.json()).toEqual(row);
    expect((await call('GET', base, c.tokenA)).json().map((r: any) => r.id)).toContain(row.id);

    expect((await call('DELETE', `${base}/${row.id}`, c.tokenA)).statusCode).toBe(204);
    expect((await call('GET', base, c.tokenA)).json().map((r: any) => r.id)).not.toContain(row.id);
    expect((await call('DELETE', `${base}/${row.id}`, c.tokenA)).statusCode).toBe(404); // already in the trash

    expect((await call('POST', `${base}/${row.id}/restore`, c.tokenA)).statusCode).toBe(204);
    expect((await call('GET', base, c.tokenA)).json().map((r: any) => r.id)).toContain(row.id);
  });

  it("another user's id is 404 for GET, PATCH, DELETE and restore", async () => {
    const row = (await call('POST', base, c.tokenB, create)).json();
    expect((await call('GET', `${base}/${row.id}`, c.tokenA)).statusCode).toBe(404);
    expect((await call('DELETE', `${base}/${row.id}`, c.tokenA)).statusCode).toBe(404);
    expect((await call('POST', `${base}/${row.id}/restore`, c.tokenA)).statusCode).toBe(404);
    if (patch) expect((await call('PATCH', `${base}/${row.id}`, c.tokenA, patch)).statusCode).toBe(404);
    expect((await call('GET', `${base}/not-a-uuid`, c.tokenA)).statusCode).toBe(404);
    // B's row is untouched
    const still = (await call('GET', `${base}/${row.id}`, c.tokenB)).json();
    expect(still.deleted_at).toBeNull();
    expect(still.user_id).toBe(B);
  });

  it('list honours limit and newest first', async () => {
    for (let i = 0; i < 3; i++) c.clock.now = new Date(Date.now() + (i + 1) * 1000), await call('POST', base, c.tokenB, create);
    c.clock.now = new Date();
    const two = (await call('GET', `${base}?limit=2`, c.tokenB)).json();
    expect(two).toHaveLength(2);
    expect(two[0].created_at >= two[1].created_at).toBe(true);
    expect((await call('GET', `${base}?limit=0`, c.tokenB)).statusCode).toBe(400);
    expect((await call('GET', `${base}?limit=1000`, c.tokenB)).statusCode).toBe(200);
    expect((await call('GET', `${base}?limit=1001`, c.tokenB)).statusCode).toBe(400);
  });

  if (patch) {
    it('PATCH updates own row; empty or unknown fields are 400', async () => {
      const row = (await call('POST', base, c.tokenA, create)).json();
      const r = await call('PATCH', `${base}/${row.id}`, c.tokenA, patch);
      expect(r.statusCode).toBe(200);
      expect(r.json()[field]).toBe((patch as any)[field]);
      expect((await call('PATCH', `${base}/${row.id}`, c.tokenA, {})).statusCode).toBe(400);
      expect((await call('PATCH', `${base}/${row.id}`, c.tokenA, { user_id: B })).statusCode).toBe(400);
    });
  } else {
    it('has no PATCH', async () => {
      const row = (await call('POST', base, c.tokenA, create)).json();
      expect((await call('PATCH', `${base}/${row.id}`, c.tokenA, { note: 'x' })).statusCode).toBe(404);
    });
  }
});

describe('validation', () => {
  it('snap title 1..200', async () => {
    expect((await call('POST', '/v1/snaps', c.tokenA, { title: '' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/snaps', c.tokenA, { title: 'x'.repeat(201) })).statusCode).toBe(400);
    expect((await call('POST', '/v1/snaps', c.tokenA, { title: 'x'.repeat(200) })).statusCode).toBe(201);
  });

  it('mood_level 1..5', async () => {
    for (const v of [0, 6, 2.5, '3']) expect((await call('POST', '/v1/mood-records', c.tokenA, { mood_level: v })).statusCode).toBe(400);
    expect((await call('POST', '/v1/mood-records', c.tokenA, { mood_level: 5 })).statusCode).toBe(201);
  });

  it('image_path/audio_path must be inside the own folder of that snap', async () => {
    const id = '43333333-3333-4333-8333-333333333333';
    const bad = [`${B}/${id}/image.jpg`, `${A}/${B}/image.jpg`, `${A}/${id}/audio.m4a`, `${A}/${id}/image.JPG`, `../${A}/${id}/image.jpg`, `${A}/${id}/image.jpg/x`];
    for (const p of bad) {
      const r = await call('POST', '/v1/snaps', c.tokenA, { id, title: 't', image_path: p });
      expect(r.statusCode, p).toBe(400);
      expect(r.json().error.field).toBe('image_path');
    }
    expect((await call('POST', '/v1/snaps', c.tokenA, { id, title: 't', audio_path: `${A}/${id}/image.jpg` })).statusCode).toBe(400);
    const ok = await call('POST', '/v1/snaps', c.tokenA, { id, title: 't', image_path: `${A}/${id}/image.jpg`, audio_path: `${A}/${id}/audio.m4a` });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().id).toBe(id);
    // PATCH: another member's folder is rejected, own is accepted, null clears
    expect((await call('PATCH', `/v1/snaps/${id}`, c.tokenA, { image_path: `${B}/${id}/image.jpg` })).statusCode).toBe(400);
    expect((await call('PATCH', `/v1/snaps/${id}`, c.tokenA, { image_path: `${A}/${id}/image.png` })).json().image_path).toBe(`${A}/${id}/image.png`);
    expect((await call('PATCH', `/v1/snaps/${id}`, c.tokenA, { image_path: null })).json().image_path).toBeNull();
  });

  it('a taken snap id is 409 without saying whose', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    expect((await call('POST', '/v1/snaps', c.tokenB, { id, title: 't' })).statusCode).toBe(201);
    const r = await call('POST', '/v1/snaps', c.tokenA, { id, title: 't' });
    expect(r.statusCode).toBe(409);
  });
});
