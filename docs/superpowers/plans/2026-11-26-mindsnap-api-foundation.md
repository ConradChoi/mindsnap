# mindsnap 1차: 자체 API(로컬) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Supabase를 대신할 mindsnap 전용 API(`api/`)를 로컬에서 완성한다 — 구글·애플·이메일 로그인, 기록 API, 파일 서명 URL, 감정 분석 작업, 탈퇴, 운영 데이터 이관 스크립트까지 테스트로 검증된 상태.

**Architecture:** bara-edu `api/`(Fastify 5 + pg, PG18)의 뼈대를 복사해 mindsnap용으로 줄인다. 브라우저·앱이 직접 부르므로 서버 간 비밀키 대신 Bearer 토큰 + CORS + 요청 수 제한으로 막는다. 권한은 기존 RLS 정책을 그대로 옮기고, API가 트랜잭션마다 `set local role` + 회원 id를 설정한다. 응답은 Supabase(PostgREST)가 주던 행 모양(snake_case, timestamptz `+00:00`) 그대로 돌려줘서 앱의 `lib/mappers.ts`를 바꾸지 않는다.

**Tech Stack:** Node 22, TypeScript 5, Fastify 5, `@fastify/cors`, `@fastify/formbody`, pg 8, zod 3, bcryptjs 3, jose 5, `@aws-sdk/client-s3`·`s3-request-presigner`·`client-sesv2`·`client-ssm`, Vitest 3, `embedded-postgres@18.3.0-beta.16`(테스트 전용).

**Spec:** `docs/superpowers/specs/2026-11-26-mindsnap-migration-design.md` (대표 결정 Q1~Q10, 2026-11-26). 재사용 원본: `~/Documents/service/bara_edu/api/` (bara-edu 설계 `bara_edu/docs/superpowers/specs/2026-11-12-bara-edu-supabase-exit-design.md`).

## Global Constraints

- **로컬 docker 사용 금지**(대표 규칙). 테스트 DB는 `embedded-postgres`(npm, PG 18.3 바이너리)를 vitest globalSetup에서 띄운다. `TEST_ADMIN_URL`이 있으면 그것을 쓴다.
- **운영 Supabase·AWS 접속 금지**(이 계획 전체). S3·SES·SSM·Google NL·구글/애플 OAuth는 가짜 구현으로 테스트한다. 이관 스크립트(Task 11)도 로컬 가짜 원본 DB로만 검증한다.
- 작업 브랜치 `feat/api-foundation`. main 커밋·push 금지(main push는 Amplify 운영 배포를 일으킨다). 커밋 대상은 `api/`, 루트 `tsconfig.json`(exclude에 `api` 추가), `docs/`뿐. 앱 코드(`app/`, `lib/`, `components/`, `contexts/`)는 이번에 건드리지 않는다(2차 계획).
- DB 역할 이름(공용 인스턴스라 접두어 필수): `mindsnap_service`(소유자, NOLOGIN), `mindsnap_authenticated`(NOLOGIN), `mindsnap_app`(LOGIN, 비소유, `CONNECTION LIMIT 10`, `statement_timeout 15s`). `anon` 역할은 만들지 않는다(로그인 없이 읽는 데이터 없음).
- 회원 id 함수 이름은 `auth.uid()` 그대로(정책을 글자 그대로 옮기기 위해). 값은 `current_setting('mindsnap.user_id', true)::uuid`.
- 회원 id(uuid)는 Supabase 값 그대로 유지. 소셜 로그인은 `(provider, provider_id)`로만 기존 회원을 찾는다. 이메일로 자동 연결하지 않는다.
- 가입: **구글·애플만**. 이메일 가입 경로는 만들지 않는다. 이메일은 로그인·비밀번호 변경·비밀번호 찾기만(대표 결정). 카카오 없음.
- 오류 형식 `{ "error": { "code": string, "message": string } }`(bara-edu `http/errors.ts`). `internal` 500은 내부 메시지를 내보내지 않는다.
- 토큰: 접근 토큰 무작위 32바이트(base64url), 유효 1시간. 갱신 토큰 무작위 32바이트, 유효 60일, 쓸 때마다 교체(회전). DB에는 SHA-256 해시만 저장. 헤더 `Authorization: Bearer <access>`.
- CORS 허용 출처 기본값: `https://mindsnap.ylia.io`, `capacitor://localhost`, `https://localhost`(환경변수 `MINDSNAP_ALLOWED_ORIGINS`로 덮어쓰기, 쉼표 구분).
- 네이티브 딥링크 `io.ylia.mindsnap://auth-callback`(현재 앱과 같음). 웹 콜백 `${MINDSNAP_WEB_ORIGIN}/auth/callback`(기본 `https://mindsnap.ylia.io`).
- 파일: S3 비공개 버킷, 키 `{회원id}/{스냅id}/{image|audio}.{확장자}`(지금과 같음). 업로드는 서명된 PUT URL(5분, Content-Type·Content-Length 서명 포함), 보기는 서명된 GET URL(1시간). 사진 최대 10MB, 음성 최대 20MB. 허용 형식은 앱 `lib/storage.ts`의 `extensionFromMime` 표와 같은 10개.
- 휴지통 보관 14일(앱 `TRASH_RETENTION_DAYS`), 닉네임 변경 간격 30일(앱 `canChangeNickname`), 비밀번호 최소 6자(앱 문구).
- 메일 발신 `MindSnap <no-reply@ylia.io>`, SES 서울. 본문 한국어.
- 감정 분석: 회원이 끈 경우(`profiles.sentiment_analysis_enabled = false`) Google로 아무것도 보내지 않는다. 분석 텍스트 규칙은 `supabase/migrations/0007_sentiment_trigger_hardening.sql`의 `notify_analyze_sentiment()`와 같다.
- 프로세스 메모리 상한 192MB(대표 결정 Q2) — 서버 시작 스크립트에 `--max-old-space-size=128`.
- 기본 수신 `127.0.0.1:3200`(bara-edu 3100과 겹치지 않게).

