import { describe, expect, it } from 'vitest';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const call = (method: string, url: string, token: string | null, payload?: unknown) =>
  c.app.inject({ method: method as any, url, headers: token ? bearer(token) : {}, payload: payload as any });

describe('personality', () => {
  it('content is a flat key map per test type', async () => {
    await c.t.adminPool.query("insert into public.personality_test_content (test_type, content_key, content) values ('shape', 'circle', '{\"title\":\"c\"}'), ('shape', 'square', '[1]'), ('enneagram', 'type1', '{}')");
    expect((await call('GET', '/v1/personality-content/shape', null)).statusCode).toBe(401);
    const r = await call('GET', '/v1/personality-content/shape', c.tokenA);
    expect(r.json()).toEqual({ circle: { title: 'c' }, square: [1] });
    expect((await call('GET', '/v1/personality-content/life_cycle', c.tokenA)).json()).toEqual({});
    expect((await call('GET', '/v1/personality-content/other', c.tokenA)).statusCode).toBe(400);
  });

  it('results: create, list (filter), get, isolation', async () => {
    const mk = (token: string, test_type: string) => call('POST', '/v1/personality-results', token, { test_type, input: { x: 1 }, result_key: 'k1' });
    const a1 = await mk(c.tokenA, 'shape');
    expect(a1.statusCode).toBe(201);
    expect(a1.json()).toMatchObject({ user_id: A, test_type: 'shape', input: { x: 1 }, result_key: 'k1', deleted_at: null });
    expect(a1.json().created_at).toMatch(/\+00:00$/);
    await mk(c.tokenA, 'enneagram');
    const b1 = (await mk(c.tokenB, 'shape')).json();

    expect((await call('GET', '/v1/personality-results', c.tokenA)).json()).toHaveLength(2);
    const onlyShape = (await call('GET', '/v1/personality-results?testType=shape', c.tokenA)).json();
    expect(onlyShape.map((x: any) => x.id)).toEqual([a1.json().id]);
    expect((await call('GET', '/v1/personality-results?testType=nope', c.tokenA)).statusCode).toBe(400);

    expect((await call('GET', `/v1/personality-results/${a1.json().id}`, c.tokenA)).json()).toEqual(a1.json());
    expect((await call('GET', `/v1/personality-results/${b1.id}`, c.tokenA)).statusCode).toBe(404);
    expect((await call('GET', '/v1/personality-results/xyz', c.tokenA)).statusCode).toBe(404);
  });

  it('rejects bad test types and missing keys', async () => {
    expect((await call('POST', '/v1/personality-results', c.tokenA, { test_type: 'mbti', result_key: 'k' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/personality-results', c.tokenA, { test_type: 'shape' })).statusCode).toBe(400);
    // input defaults to {} and must be an object (zod 4 record with string keys)
    const noInput = await call('POST', '/v1/personality-results', c.tokenA, { test_type: 'shape', result_key: 'k' });
    expect(noInput.statusCode).toBe(201);
    expect(noInput.json().input).toEqual({});
    const arr = await call('POST', '/v1/personality-results', c.tokenA, { test_type: 'shape', result_key: 'k', input: [1] });
    expect(arr.json()).toEqual({ error: { code: 'validation', message: '입력값이 올바르지 않습니다.', field: 'input' } });
  });
});
