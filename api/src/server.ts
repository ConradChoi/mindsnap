import { SESv2Client } from '@aws-sdk/client-sesv2';
import { buildApp } from './app.js';
import { AppleProvider } from './auth/oauth/apple.js';
import { GoogleProvider } from './auth/oauth/google.js';
import { disabledProvider } from './auth/oauth/provider.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { startScheduler } from './jobs/scheduler.js';
import { resolveSecrets } from './secrets.js';
import { shutdownSteps } from './shutdown.js';
import { SesMailer } from './mail/ses.js';
import { disabledAnalyzer } from './sentiment/analyzer.js';
import { GoogleNlAnalyzer } from './sentiment/google-nl.js';
import { S3Storage } from './storage/s3.js';
import { readTls } from './tls.js';

async function main(): Promise<void> {
  // production: secrets come from SSM via *_PARAM names; plaintext secret variables are refused there
  const config = loadConfig(await resolveSecrets(process.env));
  const pool = createPool(config.databaseUrl);
  // a provider without credentials stays registered but answers 503 on start
  const providers = {
    google: config.google ? new GoogleProvider(config.google) : disabledProvider('google'),
    apple: config.apple ? new AppleProvider(config.apple) : disabledProvider('apple'),
  };
  const app = buildApp({ config, pool, mailer: new SesMailer(new SESv2Client({ region: config.mail.region }), config.mail.from), storage: new S3Storage(config.s3.bucket, config.s3.region), analyzer: config.googleNlKey ? new GoogleNlAnalyzer(config.googleNlKey) : disabledAnalyzer(), providers, https: readTls(config), logger: { level: config.logLevel } });
  let scheduler: ReturnType<typeof startScheduler> | undefined;
  // shutdown order: no new ticks, wait (at most DRAIN_DEADLINE_MS) for the running daily job and sentiment run, then end the pool
  app.addHook('onClose', () =>
    shutdownSteps({
      stop: () => scheduler?.stop(),
      drain: async () => {
        await scheduler?.drain();
        await app.kickSentiment.drain();
      },
      endPool: () => pool.end(),
      warn: (msg) => app.log.warn(msg),
    }),
  );
  // exit explicitly: work abandoned at the deadline (e.g. an in-flight Google/S3 call) must not keep the process alive
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      app.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
  await app.listen({ port: config.port, host: config.host });
  scheduler = startScheduler({ pool, storage: app.deps.storage, kick: app.kickSentiment, log: app.log });
}

main().catch((err) => {
  // config errors are fixed messages; only the message is printed (no values)
  console.error(`startup failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exit(1);
});
