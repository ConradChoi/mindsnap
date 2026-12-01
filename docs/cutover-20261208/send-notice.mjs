// 공지 메일 발송(1차 11/30에 사용, 2차 12/8 전환일용): Supabase 회원에게 공지 메일을 한 사람씩 따로 보낸다. 주소는 화면에 찍지 않는다.
// 사용: node send-notice.mjs <문안파일> [--send]   (--send 없으면 건수만 확인)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire('/Users/ylia/dev/service/mindsnap-app-cutover/api/package.json');
const pg = require('pg');

const [file, flag] = process.argv.slice(2);
const SEND = flag === '--send';
const REGION = 'ap-northeast-2';
const PARAM = process.env.NOTICE_DB_PARAM || '/mindsnap/cutover/supabase-db-url';

const lines = readFileSync(file, 'utf8').split('\n');
const subject = lines[0].replace(/^제목:\s*/, '').trim();
const body = lines.slice(2).join('\n').trim() + '\n';
if (!subject || body.includes('{{')) throw new Error('문안 확인 필요');

const url = execFileSync('aws', ['ssm', 'get-parameter', '--name', PARAM, '--with-decryption',
  '--region', REGION, '--query', 'Parameter.Value', '--output', 'text'], { encoding: 'utf8' }).trim();
const db = new pg.Client({ connectionString: url });
await db.connect();
const { rows } = await db.query(
  `select distinct lower(email) as email from auth.users
   where email is not null and email <> '' and deleted_at is null`);
await db.end();

const relay = rows.filter(r => r.email.endsWith('@privaterelay.appleid.com')).length;
console.log(`받는 사람 ${rows.length}명 (애플 가리기 주소 ${relay}명)`);
if (!SEND) process.exit(0);

let ok = 0, fail = 0;
const tmp = `${process.env.TMPDIR || '/tmp'}/notice-${process.pid}.json`;
for (const { email } of rows) {
  writeFileSync(tmp, JSON.stringify({
    FromEmailAddress: 'MindSnap <no-reply@ylia.io>',
    Destination: { ToAddresses: [email] },
    Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: { Text: { Data: body, Charset: 'UTF-8' } } } },
  }), { mode: 0o600 });
  try {
    execFileSync('aws', ['sesv2', 'send-email', '--region', REGION, '--cli-input-json', `file://${tmp}`], { stdio: 'ignore' });
    ok++;
  } catch { fail++; }
  await new Promise(r => setTimeout(r, 300));
}
unlinkSync(tmp);
console.log(`발송 성공 ${ok}건, 실패 ${fail}건`);
