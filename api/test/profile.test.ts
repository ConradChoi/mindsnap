import { describe, expect, it } from 'vitest';
import { A, B, bearer, useDataApp } from './helpers/data.js';

const c = useDataApp();
const call = (method: string, url: string, token: string | null, payload?: unknown) =>
  c.app.inject({ method: method as any, url, headers: token ? bearer(token) : {}, payload: payload as any });
const DAY = 86_400_000;

describe('profile', () => {
  it('GET returns own profiles row', async () => {
    expect((await call('GET', '/v1/profile', null)).statusCode).toBe(401);
    const r = await call('GET', '/v1/profile', c.tokenA);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: A, display_name: null, last_nickname_change: null, sentiment_analysis_enabled: true });
    expect(r.json().created_at).toMatch(/\+00:00$/);
  });

  it('first nickname change works, then 29 days -> 409, 30 days -> 200', async () => {
    c.clock.now = new Date();
    const first = await call('PATCH', '/v1/profile', c.tokenA, { displayName: '첫닉네임' });
    expect(first.statusCode).toBe(200);
    expect(first.json().display_name).toBe('첫닉네임');
    expect(first.json().last_nickname_change).toMatch(/\+00:00$/);

    const base = c.clock.now.getTime();
    c.clock.now = new Date(base + 29 * DAY);
    const early = await call('PATCH', '/v1/profile', c.tokenA, { displayName: 'second' });
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toMatchObject({ code: 'nickname_cooldown', daysRemaining: 1 });
    expect((await call('GET', '/v1/profile', c.tokenA)).json().display_name).toBe('첫닉네임');

    c.clock.now = new Date(base + 30 * DAY);
    const ok = await call('PATCH', '/v1/profile', c.tokenA, { displayName: 'second' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().display_name).toBe('second');
    c.clock.now = new Date();
  });

  it('validates the nickname (2..10 chars like the app)', async () => {
    for (const v of ['', 'a', 'x'.repeat(11), '   ']) expect((await call('PATCH', '/v1/profile', c.tokenB, { displayName: v })).statusCode).toBe(400);
    expect((await call('PATCH', '/v1/profile', c.tokenB, {})).statusCode).toBe(400);
  });

  it('sentiment preference get/put', async () => {
    expect((await call('GET', '/v1/profile/sentiment-preference', c.tokenB)).json()).toEqual({ enabled: true });
    expect((await call('PUT', '/v1/profile/sentiment-preference', c.tokenB, { enabled: false })).json()).toEqual({ enabled: false });
    expect((await call('GET', '/v1/profile/sentiment-preference', c.tokenB)).json()).toEqual({ enabled: false });
    expect((await call('GET', '/v1/profile/sentiment-preference', c.tokenA)).json()).toEqual({ enabled: true });
    expect((await call('PUT', '/v1/profile/sentiment-preference', c.tokenB, { enabled: 'no' })).statusCode).toBe(400);
  });
});
