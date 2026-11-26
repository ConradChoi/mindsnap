import { describe, expect, it } from 'vitest';
import { A, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const post = (token: string | null, payload: unknown, headers: Record<string, string> = {}) =>
  c.app.inject({ method: 'POST', url: '/v1/activity-log', headers: { ...(token ? bearer(token) : {}), ...headers }, payload: payload as any });

describe('activity log', () => {
  it('needs a token', async () => {
    expect((await post(null, { action: 'a', category: 'c' })).statusCode).toBe(401);
  });

  it('stores the entry with user_agent from the header', async () => {
    const r = await post(c.tokenA, { action: 'create_snap', category: 'capture', details: { snapId: 'x' }, sessionId: 's1', user_agent: 'forged' }, { 'user-agent': 'Mindsnap/1.0' });
    expect(r.statusCode).toBe(400); // user_agent in the body is not accepted
    const ok = await post(c.tokenA, { action: 'create_snap', category: 'capture', details: { snapId: 'x' }, sessionId: 's1' }, { 'user-agent': 'Mindsnap/1.0' });
    expect(ok.statusCode).toBe(204);
    const row = (await c.t.adminPool.query('select * from public.activity_log where user_id = $1', [A])).rows[0];
    expect(row).toMatchObject({ action: 'create_snap', category: 'capture', details: { snapId: 'x' }, session_id: 's1', user_agent: 'Mindsnap/1.0' });
  });

  it('validates input', async () => {
    expect((await post(c.tokenA, { category: 'c' })).statusCode).toBe(400);
    expect((await post(c.tokenA, { action: '', category: 'c' })).statusCode).toBe(400);
    expect((await post(c.tokenA, { action: 'a', category: 'c', details: { big: 'x'.repeat(9000) } })).statusCode).toBe(400);
  });

  // pins the validation error body across the zod 3 -> 4 upgrade (the app reads code/field)
  it('validation errors keep the { error: { code, message, field } } shape; details must be an object', async () => {
    for (const details of [[1, 2], 'x', 5, null]) {
      const r = await post(c.tokenA, { action: 'a', category: 'c', details });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: { code: 'validation', message: '입력값이 올바르지 않습니다.', field: 'details' } });
    }
    const strict = await post(c.tokenA, { action: 'a', category: 'c', nope: 1 });
    expect(strict.json()).toEqual({ error: { code: 'validation', message: '입력값이 올바르지 않습니다.' } });
  });
});