## Review Focus

1. **다른 회원 데이터**: 회원 A 토큰으로 B의 스냅 id를 GET/PATCH/DELETE/restore → 404(존재 여부도 숨김). B의 파일 경로로 서명 URL 요청 → 403. → Task 3(RLS 회귀)·Task 6·Task 7 테스트.
2. **같은 이메일의 다른 소셜 계정**: 구글로 가입한 사람이 같은 이메일의 애플 계정으로 로그인 → 새 계정을 만들지 않고 `email_in_use` 오류로 돌려보낸다(계정 탈취 방지). 애플이 이메일을 주지 않는 두 번째 로그인 → 기존 identity로 정상 로그인. → Task 5 테스트.
3. **OAuth 되돌아오기 위조**: 모르는 `state`, 만료된 `state`, 다른 `code_verifier`로 토큰 교환, 같은 코드 두 번 교환 → 모두 거절, 두 번째 교환 시도는 401. → Task 5 테스트.
4. **분석 끈 회원**: 감정 분석을 끈 회원이 메모를 저장 → `sentiment_analysis` 행이 생기지 않고, 이후 다시 켜도 지난 기록은 보내지 않는다. 텍스트 없는 스냅(사진만)도 행 없음. → Task 8 테스트.
5. **탈퇴 중 일부 실패**: S3 삭제가 실패해도 DB 삭제·세션 폐기는 진행되고, 남은 파일 경로는 로그(회원 id만, 이메일 없음)에 남는다. 탈퇴 후 기존 토큰 → 401. → Task 9 테스트.

---

## File Structure

```
api/
  package.json, tsconfig.json, tsconfig.scripts.json, vitest.config.ts, README.md
  db/
    00-roles.sql        역할 3개 (bootstrap, 최초 1회)
    01-auth.sql         auth 스키마: users, identities, sessions, oauth_states, auth_codes, email_tokens, rate_limits, auth.uid()
    02-schema.sql       public 8개 표 + 트리거 + RLS (supabase/migrations 0001~0007에서 이식)
    03-grants.sql       역할별 grant
  src/
    config.ts           환경변수 → Config (zod)
    server.ts           실행 진입점(SSM 비밀값 해석 → buildApp → listen → 스케줄러)
    app.ts              buildApp(deps)
    secrets.ts          SSM 파라미터 읽기
    db/pool.ts, db/context.ts, db/apply.ts, db/cli.ts       (bara-edu 복사·이름만 변경)
    http/errors.ts, http/logging.ts, http/auth.ts           Bearer 확인 → req.userId
    auth/tokens.ts      접근·갱신 토큰 발급·회전·폐기
    auth/passwords.ts, auth/rate-limit.ts                    (bara-edu 복사)
    auth/email-routes.ts   로그인·비번 변경·비번 찾기·로그아웃·/v1/me
    auth/oauth/provider.ts  OAuthProvider 인터페이스 + FakeProvider
    auth/oauth/google.ts, auth/oauth/apple.ts
    auth/oauth/routes.ts    start·callback·token
    data/rows.ts        행 → JSON(PostgREST 모양) 헬퍼
    data/profile.ts, data/records.ts, data/trash.ts, data/personality.ts, data/activity.ts, data/sentiment.ts
    storage/storage.ts (인터페이스+Memory), storage/s3.ts, storage/routes.ts
    sentiment/analyzer.ts (인터페이스+Fake), sentiment/google-nl.ts, sentiment/worker.ts
    account/delete.ts
    mail/mailer.ts (인터페이스+Memory), mail/ses.ts
    jobs/scheduler.ts
    app-config.ts
  scripts/migrate-from-supabase.ts
  test/ (helpers/pg-global-setup.ts, helpers/db.ts, helpers/app.ts, *.test.ts)
```

