# mindsnap 2차: 앱 코드를 새 API로 교체 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 웹·앱(같은 Next 코드)이 Supabase 대신 1차에서 만든 새 API(`api/`)를 부르게 바꾼다. 화면 동작은 지금과 같게 유지한다. 카카오 로그인과 이메일 회원가입은 빼고, 앱 최소 버전 확인 기능을 넣는다. 개인정보처리방침도 고친다.

**Architecture:** `lib/api/`에 Next·Capacitor·React를 전혀 모르는 작은 API 클라이언트를 둔다. 하는 일은 Bearer 토큰 붙이기, 401 때 한 번만 갱신하기, 오류 형식 통일, PKCE, 버전 비교다. 화면이 부르는 함수 이름과 모양(`lib/auth.ts`, `lib/data-service.ts`(옛 `supabase-service.ts`), `lib/storage.ts`, `lib/analytics.ts`)은 그대로 두고 속만 이 클라이언트 호출로 바꾼다. API가 Supabase와 같은 행 모양(snake_case)을 돌려주므로 `lib/mappers.ts`는 바꾸지 않는다. 계약(요청·응답 모양)은 `api/test/client/` 아래 시험이 실제 `buildApp` + embedded-postgres에 이 클라이언트를 붙여(`app.inject` 기반 fetch) 확인한다.

**Tech Stack:** Next 14.0.4(이 저장소 버전, 업그레이드 안 함), React 18, Capacitor 8(`@capacitor/app`·`@capacitor/browser`, 새 플러그인 추가 없음), TypeScript 5, 시험은 `api/`의 Vitest 3 + embedded-postgres(도커 없음).

**Spec:** `docs/superpowers/specs/2026-11-26-mindsnap-migration-design.md`(§4 앱 쪽 교체, §5 로그인, §6 파일, §9-1 새 앱, §17 "2차 때 챙길 것"). API 계약의 정본은 `api/src/**` 코드(1차 `f40aac7`)다.

## Global Constraints

- **이 브랜치(`feat/app-cutover`)는 3차 전환일 전까지 main에 병합하지 않는다.** main은 push 즉시 Amplify가 배포하는데, 새 API 서버가 아직 없어서 웹이 멈춘다. push도 대표 확인 후에만 한다.
- Supabase를 쓰는 코드는 앱 쪽에서 0이 되어야 한다(`@supabase/supabase-js` 의존성 삭제, `lib/supabase.ts` 삭제). `supabase/` 폴더(옛 마이그레이션·함수)는 Supabase 삭제(전환 1주 뒤) 때까지 그대로 둔다.
- `lib/api/**`는 상대 경로 import만 쓰고 `next`·`react`·`@capacitor/*`·`@/` 별칭을 import하지 않는다(api의 Vitest가 그대로 불러 시험하기 위해). `lib/data-service.ts`·`lib/storage.ts`·`lib/analytics.ts`·`lib/mappers.ts`·`lib/types.ts`도 같은 규칙을 지킨다. Capacitor는 `lib/auth.ts`·`contexts/`·`components/`·`app/`에서만 쓴다.
- API 주소: `process.env.NEXT_PUBLIC_API_URL`, 비어 있으면 `https://api.mindsnap.ylia.io`(값 끝 `/` 제거). 정적 앱 빌드가 환경변수 없이도 맞는 주소를 갖게 하기 위함.
- 세션 저장 위치: `localStorage` 키 `mindsnap.session`(지금 Supabase도 WebView의 localStorage를 씀, 새 플러그인 없음). PKCE 임시값: `localStorage` 키 `mindsnap.pkce`, 쓰고 나면 바로 지운다. 기존 키 `mindSnap_sessionId`(활동 기록용)는 그대로 둔다.
- 오류는 API 응답 `{ error: { code, message, field?, ...extra } }`를 `ApiError`로 바꾼다. 화면에는 서버의 한국어 `message`를 그대로 보여 준다. 네트워크 실패만 `'네트워크 연결을 확인해주세요.'`로 바꾼다.
- 토큰 갱신이 실패하면 다시 시도하지 않고 세션을 지운다(= 로그아웃, 다시 로그인)(§17).
- 소셜 로그인은 `'google' | 'apple'`만. 카카오 버튼·타입·문구를 모두 지운다. 이메일 회원가입 화면·함수는 지우고, 이메일 로그인과 비밀번호 찾기·변경은 남긴다(대표 결정 2026-11-26).
- OAuth 돌아오는 곳: 웹은 `${webOrigin}/auth/callback?code=…|error=…`, 앱은 `io.ylia.mindsnap://auth-callback?code=…|error=…`(API 코드 그대로). 시작 주소는 `GET {API}/v1/auth/oauth/{provider}/start?client=web|native&code_challenge=<S256>`.
- OAuth 오류 문구(정확히 이 값):
  - `email_in_use` → `'이미 다른 방법으로 가입된 이메일입니다. 처음 가입한 방법으로 로그인해 주세요.'`
  - `invalid_state` → `'로그인 시간이 지났습니다. 다시 시도해 주세요.'`
  - 그 밖의 값 → `'로그인 중 문제가 생겼습니다. 다시 시도해 주세요.'`
