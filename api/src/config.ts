export type Config = {
  databaseUrl: string;
  host: string;
  port: number;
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
    host: env.MINDSNAP_HOST ?? '127.0.0.1',
    port: port(env.MINDSNAP_PORT),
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