---

### Task 1: 뼈대 + 테스트 DB(도커 없이)

**Files:**
- Create: `api/package.json`, `api/tsconfig.json`, `api/tsconfig.scripts.json`, `api/vitest.config.ts`, `api/src/{config,app,server}.ts`, `api/src/db/{pool,context,apply,cli}.ts`, `api/src/http/{errors,logging}.ts`, `api/test/helpers/{pg-global-setup,db,app}.ts`, `api/test/health.test.ts`, `api/test/config.test.ts`
- Create: `api/db/00-roles.sql`(역할 3개만, 표 없음), 빈 `01~03`
- Modify: 루트 `tsconfig.json` — `exclude`에 `"api"` 추가 (bara-edu Amplify 실패 전례)
- 복사 원본: bara-edu `api/src/db/{pool,context,apply,cli}.ts`, `http/{errors,logging}.ts`, `tsconfig*.json`

**Interfaces:**
- Produces: `loadConfig(env): Config` — 필드 `databaseUrl, host, port, allowedOrigins: string[], webOrigin, nativeRedirect, accessTtlSeconds(3600), refreshTtlDays(60), mail: {from}, s3: {bucket, region}, google: {clientId, clientSecret}|null, apple: {servicesId, teamId, keyId, privateKeyPem}|null, googleNlKey|null, minVersion: {ios, android}, storeUrls: {ios, android}`.
- Produces: `withUser(pool, userId, fn)`, `withService(pool, fn)`, `type Tx` (bara-edu와 같은 시그니처; `withUser`는 `set local role mindsnap_authenticated` + `set_config('mindsnap.user_id', userId, true)` + `set local timezone = 'UTC'`).
- Produces: `buildApp(deps: { config, pool, mailer, storage, analyzer, providers: Record<'google'|'apple', OAuthProvider> }): FastifyInstance`.
- Produces (테스트): `setupTestDb(): Promise<{ pool, adminPool, adminUrl, close() }>`, `makeApp(overrides?)`.

- [ ] **Step 1: 테스트 작성** — `health.test.ts`: `GET /healthz` → 200 `{ok:true}`; 허용 안 된 Origin의 preflight → `access-control-allow-origin` 헤더 없음; `capacitor://localhost` → 그 값 그대로. `config.test.ts`: `NODE_ENV=production`에서 `MINDSNAP_DATABASE_URL` 없으면 throw, `MINDSNAP_ALLOWED_ORIGINS` 미설정 시 기본 3개.
- [ ] **Step 2:** `npm test` → FAIL(모듈 없음)
- [ ] **Step 3: 구현** — `pg-global-setup.ts`: `TEST_ADMIN_URL` 없으면 `new EmbeddedPostgres({ databaseDir: <os.tmpdir()/mindsnap-pg-test>, port: 54339, user: 'postgres', password: 'postgres', persistent: false })` → `initialise()`·`start()`, teardown에서 `stop()`. `setupTestDb`는 bara-edu `test/helpers/db.ts`와 같은 방식(임시 DB 생성 → `applyDb` → 끝나면 drop).
- [ ] **Step 4:** `npm test` → PASS, `npm run build` 성공, 루트에서 `npx tsc --noEmit` 성공(api 제외 확인)
- [ ] **Step 5: 커밋** `feat(api): 뼈대·설정·도커 없는 테스트 DB`

### Task 2: auth 스키마와 토큰

**Files:** Create `api/db/01-auth.sql`, `api/src/auth/{tokens,passwords,rate-limit}.ts`, `api/src/http/auth.ts`; Test `api/test/{tokens,auth-guard,rate-limit}.test.ts`

**auth 표(01-auth.sql, 소유 `mindsnap_service`):**
- `auth.users(id uuid pk default gen_random_uuid(), email text, encrypted_password text, email_confirmed_at timestamptz, raw_user_meta_data jsonb not null default '{}', created_at, updated_at)` + `unique (lower(email)) where email is not null`
- `auth.identities(id uuid pk, user_id → users on delete cascade, provider text check in ('google','apple','email'), provider_id text not null, email text, provider_refresh_token text, created_at, last_sign_in_at, unique(provider, provider_id))`
- `auth.sessions(id uuid pk, user_id → users cascade, access_hash text unique, access_expires_at, refresh_hash text unique, refresh_expires_at, created_at, last_used_at)`
- `auth.oauth_states(state_hash text pk, provider, client text check in ('web','native'), code_challenge text, nonce text, expires_at)`, `auth.auth_codes(code_hash pk, user_id cascade, code_challenge, expires_at, used_at)`, `auth.email_tokens(token_hash pk, user_id cascade, purpose text check ='recovery', expires_at, used_at)`, `auth.rate_limits`(bara-edu와 같음)
- `auth.uid()` 함수, `handle_new_user` 트리거는 Task 3에서 profiles와 함께.

