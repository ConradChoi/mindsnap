import { SESv2Client } from '@aws-sdk/client-sesv2';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { SesMailer } from './mail/ses.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  const app = buildApp({ config, pool, mailer: new SesMailer(new SESv2Client({ region: config.mail.region }), config.mail.from), logger: { level: config.logLevel } });
  app.addHook('onClose', async () => {
    await pool.end();
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void app.close());
  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  // config errors are fixed messages; only the message is printed (no values)
  console.error(`startup failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exit(1);
});
