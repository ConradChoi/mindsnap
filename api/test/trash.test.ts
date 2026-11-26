import { describe, expect, it } from 'vitest';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const call = (method: string, url: string, token: string | null, payload?: unknown) =>
  c.app.inject({ method: method as any, url, headers: token ? bearer(token) : {}, payload: payload as any });
const DAY = 86_400_000;

describe('trash', () => {
  it('needs a token', async () => {
    expect((await call('GET', '/v1/trash', null)).statusCode).toBe(401);
  });

  it('lists own deleted items from the last 14 days, newest deletion first, and drops older ones', async () => {
    const now = Date.now();
    const q = c.t.adminPool;
    const snap = (u: string, title: string, deleted: string | null) => q.query('insert into public.snaps (user_id, title, deleted_at) values ($1, $2, $3) returning id', [u, title, deleted]);
    const inDays = (d: number) => new Date(now - d * DAY).toISOString();
    const s1 = (await snap(A, 'two days', inDays(2))).rows[0].id;
    const s2 = (await snap(A, 'thirteen days', inDays(13))).rows[0].id;
    await snap(A, 'fifteen days', inDays(15));
    await snap(A, 'alive', null);
    await snap(B, 'not mine', inDays(1));
    const m1 = (await q.query('insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2) returning id', [A, inDays(1)])).rows[0].id;
    await q.query('insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2)', [A, inDays(20)]);
    const r1 = (
      await q.query(
        "insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary, deleted_at) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's', $2) returning id",
        [A, inDays(5)],
      )
    ).rows[0].id;

    c.clock.now = new Date(now);
    const r = await call('GET', '/v1/trash', c.tokenA);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(Object.keys(body).sort()).toEqual(['moodRecords', 'rememberToday', 'snaps']);
    expect(body.snaps.map((x: any) => x.id)).toEqual([s1, s2]);
    expect(body.moodRecords.map((x: any) => x.id)).toEqual([m1]);
    expect(body.rememberToday.map((x: any) => x.id)).toEqual([r1]);
    expect(body.snaps[0].deleted_at).toMatch(/\+00:00$/);

    // a day later the 13-day item is 14+ days old: still inside until it passes exactly 14 days
    c.clock.now = new Date(now + 2 * DAY);
    expect((await call('GET', '/v1/trash', c.tokenA)).json().snaps.map((x: any) => x.id)).toEqual([s1]);

    // restoring takes it out of the trash
    c.clock.now = new Date(now);
    expect((await call('POST', `/v1/snaps/${s1}/restore`, c.tokenA)).statusCode).toBe(204);
    expect((await call('GET', '/v1/trash', c.tokenA)).json().snaps.map((x: any) => x.id)).toEqual([s2]);
  });

  it.each([
    ['snaps', '/v1/snaps', "insert into public.snaps (user_id, title, deleted_at) values ($1, 't', $2) returning id"],
    ['mood_records', '/v1/mood-records', 'insert into public.mood_records (user_id, mood_level, deleted_at) values ($1, 3, $2) returning id'],
    [
      'remember_today',
      '/v1/remember-today',
      "insert into public.remember_today (user_id, mood_level, memorable_event, reason, cause, improvement, action, summary, deleted_at) values ($1, 3, 'e', 'r', 'c', 'i', 'a', 's', $2) returning id",
    ],
  ])('%s restore refuses rows trashed more than 14 days ago (404, like the trash list); exactly 14 days is still restorable', async (table, base, sql) => {
    const now = new Date('2026-06-20T00:00:00Z');
    c.clock.now = now;
    const ins = async (deletedAt: Date) => (await c.t.adminPool.query(sql, [A, deletedAt])).rows[0].id as string;
    const edge = await ins(new Date(now.getTime() - 14 * DAY));
    const over = await ins(new Date(now.getTime() - 14 * DAY - 1000));
    const r = await call('POST', `${base}/${over}/restore`, c.tokenA);
    expect(r.statusCode).toBe(404);
    expect((await c.t.adminPool.query(`select deleted_at from public.${table} where id = $1`, [over])).rows[0].deleted_at).not.toBeNull();
    expect((await call('POST', `${base}/${edge}/restore`, c.tokenA)).statusCode).toBe(204);
    expect((await c.t.adminPool.query(`select deleted_at from public.${table} where id = $1`, [edge])).rows[0].deleted_at).toBeNull();
  });
});
