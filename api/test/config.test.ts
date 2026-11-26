import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('requires MINDSNAP_DATABASE_URL in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/MINDSNAP_DATABASE_URL/);
  });

  it('requires MINDSNAP_S3_BUCKET in production (empty or missing), not outside it', () => {
    const base = { NODE_ENV: 'production', MINDSNAP_DATABASE_URL: 'postgres://x@localhost/db' };
    expect(() => loadConfig(base)).toThrow(/MINDSNAP_S3_BUCKET/);
    expect(() => loadConfig({ ...base, MINDSNAP_S3_BUCKET: '' })).toThrow(/MINDSNAP_S3_BUCKET/);
    expect(loadConfig({ ...base, MINDSNAP_S3_BUCKET: 'bucket-name' }).s3.bucket).toBe('bucket-name');
    expect(loadConfig({ NODE_ENV: 'test' }).s3.bucket).toBe('');
  });

  it('defaults allowed origins to the three known ones', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c.allowedOrigins).toEqual(['https://mindsnap.ylia.io', 'capacitor://localhost', 'https://localhost']);
  });

  it('overrides allowed origins (comma separated, trimmed)', () => {
    const c = loadConfig({ NODE_ENV: 'test', MINDSNAP_ALLOWED_ORIGINS: 'https://a.test, https://b.test' });
    expect(c.allowedOrigins).toEqual(['https://a.test', 'https://b.test']);
  });

  it('has the documented defaults', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c).toMatchObject({
      host: '127.0.0.1',
      port: 3200,
      webOrigin: 'https://mindsnap.ylia.io',
      apiOrigin: 'https://api.mindsnap.ylia.io',
      nativeRedirect: 'io.ylia.mindsnap://auth-callback',
      accessTtlSeconds: 3600,
      refreshTtlDays: 60,
      mail: { from: 'MindSnap <no-reply@ylia.io>', region: 'ap-northeast-2' },
      google: null,
      apple: null,
      googleNlKey: null,
    });
  });

  it('builds google config only when id and secret are both set', () => {
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_GOOGLE_CLIENT_ID: 'id' }).google).toBeNull();
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_GOOGLE_CLIENT_ID: 'id', MINDSNAP_GOOGLE_CLIENT_SECRET: 's' }).google).toEqual({ clientId: 'id', clientSecret: 's' });
  });

  it('overrides the API origin', () => {
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_API_ORIGIN: 'https://api.example' }).apiOrigin).toBe('https://api.example');
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', MINDSNAP_PORT: 'abc' })).toThrow(/MINDSNAP_PORT/);
  });
});
