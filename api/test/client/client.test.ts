import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../lib/api/errors';
import { createApiClient } from '../../../lib/api/client';
import { createLocalSessionStore, createMemorySessionStore, type Session } from '../../../lib/api/session';

const user = { id: 'u1', email: 'a@b.c', displayName: 'A', providers: ['email'] };
const session = (): Session => ({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: '2030-01-01T00:00:00Z', user });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Call = { url: string; method: string; auth: string | null; body: string | null };
function fakeFetch(handler: (c: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: String(input), method: init?.method ?? 'GET', auth: headers.get('authorization'), body: (init?.body as string) ?? null };
    calls.push(call);
    return handler(call, calls.length);
  }) as typeof fetch;
  return { f, calls };
}
const mk = (f: typeof fetch, s?: Session | null) => {
  const store = createMemorySessionStore();
  if (s) store.set(s);
  return createApiClient({ baseUrl: 'https://api.test', fetch: f, store });
};

describe('api client', () => {
  it('attaches bearer', async () => {
    const { f, calls } = fakeFetch(() => json(200, { ok: 1 }));
    const api = mk(f, session());
    await api.request('GET', '/v1/me');
    await api.request('GET', '/v1/x', { auth: false });
    expect(calls[0].auth).toBe('Bearer old-access');
    expect(calls[1].auth).toBeNull();
    expect(calls[0].url).toBe('https://api.test/v1/me');
  });

  it('sends json body and query', async () => {
    const { f, calls } = fakeFetch(() => json(200, {}));
    await mk(f).request('POST', '/v1/a', { body: { x: 1 }, query: { limit: 5, skip: undefined, q: 'a b' } });
    expect(calls[0].url).toBe('https://api.test/v1/a?limit=5&q=a%20b');
    expect(calls[0].body).toBe('{"x":1}');
  });

  it('maps error body', async () => {
    const { f } = fakeFetch(() => json(400, { error: { code: 'validation', message: '입력값이 올바르지 않습니다.', field: 'title' } }));
    const err = await mk(f).request('POST', '/v1/snaps').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, code: 'validation', field: 'title', message: '입력값이 올바르지 않습니다.' });
  });

  it('maps non-json response to internal', async () => {
    const { f } = fakeFetch(() => new Response('<html>', { status: 502 }));
    const err = await mk(f).request('GET', '/v1/x').catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: 'internal', message: '요청 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
  });

  it('network failure', async () => {
    const { f } = fakeFetch(() => Promise.reject(new TypeError('fail')));
    const err = await mk(f).request('GET', '/v1/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: 'network', message: '네트워크 연결을 확인해주세요.' });
  });

  it('refresh then retry', async () => {
    const { f, calls } = fakeFetch((c) => {
      if (c.url.endsWith('/v1/auth/refresh')) return json(200, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: '2031-01-01T00:00:00Z' });
      return c.auth === 'Bearer new-access' ? json(200, { ok: true }) : json(401, { error: { code: 'unauthenticated', message: 'x' } });
    });
    const api = mk(f, session());
    expect(await api.request('GET', '/v1/me')).toEqual({ ok: true });
    expect(calls.map((c) => c.url.replace('https://api.test', ''))).toEqual(['/v1/me', '/v1/auth/refresh', '/v1/me']);
    expect(JSON.parse(calls[1].body as string)).toEqual({ refreshToken: 'old-refresh' });
    expect(calls[1].auth).toBeNull();
    expect(api.store.get()).toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: '2031-01-01T00:00:00Z', user });
  });

  it('single-flight refresh', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { f, calls } = fakeFetch(async (c) => {
      if (c.url.endsWith('/v1/auth/refresh')) {
        await gate;
        return json(200, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 'e' });
      }
      return c.auth === 'Bearer new-access' ? json(200, { ok: true }) : json(401, { error: { code: 'unauthenticated', message: 'x' } });
    });
    const api = mk(f, session());
    const all = Promise.all([1, 2, 3, 4].map(() => api.request('GET', '/v1/me')));
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect(await all).toHaveLength(4);
    expect(calls.filter((c) => c.url.endsWith('/v1/auth/refresh'))).toHaveLength(1);
  });

  it('refresh failure signs out', async () => {
    const { f, calls } = fakeFetch((c) => json(401, { error: { code: 'unauthenticated', message: '로그인이 필요합니다.' } }));
    const api = mk(f, session());
    const err = await api.request('GET', '/v1/me').catch((e) => e);
    expect(err).toMatchObject({ status: 401 });
    expect(api.store.get()).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('refresh network failure keeps session and throws network error, no retry', async () => {
    const { f, calls } = fakeFetch((c) => (c.url.endsWith('/v1/auth/refresh') ? Promise.reject(new TypeError('down')) : json(401, { error: { code: 'unauthenticated', message: 'x' } })));
    const api = mk(f, session());
    const err = await api.request('GET', '/v1/me').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: 'network', message: '네트워크 연결을 확인해주세요.' });
    expect(api.store.get()).toEqual(session());
    expect(calls).toHaveLength(2);
  });

  it('refresh 5xx keeps session and throws that error, no retry', async () => {
    const { f, calls } = fakeFetch((c) => (c.url.endsWith('/v1/auth/refresh') ? json(503, { error: { code: 'unavailable', message: '잠시 후 다시' } }) : json(401, { error: { code: 'unauthenticated', message: 'x' } })));
    const api = mk(f, session());
    const err = await api.request('GET', '/v1/me').catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'unavailable' });
    expect(api.store.get()).toEqual(session());
    expect(calls).toHaveLength(2);
  });

  it.each([400, 403])('refresh %i signs out', async (st) => {
    const { f } = fakeFetch((c) => (c.url.endsWith('/v1/auth/refresh') ? json(st, { error: { code: 'x', message: 'x' } }) : json(401, { error: { code: 'unauthenticated', message: 'x' } })));
    const api = mk(f, session());
    const err = await api.request('GET', '/v1/me').catch((e) => e);
    expect(err.status).toBe(401);
    expect(api.store.get()).toBeNull();
  });

  it.each([{}, { accessToken: 'a', refreshToken: 'r' }, { accessToken: 1, refreshToken: 'r', expiresAt: 'e' }])('invalid refresh 200 body signs out', async (body) => {
    const { f } = fakeFetch((c) => (c.url.endsWith('/v1/auth/refresh') ? json(200, body) : json(401, { error: { code: 'unauthenticated', message: 'x' } })));
    const api = mk(f, session());
    const err = await api.request('GET', '/v1/me').catch((e) => e);
    expect(err.status).toBe(401);
    expect(api.store.get()).toBeNull();
  });

  it('refused refresh keeps a session another tab saved meanwhile and retries with it', async () => {
    let api!: ReturnType<typeof mk>;
    const { f, calls } = fakeFetch((c) => {
      if (c.url.endsWith('/v1/auth/refresh')) {
        // another tab refreshed first and saved its tokens; our (stale) refresh token is refused
        api.store.set({ accessToken: 'tab2-access', refreshToken: 'tab2-refresh', expiresAt: '2031-01-01T00:00:00Z', user });
        return json(401, { error: { code: 'unauthenticated', message: 'x' } });
      }
      return c.auth === 'Bearer tab2-access' ? json(200, { ok: 1 }) : json(401, { error: { code: 'unauthenticated', message: 'x' } });
    });
    api = mk(f, session());
    await expect(api.request('GET', '/v1/me')).resolves.toEqual({ ok: 1 });
    expect(api.store.get()?.refreshToken).toBe('tab2-refresh');
    expect(calls.map((c) => c.auth)).toEqual(['Bearer old-access', null, 'Bearer tab2-access']);
  });

  it('late 401 after another request refreshed retries without a second refresh', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { f, calls } = fakeFetch(async (c) => {
      if (c.url.endsWith('/v1/auth/refresh')) return json(200, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 'e' });
      if (c.auth === 'Bearer new-access') return json(200, { ok: true });
      if (c.url.endsWith('/slow')) await gate;
      return json(401, { error: { code: 'unauthenticated', message: 'x' } });
    });
    const api = mk(f, session());
    const a = api.request('GET', '/slow');
    await api.request('GET', '/fast');
    expect(api.store.get()?.accessToken).toBe('new-access');
    release();
    expect(await a).toEqual({ ok: true });
    expect(calls.filter((c) => c.url.endsWith('/v1/auth/refresh'))).toHaveLength(1);
  });

  it('does not refresh when there is no session or retry still 401s', async () => {
    const { f, calls } = fakeFetch(() => json(401, { error: { code: 'unauthenticated', message: 'x' } }));
    await mk(f).request('GET', '/v1/me').catch(() => {});
    expect(calls).toHaveLength(1);
    const { f: f2, calls: calls2 } = fakeFetch((c) => (c.url.endsWith('/refresh') ? json(200, { accessToken: 'n', refreshToken: 'r', expiresAt: 'e' }) : json(401, { error: { code: 'unauthenticated', message: 'x' } })));
    const err = await mk(f2, session()).request('GET', '/v1/me').catch((e) => e);
    expect(err.status).toBe(401);
    expect(calls2).toHaveLength(3);
  });

  it('204 returns undefined', async () => {
    const { f } = fakeFetch(() => new Response(null, { status: 204 }));
    expect(await mk(f).request('DELETE', '/v1/snaps/1')).toBeUndefined();
  });
});

