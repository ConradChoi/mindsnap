import { describe, expect, it } from 'vitest';
import { disabledAnalyzer } from '../src/sentiment/analyzer.js';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp({ analyzer: disabledAnalyzer() }); // rows must stay pending: no background worker
const get = (token: string | null, qs = '') => c.app.inject({ url: `/v1/sentiment${qs}`, headers: token ? bearer(token) : {} });

describe('sentiment read', () => {
  it('reads own analysis rows, filtered by sourceTable and sourceIds', async () => {
    expect((await get(null)).statusCode).toBe(401);
    const mk = async (token: string, path: string, payload: unknown) => (await c.app.inject({ method: 'POST', url: path, headers: bearer(token), payload: payload as any })).json();
    const s = await mk(c.tokenA, '/v1/snaps', { title: 't', note: 'happy' }); // trigger writes the pending row
    const m = await mk(c.tokenA, '/v1/mood-records', { mood_level: 3, note: 'fine' });
    await mk(c.tokenB, '/v1/snaps', { title: 't', note: 'b note' });

    const all = (await get(c.tokenA)).json();
    expect(all.map((x: any) => x.source_id).sort()).toEqual([s.id, m.id].sort());
    expect(all.every((x: any) => x.user_id === A && x.status === 'pending')).toBe(true);
    expect((await get(c.tokenA, '?sourceTable=snap')).json().map((x: any) => x.source_id)).toEqual([s.id]);
    expect((await get(c.tokenA, `?sourceIds=${m.id}`)).json().map((x: any) => x.source_id)).toEqual([m.id]);
    expect((await get(c.tokenA, `?sourceTable=snap&sourceIds=${m.id}`)).json()).toEqual([]);
    expect((await get(c.tokenA, '?sourceTable=nope')).statusCode).toBe(400);
    expect((await get(c.tokenA, '?sourceIds=zzz')).statusCode).toBe(400);
    expect(B).not.toBe(A);
  });
});
