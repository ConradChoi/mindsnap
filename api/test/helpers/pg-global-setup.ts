import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';
import EmbeddedPostgres from 'embedded-postgres';

const PORT = 54339;

// Docker is not allowed: unless TEST_ADMIN_URL points at an existing server, start a throwaway embedded PG 18.
export default async function setup(): Promise<(() => Promise<void>) | void> {
  if (process.env.TEST_ADMIN_URL) return;
  const databaseDir = path.join(os.tmpdir(), 'mindsnap-pg-test');
  rmSync(databaseDir, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir, port: PORT, user: 'postgres', password: 'postgres', persistent: false });
  await pg.initialise();
  await pg.start();
  // workers are started after globalSetup and inherit this
  process.env.TEST_ADMIN_URL = `postgres://postgres:postgres@localhost:${PORT}/postgres`;
  return async () => {
    await pg.stop();
  };
}
