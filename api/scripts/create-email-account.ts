// Store review account (email login). The API has no sign-up (email sign-up is closed), so the operator creates it here.
// Run on the WAS: set -a; . /app/mindsnap/shared/api.env; set +a; npm run account:create-email -- --email <address> [--name <display name>]
// The DB URL comes from SSM (MINDSNAP_DATABASE_URL_PARAM) or MINDSNAP_DATABASE_URL. The password is typed twice without echo.
// Output is the new account id only: never the password, the hash or the connection string.
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { hashPassword } from '../src/auth/passwords.js';
import { normalizeEmail } from '../src/auth/rate-limit.js';
import { withService } from '../src/db/context.js';
import { resolveSecrets } from '../src/secrets.js';

export class AccountExists extends Error {
  constructor() {
    super('an account with this email already exists');
  }
}

const emailSchema = z.string().email().max(254);

export async function createEmailAccount(pool: pg.Pool, input: { email: string; password: string; displayName?: string }): Promise<string> {
  const email = normalizeEmail(input.email);
  if (!emailSchema.safeParse(email).success) throw new Error('invalid email');
  // same rule as the API's new-password check (bcrypt reads only 72 bytes)
  if (input.password.length < 6 || Buffer.byteLength(input.password) > 72) throw new Error('password must be 6+ characters and at most 72 bytes');
  const hash = await hashPassword(input.password);
  const meta = input.displayName ? { display_name: input.displayName } : {};
  return withService(pool, async (tx) => {
    const exists = await tx.query('select 1 from auth.users where lower(email) = $1', [email]);
    if (exists.rowCount) throw new AccountExists();
    const u = await tx.query<{ id: string }>(
      'insert into auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data) values ($1, $2, now(), $3) returning id',
      [email, hash, meta],
    );
    const id = u.rows[0].id;
    // Supabase stored email identities with provider_id = user id; the migration keeps that shape
    await tx.query("insert into auth.identities (user_id, provider, provider_id, email) values ($1::uuid, 'email', $1::text, $2)", [id, email]);
    if (input.displayName) await tx.query('update public.profiles set display_name = $2 where id = $1', [id, input.displayName]);
    return id;
  });
}

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('run in a terminal: the password is typed, not piped'));
    let value = '';
    let escape = false;
    const done = (err: Error | null) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (escape) {
          // swallow arrow/function key sequences (ESC [ ... letter) instead of putting them in the password
          if (/[A-Za-z~]/.test(ch)) escape = false;
          continue;
        }
        if (ch === '\u001b') escape = true;
        else if (ch === '\r' || ch === '\n') return done(null);
        else if (ch === '\u0003' || ch === '\u0004') return done(new Error('cancelled'));
        else if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stderr.write(prompt);
    try {
      stdin.setRawMode(true);
      stdin.setEncoding('utf8');
      stdin.on('data', onData);
      stdin.resume();
    } catch (err) {
      done(err instanceof Error ? err : new Error('terminal error'));
    }
  });
}

export async function main(argv: string[]): Promise<number> {
  let pool: pg.Pool | undefined;
  try {
    const { values } = parseArgs({ args: argv, options: { email: { type: 'string' }, name: { type: 'string' } }, strict: true, allowPositionals: false });
    if (!values.email) throw new Error('usage: --email <address> [--name <display name>]');
    const env = await resolveSecrets(process.env);
    const url = env.MINDSNAP_DATABASE_URL;
    if (!url) throw new Error('MINDSNAP_DATABASE_URL(_PARAM) is not set');
    const password = await readHidden('password: ');
    if ((await readHidden('again: ')) !== password) throw new Error('passwords do not match');
    pool = new pg.Pool({ connectionString: url, max: 1 });
    const id = await createEmailAccount(pool, { email: values.email, password, displayName: values.name });
    console.log(`created account ${id}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'failed');
    return 1;
  } finally {
    await pool?.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
