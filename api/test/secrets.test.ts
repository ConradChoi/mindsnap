import { describe, expect, it } from 'vitest';
import { resolveSecrets, type SsmLike } from '../src/secrets.js';

function fakeSsm(values: Record<string, string | undefined>, fail: string[] = []) {
  const calls: { name: string; decrypt: boolean | undefined; region: string }[] = [];
  const makeClient = (region: string): SsmLike => ({
    async send(cmd) {
      const { Name, WithDecryption } = cmd.input;
      calls.push({ name: Name!, decrypt: WithDecryption, region });
      if (fail.includes(Name!)) throw Object.assign(new Error('AccessDenied for arn:aws:ssm:secret-account'), { name: 'AccessDeniedException' });
      return { Parameter: { Value: values[Name!] } };
    },
  });
  return { makeClient, calls };
}

const PARAMS = {
  MINDSNAP_DATABASE_URL_PARAM: '/mindsnap/api/database-url',
  MINDSNAP_GOOGLE_CLIENT_SECRET_PARAM: '/mindsnap/api/google-client-secret',
  MINDSNAP_APPLE_PRIVATE_KEY_PARAM: '/mindsnap/api/apple-private-key',
  MINDSNAP_GOOGLE_NL_KEY_PARAM: '/mindsnap/api/google-nl-key',
};
const VALUES = {
  '/mindsnap/api/database-url': 'postgres://fake',
  '/mindsnap/api/google-client-secret': 'g-secret',
  '/mindsnap/api/apple-private-key': '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
  '/mindsnap/api/google-nl-key': 'nl-key',
};

describe('resolveSecrets', () => {
  it('reads every *_PARAM with decryption in production and fills the plain names', async () => {
    const { makeClient, calls } = fakeSsm(VALUES);
    const env = await resolveSecrets({ NODE_ENV: 'production', MINDSNAP_GOOGLE_CLIENT_ID: 'id', ...PARAMS }, makeClient);
    expect(env.MINDSNAP_DATABASE_URL).toBe('postgres://fake');
    expect(env.MINDSNAP_GOOGLE_CLIENT_SECRET).toBe('g-secret');
    expect(env.MINDSNAP_APPLE_PRIVATE_KEY).toContain('BEGIN PRIVATE KEY');
    expect(env.MINDSNAP_GOOGLE_NL_KEY).toBe('nl-key');
    expect(env.MINDSNAP_GOOGLE_CLIENT_ID).toBe('id');
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.decrypt === true && c.region === 'ap-northeast-2')).toBe(true);
  });

  it('uses MINDSNAP_AWS_REGION for the SSM client', async () => {
    const { makeClient, calls } = fakeSsm(VALUES);
    await resolveSecrets({ NODE_ENV: 'production', MINDSNAP_AWS_REGION: 'us-east-1', MINDSNAP_DATABASE_URL_PARAM: PARAMS.MINDSNAP_DATABASE_URL_PARAM }, makeClient);
    expect(calls[0].region).toBe('us-east-1');
  });

  it.each(['MINDSNAP_DATABASE_URL', 'MINDSNAP_GOOGLE_CLIENT_SECRET', 'MINDSNAP_APPLE_PRIVATE_KEY', 'MINDSNAP_GOOGLE_NL_KEY'])('production with plaintext %s throws without echoing the value', async (key) => {
    const { makeClient, calls } = fakeSsm(VALUES);
    const p = resolveSecrets({ NODE_ENV: 'production', ...PARAMS, [key]: 'plain-secret-value' }, makeClient);
    await expect(p).rejects.toThrow(key);
    await p.catch((e) => expect(String(e.message)).not.toContain('plain-secret-value'));
    expect(calls).toHaveLength(0);
  });

  it('outside production plaintext passes through untouched and no SSM call is made', async () => {
    const { makeClient, calls } = fakeSsm(VALUES);
    const env = await resolveSecrets({ NODE_ENV: 'development', MINDSNAP_DATABASE_URL: 'postgres://local', MINDSNAP_GOOGLE_NL_KEY: 'k' }, makeClient);
    expect(env.MINDSNAP_DATABASE_URL).toBe('postgres://local');
    expect(env.MINDSNAP_GOOGLE_NL_KEY).toBe('k');
    expect(calls).toHaveLength(0);
  });

  it('SSM failure gives a fixed message naming the variable and error type, never the SDK text', async () => {
    const { makeClient } = fakeSsm(VALUES, ['/mindsnap/api/google-nl-key']);
    const p = resolveSecrets({ NODE_ENV: 'production', ...PARAMS }, makeClient);
    await expect(p).rejects.toThrow('MINDSNAP_GOOGLE_NL_KEY_PARAM');
    await p.catch((e) => {
      expect(e.message).toContain('AccessDeniedException');
      expect(e.message).not.toContain('secret-account');
    });
  });

  it('an empty parameter value is rejected', async () => {
    const { makeClient } = fakeSsm({ ...VALUES, '/mindsnap/api/database-url': '' });
    await expect(resolveSecrets({ NODE_ENV: 'production', ...PARAMS }, makeClient)).rejects.toThrow('MINDSNAP_DATABASE_URL_PARAM');
  });

  it('no *_PARAM and no plaintext leaves the env as is (optional secrets stay disabled)', async () => {
    const { makeClient, calls } = fakeSsm(VALUES);
    const env = await resolveSecrets({ NODE_ENV: 'production', MINDSNAP_DATABASE_URL_PARAM: PARAMS.MINDSNAP_DATABASE_URL_PARAM }, makeClient);
    expect(env.MINDSNAP_GOOGLE_NL_KEY).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
