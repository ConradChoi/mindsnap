import { describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { injectFetch } from '../helpers/inject-fetch.js';

describe('injectFetch', () => {
  it('maps fetch to app.inject', async () => {
    const app = makeApp();
    const f = injectFetch(app);
    const res = await f('https://api.test/healthz?x=1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const nf = await f('https://api.test/nope', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(nf.status).toBe(404);
    await app.close();
  });
});
