import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { readTls } from '../src/tls.js';
import { makeApp, testConfig } from './helpers/app.js';

const prodBase = { NODE_ENV: 'production', MINDSNAP_DATABASE_URL: 'postgres://x@localhost/db', MINDSNAP_S3_BUCKET: 'b' };

describe('listen address and TLS', () => {
  it('defaults: loopback host, no TLS, trusts loopback proxies only', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c.tls).toBeNull();
    expect(c.trustProxy).toBe('loopback');
  });

  it('requires cert and key together', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', MINDSNAP_TLS_CERT_FILE: '/c.pem' })).toThrow(/MINDSNAP_TLS_CERT_FILE and MINDSNAP_TLS_KEY_FILE/);
    expect(() => loadConfig({ NODE_ENV: 'test', MINDSNAP_TLS_KEY_FILE: '/k.pem' })).toThrow(/MINDSNAP_TLS_CERT_FILE and MINDSNAP_TLS_KEY_FILE/);
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_TLS_CERT_FILE: '/c.pem', MINDSNAP_TLS_KEY_FILE: '/k.pem' }).tls).toEqual({ certFile: '/c.pem', keyFile: '/k.pem' });
  });

  it('production on a non-loopback host refuses to start without TLS', () => {
    expect(() => loadConfig({ ...prodBase, MINDSNAP_HOST: '172.31.0.10' })).toThrow(/requires MINDSNAP_TLS_CERT_FILE/);
    expect(() => loadConfig({ ...prodBase, MINDSNAP_HOST: '0.0.0.0' })).toThrow(/requires MINDSNAP_TLS_CERT_FILE/);
    const tlsEnv = { MINDSNAP_TLS_CERT_FILE: '/c', MINDSNAP_TLS_KEY_FILE: '/k' };
    expect(loadConfig({ ...prodBase, ...tlsEnv, MINDSNAP_HOST: '172.31.0.10', MINDSNAP_TRUSTED_PROXY: '172.31.5.7' }).host).toBe('172.31.0.10');
    // a hostname that merely starts with 127. is not loopback
    expect(() => loadConfig({ ...prodBase, MINDSNAP_HOST: '127.example.com' })).toThrow(/requires MINDSNAP_TLS_CERT_FILE/);
    // loopback without TLS stays allowed (local nginx or tests)
    expect(loadConfig({ ...prodBase }).host).toBe('127.0.0.1');
    expect(loadConfig({ ...prodBase, MINDSNAP_HOST: '::1' }).host).toBe('::1');
  });

  it('production behind the web server refuses to start without an explicit trusted proxy', () => {
    const env = { ...prodBase, MINDSNAP_HOST: '172.31.0.10', MINDSNAP_TLS_CERT_FILE: '/c', MINDSNAP_TLS_KEY_FILE: '/k' };
    expect(() => loadConfig(env)).toThrow(/requires MINDSNAP_TRUSTED_PROXY/);
    expect(() => loadConfig({ ...env, MINDSNAP_TRUSTED_PROXY: 'loopback' })).toThrow(/requires MINDSNAP_TRUSTED_PROXY/);
  });

  it('accepts trusted proxy IPs/CIDRs and rejects anything else', () => {
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_TRUSTED_PROXY: '172.31.5.7' }).trustProxy).toBe('172.31.5.7');
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_TRUSTED_PROXY: '10.0.0.0/24, loopback' }).trustProxy).toBe('10.0.0.0/24,loopback');
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_TRUSTED_PROXY: '2001:db8:1::/48' }).trustProxy).toBe('2001:db8:1::/48');
    expect(loadConfig({ NODE_ENV: 'test', MINDSNAP_TRUSTED_PROXY: '::ffff:172.31.5.7/128' }).trustProxy).toBe('::ffff:172.31.5.7/128');
    const wide = ['10.0.0.0/8', '::ffff:0.0.0.0/96', '::ffff:0:0/96', '::/8', '2001:db8::/32', 'fe80::1%eth0'];
    for (const bad of ['true', '*', 'web-server', '10.0.0.0/99', '0.0.0.0/0', ...wide]) {
      expect(() => loadConfig({ NODE_ENV: 'test', MINDSNAP_TRUSTED_PROXY: bad })).toThrow(/MINDSNAP_TRUSTED_PROXY/);
    }
  });

  it('readTls names the variable only when a file cannot be read', () => {
    const fail = () => {
      throw new Error('ENOENT secret-path');
    };
    expect(() => readTls({ tls: { certFile: '/c', keyFile: '/k' } }, fail)).toThrow('MINDSNAP_TLS_CERT_FILE could not be read');
    const certOnly = (p: string) => {
      if (p === '/c') return Buffer.from('cert');
      throw new Error('x');
    };
    expect(() => readTls({ tls: { certFile: '/c', keyFile: '/k' } }, certOnly)).toThrow('MINDSNAP_TLS_KEY_FILE could not be read');
    expect(readTls({ tls: null })).toBeUndefined();
    expect(readTls({ tls: { certFile: '/c', keyFile: '/k' } }, (p) => Buffer.from(p))).toEqual({ cert: Buffer.from('/c'), key: Buffer.from('/k') });
  });
});

describe('client IP behind the web server proxy', () => {
  const app = makeApp({ config: testConfig({ trustProxy: '172.31.5.7' }) });
  app.get('/__ip', async (req) => ({ ip: req.ip }));
  afterAll(() => app.close());

  it('uses X-Forwarded-For from the trusted proxy', async () => {
    const res = await app.inject({ method: 'GET', url: '/__ip', remoteAddress: '172.31.5.7', headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(res.json().ip).toBe('203.0.113.9');
  });

  it('ignores X-Forwarded-For from any other address', async () => {
    const res = await app.inject({ method: 'GET', url: '/__ip', remoteAddress: '198.51.100.4', headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(res.json().ip).toBe('198.51.100.4');
  });
});