- 비밀 값·토큰을 로그(`console.*`)에 찍지 않는다. 지금 코드의 `console.warn(... url)`처럼 딥링크 URL(코드 포함)을 찍는 줄은 지운다.
- 로컬 docker 금지. 실제 AWS·Supabase·운영 DB 접속 금지(이 단계는 모두 로컬 코드와 시험).
- 커밋 메시지 끝: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **토큰 갱신 중 동시 요청**: 화면이 요청 4개를 동시에 보냈는데 모두 401이면 갱신은 한 번만 해야 한다. 그렇지 않으면 갱신 토큰 회전 때문에 두 번째 갱신이 실패해 사용자가 이유 없이 로그아웃된다. → Task 1 시험 `single-flight refresh`.
2. **insights 화면의 `limit 1000`**: API 목록 상한이 100이라 지금 그대로면 400 오류로 통계 화면이 빈다. → Task 3에서 API 상한을 1000으로 올리고 시험한다.
3. **파일 PUT의 Content-Type**: 발급 때 보낸 형식과 다르면 S3가 거절한다. 파일 형식이 비어 있으면(`file.type === ''`) 기본값(사진 `image/jpeg`, 음성 `audio/webm`)을 업로드 URL 요청과 PUT 양쪽에 똑같이 써야 한다. → Task 3 시험.
4. **소셜 로그인 오류로 돌아온 경우**: `?error=`로 돌아왔을 때 화면이 멈추거나 빈 화면이 되면 안 되고, 위 문구가 로그인 화면에 떠야 한다. PKCE 임시값이 없을 때(다른 기기·탭에서 열린 경우)도 같은 일반 오류 문구로 처리한다. → Task 2 시험 + Task 4 화면.
5. **최소 버전 확인 실패 시**: `/v1/app-config` 호출이 실패하거나 버전 문자열이 이상하면 앱을 막지 않는다(fail-open). 막는 것은 "확실히 낮을 때"뿐. → Task 1 `isVersionLower` 시험 + Task 5.

---

## File Structure

```
lib/api/
  errors.ts        ApiError, toApiError, NETWORK_MESSAGE
  session.ts       Session 타입, SessionStore 인터페이스, createLocalSessionStore, createMemorySessionStore
  client.ts        createApiClient — fetch 래퍼(Bearer, 401→갱신 1회, single-flight)
  pkce.ts          createVerifier, challengeS256
  version.ts       isVersionLower
  auth-api.ts      로그인·로그아웃·토큰 교환·비밀번호 API 호출(화면 의존 없음)
  instance.ts      getApi / setApiForTests / API_BASE_URL — 앱 전체가 쓰는 하나의 클라이언트
lib/auth.ts          (교체) 화면용 로그인 함수 — Capacitor·window 처리
lib/data-service.ts  (이름 변경·교체) 옛 lib/supabase-service.ts
lib/storage.ts       (교체) 업로드 URL·서명 URL·삭제
lib/analytics.ts     (교체) POST /v1/activity-log
contexts/AuthContext.tsx        (교체) 세션 저장소 구독, /v1/me로 확인
app/auth/callback/page.tsx      (신규) 웹 OAuth 복귀
app/login/page.tsx              (수정) 가입·카카오 제거, 오류 문구, 비밀번호 재설정 양식
components/UpdateGate.tsx       (신규) 앱 최소 버전 확인
app/layout.tsx                  (수정) UpdateGate 감싸기
app/privacy-policy/page.tsx     (수정) 수탁자·국외 이전·가입 문구
api/src/data/records.ts         (수정) 목록 상한 100 → 1000
api/test/helpers/inject-fetch.ts (신규) app.inject 기반 fetch
api/test/client/*.test.ts       (신규) 클라이언트 단위·계약 시험
```

---

### Task 1: API 클라이언트 핵심(`lib/api/`)

**Files:** Create `lib/api/{errors,session,client,pkce,version}.ts`, `api/test/helpers/inject-fetch.ts`; Test `api/test/client/{client,pkce,version}.test.ts`

