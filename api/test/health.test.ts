import { afterAll, describe, expect, it } from 'vitest';
import { makeApp } from './helpers/app.js';

const app = makeApp();
afterAll(() => app.close());

const preflight = (origin: string) =>
  app.inject({ method: 'OPTIONS', url: '/healthz', headers: { origin, 'access-control-request-method': 'GET' } });

describe('healthz and CORS', () => {
  it('GET /healthz -> 200 {ok:true}', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('does not allow an unlisted origin', async () => {
    const res = await preflight('https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('echoes capacitor://localhost', async () => {
    const res = await preflight('capacitor://localhost');
    expect(res.headers['access-control-allow-origin']).toBe('capacitor://localhost');
  });

  it('unknown route -> error envelope 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });
});