**Interfaces:**
- Produces: `issueTokens(tx, userId): Promise<TokenPair>`, `type TokenPair = { accessToken: string; refreshToken: string; expiresAt: string }`; `refreshTokens(pool, refreshToken): Promise<TokenPair | null>`(옛 갱신 토큰은 즉시 무효); `resolveAccess(pool, accessToken): Promise<string | null>`(회원 id); `revokeSession(pool, accessToken)`, `revokeAllSessionsIn(tx, userId)`.
- Produces: `registerAuth(app)` — `Authorization: Bearer` → `req.userId`; `requireUser(req, reply)` 없으면 401 `unauthenticated`.
- `passwords.ts`·`rate-limit.ts`는 bara-edu 복사(`verifyPassword`는 `$2a$`/`$2b$` 해시를 받아야 함).

- [ ] **Step 1: 테스트** — 발급한 접근 토큰 → `resolveAccess` = userId; 1시간 1초 뒤(시계 주입) → null; `refreshTokens` 두 번째 호출(같은 갱신 토큰) → null; DB에 원문 토큰이 없음(`select count(*) where access_hash = <원문>` = 0); 가드: 토큰 없음·이상한 토큰 → 401 형식 `{error:{code:'unauthenticated'}}`.
- [ ] **Step 2:** FAIL 확인
- [ ] **Step 3:** 구현(토큰 생성 `randomBytes(32).toString('base64url')`, 해시 `sha256 hex`)
- [ ] **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): auth 스키마·토큰 발급·회전·가드`

### Task 3: 데이터 스키마 이식 + RLS 회귀

**Files:** Create `api/db/02-schema.sql`, `api/db/03-grants.sql`; Test `api/test/{db-schema,rls-regression}.test.ts`

- 원본: `supabase/migrations/0001,0003,0004,0005,0006,0007`의 표·인덱스·RLS 정책·`set_updated_at`·`handle_new_user`(auth.users after insert → profiles). `references auth.users(id)`는 그대로(Task 2의 표).
- 제거: `0002_storage.sql` 전부, `pg_net`·`vault`·`net.http_post`, `extensions` 스키마 참조.
- 감정 분석 트리거 `notify_analyze_sentiment()`는 **pending 행 만들기까지만** 남긴다(옵트아웃·빈 텍스트면 행 없음 — 0007 규칙 그대로). HTTP 호출 부분 삭제. 처리는 Task 8 워커.
- grant: `mindsnap_authenticated`에 8개 표 select, 그리고 0001~0005 정책이 허용하는 insert/update만(삭제 grant 없음 — 지금처럼 하드 삭제는 서비스 역할만). `personality_test_content`는 select만. `sentiment_analysis`는 select만. `mindsnap_app`은 두 역할의 멤버(`set role` 가능).

- [ ] **Step 1: 테스트** — `rls-regression.test.ts`: 회원 A·B 생성(서비스 역할) 후 `withUser(A)`로: 각 표 `select *` → A 행만; B의 `snaps` update → 0행; `delete from snaps` → 권한 오류(42501); `insert into snaps(user_id=B)` → RLS 오류; `sentiment_analysis` insert → 42501. `db-schema.test.ts`: `auth.users` insert → `profiles` 행 생성; 스냅 update → `updated_at` 갱신; 분석 끈 회원의 note 있는 스냅 insert → `sentiment_analysis` 0행, 켠 회원 → `pending` 1행, note 빈 스냅 → 0행; remember_today insert → pending 1행.
- [ ] **Step 2:** FAIL
- [ ] **Step 3:** SQL 작성
- [ ] **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): mindsnap 스키마·RLS 이식(Supabase 전용 부분 제거)`

### Task 4: 이메일 로그인·비밀번호·내 정보

**Files:** Create `api/src/auth/email-routes.ts`, `api/src/mail/{mailer,ses}.ts`; Test `api/test/{auth-email,ses}.test.ts`