**Interfaces (Produces):**
- `class ApiError extends Error { status: number; code: string; field?: string; extra: Record<string, unknown> }` — `code`는 서버 `error.code`, 네트워크 실패는 `status 0`·`code 'network'`·message `NETWORK_MESSAGE = '네트워크 연결을 확인해주세요.'`. 서버가 JSON이 아닌 응답을 주면 `code 'internal'`, message `'요청 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.'`.
- `type MeUser = { id: string; email: string | null; displayName: string | null; providers: string[] }`
- `type Session = { accessToken: string; refreshToken: string; expiresAt: string; user: MeUser }`
- `interface SessionStore { get(): Session | null; set(s: Session | null): void; subscribe(cb: (s: Session | null) => void): () => void }` — `set`은 구독자 모두에게 알린다. `createLocalSessionStore(storage: Pick<Storage,'getItem'|'setItem'|'removeItem'>, key = 'mindsnap.session')`(깨진 JSON이면 `null`로 보고 키를 지움), `createMemorySessionStore()`.
- `createApiClient(opts: { baseUrl: string; fetch: typeof fetch; store: SessionStore }): ApiClient`
  - `ApiClient.request<T>(method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE', path: string, opts?: { body?: unknown; query?: Record<string, string | number | undefined>; auth?: boolean /*기본 true*/ }): Promise<T>` — JSON 본문, 204면 `undefined`. 세션이 있으면 `Authorization: Bearer`. 401이고 세션이 있으면 `POST /v1/auth/refresh {refreshToken}` 1회 → 성공하면 새 토큰으로 store 갱신(user는 유지) 후 원 요청 1회 재시도, 실패하면 `store.set(null)` 후 ApiError(401) throw. 갱신은 동시에 하나만(진행 중 Promise 공유).
  - `ApiClient.store: SessionStore`, `ApiClient.baseUrl: string`
- `createVerifier(): string`(43~128자, `[A-Za-z0-9._~-]`), `challengeS256(verifier: string): Promise<string>`(base64url, 패딩 없음, 43자) — `globalThis.crypto`(WebCrypto) 사용.
- `isVersionLower(current: string, min: string): boolean` — 숫자 `.` 구분 비교, 모자란 자리는 0. 어느 쪽이든 형식이 이상하면(빈 값, 숫자 아닌 칸) `false`.
- `injectFetch(app: FastifyInstance): typeof fetch` — URL의 path+query로 `app.inject`를 부르고 `Response`를 돌려준다(헤더·상태·본문 그대로). 다른 호스트(파일 PUT 등)는 시험이 따로 가로챈다.

- [ ] **Step 1: 실패하는 시험 작성** — `api/test/client/client.test.ts`(가짜 fetch 사용, DB 불필요):
  - `attaches bearer`: 세션이 있으면 `Authorization: Bearer <access>`, `auth:false`면 안 붙음.
  - `maps error body`: 400 `{error:{code:'validation',message:'입력값이 올바르지 않습니다.',field:'title'}}` → `ApiError{status:400, code:'validation', field:'title', message:'입력값이 올바르지 않습니다.'}`.
  - `network failure`: fetch reject → `ApiError{status:0, code:'network', message:'네트워크 연결을 확인해주세요.'}`.
  - `refresh then retry`: 첫 호출 401 → refresh 200 → 재시도 200. store의 토큰이 새 값, `user`는 그대로.
  - `single-flight refresh`: 401 받는 요청 4개를 동시에 → refresh 호출 1번, 4개 모두 성공.
  - `refresh failure signs out`: refresh 401 → store `null`, 원 호출이 status 401로 reject, refresh 재시도 없음(fetch 호출 수 확인).
  - `204 returns undefined`.
  - `local store`: 깨진 JSON → `get()` null이고 키 삭제. `set` 하면 구독자 호출.
  - `pkce.test.ts`: 길이·문자 규칙. RFC 7636 부록 B 값: verifier `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` → challenge `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`.
  - `version.test.ts`: `('1.1','1.2')→true`, `('1.2','1.2')→false`, `('1.10','1.9')→false`, `('1.2','1.2.1')→true`, `('','1.2')→false`, `('1.2','abc')→false`.
- [ ] **Step 2: 실행해서 실패 확인** — `cd api && npx vitest run test/client` → 모듈 없음으로 FAIL.
- [ ] **Step 3: 구현** — 위 Interfaces대로 `lib/api/*.ts`와 `inject-fetch.ts`.
- [ ] **Step 4: 통과 확인** — `cd api && npx vitest run test/client` PASS, 루트 `npx tsc --noEmit` exit 0.
- [ ] **Step 5: 커밋** — `feat(app): 새 API 클라이언트 핵심(토큰 갱신·오류·PKCE·버전 비교)`

---

### Task 2: 로그인 계층(`lib/api/auth-api.ts`, `lib/auth.ts`, `AuthContext`)

