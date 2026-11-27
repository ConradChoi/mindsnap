import { isIP } from 'node:net';

export type Config = {
  databaseUrl: string;
  host: string;
  port: number;
  /** WEB→WAS hop: the API terminates TLS itself when it listens on a non-loopback address */
  tls: { certFile: string; keyFile: string } | null;
  /** proxy-addr list (IPs, CIDRs, `loopback`) whose X-Forwarded-For is believed as the client IP */
  trustProxy: string;
  logLevel: string;
  allowedOrigins: string[];
  webOrigin: string;
  /** public origin of this API; OAuth redirect URIs are `${apiOrigin}/v1/auth/oauth/<provider>/callback` */
  apiOrigin: string;
  nativeRedirect: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  mail: { from: string; region: string };
  s3: { bucket: string; region: string };
  google: { clientId: string; clientSecret: string } | null;
  apple: { servicesId: string; teamId: string; keyId: string; privateKeyPem: string } | null;
  googleNlKey: string | null;
  minVersion: { ios: string; android: string };
  storeUrls: { ios: string; android: string };
};

export const DEFAULT_ALLOWED_ORIGINS = ['https://mindsnap.ylia.io', 'capacitor://localhost', 'https://localhost'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const DEV_DATABASE_URL = 'postgres://mindsnap_app@localhost:5432/mindsnap';

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === '' ? undefined : v;
}

function isLoopback(host: string): boolean {
  if (host === 'localhost') return true;
  return (isIP(host) === 4 && host.startsWith('127.')) || host === '::1';
}

// Only explicit addresses: `true`/`*`/hostnames/0.0.0.0/0 would let any client spoof its IP and dodge the rate limits.
function trustProxy(raw: string | undefined): string {
  const items = (nonEmpty(raw) ?? 'loopback')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const ok = items.length > 0 && items.every((item) => {
    if (item === 'loopback') return true;
    if (item.includes('%')) return false; // zone ids never match a peer address
    const [addr, bits, extra] = item.split('/');
    const family = isIP(addr);
    if (!family || extra !== undefined) return false;
    if (bits === undefined) return true;
    if (!/^[0-9]+$/.test(bits)) return false;
    const n = Number(bits);
    if (family === 4) return n >= 16 && n <= 32;
    // an IPv4-mapped range (::ffff:0:0/96 and wider) would trust IPv4 peers wholesale
    if (/^::ffff:/i.test(addr) || addr.includes('.')) return n === 128;
    return n >= 48 && n <= 128;
  });
  if (!ok) throw new Error('MINDSNAP_TRUSTED_PROXY must be a comma separated list of IPs, CIDRs (IPv4 /16+, IPv6 /48+) or loopback');
  return items.join(',');
}

function port(raw: string | undefined): number {
  if (raw === undefined) return 3200;
  const n = Number(raw);
  if (!/^[0-9]+$/.test(raw) || n < 1 || n > 65535) throw new Error('MINDSNAP_PORT must be an integer between 1 and 65535');
  return n;
}

// Secrets (OAuth, Google NL key, ...) arrive here already resolved; fetching them from SSM is the server's job.
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const prod = env.NODE_ENV === 'production';
  const databaseUrl = nonEmpty(env.MINDSNAP_DATABASE_URL) ?? (prod ? undefined : DEV_DATABASE_URL);
  if (!databaseUrl) throw new Error('MINDSNAP_DATABASE_URL is required in production');

  // an empty bucket would sign URLs for no bucket: every upload/view would fail at runtime instead of at startup
  const bucket = nonEmpty(env.MINDSNAP_S3_BUCKET) ?? '';
  if (prod && !bucket) throw new Error('MINDSNAP_S3_BUCKET is required in production');

  const logLevel = env.MINDSNAP_LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`MINDSNAP_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const host = env.MINDSNAP_HOST ?? '127.0.0.1';
  const certFile = nonEmpty(env.MINDSNAP_TLS_CERT_FILE);
  const keyFile = nonEmpty(env.MINDSNAP_TLS_KEY_FILE);
  if (!!certFile !== !!keyFile) throw new Error('MINDSNAP_TLS_CERT_FILE and MINDSNAP_TLS_KEY_FILE must be set together');
  const tls = certFile && keyFile ? { certFile, keyFile } : null;
  // tokens cross the WEB→WAS hop: listening beyond loopback in production must be encrypted
  if (prod && !tls && !isLoopback(host)) throw new Error('NODE_ENV=production on a non-loopback MINDSNAP_HOST requires MINDSNAP_TLS_CERT_FILE and MINDSNAP_TLS_KEY_FILE');

  const proxies = trustProxy(env.MINDSNAP_TRUSTED_PROXY);
  // behind the WEB server every peer is the proxy: without its address the rate limits would become one global bucket
  if (prod && !isLoopback(host) && proxies === 'loopback') throw new Error('NODE_ENV=production on a non-loopback MINDSNAP_HOST requires MINDSNAP_TRUSTED_PROXY (the web server address)');

  const origins = (nonEmpty(env.MINDSNAP_ALLOWED_ORIGINS) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const googleId = nonEmpty(env.MINDSNAP_GOOGLE_CLIENT_ID);
  const googleSecret = nonEmpty(env.MINDSNAP_GOOGLE_CLIENT_SECRET);
  const appleServices = nonEmpty(env.MINDSNAP_APPLE_SERVICES_ID);
  const appleTeam = nonEmpty(env.MINDSNAP_APPLE_TEAM_ID);
  const appleKeyId = nonEmpty(env.MINDSNAP_APPLE_KEY_ID);
  const applePem = nonEmpty(env.MINDSNAP_APPLE_PRIVATE_KEY);

  return {
    databaseUrl,
    host,
    port: port(env.MINDSNAP_PORT),
    tls,
    trustProxy: proxies,
    logLevel,
    allowedOrigins: origins.length > 0 ? origins : [...DEFAULT_ALLOWED_ORIGINS],
    webOrigin: env.MINDSNAP_WEB_ORIGIN ?? 'https://mindsnap.ylia.io',
    apiOrigin: nonEmpty(env.MINDSNAP_API_ORIGIN) ?? 'https://api.mindsnap.ylia.io',
    nativeRedirect: 'io.ylia.mindsnap://auth-callback',
    accessTtlSeconds: 3600,
    refreshTtlDays: 60,
    mail: { from: env.MINDSNAP_MAIL_FROM ?? 'MindSnap <no-reply@ylia.io>', region: nonEmpty(env.MINDSNAP_SES_REGION) ?? 'ap-northeast-2' },
    s3: { bucket, region: env.MINDSNAP_AWS_REGION ?? 'ap-northeast-2' },
    google: googleId && googleSecret ? { clientId: googleId, clientSecret: googleSecret } : null,
    apple: appleServices && appleTeam && appleKeyId && applePem ? { servicesId: appleServices, teamId: appleTeam, keyId: appleKeyId, privateKeyPem: applePem } : null,
    googleNlKey: nonEmpty(env.MINDSNAP_GOOGLE_NL_KEY) ?? null,
    minVersion: { ios: nonEmpty(env.MINDSNAP_MIN_VERSION_IOS) ?? '1.2', android: nonEmpty(env.MINDSNAP_MIN_VERSION_ANDROID) ?? '1.2' },
    storeUrls: { ios: env.MINDSNAP_STORE_URL_IOS ?? '', android: env.MINDSNAP_STORE_URL_ANDROID ?? '' },
  };
}
