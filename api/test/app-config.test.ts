import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { makeApp, testConfig } from './helpers/app.js';

describe('GET /v1/app-config', () => {
  it('needs no login and returns defaults (min version 1.2)', async () => {
    const app = makeApp();
    const r = await app.inject({ method: 'GET', url: '/v1/app-config' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ minVersion: { ios: '1.2', android: '1.2' }, storeUrls: { ios: '', android: '' } });
  });

  it('reads versions and store urls from the environment', async () => {
    const config = loadConfig({ NODE_ENV: 'test', MINDSNAP_DATABASE_URL: 'postgres://u@h/d', MINDSNAP_MIN_VERSION_IOS: '1.5', MINDSNAP_MIN_VERSION_ANDROID: '1.4', MINDSNAP_STORE_URL_IOS: 'https://apps.apple.com/app/x', MINDSNAP_STORE_URL_ANDROID: 'https://play.google.com/store/apps/details?id=x' });
    const r = await makeApp({ config }).inject({ method: 'GET', url: '/v1/app-config' });
    expect(r.json()).toEqual({ minVersion: { ios: '1.5', android: '1.4' }, storeUrls: { ios: 'https://apps.apple.com/app/x', android: 'https://play.google.com/store/apps/details?id=x' } });
  });
});

describe('trustProxy', () => {
  const ipOf = async (remoteAddress: string, xff: string) => {
    const app = makeApp({ config: testConfig() });
    app.get('/_ip', async (req) => ({ ip: req.ip }));
    const r = await app.inject({ method: 'GET', url: '/_ip', remoteAddress, headers: { 'x-forwarded-for': xff } });
    return r.json().ip;
  };
  it('honours X-Forwarded-For from loopback (nginx on the same host)', async () => {
    expect(await ipOf('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
  });
  it('ignores X-Forwarded-For from any other peer', async () => {
    expect(await ipOf('198.51.100.7', '203.0.113.9')).toBe('198.51.100.7');
  });
});