**Files:** Create `lib/api/{auth-api,instance}.ts`; Modify(전체 교체) `lib/auth.ts`, `contexts/AuthContext.tsx`; Test `api/test/client/auth-contract.test.ts`

**Interfaces:**
- Consumes: Task 1 전부. API 경로: `POST /v1/auth/login {email,password}` → `{accessToken,refreshToken,expiresAt,user}`, `POST /v1/auth/token {code,codeVerifier}` → 같은 모양, `POST /v1/auth/logout`(204), `POST /v1/auth/password {currentPassword,newPassword}`(204), `POST /v1/auth/password-reset/request {email}`(202), `POST /v1/auth/password-reset/confirm {token,newPassword}`(204), `GET /v1/me` → `MeUser`, `DELETE /v1/account`(204).
- Produces (`lib/api/auth-api.ts`, 모두 `client: ApiClient`를 첫 인자로 받음):
  - `loginWithPassword(client, email, password): Promise<Session>` — store에 저장까지.
  - `exchangeCode(client, code, verifier): Promise<Session>` — store에 저장까지.
  - `fetchMe(client): Promise<MeUser>` — store의 user를 새 값으로 바꿔 저장.
  - `logout(client): Promise<void>` — 서버 호출 실패해도 store는 비운다.
  - `changePassword(client, current, next)`, `requestPasswordReset(client, email)`, `confirmPasswordReset(client, token, next)`, `deleteAccountApi(client)`(성공 시 store 비움).
  - `oauthStartUrl(baseUrl, provider: 'google'|'apple', client: 'web'|'native', challenge): string`
  - `oauthErrorMessage(code: string | null): string` — Global Constraints 문구 3개.
- Produces (`lib/api/instance.ts`): `API_BASE_URL`(Global Constraints 규칙), `getApi(): ApiClient`(처음 부를 때 `createApiClient({ baseUrl: API_BASE_URL, fetch: globalThis.fetch.bind(globalThis), store: createLocalSessionStore(window.localStorage) })`, 서버 렌더 중(`typeof window === 'undefined'`)에는 메모리 store), `setApiForTests(client: ApiClient | null)`.
- Produces (`lib/auth.ts`, 화면이 쓰는 이름 유지): `subscribeToAuthChanges(cb: (user: MeUser | null) => void): () => void`(구독 즉시 현재 값 1회 호출), `signInWithEmail(email, password): Promise<{ user: MeUser | null; error: string | null }>`, `type SocialProvider = 'google' | 'apple'`, `signInWithProvider(provider): Promise<{ error: string | null }>`, `handleNativeAuthDeepLink(url): Promise<boolean>`, `completeWebOAuth(params: URLSearchParams): Promise<{ error: string | null }>`, `subscribeToAuthErrors(cb: (message: string) => void): () => void`(앱 딥링크 오류를 로그인 화면에 전달), `sendPasswordReset(email)`, `confirmPasswordReset(token, newPassword): Promise<{ error: string | null }>`, `signOutUser()`, `updatePassword(current, next)`, `deleteAccount()`, `updateProfile({ displayName })`, 그리고 `EmailFindModal`이 쓰는 `sendVerificationEmail`·`verifyCode`(지금 비활성 구현 그대로). 삭제: `signUpWithEmail`, `getCurrentUser`, `isUserAuthenticated`, `checkEmailExists`, `generateVerificationCode`(호출하는 곳 없음).
  - `signInWithProvider`: verifier 만들고 `localStorage['mindsnap.pkce'] = {verifier, provider, createdAt}` → 웹은 `window.location.href = oauthStartUrl(...,'web',...)`, 앱은 `Browser.open({ url: oauthStartUrl(...,'native',...), presentationStyle: 'popover' })`.
  - `completeWebOAuth`·`handleNativeAuthDeepLink`: `error` 있으면 `oauthErrorMessage(error)`, PKCE 임시값 없거나 30분 넘었으면 일반 오류 문구. 교환 성공·실패 상관없이 임시값 삭제. 앱은 마지막에 `Browser.close()`(지금처럼).
  - 활동 기록은 지금과 같은 시점·같은 내용으로 남긴다(로그인 성공 뒤 `LOGIN`, 로그아웃 전에 `LOGOUT`, 비밀번호 변경 `CHANGE_PASSWORD`, 닉네임 `CHANGE_NICKNAME`+`EDIT_PROFILE`). 소셜 로그인 성공 뒤에도 `LOGIN {loginMethod: provider}`를 남긴다(지금은 Supabase 이벤트로 기록이 안 됐음 — 판단: 이메일 로그인과 같게 맞춤).
  - `updateProfile`: `PATCH /v1/profile {displayName}`. 409 `nickname_cooldown`이면 서버 문구로 throw. 성공하면 `fetchMe`로 store의 displayName 갱신.
  - `deleteAccount`: 204면 `{ error: null }`(옛 `{success:true}` 확인 코드 삭제)(§17).