describe('session stores', () => {
  const fakeStorage = (init: Record<string, string> = {}) => {
    const m: Record<string, string> = { ...init };
    return { m, getItem: (k: string) => (k in m ? m[k] : null), setItem: (k: string, v: string) => { m[k] = v; }, removeItem: (k: string) => { delete m[k]; } };
  };
  it('local store: broken json -> null and key removed', () => {
    const st = fakeStorage({ 'mindsnap.session': '{oops' });
    expect(createLocalSessionStore(st).get()).toBeNull();
    expect('mindsnap.session' in st.m).toBe(false);
  });
  it('local store: value without user is broken', () => {
    const st = fakeStorage({ 'mindsnap.session': JSON.stringify({ accessToken: 'a', refreshToken: 'r', expiresAt: 'e' }) });
    expect(createLocalSessionStore(st).get()).toBeNull();
    expect('mindsnap.session' in st.m).toBe(false);
  });
  it('local store: set persists and notifies', () => {
    const st = fakeStorage();
    const store = createLocalSessionStore(st);
    const seen: Array<Session | null> = [];
    const off = store.subscribe((s) => seen.push(s));
    store.set(session());
    expect(createLocalSessionStore(st).get()).toEqual(session());
    store.set(null);
    expect('mindsnap.session' in st.m).toBe(false);
    off();
    store.set(session());
    expect(seen).toEqual([session(), null]);
  });
});
