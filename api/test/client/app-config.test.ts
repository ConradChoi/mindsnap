import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../lib/api/client';
import { createMemorySessionStore } from '../../../lib/api/session';
import { fetchAppConfig, needsUpdate, type AppConfig } from '../../../lib/api/app-config';
import { injectFetch } from '../helpers/inject-fetch.js';
import { makeApp, testConfig } from '../helpers/app.js';

const cfg = (ios: string, android = '1.0'): AppConfig => ({
  minVersion: { ios, android },
  storeUrls: { ios: 'https://apps.apple.com/x', android: 'https://play.google.com/x' },
});

describe('fetchAppConfig', () => {
  it('reads /v1/app-config from the real app', async () => {
    const app = makeApp();
    await app.ready();
    try {
      const client = createApiClient({ baseUrl: 'http://api.test', fetch: injectFetch(app), store: createMemorySessionStore() });
      const c = await fetchAppConfig(client);
      const expected = testConfig();
      expect(c).toEqual({
        minVersion: { ios: expected.minVersion.ios, android: expected.minVersion.android },
        storeUrls: { ios: expected.storeUrls.ios, android: expected.storeUrls.android },
      });
    } finally {
      await app.close();
    }
  });

  it('returns null when the request fails', async () => {
    const f = (async () => {
      throw new TypeError('network down');
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://api.test', fetch: f, store: createMemorySessionStore() });
    expect(await fetchAppConfig(client)).toBeNull();
  });

  it('returns null on a malformed body', async () => {
    const f = (async () => new Response(JSON.stringify({ nope: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://api.test', fetch: f, store: createMemorySessionStore() });
    expect(await fetchAppConfig(client)).toBeNull();
  });
});

describe('needsUpdate', () => {
  it('never blocks on web or without config', () => {
    expect(needsUpdate(cfg('9.9'), 'web', '1.0')).toBe(false);
    expect(needsUpdate(null, 'ios', '1.0')).toBe(false);
  });
  it('blocks only when clearly lower', () => {
    expect(needsUpdate(cfg('1.2'), 'ios', '1.1')).toBe(true);
    expect(needsUpdate(cfg('1.2'), 'ios', '1.2')).toBe(false);
    expect(needsUpdate(cfg('1.0', '2.0'), 'android', '1.9')).toBe(true);
  });
  it('never blocks when the store URL for the platform is empty', () => {
    const c = cfg('9.9', '9.9');
    expect(needsUpdate({ ...c, storeUrls: { ios: '', android: c.storeUrls.android } }, 'ios', '1.0')).toBe(false);
    expect(needsUpdate({ ...c, storeUrls: { ios: c.storeUrls.ios, android: '  ' } }, 'android', '1.0')).toBe(false);
    expect(needsUpdate(c, 'ios', '1.0')).toBe(true);
  });
  it('fails open on malformed versions', () => {
    expect(needsUpdate(cfg('abc'), 'ios', '1.0')).toBe(false);
    expect(needsUpdate(cfg('1.2'), 'ios', '')).toBe(false);
  });
});