- `contexts/AuthContext.tsx`: `AppUser { uid, email, displayName }` 모양 그대로. `toAppUser(me)` = `{ uid: me.id, email: me.email, displayName: me.displayName }`. 처음 열 때 세션이 있으면 `fetchMe`로 한 번 확인(401·갱신 실패 → 로그아웃 상태, 네트워크 실패 → 저장된 user 유지). 확인이 끝날 때까지 `loading: true`. 앱 딥링크 리스너는 지금처럼.

- [ ] **Step 1: 실패하는 계약 시험 작성** — `api/test/client/auth-contract.test.ts`(실제 `makeApp` + `setupTestDb` + `injectFetch`, 이메일 회원은 `test/helpers/users.ts`, 소셜은 `FakeProvider`):
  - `email login stores session`: 맞는 비밀번호 → store에 세션, `user.id`가 회원 id. 틀린 비밀번호 → `ApiError code 'invalid_credentials'`, message `'이메일 또는 비밀번호가 올바르지 않습니다.'`, store는 null.
  - `expired access refreshes`: 시계를 접근 토큰 만료 뒤로 옮기고 `fetchMe` → 성공, store 토큰 바뀜.
  - `oauth pkce round trip`: `oauthStartUrl(...,'web',challenge)`를 inject → 302 → 콜백 → `${webOrigin}/auth/callback?code=` 리디렉트에서 code 추출 → `exchangeCode` 성공. 같은 code 재사용 → `code 'invalid_grant'`.
  - `oauthErrorMessage` 3가지 값.
  - `logout revokes`: logout 뒤 옛 접근 토큰으로 `/v1/me` → 401, store null.
  - `password reset`: request → `MemoryMailer`의 링크에서 token 추출 → confirm 204 → 새 비밀번호로 로그인 성공.
  - `delete account clears store`: 204, store null, 같은 토큰으로 `/v1/me` 401.
- [ ] **Step 2: 실행해서 실패 확인** — `cd api && npx vitest run test/client/auth-contract.test.ts` FAIL.
- [ ] **Step 3: `lib/api/auth-api.ts`·`instance.ts` 구현**, 시험 통과 확인.
- [ ] **Step 4: `lib/auth.ts`·`contexts/AuthContext.tsx` 교체** — 위 Produces대로. `@supabase/*` import 0.
- [ ] **Step 5: 확인** — `cd api && npm test` 전부 PASS, 루트 `npx tsc --noEmit`은 이 시점엔 로그인 화면(`signUpWithEmail` import, Task 4에서 정리)과 `lib/supabase-service.ts`(Task 3) 때문에 실패할 수 있다 → 실패하면 오류가 그 두 곳뿐인지 확인해 보고서에 적는다.
- [ ] **Step 6: 커밋** — `feat(app): 로그인 계층을 새 API로 교체(PKCE 소셜·이메일·토큰 갱신)`

---

### Task 3: 데이터·파일·활동 기록(`lib/data-service.ts`, `lib/storage.ts`, `lib/analytics.ts`) + 목록 상한

**Files:** Rename `lib/supabase-service.ts` → `lib/data-service.ts`(전체 교체); Modify(전체 교체) `lib/storage.ts`, `lib/analytics.ts`; Modify 이 파일을 import하는 화면 13개와 `lib/hooks/useSentimentMap.ts`의 import 경로만; Modify `api/src/data/records.ts`(`listQuery` 상한 `max(100)` → `max(1000)`), `api/test/records.test.ts`(상한 시험 갱신); Test `api/test/client/data-contract.test.ts`