**경로:**
- `POST /v1/auth/login {email, password}` → 200 `TokenPair & { user }` | 400 `invalid_credentials`(이메일 없음·비번 틀림·소셜 전용 계정 모두 같은 응답) | 429 `rate_limited`(IP 15분 20회, 이메일 15분 10회)
- `POST /v1/auth/logout` (Bearer) → 204
- `POST /v1/auth/refresh {refreshToken}` → 200 `TokenPair` | 401
- `POST /v1/auth/password {currentPassword, newPassword}` (Bearer) → 204 | 400 `invalid_credentials`·`validation`(6자 미만)·`same_password`. 성공 시 다른 세션 모두 폐기.
- `POST /v1/auth/password-reset/request {email}` → 항상 202(존재 여부 숨김, 응답 시간 최소 400ms로 맞춤). 비밀번호가 있는 계정만 메일 발송. IP 1시간 5회.
- `POST /v1/auth/password-reset/confirm {token, newPassword}` → 204(세션 전부 폐기) | 400 `invalid_token`. 토큰 유효 1시간, 1회용.
- `GET /v1/me` → `{ id, email, displayName, providers: string[] }`
- **이메일 가입 경로 없음** — `POST /v1/auth/signup` → 404.

**Interfaces:** Produces `interface Mailer { send(msg: MailMessage): Promise<void> }`, `type MailMessage = { kind: 'password_reset'; to: string; link: string } | { kind: 'password_changed'; to: string }`, `MemoryMailer`(테스트), `SesMailer`. 재설정 링크 `${webOrigin}/login?reset=true&token=<token>`.

- [ ] **Step 1: 테스트** — `$2a$` 해시로 만든 회원 로그인 성공; 틀린 비번·없는 이메일·구글 전용 회원 → 모두 같은 400 본문; 11번째 시도 429; 재설정 요청: 있는 이메일 → 메일 1통, 없는 이메일 → 0통, 둘 다 202; 확인 후 같은 토큰 재사용 → 400; 확인 후 옛 접근 토큰 → 401; `/v1/auth/signup` → 404; SES 메일 본문에 링크 포함·발신 주소 `no-reply@ylia.io`(SES 클라이언트 가짜).
- [ ] **Step 2:** FAIL → **Step 3:** 구현(bara-edu `auth/service.ts`·`mail/ses.ts`에서 해당 부분만 가져옴) → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 이메일 로그인·비밀번호 변경·찾기(가입 없음)`

### Task 5: 소셜 로그인(구글·애플) 흐름

**Files:** Create `api/src/auth/oauth/{provider,google,apple,routes}.ts`; Test `api/test/{oauth-flow,oauth-google,oauth-apple}.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type ProviderIdentity = { providerId: string; email: string | null; emailVerified: boolean; refreshToken?: string };
  interface OAuthProvider {
    name: 'google' | 'apple';
    authorizeUrl(p: { state: string; nonce: string; redirectUri: string }): string;
    exchange(p: { code: string; nonce: string; redirectUri: string }): Promise<ProviderIdentity>;
    revoke?(refreshToken: string): Promise<void>;
  }
  class FakeProvider implements OAuthProvider  // 테스트: code 문자열에 미리 등록한 identity를 돌려줌
  ```
- 경로:
  - `GET /v1/auth/oauth/:provider/start?client=web|native&code_challenge=<S256>` → 302 provider. state·nonce 무작위, `oauth_states`에 10분. IP 10분 30회.
  - `GET|POST /v1/auth/oauth/:provider/callback` (애플은 `response_mode=form_post` → POST) → state 확인·1회용 삭제 → `exchange` → 회원 찾기/만들기 → `auth_codes` 2분 → 302 `web: ${webOrigin}/auth/callback?code=` / `native: io.ylia.mindsnap://auth-callback?code=`. 오류 시 같은 주소에 `?error=<code>`(`email_in_use`, `invalid_state`, `provider_error`).
  - `POST /v1/auth/token {code, codeVerifier}` → `TokenPair & { user }` | 400 `invalid_grant`. 코드 1회용.
- 회원 찾기 규칙: `identities (provider, providerId)` 있음 → 그 회원(`last_sign_in_at` 갱신, 새 refreshToken 있으면 저장). 없음 → `email`이 있고 `lower(email)` 회원이 이미 있으면 `email_in_use`. 아니면 `auth.users`(email, `email_confirmed_at = now()` if verified) + identity 생성(트리거가 profiles 생성).
- 구글: `openid email profile`, `access_type=offline` 안 씀. id_token을 `jose.createRemoteJWKSet('https://www.googleapis.com/oauth2/v3/certs')`로 검증, `aud = clientId`, `iss ∈ {accounts.google.com, https://accounts.google.com}`, `nonce` 일치.
- 애플: `scope=name email`, `response_mode=form_post`. client secret = ES256 JWT(`iss=teamId, sub=servicesId, aud=https://appleid.apple.com, kid=keyId`, 유효 5분, 매 요청 생성). id_token을 `https://appleid.apple.com/auth/keys`로 검증, `aud = servicesId`, `nonce` 일치. `email_verified`는 문자열 `"true"`일 수 있음. refresh_token 저장. `revoke(refreshToken)` → `POST https://appleid.apple.com/auth/revoke`.
- JWKS 주소·토큰 주소는 생성자 인자로 받아 테스트에서 로컬 가짜 서버(jose로 만든 키)로 바꾼다.