**Interfaces:**
- Consumes: Task 1·2(`getApi`, `setApiForTests`). API 경로는 1차 코드 그대로: `/v1/snaps`·`/v1/mood-records`·`/v1/remember-today`(GET 목록 `?limit`, GET `/:id`, POST, DELETE `/:id` 204, POST `/:id/restore` 204, PATCH는 snaps·remember-today만), `/v1/trash` → `{snaps, moodRecords, rememberToday}`, `/v1/personality-content/:testType`, `/v1/personality-results`(POST, GET `?testType`, GET `/:id`), `/v1/sentiment`, `/v1/profile`(GET·PATCH), `/v1/profile/sentiment-preference`(GET·PUT `{enabled}`), `/v1/activity-log`(POST 204), `/v1/media/upload-url`·`signed-urls`·`delete`.
- Produces: 화면이 지금 import하는 함수 이름·인자·반환 타입을 그대로 둔다(`createSnap`, `getSnaps`, `getSnap`, `updateSnap`, `deleteSnap`, `restoreSnap`, `createMoodRecord`, `getMoodRecords`, `getMoodRecord`, `deleteMoodRecord`, `restoreMoodRecord`, `createRememberToday`, `getRememberToday`, `getRememberTodayItem`, `updateRememberToday`, `deleteRememberToday`, `restoreRememberToday`, `getPersonalityTestContent`, `createPersonalityTestResult`, `getPersonalityTestResults`, `getPersonalityTestResultById`, `getTrashItems`, `restoreTrashItem`, `getSentimentAnalysisForUser`, `getSentimentAnalysisPreference`, `updateSentimentAnalysisPreference`, `canChangeNickname`, `updateUserNickname`). `userId` 인자는 남기되 서버로 보내지 않는다(서버가 토큰으로 판단). 호출하는 곳이 없는 `createUser`·`getUser`·`updateUser`, `lib/storage.ts`의 `deleteSnapMediaFiles`는 지운다.
  - 지금과 같은 실패 방식 유지: `getSnaps`·`getMoodRecords`·`getRememberToday`·`getPersonalityTestResults`는 오류 때 `[]`, `getSnap`·`getMoodRecord`·`getRememberTodayItem`·`getPersonalityTestResultById`는 404·오류 때 `null`, 나머지는 throw.
  - `createSnap`: `crypto.randomUUID()`로 id → 사진·음성 각각 `uploadSnapMedia` → `POST /v1/snaps {id,title,note,tags,captured_at,image_path,audio_path}` → 활동 기록 `CREATE_SNAP`(지금과 같은 details) → 서명 URL 붙여 반환(§17: 활동 기록은 앱이 직접 남김).
  - `getSnaps` 등 목록: `limit`은 그대로 보낸다(insights의 1000 포함). 서명 URL은 목록 전체 경로를 모아 50개씩 묶어 `POST /v1/media/signed-urls`(1건씩 부르지 않음).
  - `uploadSnapMedia(userId, snapId, kind, file)`: `contentType = file.type || (kind === 'image' ? 'image/jpeg' : 'audio/webm')` → `POST /v1/media/upload-url {snapId, kind, contentType, size: file.size}` → 받은 `url`로 `fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: file })`(`Content-Length`는 브라우저가 붙이므로 직접 넣지 않음). PUT이 2xx가 아니면 `Error('파일 업로드에 실패했습니다.')`. 반환은 서버가 준 `path`.
  - `getSignedUrl(path)`·`getSignedUrls({imagePath,audioPath})`: 시그니처 유지, 실패 시 `undefined`.
  - `canChangeNickname`: `GET /v1/profile`의 `last_nickname_change`로 지금과 같은 계산(30일). `updateUserNickname`: `PATCH /v1/profile`, 실패 시 `{success:false,error:message}`.
  - `logUserActivity(userId, action, category, details)`: `userId`가 비었거나 `'anonymous'`면 아무것도 안 함. 아니면 `POST /v1/activity-log {action, category, details, sessionId}`(user_agent는 서버가 헤더로 저장). 실패는 무시(지금처럼).
- [ ] **Step 1: 실패하는 계약 시험 작성** — `api/test/client/data-contract.test.ts`(실제 app + DB, 업로드 PUT은 `MemoryStorage` 주소를 가로채는 fetch로):
  - `create snap with image`: `File` 대신 `new Blob([...], { type: '' })` → 업로드 URL 요청과 PUT 모두 `image/jpeg`. 저장된 snap의 `image_path` = `<uid>/<id>/image.jpg`, 반환 `imageUrl` 있음, `activity_log`에 `create_snap` 1건.
  - `lists map rows`: snap·mood·remember 1건씩 → 각 목록 함수가 `Date` 필드로 매핑된 1건. `getSnaps(uid, 1000)`이 400 없이 동작.
  - `signed urls batched`: snap 30개(사진 포함) → `signed-urls` 호출 2번(50개 묶음), 건별 호출 없음.
  - `trash and restore`: 삭제 → `getTrashItems`에 나옴 → `restoreTrashItem` → 목록에 다시 나옴.
  - `other user's id`: B의 snap id로 `getSnap` → `null`.
  - `nickname cooldown`: 변경 직후 `canChangeNickname` → `canChange:false, daysRemaining:30`, 다시 `updateUserNickname` → `success:false`, error에 `'30일'` 포함.
  - `sentiment preference`: PUT false → GET false.
  - `personality`: content 조회(시드 1건) → 결과 저장 → id로 조회.
  - API 쪽 `records.test.ts`: `limit=1000` 200, `limit=1001` 400.
- [ ] **Step 2: 실행해서 실패 확인.**
- [ ] **Step 3: 구현** — 위 Produces대로. 파일 이름 변경은 `git mv`. 화면 import 경로만 `@/lib/supabase-service` → `@/lib/data-service`(그 밖의 화면 코드 변경 없음).
- [ ] **Step 4: 확인** — `cd api && npm test` 전부 PASS, `grep -rn "supabase" lib contexts` 결과는 `lib/supabase.ts` 한 파일뿐(Task 6에서 삭제).
- [ ] **Step 5: 커밋** — `feat(app): 기록·파일·활동 기록을 새 API로 교체, 목록 상한 1000`

---

### Task 4: 로그인 화면·웹 OAuth 복귀 화면·설정 화면

**Files:** Modify `app/login/page.tsx`; Create `app/auth/callback/page.tsx`; Modify `app/settings/edit-profile/page.tsx`(닉네임 오류 문구만), 필요한 경우 `app/settings/page.tsx`

**Interfaces:** Consumes Task 2 `lib/auth.ts`.

- 로그인 화면:
  - 회원가입 전환 버튼·`isSignUp` 상태·가입 동의 체크박스·`verified` 처리·`signUpWithEmail` import를 지운다. 제목은 항상 `'로그인'`.
  - 카카오 버튼을 지운다. 구글·애플 버튼은 그대로.
  - `?error=<code>`가 있으면 `oauthErrorMessage(code)`를 오류 칸에 보여 주고 주소에서 `error`를 지운다(`router.replace('/login')`). `subscribeToAuthErrors`로 앱 딥링크 오류도 같은 칸에 보여 준다.
  - `?reset=true&token=<t>`가 있으면 로그인 양식 대신 "새 비밀번호 설정" 양식(새 비밀번호·확인, 6자 이상, 두 칸 같아야 함)을 보여 주고 `confirmPasswordReset` 호출. 성공 문구 `'비밀번호가 변경되었습니다. 새 비밀번호로 로그인해 주세요.'` 후 로그인 양식으로(`router.replace('/login')`). 서버 오류는 서버 문구 그대로.
  - 이메일 로그인 칸, "비밀번호 찾기"(`EmailFindModal` 비밀번호 모드)는 그대로.
- `app/auth/callback/page.tsx`: `'use client'`. 주소의 `code`/`error`로 `completeWebOAuth` → 성공 시 `router.replace('/')`, 실패 시 `router.replace('/login?error=' + 코드)`. 오류 코드를 모를 때(PKCE 없음 등)는 `provider_error`. 처리 중에는 `'로그인 중입니다…'`만 보여 준다. 주소의 code는 화면·로그에 찍지 않는다. `useSearchParams`는 `Suspense` 안에서 쓴다(정적 빌드 조건, 로그인 화면이 쓰는 방식과 같게).
- 닉네임 변경 실패 때 `catch`에서 서버 문구(`error.message`)를 보여 준다(지금은 고정 문구라 30일 제한 안내가 묻힘).
- [ ] **Step 1: 수정** — 위 내용.
- [ ] **Step 2: 확인** — 루트 `npx tsc --noEmit`(남은 오류가 `lib/supabase.ts` 관련뿐인지), `grep -rn "kakao\|Kakao\|카카오\|signUpWithEmail" app components lib contexts` → 개인정보처리방침 외 0건(방침은 Task 6).
- [ ] **Step 3: 커밋** — `feat(app): 로그인 화면 정리(가입·카카오 제거), 웹 OAuth 복귀·비밀번호 재설정 화면`

---

### Task 5: 앱 최소 버전 확인

**Files:** Create `components/UpdateGate.tsx`, `lib/api/app-config.ts`; Modify `app/layout.tsx`; Test `api/test/client/app-config.test.ts`