- [ ] **Step 1: 테스트** — `oauth-flow`(FakeProvider): 새 구글 회원 → 회원·identity·profiles 1개씩, 토큰 교환 성공; 같은 providerId 두 번째 → 같은 회원 id; 다른 provider·같은 이메일 → 리다이렉트 `error=email_in_use`, 회원 수 그대로; 애플 두 번째 로그인 email null → 기존 회원; 모르는 state → `error=invalid_state`; 만료 state(시계 주입) → 같음; verifier 틀림 → 400; 같은 코드 두 번 → 두 번째 400; native → `io.ylia.mindsnap://auth-callback?code=`로 시작. `oauth-google`/`oauth-apple`: 가짜 JWKS로 서명한 id_token — aud 틀림·nonce 틀림·만료 → reject; 정상 → `ProviderIdentity`; 애플 client secret JWT 헤더 `alg=ES256, kid=keyId`.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 구글·애플 로그인(PKCE 앱 코드 교환)`

### Task 6: 기록 API

**Files:** Create `api/src/data/{rows,profile,records,trash,personality,activity,sentiment}.ts`; Test `api/test/{records,profile,trash,personality,activity}.test.ts`

모든 경로 Bearer 필수, `withUser` 안에서 실행(권한은 RLS가 막음). 응답 행은 DB 열 이름 그대로(`to_jsonb(t)`, UTC) — 앱 `lib/mappers.ts`의 `*Row` 타입과 같은 모양. 없는 행·남의 행은 404 `not_found`.

| 앱 함수(`lib/supabase-service.ts`) | 경로 |
|---|---|
| getUser / updateUserNickname / canChangeNickname | `GET /v1/profile` → profiles 행 · `PATCH /v1/profile {displayName}` → 30일 안이면 409 `nickname_cooldown {daysRemaining}` |
| get/updateSentimentAnalysisPreference | `GET/PUT /v1/profile/sentiment-preference {enabled}` |
| createSnap / getSnaps / getSnap / updateSnap / deleteSnap / restoreSnap | `POST /v1/snaps`, `GET /v1/snaps?limit=30`(삭제 안 된 것, created_at desc), `GET /v1/snaps/:id`, `PATCH /v1/snaps/:id {title?,note?,tags?,image_path?,audio_path?}`, `DELETE /v1/snaps/:id`(soft), `POST /v1/snaps/:id/restore` |
| mood record 5개 | 같은 모양 `/v1/mood-records`(PATCH 없음) |
| remember today 6개 | 같은 모양 `/v1/remember-today` |
| getTrashItems / restoreTrashItem | `GET /v1/trash` → `{snaps, moodRecords, rememberToday}` (deleted_at 14일 이내) |
| personality content / results 3개 | `GET /v1/personality-content/:testType`, `POST /v1/personality-results`, `GET /v1/personality-results?testType=`, `GET /v1/personality-results/:id` |
| logUserActivity | `POST /v1/activity-log {action, category, details?, sessionId?}` (user_agent는 요청 헤더에서) |
| getSentimentAnalysisForUser | `GET /v1/sentiment?sourceTable=&sourceIds=a,b` |

- 입력 검증 zod: 스냅 title 1~200자, mood_level 1~5, `testType ∈ {shape, enneagram, life_cycle}`, `image_path`/`audio_path`는 `^<본인 id>/<스냅 id>/(image|audio)\.[a-z0-9]+$`만 허용(아니면 400).
- [ ] **Step 1: 테스트** — 각 경로 정상 1개 + Review Focus 1번(B의 id로 GET/PATCH/DELETE/restore → 404); 응답 `created_at`이 `+00:00`로 끝남; 30일 닉네임 규칙(29일 → 409, 30일 → 200); 휴지통 15일 지난 항목 제외; 다른 회원 경로를 `image_path`로 → 400.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 기록·프로필·휴지통·성격검사·활동 기록 API`

### Task 7: 파일(서명 URL)

**Files:** Create `api/src/storage/{storage,s3,routes}.ts`; Test `api/test/storage.test.ts`