**Interfaces:**
- `lib/api/app-config.ts`: `type AppConfig = { minVersion: { ios: string; android: string }; storeUrls: { ios: string; android: string } }`, `fetchAppConfig(client): Promise<AppConfig | null>`(`auth:false`, 실패 시 null), `needsUpdate(config: AppConfig | null, platform: 'ios'|'android'|'web', current: string): boolean` — `web`이거나 config null이면 false, 아니면 `isVersionLower(current, config.minVersion[platform])`.
- `UpdateGate`: 앱(`Capacitor.isNativePlatform()`)에서만 한 번 확인 — `App.getInfo()`의 `version`, `Capacitor.getPlatform()`. 업데이트가 필요하면 자식 대신 전체 화면: 제목 `'업데이트가 필요합니다'`, 본문 `'새 버전에서 계속 이용할 수 있습니다. 스토어에서 업데이트해 주세요.'`, 버튼 `'업데이트하기'` → `Browser.open({ url: storeUrls[platform] })`. 확인 중이나 실패 시 자식을 그대로 보여 준다(fail-open). 웹은 아무것도 안 함.
- `app/layout.tsx`: `<AuthProvider><UpdateGate><MobileShell>…` 순서.
- [ ] **Step 1: 실패하는 시험** — `app-config.test.ts`: 실제 app의 `/v1/app-config`를 `fetchAppConfig`로 읽음. `needsUpdate`: web→false, null→false, ios `1.1` vs min `1.2`→true, `1.2` vs `1.2`→false, 이상한 min→false.
- [ ] **Step 2: 실패 확인 → Step 3 구현 → Step 4 통과 + 루트 tsc.**
- [ ] **Step 5: 커밋** — `feat(app): 앱 최소 버전 확인 화면`

---

### Task 6: Supabase 제거·개인정보처리방침·앱 버전·문서

**Files:** Delete `lib/supabase.ts`; Modify `package.json`·`package-lock.json`(`@supabase/supabase-js` 제거, `npm uninstall`), `env.example`, `README.md`(환경변수 안내 부분만), `app/privacy-policy/page.tsx`, `ios/App/App.xcodeproj/project.pbxproj`, `android/app/build.gradle`, `docs/superpowers/specs/2026-11-26-mindsnap-migration-design.md`(§17)

- `env.example`: Supabase 항목을 지우고 `NEXT_PUBLIC_API_URL=https://api.mindsnap.ylia.io`(설명: 비우면 이 값)만 둔다.
- 개인정보처리방침(문구 확정은 대표 검토 — 보고서에 바뀐 문단 전체를 적는다):
  - 제1조 "이메일로 가입하는 경우" → 제목 `'이메일 계정으로 로그인하는 경우(기존 가입자)'`, 아래에 `'새 이메일 가입은 받지 않습니다.'` 한 줄. 항목은 그대로.
  - 제5조 위탁: `Supabase, Inc.` 항목 삭제. `Amazon Web Services, Inc.` 위탁 업무를 `'서비스 서버·데이터베이스 운영, 사진·음성 파일 저장, 안내 메일 발송, 웹 서비스 호스팅(AWS 서울 리전)'`으로 바꾼다.
  - 제6조 국외 이전: `Supabase, Inc.` 항목과 `OVERSEAS.supabase*` 상수 삭제. AWS 항목의 이전 항목을 `'제1조에 기재된 계정 정보, 이용자가 작성한 기록 및 첨부 파일, 활동 기록, 접속 기록'`, 이용 목적을 `'서비스 서버·데이터베이스·파일 저장·메일 발송·웹 호스팅'`으로 바꾼다. AWS 국가 문구에 서버가 서울 리전에 있다는 내용이 없으면 Supabase 문구와 같은 형식으로 덧붙인다.
  - 코드 주석의 `lib/supabase-service.ts` → `lib/data-service.ts`.
  - 시행일·최종 개정일(`EFFECTIVE_DATE`·`LAST_UPDATED`)은 **바꾸지 않는다** — 전환일이 정해지면 3차에서 그 날짜로 바꾼다(방침에 "시행 7일 전 공지" 조항이 있음, 보고 항목).
- 앱 버전: iOS `MARKETING_VERSION = 1.2`(2곳), `CURRENT_PROJECT_VERSION = 5`(2곳); Android `versionCode 3`, `versionName "1.2"`.
- 설계 문서 §17: "1차" 제목의 `병합 전` → `2026-11-27 main 병합`, 휴지통 줄에 `(대표 결정 2026-11-27: 유지)`, "2차" 아래에 진행 상태 한 줄(브랜치 `feat/app-cutover`, 전환일 전 병합 안 함).
- [ ] **Step 1: 수정·삭제** — 위 내용, `npm uninstall @supabase/supabase-js`.
- [ ] **Step 2: 전체 확인**
  - `grep -rni "supabase" app components contexts lib hooks public env.example package.json` → 0건.
  - 루트 `npx tsc --noEmit` exit 0.
  - `npm run build` 성공(웹, standalone).
  - `npm run build:capacitor` 성공(정적, `out/auth/callback/index.html` 또는 `out/auth/callback.html` 존재).
  - `cd api && npm test` 전부 PASS, `npm run build` 성공.
  - `npm audit --omit=dev`(루트) 결과를 보고서에 그대로 적는다(Next 14.0.4 경고는 이번 범위 밖, 후속 항목).
- [ ] **Step 3: 커밋** — `chore(app): Supabase 의존성 제거, 개인정보처리방침·앱 버전 1.2·설계 진행 현황`