**Interfaces:** Produces
```ts
interface Storage {
  presignPut(key: string, contentType: string, contentLength: number, ttlSeconds: number): Promise<string>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
  delete(keys: string[]): Promise<void>;
  deletePrefix(prefix: string): Promise<number>;
}
class MemoryStorage implements Storage   // 테스트
class S3Storage implements Storage       // bara-edu storage/s3.ts 확장
```
- `POST /v1/media/upload-url {snapId, kind: 'image'|'audio', contentType, size}` → `{ path, url, headers: {'Content-Type','Content-Length'} }`. 스냅이 본인 것이어야 함(404), 형식·크기 위반 400.
- `POST /v1/media/signed-urls {paths: string[]}`(최대 50) → `{ urls: Record<path, string> }`. 본인 접두어가 아닌 경로가 하나라도 있으면 403.
- `POST /v1/media/delete {paths}` → 204, 본인 접두어만.
- [ ] **Step 1: 테스트** — 정상 발급; 11MB 사진 → 400; `image/svg+xml` → 400; B의 스냅으로 → 404; B 경로 서명 → 403; `../` 들어간 경로 → 403. `S3Storage.presignPut`이 만든 URL에 `x-amz-signedheaders`에 `content-length` 포함(가짜 자격증명으로 서명만 확인, 네트워크 없음).
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 사진·음성 서명 URL(S3, 본인 경로만)`

### Task 8: 감정 분석 워커

**Files:** Create `api/src/sentiment/{analyzer,google-nl,worker}.ts`; Test `api/test/sentiment-worker.test.ts`

**Interfaces:**
- Produces `interface SentimentAnalyzer { analyze(text: string): Promise<{ score: number; magnitude: number; entities: { name: string; type: string; salience: number }[] }> }`, `FakeAnalyzer`, `GoogleNlAnalyzer(apiKey, fetchImpl?)`(`POST https://language.googleapis.com/v1/documents:annotateText`, features `extractDocumentSentiment`·`extractEntities`, language 지정 안 함 — 기존 Edge Function과 같게).
- Produces `processPending(pool, analyzer, log, opts?: { limit?: number }): Promise<number>` — `status='pending'`이고 7일 이내인 행을 `for update skip locked`로 최대 20개, 원본 텍스트를 트리거와 같은 규칙으로 다시 만들어(원본 삭제됐거나 회원이 분석을 끈 상태면 → 행 삭제, 보내지 않음) 분석 → `completed`(score, magnitude, entities) 또는 `failed`(error_message 앞 200자). 
- `kickSentiment()` — 기록 생성 경로가 응답 후 `setImmediate`로 한 번 호출. 스케줄러가 1분마다도 호출.
- [ ] **Step 1: 테스트** — Review Focus 4번 전체; 정상 → completed 값 저장; analyzer throw → failed, 원본 기록은 그대로; 처리 직전 회원이 분석을 끄면 analyzer 호출 0회·행 삭제; 동시에 두 번 호출해도 analyzer 호출은 행마다 1회.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 감정 분석 워커(pg_net·Edge Function 대체)`

### Task 9: 회원 탈퇴

**Files:** Create `api/src/account/delete.ts`; Test `api/test/account-delete.test.ts`

- `DELETE /v1/account` (Bearer) → 204. 순서: ① `storage.deletePrefix('<id>/')` (실패 시 로그 `{userId, err}` 후 계속) ② 애플 identity에 refresh token 있으면 `apple.revoke`(실패 시 로그 후 계속) ③ `withService`: `delete from auth.users where id = $1`(cascade로 전부) ④ 응답. 같은 회원 동시 요청 → 두 번째는 401(세션 이미 없음).
- [ ] **Step 1: 테스트** — Review Focus 5번; 정상 → 8개 표에 그 회원 행 0, 다른 회원 행 그대로, Memory 저장소의 그 접두어 0개; 애플 회원 → FakeProvider.revoke 1회 호출.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): 회원 탈퇴(파일·DB·세션·애플 토큰 철회)`

### Task 10: 일일 작업·앱 설정·서버 실행

**Files:** Create `api/src/jobs/scheduler.ts`, `api/src/app-config.ts`, `api/src/secrets.ts`, 완성 `api/src/server.ts`, `api/README.md`; Test `api/test/{scheduler,app-config,secrets}.test.ts`

- 작업(KST): 매분 `processPending`; 03:10 만료된 sessions·oauth_states·auth_codes·email_tokens·rate_limits 삭제; 03:20 **휴지통 14일 지난 행 영구 삭제 + 해당 파일 삭제**(앱 처리방침의 "14일 보관"을 실제로 지키기 위함 — 지금 Supabase는 숨기기만 하고 지우지 않음. Claude 판단, 대표 보고 항목). 03:30 30일 지난 `failed` 분석 행 삭제. 시간대는 ylia-pg-01 백업 창(03:38~04:08) 전.
- `GET /v1/app-config`(로그인 불필요) → `{ minVersion: {ios, android}, storeUrls: {ios, android} }` — 환경변수 `MINDSNAP_MIN_VERSION_IOS`·`_ANDROID`(기본 `"1.2"`), 스토어 주소.
- `secrets.ts`: 운영에서 `*_PARAM` 환경변수(SSM 이름)로 DB URL·구글·애플·Google NL 키를 읽는다(bara-edu `secrets.ts` 방식). 평문 환경변수는 `NODE_ENV!=production`에서만 허용.
- README: 로컬 실행·테스트(도커 없음), 환경변수 표, systemd 예시(`MemoryMax=192M`, `Restart=always`, `ExecStart=/usr/bin/node --max-old-space-size=128 dist/server.js`). 운영 설치 절차는 3차 계획에서.
- [ ] **Step 1: 테스트** — 15일 전 삭제 스냅·그 파일 → 작업 후 0, 13일 전 → 남음; 만료 세션 삭제; app-config 기본값; production + 평문 키 → throw.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS, `npm run build` 성공, `node dist/server.js`(로컬 테스트 DB 주소)로 `/healthz` 200
- [ ] **Step 5: 커밋** `feat(api): 일일 정리·최소 버전 설정·서버 실행`

### Task 11: 운영 데이터 이관 스크립트

**Files:** Create `api/scripts/migrate-from-supabase.ts`; Test `api/test/migrate.test.ts`, `api/test/helpers/fake-supabase.sql`

- 사용법(bara-edu 방식): 접속 주소는 **환경변수 이름**으로 넘김. `--source SUPABASE_DB_URL --target TARGET_DB_ADMIN_URL [--media]`.
- 원본: `begin transaction isolation level repeatable read read only` 한 번. `auth.users`(id, email, encrypted_password, email_confirmed_at, raw_user_meta_data 중 `display_name`만, created_at, updated_at), `auth.identities`(provider, provider_id, user_id, email, created_at, last_sign_in_at — `provider in ('google','apple','email')`만), public 8개 표 전부.
- 대상: 한 트랜잭션, `set local role mindsnap_service`, 트리거 `on_auth_user_created`·`notify_analyze_sentiment`가 이관 중 행을 만들지 않게 `session_replication_role = replica`(관리자 연결에서만). 대상이 비어 있지 않으면 중단.
- 검증 후 커밋: 표별 건수 일치 + 표별 체크섬(`md5(string_agg(t::text, '' order by id))`, 원본·대상 같은 열 순서로) 일치 + `profiles` 수 = `auth.users` 수. 하나라도 다르면 롤백, 표 이름과 두 숫자만 출력(내용 출력 금지).
- `--media`: Supabase Storage `media` 버킷 객체 목록(서비스 키로 Storage REST) → 같은 키로 S3 업로드 → 개수·바이트 합 대조.
- [ ] **Step 1: 테스트** — `fake-supabase.sql`(auth.users·auth.identities·public 8개 표를 Supabase 열 이름으로 만든 작은 DB, 회원 3명: 구글·애플·이메일)로: 이관 후 건수·회원 id 동일; 이메일 회원이 원래 비밀번호로 `/v1/auth/login` 성공; FakeProvider로 같은 구글 providerId 로그인 → 같은 회원 id; 대상에 행이 있으면 중단·변경 0; 원본 한 행 변조한 체크섬 불일치 → 롤백(대상 0행); 이관 중 `sentiment_analysis` 추가 생성 0.
- [ ] **Step 2:** FAIL → **Step 3:** 구현 → **Step 4:** PASS
- [ ] **Step 5: 커밋** `feat(api): Supabase → 새 DB 이관 스크립트(건수·체크섬 대조)`

### Task 12: 전체 점검

- [ ] `cd api && npm test` 전부 PASS, `npm run build` 성공, 루트 `npx tsc --noEmit` 성공
- [ ] qa-reviewer·privacy-security-officer 점검(토큰 저장, OAuth state/PKCE, 서명 URL 경로 검사, 로그에 이메일·토큰 없음)
- [ ] 결과를 설계 문서 "진행 현황"에 기록(브랜치·커밋·테스트 수, 남은 일: 2차 앱 교체, 3차 서버 설치·리허설·전환)
- [ ] 커밋 `docs: 1차 API 완료 기록`. **push·main 병합은 대표 확인 후**.

---

## 다음 계획(이 문서 범위 밖)

- **2차**: 앱 교체 — `lib/supabase*.ts`·`lib/auth.ts`·`lib/storage.ts`·`lib/analytics.ts`·`contexts/AuthContext.tsx`를 API 호출로, 로그인 화면(이메일 가입·카카오 제거), `/auth/callback` 페이지, 최소 버전 확인 화면, 처리방침, 앱 1.2 빌드. Supabase 패키지 제거.
- **3차**: 운영 설치(각 항목 대표 확인) — ylia-pg-01 DB·역할, WAS systemd, WEB nginx `api.mindsnap.ylia.io`·인증서, Route53, S3·IAM·SSM, 애플·구글 콘솔(대표와 함께), 리허설, 스토어 심사, 전환일 런북.
