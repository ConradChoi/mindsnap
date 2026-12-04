# mindsnap 3차: 서버 설치·리허설·전환 계획

> 대표 결정(2026-11-27): 7절 P1~P7 모두 추천안대로(「추천안대로 진행」). 0번 코드 작업 완료(아래 기록). 1번부터는 항목마다 대표 확인 후 실행.

- 설계(정본): `docs/superpowers/specs/2026-11-26-mindsnap-migration-design.md` (§9 앱 심사·옛 앱, §10 이관, §12 인프라, §13 되돌리기, §17 3차 항목)
- 참고: bara-edu 3차 런북(`bara_edu` 저장소 `docs/superpowers/plans/2026-11-20-bara-edu-app-cutover.md` "3차 런북"), 운영자 접근 기록(`2026-11-24-cutover-operator-access-log.md`)
- 원칙
  - **공용 인프라 작업은 항목마다 대표 확인 후 실행**한다. 명령·영향·되돌리기를 먼저 보여 드린다.
  - 비밀값(구글·애플 비밀, DB 비밀번호)은 화면·대화·저장소에 남기지 않는다. 대표가 직접 넣거나, Claude가 서버에서 무작위로 만들어 값 출력 없이 SSM에 넣는다.
  - 전환일 전에는 `feat/app-cutover`를 main에 병합하지 않는다(main push = Amplify 배포).
  - 작업마다 운영자 접근 기록(이 문서 끝 표)에 누가·언제·무엇을 남긴다.
  - 로컬 docker 쓰지 않는다.

---

## 0. 먼저 고칠 것 — 설치 구조와 API 설정이 맞지 않음 (코드 작업, 대표 확인 필요)

**사실(확인함)**
- 실제 구조: 인터넷 → `YLIA_WEB_SVR_01`(nginx, DMZ) → `YLIA_WAS_01`(API). DB(ylia-pg-01)는 WAS에서만 열린다(WEB에서 5432 차단 확인, ylia-ops `2026-11-ylia-pg-01.md`).
- bara-edu API는 WAS **사설 IP:3200**에서 **TLS**로 듣고, WEB nginx가 `proxy_ssl_verify on`으로 붙는다(대표 결정 11/23).
- 지금 mindsnap API는
  1. `127.0.0.1`에서만 듣고 TLS가 없다(README가 "nginx가 같은 서버"라고 가정).
  2. `X-Forwarded-For`를 **loopback에서 온 요청만** 믿는다(`api/src/app.ts:38`, `trustProxy: 'loopback'`).
  3. 기본 포트 **3200 = bara-edu와 같음**.

**이대로 설치하면 생기는 일**
- WEB nginx가 WAS의 `127.0.0.1`에 닿을 수 없어 API가 안 열린다.
- 억지로 사설 IP로 열어도, 모든 요청이 WEB 서버 IP 하나로 보여 **로그인·비밀번호 찾기 속도 제한이 회원 전체에 한 통으로 걸린다**(한 사람이 틀리면 모두 막힘).

**고치는 방법(추천 A)**: bara-edu와 같은 방식.
- 새 환경변수
  - `MINDSNAP_TLS_CERT_FILE` / `MINDSNAP_TLS_KEY_FILE`: 둘 다 있거나 둘 다 없어야 한다.
  - `MINDSNAP_TRUSTED_PROXY`: 믿을 프록시 주소. 기본값은 `loopback`이고, 운영에서는 WEB 사설 IP 하나를 넣는다.
- `NODE_ENV=production`에서 듣는 주소가 loopback이 아닌데 TLS가 없으면 시작을 거절한다.
  - 인증서·키 파일을 못 읽으면 변수 이름만 오류로 낸다. 파일 내용은 출력하지 않는다.
  - bara-edu `api/src/tls.ts`를 그대로 옮긴다.
- 포트는 운영에서 **3300**으로 둔다(환경변수, 코드 기본값은 그대로). 설치 전에 WAS에서 `ss -tlnp`로 3300이 비었는지 본다.
- README의 "nginx 같은 서버" 설명과 systemd 예시를 실제 구조로 고친다.
- 시험(먼저 실패하는 시험부터 작성)
  - production + 사설 IP + TLS 없음 → 시작 거절.
  - TLS 파일 하나만 있음 → 거절.
  - 믿는 프록시에서 온 `X-Forwarded-For`는 `req.ip`로 쓴다.
  - 다른 주소에서 온 `X-Forwarded-For`는 무시한다.
  - 기존 302개 시험은 그대로 통과해야 한다.
- 작업 위치: `feat/app-cutover` 브랜치(로컬, push 안 함). 규모는 파일 3~4개, 반나절 이하(추정).
- **완료(2026-11-27)**
  - 바뀐 파일: `api/src/tls.ts`(새 파일), `config.ts`, `app.ts`, `server.ts`, README.
  - 새 시험: `test/network.test.ts`. 전체 시험은 312개 통과했다.
  - 로컬에서 자체 서명 인증서로 실제 시작해 보니 HTTPS 응답이 왔고, 평문 접속은 거절됐다. 인증서 파일이 없으면 변수 이름만 오류로 나왔다.
  - `MINDSNAP_TRUSTED_PROXY`는 명시한 IP·CIDR(IPv4 /16, IPv6 /48보다 좁게)·`loopback`만 받는다. `true`·`*`·호스트 이름·`0.0.0.0/0`·IPv4 대응 IPv6 범위(`::ffff:0:0/96`)는 거절한다(IP 위조로 속도 제한을 피하지 못하게). production에서 사설 IP로 들으면서 이 값을 비워 두면 시작을 거절한다(회원 전체가 한 속도 제한에 묶이는 것 방지).
  - 독립 검토(qa-reviewer) 결과 Important 2건(IPv4 대응 IPv6 범위, 프록시 미설정 시 조용히 시작)과 작은 항목(영역 id, `127.` 호스트 이름, 비밀번호 입력 정리)을 고치고 시험을 추가했다(313개 통과).
  - 처리방침 "최대 3개월"의 근거: API 로그는 journald로 들어가고 WAS·WEB journald는 3개월 보관(11-27 적용), WEB nginx는 약 14일. 1-7·1-8 설치 때 다시 확인한다.

| 안 | 내용 | 비용 | 위험 |
|---|---|---|---|
| **A(추천)** | 위 코드 수정. bara-edu와 같은 구조 | $0 | 작은 코드 변경(시험으로 확인) |
| B | WAS에도 nginx를 하나 더 둬서 TLS를 끝내고 127.0.0.1로 넘김 | $0, WAS 메모리 약 10MB | 관리할 nginx가 두 개, bara-edu와 구조가 달라짐 |
| C | WEB→WAS 구간을 TLS 없이 평문으로 | $0 | 대표의 bara-edu 결정(구간 암호화)과 어긋남. 회원 토큰이 VPC 안에서 평문으로 다님 |

**같이 넣을 작은 도구: 심사용 이메일 계정 만들기(추천)**
- API에는 가입 기능이 없다(대표 결정: 이메일 가입 받지 않음). 그런데 Google Play 심사 "앱 접근 권한"에는 로그인 정보가 필요하다.
- 그래서 `npm run account:create-email -- --email <주소>` 명령을 만든다.
  - 비밀번호는 화면에 보이지 않게 입력받고(`read -s`와 같은 방식), bcrypt로 저장한다.
  - WAS에서만 실행한다. 실행할 때 접속 주소는 SSM에서 읽는다.
- **완료(2026-11-27)**: `api/scripts/create-email-account.ts`, 시험 `test/create-email-account.test.ts`.
  - 같은 주소가 이미 있으면(대소문자 무시) 아무것도 바꾸지 않는다.
  - 비밀번호 규칙은 API와 같다(6자 이상, 72바이트 이하).
  - 터미널에서만 입력받고, 파이프로 넘긴 입력은 거절한다.
- 대체안: psql로 직접 넣기. 이 방법은 해시를 따로 만들어야 하고, DB에 pgcrypto 확장을 추가해야 해서 비추천이다.

---

## 1. 서버 설치 (항목마다 대표 확인)

순서는 의존 관계대로다. 각 줄 끝의 [대표]는 대표가 직접 하거나 화면을 함께 보는 일이다.

| # | 대상 | 할 일 | 확인 | 되돌리기 |
|---|---|---|---|---|
| 1-1 ✅ 11-27 | WAS(읽기만) | `free -m`, `ss -tlnp`, Node 버전, 디스크 | 3300 비어 있음, available 메모리 기록 | — |
| 1-2 ✅ 11-27 | ylia-pg-01 | DB `mindsnap` 만들기 → `db:bootstrap`(역할 4개) → `db:migrate`. 앱 역할(`mindsnap_app`) 비밀번호는 WAS에서 무작위로 만들고 값은 출력하지 않음. 파라미터 변경·재부팅 없음 | 앱 역할로 로그인, 표 목록 | `drop database mindsnap`, 역할 삭제 |
| 1-3 ✅ 11-27(DB 주소만, 나머지 3개는 1-10·1-11·1-13에서 대표 입력) | SSM | SecureString 5개(아래 표). DB 주소는 Claude가 WAS에서 파일로 넣고 파일을 바로 지움. 끝 줄바꿈 없게 | 길이만 확인 | 파라미터 삭제 |
| 1-4 ✅ 11-27 | S3 | 비공개 버킷(예: `ylia-mindsnap-media`, 서울): 퍼블릭 차단 4개 on, SSE-S3, 버전 관리 off, CORS(PUT·GET, 헤더 `Content-Type`, 출처 `https://mindsnap.ylia.io`·`capacitor://localhost`·`https://localhost`) | 설정 조회 | 빈 버킷 삭제 |
| 1-5 ✅ 11-27 | IAM `ylia-was-role` | 인라인 정책 `mindsnap-api` 추가. 이 버킷만 Get/Put/DeleteObject + ListBucket, `ses:SendEmail`(발신 `ylia.io` 신원), `ssm:GetParameter`(`/mindsnap/api/*`). (kms 문장 불필요 — 기본 키 `aws/ssm`) bara-edu 정책은 건드리지 않음 | WAS에서 SDK로 읽기(길이만) | 정책 삭제 |
| 1-6 ✅ 11-27 | WAS | 내부 TLS 인증서. SAN은 WAS 사설 IP. bara-edu와 같은 방식(사설 CA 또는 고정). 개인키는 `mindsnap` 계정만 읽음 | `openssl x509 -noout -subject -ext subjectAltName` | 파일 삭제 |
| 1-7 ✅ 11-27 | WAS | (실행 계정 `mindsnap`·폴더는 1-6에서 만듦) `/app/mindsnap/releases/<커밋>` + `current` 링크, `/app/mindsnap/shared/api.env`(root 0600, 비밀값 없음 — `*_PARAM` 이름, 버킷, 포트 3300, 사설 IP, 믿는 프록시 = WEB 사설 IP, TLS 경로, 스토어 URL 2개). systemd `mindsnap-api`: `MemoryMax=192M`, `Restart=always`, `--max-old-space-size=128` | `systemctl status`, 시작 로그에 평문 경고 없음, WAS에서 `curl --cacert … https://<사설IP>:3300/healthz` | `systemctl disable --now`, 폴더 삭제 |
| 1-8 ✅ 11-27 | WEB nginx | `api.mindsnap.ylia.io` 서버 블록. `proxy_pass https://<WAS 사설 IP>:3300`, `proxy_ssl_verify on`, `proxy_set_header X-Forwarded-For $remote_addr`(덮어쓰기), 요청 제한(로그인·비밀번호 찾기 경로), 업로드 크기는 서명 URL 방식이라 기본값으로 충분. 인증서는 bara-edu와 같은 방식(설치 전 확인). `nginx -t` 후 reload | WEB에서 `curl https://api.mindsnap.ylia.io/healthz` | 블록 파일 삭제 후 reload |
| 1-9 ✅ 11-27 | DNS(Route53 `ylia.io`) | `api.mindsnap.ylia.io` → WEB 고정 IP(A 레코드) | `dig` | 레코드 삭제 |
| 1-10 ✅ 11-27 | 구글 클라우드 콘솔 [대표] | 기존 OAuth 클라이언트에 리디렉트 `https://api.mindsnap.ylia.io/v1/auth/oauth/google/callback` 추가. 클라이언트 비밀은 대표가 SSM에 직접 입력 | 웹·앱에서 로그인 시험(2번) | 리디렉트 삭제 |
| 1-11 ✅ 11-27 | 애플 개발자 콘솔 [대표] | Services ID의 Return URL에 `…/oauth/apple/callback` 추가. Sign in with Apple 키(.p8) 새로 만들기 → 대표가 SSM에 직접 입력. 키 ID·팀 ID(`498UXB6927`)는 api.env | 로그인 시험 | Return URL 삭제, 키 폐기 |
| 1-12 ✅ 11-27 | 애플 개인 메일 릴레이 [대표] | `ylia.io`(또는 `no-reply@ylia.io`)를 발신 도메인으로 등록 — 가리기 메일 회원(애플 3명)에게 안내 메일이 가게 | 등록 상태 | 등록 삭제 |
| 1-13 ✅ 11-27 | Google NL [대표] | 새 API 키 발급(Natural Language API만 허용) → SSM 직접 입력. 옛 키는 전환 뒤 폐기(옛 Supabase가 전환일까지 쓰므로) | 감정 분석 1건 처리 | 키 삭제 |

- 묶음 만들 때 주의(11-27 실제로 겪음): Mac에서 `tar`로 묶을 때는 `COPYFILE_DISABLE=1 tar czf …`로 `._*` 파일을 빼고, 풀고 나서 `find . -name '._*'`가 0인지 본다. 코드도 이제 `NN-이름.sql` 파일만 읽는다(`schemaFiles`).
- 내부 인증서는 2029-11-26 만료 — 그 전에 새로 만들어 WEB nginx 고정 인증서와 함께 바꾸고 API·nginx 재시작.
- WAS `~/mindsnap-ops/master.json`(관리자 비밀, 0600)은 리허설·전환 이관에 다시 쓰므로 전환일 작업이 끝나면 삭제하고 기록한다(bara-edu와 같음).

SSM 이름(설계 README 예시를 그대로 씀):

| 이름 | 넣는 사람 |
|---|---|
| `/mindsnap/api/database-url` | Claude(WAS에서 생성, 출력 없음) |
| `/mindsnap/api/google-client-secret` | 대표 |
| `/mindsnap/api/apple-private-key` | 대표 |
| `/mindsnap/api/google-nl-key` | 대표 |
| (리허설 동안만) `/mindsnap/api/database-url`을 staging 주소로 바꿨다가 원래대로 | Claude |

비용(추정): S3·SSM·SES·IAM·DNS 레코드 모두 월 $0~0.5. 새 서버·증설 없음.

---

## 2. 리허설 (하루, 같은 날 복사본 삭제)

1. ylia-pg-01에 `mindsnap_staging`을 만들고 bootstrap·migrate한다. 앱 DB 주소 SSM 값을 staging으로 바꾸고 API를 재시작한다.
2. **이관 리허설**: WAS의 별도 체크아웃(같은 커밋)에서 `migrate:supabase --media`를 실행한다. 원본은 읽기 전용 스냅숏이다.
   - 접속 정보는 WAS `~/mindsnap-ops/*.env`(0600)에만 둔다. Supabase DB 주소와 서비스 키는 대표가 직접 넣는다.
   - 확인할 것(§17)
     - 건수·체크섬 일치
     - 파일 5개의 개수·바이트 일치
     - `image_path`·`audio_path`가 모두 `회원id/스냅id/(image|audio).확장자`인지
     - Storage 목록 응답 모양, `.emptyFolderPlaceholder` 유무
     - 원본 역할의 RLS 우회 권한
     - 대상 관리자의 `session_replication_role` 권한
     - 파일 없는 스냅 수
3. **웹 확인(추천: 대표 Mac에서 로컬 실행)**
   - `feat/app-cutover`를 로컬에서 `npm run build && npm start`(localhost:3000)로 띄운다.
   - 리허설 동안만 API의 `MINDSNAP_WEB_ORIGIN`·`MINDSNAP_ALLOWED_ORIGINS`와 **S3 버킷 CORS 출처**에 `http://localhost:3000`을 넣는다(브라우저가 S3로 직접 사진을 올리므로). 끝나면 둘 다 되돌린다.
   - push가 필요 없고 비용이 $0이다.
   - 대체안: Amplify 미리보기 브랜치. 브랜치를 GitHub에 push해야 하고(대표 승인), Amplify 설정과 빌드를 그대로 시험할 수 있다. 빌드 비용은 몇 센트다.
   - 확인 순서
     1. 이관된 실제 계정으로 구글·애플 로그인
     2. 로그인 취소
     3. 이메일 로그인: 실제 이메일 회원 계정으로는 하지 않고, staging에 만든 시험 계정(0번 도구)으로 한다
     4. 비밀번호 재설정 링크
     5. 기록 작성(사진·음성)
     6. 이관된 사진 표시
     7. 감정 분석 1건
     8. 로그아웃
     9. 탈퇴(시험 계정)
4. **실기기 확인(아이폰·안드로이드, 개발 빌드)**
   - Xcode·Android Studio로 1.2를 기기에 설치한다. 앱은 운영 주소 `api.mindsnap.ylia.io`를 쓰고, 지금은 이 주소가 staging DB에 연결돼 있다.
   - 확인 순서
     1. 구글·애플 로그인(딥링크, 브라우저 닫힘)
     2. 카메라·갤러리 사진(HEIC는 거절됨)
     3. 음성 녹음
     4. `MINDSNAP_MIN_VERSION_*`을 잠시 `9.9`로 올려 업데이트 화면과 스토어 링크를 보고 원래대로 돌린다
5. 요청 IP 확인: 와이파이와 LTE에서 각각 요청해 API 로그의 IP가 서로 다르고 WEB IP가 아닌지 본다.
6. 운영 메모리: 리허설 중 `systemctl status mindsnap-api`(메모리)와 `free -m`을 기록한다. 192M 안에 있어야 한다.
7. **같은 날 정리**
   - `mindsnap_staging`을 삭제한다(실제 회원 이메일 포함).
   - S3 버킷을 비운다(리허설 복사본).
   - SSM DB 주소를 운영 `mindsnap`으로 되돌린다.
   - 임시 출처를 빼고 API를 재시작한다.
   - WAS `~/mindsnap-ops/*.env`를 삭제한다.
   - 운영자 접근 기록을 남긴다.

---

### 2-결과 (2026-11-27 리허설)

- 이관: 회원 11·로그인 정보 11, 표 8개 건수·체크섬 모두 일치, 파일 5개 18,443,443바이트 원본=업로드=S3, 경로 모양 위반 0, 파일 없는 스냅 2(원래 사진·음성 없음), 비밀번호 있는 회원 1(이메일)·나머지 10은 구글·애플. 원본 역할 RLS 우회 있음, 대상 `session_replication_role` 동작.
- **휴지통 정리**: 원본에서 이미 휴지통 14일이 지난 스냅 2개(파일 1개)는 API가 켜진 뒤 첫 일일 작업(03:20 이후 재시작이면 바로)에서 영구 삭제된다 — 전환일에도 같다. 개인정보처리방침 "14일 보관"과 일치하므로 그대로 둔다.
- 웹(Mac 로컬): 구글·애플 로그인, 로그인 취소, 이메일 로그인, 비밀번호 재설정 메일·변경, 오늘 기억·스냅(사진) 저장, 이관된 사진 표시, 감정 분석(저장 1초 안에 완료), 로그아웃, 탈퇴(파일 0개 남음) 모두 통과. 음성 녹음은 운영에서 확인(대표 결정).
- 리허설에서 찾아 고친 것
  1. 메일 발송 실패: `ylia.io` 기본 구성 세트 `my-first-configuration-set` 권한이 없어 `ses:SendEmail` 거부 → `mindsnap-api` 정책 메일 항목에 구성 세트 ARN 추가(발신 주소 제한 유지, 대표 승인).
  2. 오늘 기억·마음 기록 중복 저장(이동 대기 중 버튼이 다시 풀림) → b1eb887.
- 참고: Supabase 풀러 인증서는 자체 발급이라 원본 접속은 `uselibpqcompat=true&sslmode=require`(암호화, 인증서 확인 안 함). `demo@ylia.io`는 기존 구글 회원이라 이메일 시험 계정은 `demo+rehearsal@ylia.io`로 만들고 탈퇴로 지움.
- **실기기 확인(4)·요청 IP(5)는 전환 뒤 운영에서 한다**(대표 결정 2026-11-27: 사용자가 적어 운영하며 개선). 메모리(6): 리허설 중 API 54~67MB/192MB, 서버 여유 900MB대.
- 전환일 이관은 WAS `~/mindsnap-ops/run-migrate.mjs mindsnap`(접속 정보 파일 `rehearsal.env`를 그날 다시 만들고 끝나면 삭제).

---

## 3. 새 앱(1.2) 심사 제출 — 수동 출시 대기

- 운영 DB `mindsnap`은 아직 비어 있다. 여기에 **심사용 이메일 계정만** 만든다(0번 도구). 주소와 비밀번호는 대표가 정하고, 비밀번호는 대표가 직접 입력한다.
- App Store·Google Play에 1.2(빌드 5 / versionCode 3)를 제출한다.
  - "수동 출시"로 둔다.
  - 심사 메모에 시험 계정을 적는다.
  - 스토어 "새로운 기능"에 업데이트 안내 문구를 넣는다(아래 4번과 같은 날짜).
- 앱 개인정보 설문: 수집 항목이 같아 바뀌지 않을 가능성이 크다(추정). 제출 화면에서 확인한다.
- 심사 중 운영은 그대로 Supabase다. Supabase가 7일 미사용으로 멈추지 않는지 대표가 확인하고, 멈추면 재개한다(무료).
- **주의**: 심사원이 구글·애플로 로그인하면 운영 DB에 계정이 생긴다. 이관 스크립트는 대상에 데이터가 있으면 시작하지 않으므로, 전환일에 DB를 다시 만든다(5번 ②).

---

## 4. 개인정보처리방침 7일 전 공지 (대표 결정 필요)

- 사실: 새 방침(Supabase 삭제, 접속 기록 문장 추가)은 `feat/app-cutover` 코드에 들어 있다. 시행일은 아직 옛 날짜다.
- 시행일과 최종 개정일은 **전환일**로 바꾼다. 방침 조항대로 시행 7일 전에 알린다.
- 접속 기록 보관 기간(사실, bara-edu 점검 2026-11-27)
  - WEB nginx 로그는 약 14일(logrotate 14개)이다.
  - 서버 시스템 로그(journald)는 최대 3개월이다(11-27 적용).
  - → 문구 안(추천): "접속 기록은 최대 3개월 보관 후 삭제합니다." 대표 확인이 필요하다.
- 제6조 AWS 항목의 '이전 일시·방법'과 '보유기간' 문구도 함께 다시 본다(지금은 웹 호스팅 기준).

| 안 | 공지 방법 | 비용 | 비고 |
|---|---|---|---|
| **A(추천)** | 심사 제출 날(=전환 D-7 이상) 회원 11명에게 SES로 1통: 방침 변경 요약 + "○월 ○일 업데이트 예정" 안내. 전환일에 2통째: "지금 업데이트하세요" | 거의 $0 | 메일 문안은 대표 승인 후 발송. 애플 가리기 메일은 1-12 등록 후 |
| B | 웹 화면에 7일간 공지 띠 표시 | $0 | 옛 웹 코드(main)를 고쳐 배포해야 함. 앱 사용자(대부분)는 못 봄 |
| C | A+B 둘 다 | $0 | 가장 확실, 작업 조금 더 |

→ 그래서 **전환일 = 공지 메일 발송일 + 7일 이후, 그리고 심사 통과 뒤**로 잡는다.

---

### 3·4-결정 (2026-11-27 대표 승인)

- 심사 계정 `appreview@ylia.io` 운영 DB에 생성 완료(2026-11-27, 비밀번호 대표 입력). 앱 빌드: `npm run build:capacitor` → `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 npx cap sync`(UTF-8 설정 없으면 pod install이 인코딩 오류로 실패). 빌드 결과에 운영 API 주소만 있고 supabase 주소 0건 확인.
- iOS 1.2(5) Archive·App Store Connect 업로드 완료(2026-11-27 16:49, 대표). 심사 제출은 11/30.
- App Store Connect 1.2 버전 생성·빌드 1.2(5) 선택·새로운 기능 문구·**수동 출시** 저장(2026-11-27, 대표). 남은 것: 유료 앱 약관(Paid Applications Schedule) 동의 [대표, 11/30 전 — 미동의면 업데이트 제출이 막힘], 연령 등급 새 질문은 2027-01-15까지 필수 아님.
- 심사 계정 비밀번호는 영문·숫자·기호만으로 다시 정함(2026-11-27). 주의: 앱의 터미널 패널에서는 한/영 상태와 관계없이 한글이 섞여 들어갔음 → 비밀번호 입력은 맥 기본 '터미널' 앱에서 할 것. 심사 정보 로그인 칸을 예전 `jhc@ylia.io`에서 `appreview@ylia.io`로 교체.
- iOS 1.2 준비 끝(심사 정보 저장). **"심사에 추가"는 11/30에.** Android: 서명 키·SDK 경로는 원 저장소(`~/dev/service/mindsnap/android/`)의 gitignore 파일을 이 작업 폴더에 심볼릭 링크로 연결, `./gradlew bundleRelease`(JAVA_HOME=Android Studio jbr)로 `android/app/build/outputs/bundle/release/app-release.aab` 생성(2026-11-27, 1.2, 출시 키 서명 확인). Play Console 업로드는 대표.
- iOS 판매 국가에서 **중국 본토 제외**(2026-11-27, 대표) → 중국 보안 평가·AIGC 서류 불필요. 앱 규정 준수의 나머지 항목(EU 디지털서비스법·의료기기 아님)은 그대로. 개인정보 항목(8종)은 이번 이전으로 바뀌는 것 없음 — 프로필 이름 미등록은 1.1부터였고 대표 결정 「그대로 두기」.
- Play Console(2026-11-27, 대표): 프로덕션 3(1.2) AAB 업로드·출시 노트·저장, **관리형 게시 켬**, 앱 수준 판매자 상태 선언(판매자 예, 서비스 약관 URL 없음 — MindSnap에 약관 페이지 없음) 완료. "검토를 위해 변경사항 2개 제출"은 11/30에. 앱 콘텐츠 → "로그인 세부정보"(=앱 액세스) 심사 계정도 appreview@ylia.io로 저장 완료.

- 11/30 진행: 유료 앱 계약은 11/27에 이미 동의됨(상태 "사용자 정보 대기 중" — 은행 처리 중·해외 세금 양식 미작성. 무료 앱·인앱 결제 없음이라 제출에 영향 없었음, 세금 양식은 유료 판매 시에만). **iOS 1.2(5) 심사 제출 완료**(2026-11-30, 대표, "1개의 항목 제출됨"). **Android 검토 제출 완료**(2026-11-30, 대표 — 프로덕션 3(1.2) + 판매자 상태, 로그인 세부정보 함께 고려됨, 관리형 게시 켜짐 → 통과해도 12/8 대표가 "게시" 눌러야 출시). **웹 공지 띠 배포 완료**(2026-11-30 14:39, 대표 승인 — `mindsnap-notice`에서 타입 검사 0건·빌드 성공 후 `84d6478` main push, Amplify job 43 SUCCEED, 주요 화면 200). 1차 공지 메일: 문안 확정(문의처 = 방침의 개인정보 보호책임자 메일), 명단은 대표가 SSM `/mindsnap/notice/supabase-db-url`에 Supabase 접속 주소를 넣으면 주소 출력 없이 1명씩 발송 후 파라미터 삭제(대표 결정). **1차 공지 메일 발송 완료**(2026-11-30 14:49, 대표 승인 「보내 주세요」 — Supabase `auth.users` 탈퇴 제외 11명(애플 가리기 2), 1명씩 개별 발송, 성공 11·실패 0. Supabase DB 비밀번호는 대표가 재설정. 발송 직후 SSM 파라미터 삭제 확인). **Android 검토 통과**(2026-11-30 확인, 대표 화면 — 게시 개요 "변경사항이 게시 준비됨": 프로덕션 3(1.2) 전체 출시 + 판매자 상태. 「변경사항 2개 게시」는 누르지 않고 12/8 ⑧에서 대표가 누름). **iOS 1.2 심사 승인**(2026-12-01 확인, Apple 메일 "eligible for distribution" — 상태 "개발자 출시 대기 중". 「이 버전 출시」는 누르지 않고 12/8 ⑧에서 대표가 누름).

- 날짜: **11/30(월) 심사 제출 + 1차 공지**, **12/8(화) 낮 전환·출시**(공지 후 8일). 심사가 늦으면 전환일만 민다. 방침 시행일·최종 개정일 = 2026-12-08(1c62b3d).
- 공지: **메일 + 웹 공지 띠**(C안). 근거: 지금 운영 방침이 "시행 7일 전부터 서비스 내 공지사항"을 약속함 — 앱 1.1 띠는 코드 고정이라 못 바꾸고, 웹 띠는 main 수정 배포로 가능. 띠 변경은 브랜치 `chore/policy-notice-banner`(84d6478, 폴더 `~/dev/service/mindsnap-notice`, main 기준, 저장 키를 새 이름으로 바꿔 예전에 닫은 사람에게도 보이게) — **11/30 대표 승인 후 main 병합·push(Amplify 배포)**. 의존성 없는 폴더라 타입 검사는 배포 전에 한다.
- "중대한 변경이면 30일 전" 문구: 수집 항목·목적이 그대로라 7일로 본다(Claude 판단, 법률 확인 아님 — 대표 수용).
- 제6조 AWS: 이전 방법 "앱·웹 이용 시(기록 저장·조회 시) 정보통신망을 통해 암호화된 상태로 전송", 보유기간 "회원 탈퇴 또는 위탁계약 종료 시까지(접속 기록은 최대 3개월)"(a68cde9).
- 심사 계정: `appreview@ylia.io`(메일함 없어도 됨). 운영 DB에 만들고 비밀번호는 대표 입력. **전환일 DB 재생성으로 사라지므로 다음 심사 때 다시 만든다.**
- 스토어 "새로운 기능"(1.2):
  > • 서비스 안정성을 높이기 위해 서버를 새로 옮겼습니다. • 로그인은 구글·애플 계정으로 할 수 있습니다. • 기록이 두 번 저장되던 문제를 고쳤습니다. 기존 기록과 사진은 그대로 이어집니다. 12월 8일부터는 이 버전 이상에서만 이용할 수 있으니 꼭 업데이트해 주세요.
- 심사 메모(영어): "Sign in with the review account below (email login on the first screen). Email: appreview@ylia.io / Password: (대표가 콘솔에 직접). New email sign-up is closed; new users sign in with Google or Apple. Account deletion: Settings → Account → Delete account."
- 1차 공지 메일(11/30, 회원 11명, `no-reply@ylia.io`, 발송 전 대표 재확인): 제목 "[MindSnap] 개인정보처리방침 변경 및 앱 업데이트 안내" — 서버 이전(Supabase → 회사가 운영하는 AWS 서울 리전), 접속 기록 최대 3개월 보관, 기록·사진은 그대로, 12/8부터 1.2 이상만 이용, 방침 링크(12/8 시행). 2차 메일은 전환일.

---

- 12/1 전환 준비(대표 요청 「1~4번 미리 준비」, 로컬만 — 운영 변경 없음): 폴더 `docs/cutover-20261208/`. ① 방침 날짜는 이미 반영(1c62b3d). ③ `03-supabase-readonly.sql`·되돌리기 SQL — 로컬 임시 PG(가짜 Supabase 표 8개)에서 쓰기 차단 42501·읽기 됨·되돌린 뒤 권한 동일 확인. ⑥ `origin/main`(84d6478) 병합 충돌 없음, 합친 코드 tsc 0건·Supabase 변수 없이 `next build` 성공(임시 작업 폴더, 삭제함), 공지 띠는 병합 뒤에도 남음. ⑨ `mail-2-approved.txt`(2026-12-01 대표 확정)·`send-notice.mjs`(SSM 이름 `/mindsnap/cutover/supabase-db-url`). 당일 순서는 `runbook.md`.
- 12/4 미리 확인(대표 요청 「전날 확인 시작」·「읽기만 확인」·「새로 바꿔 주세요」): WAS·`/healthz` 200·파일·메모리 정상, 운영 DB 회원 2·snaps 1·표 8, S3 객체 1. ylia-pg-01 관리자 비밀번호는 RDS 관리형 비밀로 7일 자동 교체 → WAS `master.json`(11/27)이 맞지 않음. 교체 중 Claude 실수로 비밀번호 1회 대화 출력 → 즉시 `rotate-secret`, 새 값 출력 없이 `master.json` 교체·읽기 접속 확인. runbook 0단계에 "당일 아침 관리자 비밀번호 다시 받기" 추가.
- **12/4 전환 완료**(대표 결정으로 12/8에서 앞당김): 방침 시행일 12/4, 이관 회원 11·표 8개·사진 6개 일치, main `51dd7c4`(Amplify job 44), 두 스토어 1.2 출시(대표), 2차 메일 11명 발송 성공, 임시 비밀값·파일 삭제. 세부는 `docs/cutover-20261208/runbook.md` "실제 전환".

## 5. 전환일 (낮 시간, ylia-pg-01 유지보수 금 02:03~02:33·백업 03:38~04:08 피함)

| 순서 | 할 일 | 확인 |
|---|---|---|
| ① | 개인정보처리방침 시행일·개정일을 전환일로 바꾸는 커밋(`feat/app-cutover`) | 화면 문구 |
| ② | 운영 `mindsnap` DB를 비우고 다시 만든다(drop → create → bootstrap → migrate). 심사 계정과 심사원 로그인 계정이 지워진다 | 표 0건 |
| ③ | **Supabase 읽기 전용**: 옛 앱이 쓰지 못하게 한다(방법은 리허설 때 확정 — 예: `anon`·`authenticated` 역할의 쓰기 권한 회수, 되돌리기 SQL 함께 준비) | 옛 웹에서 쓰기 오류 |
| ④ | 최종 이관 `migrate:supabase --media` | 건수·체크섬·파일 일치 |
| ⑤ | 심사 계정 다시 만들기(같은 주소·비밀번호, 대표 입력) | 로그인 |
| ⑥ | `feat/app-cutover`를 main에 병합하고 push(대표 승인). Amplify 환경변수에서 `NEXT_PUBLIC_SUPABASE_URL`·`NEXT_PUBLIC_SUPABASE_ANON_KEY` 삭제. `NEXT_PUBLIC_API_URL`은 코드 기본값이 운영 주소라 넣지 않아도 된다 | Amplify 빌드 성공, `/`·`/login`·`/privacy-policy` 200 |
| ⑦ | 웹 확인: 소셜 로그인·취소·재설정 링크·로그아웃·기록 1건(대표 계정) | 체크 |
| ⑧ | 스토어에서 1.2 **수동 출시** 누르기 [대표] | 스토어 버전 1.2 |
| ⑨ | 회원 안내 메일 2통째(4번 A) — 문안 대표 승인 후 | SES 발송 수 |
| ⑩ | 운영자 접근 기록·ylia-ops 변경 기록 | — |

**되돌리기(설계 §13)**
- 같은 날 확인이 실패하면
  - Amplify를 병합 전 배포로 되돌린다(직전 job 재배포, 또는 병합 커밋 revert).
  - Supabase 읽기 전용을 해제한다(③의 되돌리기 SQL).
  - 1.2 출시를 보류한다.
  - 전환 뒤 새 API에 쓰인 기록만 손으로 확인한다(회원 11명 규모).
- 새 앱 출시 뒤에는 되돌리지 않고 새 환경에서 고친다.

---

## 6. 전환 뒤

- 운영 메모리 2주 관측(설계 §8 A).
  - 1분마다 `free` 기록하는 타이머($0) 또는 CloudWatch 에이전트(월 $1 미만) 중 고른다. **추천: 타이머**(bara-edu와 WAS를 같이 보면 됨).
  - available이 300MB 아래로 자주 떨어지면 WAS 증설을 다시 묻는다.
- 주인 없는 파일 정리의 안전 한도(100개 넘고 20% 넘으면 중단) — 로그에 `orphan sweep aborted`가 뜨면 버킷·DB 연결을 먼저 확인.
- 옛 Google NL 키 폐기 [대표].
- **출시 1주 뒤 Supabase 프로젝트 삭제** [대표], Amplify 빌드 캐시는 bara-edu처럼 두고 기록.
- 남은 작은 정리(급하지 않음): 설계 §17 마지막 줄.

---

## 7. 대표 결정 (2026-11-27, 모두 추천안)

| # | 질문 | 결정 |
|---|---|---|
| P1 | 0번: API를 WAS 사설 IP + TLS로 듣게 고치기(A) / WAS에 nginx 하나 더(B) / 평문(C) | **A로 결정** |
| P2 | 0번: 심사용 이메일 계정 만드는 명령 추가 | **추가로 결정** |
| P3 | 2번 웹 리허설: 로컬 실행 / Amplify 미리보기(브랜치 push 필요) | **로컬 실행으로 결정** |
| P4 | 4번 방침 공지: 메일 2통(A) / 웹 공지 띠(B) / 둘 다(C) | **A로 결정** |
| P5 | 접속 기록 보관 문구 "최대 3개월" | **그대로(결정)** |
| P6 | 6번 메모리 측정: 타이머 / CloudWatch 에이전트 | **타이머로 결정** |
| P7 | S3 버킷 이름 `ylia-mindsnap-media`, API 포트 3300 | **그대로(결정)** |

---

## 운영자 접근 기록

| 일시(KST) | 대상 | 작업 종류 | 조회·변경 범위 |
|---|---|---|---|
| 11-27 12:37 | WAS `YLIA_WAS_01` | 조회(1-1) | `free -m`: available 926MB, 스왑 333MB 사용. 3000번대 열린 포트는 3000(ShapeTest Java)·3200(bara-edu, 사설 IP `172.31.40.191`)뿐 → 3300 비어 있음. Node v22.23.2, 디스크 / 28G 중 21G 여유(28%). `bara-edu-api` active. `/app`에 bara-edu·shapetest, `mindsnap` 계정 없음. 변경 없음 |
| 11-27 12:45 | WAS `~/mindsnap-ops` | 배치 | API 묶음 `fcfef3a`(dist·db·package 파일, `npm ci --omit=dev`), bara-edu용 RDS CA 복사. 접속 정보 파일 0600 |
| 11-27 12:46 | Secrets Manager → WAS | 조회 | RDS 관리자 비밀(`rds!db-…`)을 Mac에서 읽어 화면 출력 없이 WAS `~/mindsnap-ops/master.json`(0600)로 바로 저장. 키 이름(username·password)만 확인 |
| 11-27 12:46 | ylia-pg-01 | 변경(1-2) | DB `mindsnap` 생성, `db:bootstrap`(역할 `mindsnap_service`·`mindsnap_authenticated`·`mindsnap_app`, 관리자에 set 권한) 완료. 이어진 `db:migrate`가 08P01로 실패 — 원인: Mac `tar`가 넣은 `._*.sql` 메타데이터 파일이 먼저 실행됨(스키마는 하나도 적용 안 됨) |
| 11-27 12:47 | ylia-pg-01 `mindsnap` | 변경(1-2) | `._*` 파일 삭제 후 빈 DB 확인(표 0개)하고 재개: bootstrap(앱 역할 비밀번호 새로 생성 — 32바이트 무작위, 출력 없음, WAS `~/mindsnap-ops/app-db-mindsnap.url` 0600에만 저장) → migrate 완료. `mindsnap_app` 로그인 확인, 표 15개(public 8 + auth 7) |
| 11-27 12:48 | ylia-pg-01 | 조회 | 접속 권한: `mindsnap`에는 `mindsnap_app`·관리자만 접속 가능, `bara_edu_app`·`shpts_*`는 불가. DB 크기 mindsnap 8.8MB(빈 스키마). 다른 DB 변경 없음 |
| 11-27 12:5x | SSM `/mindsnap/api/database-url` | 생성(1-3) | SecureString(기본 키 `alias/aws/ssm`), 태그 `service=mindsnap`, 버전 1. 값은 WAS 파일에서 Mac 임시 파일(0600)로 옮겨 넣고 바로 삭제, 화면 출력 없음. 확인: 202바이트·끝 줄바꿈 없음·사용자 `mindsnap_app`·CA 경로 `/app/mindsnap/shared/rds-ca.pem`(1-7에서 파일 배치), 저장값 해시 일치 |
| 11-27 13:0x | S3 `ylia-mindsnap-media`(서울) | 생성(1-4) | 이름 사용 가능 확인 후 생성. 퍼블릭 차단 4개 on, 기본 암호화 SSE-S3(버킷 키 on), 버전 관리 꺼짐(설정한 적 없음), 소유권 BucketOwnerEnforced(ACL 사용 안 함), 버킷 정책 없음, 태그 `service=mindsnap`, CORS: PUT·GET, 헤더 content-type, 출처 3개, 캐시 600초. 객체 0개 |
| 11-27 13:1x | IAM `ylia-was-role` | 변경(1-5) | 인라인 정책 `mindsnap-api` 추가(기존 `bara-edu-api`·`ylia-was-rolePolicy` 그대로): `ylia-mindsnap-media/*` Get/Put/DeleteObject + 버킷 ListBucket, `ses:SendEmail`(identity `ylia.io`, 발신 `no-reply@ylia.io`만), `ssm:GetParameter`(`/mindsnap/api/*`). KMS 문장은 넣지 않음(bara-edu와 같이 기본 키 `aws/ssm`은 SSM 경유 복호화 허용). 모의 검사: mindsnap 버킷·SSM·no-reply 발신 허용, 다른 버킷·다른 서비스 SSM·다른 발신 주소 거부, bara-edu 버킷 기존대로 허용. WAS에서 SDK로 `/mindsnap/api/database-url` 읽기 성공(길이 202, 값 출력 없음) |
| 11-27 13:10 | WAS | 변경(1-6) | bara-edu 방식 확인(읽기: 자체 서명 CA:TRUE 인증서, SAN DNS+사설 IP, WEB nginx가 그 인증서만 신뢰). 시스템 계정 `mindsnap`(uid 997, 로그인 불가, 홈 없음) 생성. `/app/mindsnap/{releases,shared}`(root 0755), `shared/tls`(root:mindsnap 0750). 자체 서명 EC P-256 인증서 CN·SAN `mindsnap-api.internal` + IP `172.31.40.191`, 만료 2029-11-26, 키 root:mindsnap 0640(ubuntu 계정은 못 읽음 확인), 인증서·키 짝 일치. RDS CA를 `shared/rds-ca.pem`(root:mindsnap 0640)로 배치 |
| 11-27 13:1x | WAS | 변경(1-7) | 릴리스 `95d9e4c`(api 마지막 변경 커밋)를 `/app/mindsnap/releases/95d9e4c`(root 소유, `._` 0개)에 설치, `current` 링크. `shared/api.env`(root 0600, 비밀값 없음 — SSM 이름·버킷·사설 IP `172.31.40.191`:3300·TLS 경로·믿는 프록시 WEB `172.31.41.49`·스토어 URL 2개(App Store id6810919737, Play `io.ylia.mindsnap`, 공개 조회로 확인)). 구글·애플·NL 값은 콘솔 작업 뒤 추가. systemd `mindsnap-api`(User=mindsnap, MemoryMax=192M, Restart=always, NoNewPrivileges·ProtectSystem=strict·ProtectHome·PrivateTmp) enable·start |
| 11-27 13:1x | WAS `mindsnap-api` | 확인(1-7) | active, 재시작 0회, `https://172.31.40.191:3300`에서만 들음(평문·127.0.0.1 접속 안 됨). 인증서 고정 접속 `/healthz` 200, `/v1/app-config` 최소 버전 1.2·스토어 URL 정상, 없는 계정 로그인 → `invalid_credentials`(DB·SSM 경유 정상). 경고·오류 로그 0줄. 메모리 54MB/192MB, 서버 available 954MB |
| 11-27 13:2x | Route53 `ylia.io` | 생성(1-9) | `api.mindsnap.ylia.io` A 3.37.165.4(WEB 공인 IP, bara-edu와 같은 방식) TTL 300, 변경 `C0563425EL4IX56SAZW2` INSYNC, 8.8.8.8·1.1.1.1 조회 확인 |
| 11-27 13:2x | WEB `YLIA_WEB_SVR_01` | 변경(1-8) | WAS 인증서(공개)를 `/etc/nginx/mindsnap/was.crt`에 고정. `certbot certonly --nginx -d api.mindsnap.ylia.io`(Let's Encrypt, 2027-02-25 만료, 기존 certbot 타이머로 자동 갱신). `/etc/nginx/conf.d/mindsnap-api.conf` 추가(다른 파일 안 건드림): 443 → `https://172.31.40.191:3300`, `proxy_ssl_verify on`, `X-Forwarded-For $remote_addr`(덮어쓰기 — bara-edu는 잇기), 본문 2MB, 로그인·토큰·비밀번호·재설정·OAuth 시작 경로 IP당 초당 2회(순간 10회) 제한 → 429, 80 → 443 이동. `nginx -t` 통과 후 reload |
| 11-27 13:2x | 공개 확인 | 조회 | `https://api.mindsnap.ylia.io/healthz` 200, http→https 301, 앱 설정 정상, CORS 웹 출처 허용·다른 출처 헤더 없음. 위조 `X-Forwarded-For` 무시·실제 IP 기록 확인. 로그인 16회 동시 → 10회 통과(400)·6회 429. 다른 사이트 정상(bara-edu API 200, mindsnap 웹 200, shapetest 301) |
| 11-27 13:3x | 구글 클라우드 콘솔(대표) | 변경(1-10) | 기존 OAuth 클라이언트 `MindSnap Web`(웹 애플리케이션, 이 프로젝트의 유일한 클라이언트)에 리디렉션 URI `https://api.mindsnap.ylia.io/v1/auth/oauth/google/callback` 추가(Supabase 주소 유지) |
| 11-27 13:32 | SSM `/mindsnap/api/google-client-secret` | 생성(대표) | 대표가 콘솔에서 SecureString(`alias/aws/ssm`)으로 직접 입력(Claude는 이름·유형 칸만 채움). 확인: 35자, `GOCSPX-` 시작, 앞뒤 공백 없음 — 값 출력 없음 |
| 11-27 13:3x | WAS `api.env`·`mindsnap-api` | 변경(1-10) | 백업 `api.env.bak-20261127-google` 후 `MINDSNAP_GOOGLE_CLIENT_ID`(공개값)·`MINDSNAP_GOOGLE_CLIENT_SECRET_PARAM` 추가, 재시작 active·경고/오류 0. 공개 주소 구글 시작 → 302 `accounts.google.com`, client_id·redirect_uri 일치, 구글 화면이 `redirect_uri_mismatch` 없이 로그인 화면 표시(등록 확인). 실제 로그인 끝까지는 리허설에서 |
| 11-27 13:4x | 애플 개발자 콘솔(대표) | 변경(1-11) | 기존 Services ID `io.ylia.mindsnap.web`(MindSnap Web Login, Primary App ID `io.ylia.mindsnap`)에 도메인 `api.mindsnap.ylia.io`·Return URL `https://api.mindsnap.ylia.io/v1/auth/oauth/apple/callback` 추가. 저장 후 목록에서 Supabase 도메인·Return URL 유지 확인. App ID 설정은 안 바꿈 |
| 11-27 13:5x | 애플 개발자 콘솔(대표) | 생성(1-11) | Sign in with Apple 키 새로 생성(Key ID `25V2L5T2YL`, Primary App ID MindSnap). .p8는 대표만 보관 |
| 11-27 13:5x | SSM `/mindsnap/api/apple-private-key` | 생성(대표) | 대표가 SecureString(표준 계층)으로 직접 입력(Claude는 이름·유형 칸만 채움). 확인: 257자·6줄, `BEGIN/END PRIVATE KEY` 표시 있음 — 값 출력 없음 |
| 11-27 13:5x | WAS `api.env`·`mindsnap-api` | 변경(1-11) | 백업 `api.env.bak-20261127-apple` 후 `MINDSNAP_APPLE_SERVICES_ID=io.ylia.mindsnap.web`·`MINDSNAP_APPLE_TEAM_ID=498UXB6927`·`MINDSNAP_APPLE_KEY_ID=25V2L5T2YL`·`MINDSNAP_APPLE_PRIVATE_KEY_PARAM` 추가(root 0600 유지), 재시작 active·오류 0. 공개 주소 애플 시작 → 302 `appleid.apple.com`, client_id·redirect_uri 일치, 애플 화면이 오류 없이 "MindSnap에 로그인" 표시(Return URL 등록 확인). .p8 키로 서명하는 토큰 교환은 실제 로그인 때만 쓰이므로 리허설에서 확인 |
| 11-27 14:0x | 조회 | 조회(1-12) | `ylia.io` 메일 수신은 구글 워크스페이스(MX `smtp.google.com`), 루트 SPF 없음(TXT는 구글 사이트 인증뿐), DMARC `p=none`. SES `ylia.io` DKIM 성공, 사용자 지정 MAIL FROM `ses.ylia.io`는 DNS 없어 FAILED(아마존 기본 주소로 대체 발송 중) |
| 11-27 14:0x | 애플 개발자 콘솔(대표) | 생성(1-12) | Sign in with Apple for Email Communication에 이메일 주소 `no-reply@ylia.io` 등록(도메인 `ylia.io`는 등록 안 함 — 범위 좁게). 처음엔 SPF ✕ |
| 11-27 14:1x | Route53 `ylia.io` | 변경(1-12, 대표 승인) | 변경 `C088928111C9MBKH6VWL3` INSYNC. ① `ylia.io` TXT에 `v=spf1 include:_spf.google.com include:amazonses.com ~all` 추가(구글 사이트 인증 값 유지) ② `ses.ylia.io` MX `10 feedback-smtp.ap-northeast-2.amazonses.com` ③ `ses.ylia.io` TXT `v=spf1 include:amazonses.com ~all`. 8.8.8.8·1.1.1.1 확인, 구글 MX 그대로. 되돌리기: ① 줄 삭제, ②③ 삭제 |
| 11-27 14:1x | SES `ylia.io` | 변경(1-12) | 같은 MAIL FROM 값(`ses.ylia.io`, 실패 시 기본값)을 다시 넣어 재검사 요청 → MailFromDomainStatus FAILED → SUCCESS |
| 11-27 14:1x | 애플 개발자 콘솔 | 확인(1-12) | `no-reply@ylia.io` 상태 SPF ✓(초록). 가리기 메일 회원에게 실제 도착은 리허설·전환 후 비밀번호 재설정 메일로 확인 |
| 11-27 14:2x | 구글 클라우드 콘솔 `mindsnap`(대표) | 생성(1-13) | API 키 `mindsnap-api-nl`: API 제한 Cloud Natural Language API만, 애플리케이션 제한 IP `13.124.57.135`(WAS 탄력적 IP `eipalloc-0801caa329c8b22ce` — 나가는 주소 확인). 옛 키 `mindsnap-nl-api`는 전환 뒤 폐기(옛 Supabase가 사용 중) |
| 11-27 14:2x | SSM `/mindsnap/api/google-nl-key` | 생성(대표) | 대표가 SecureString으로 직접 입력(Claude는 이름·유형만 채움). 확인: 39자, `AIza` 시작, 공백 없음 — 값 출력 없음 |
| 11-27 14:2x | WAS `api.env`·`mindsnap-api` | 변경(1-13) | 백업 `api.env.bak-20261127-nl` 후 `MINDSNAP_GOOGLE_NL_KEY_PARAM` 추가, 재시작 active·경고/오류 0. WAS(mindsnap 계정, SSM 경유)에서 analyzeSentiment 시험 → 200, 점수 0.9. Mac에서 같은 키 → 403(IP 제한 동작). 앱 기록 → 감정 분석 작업 전체 흐름은 리허설에서 |
| 11-27 14:2x | 참고 | 조회 | 서버 릴리스는 `current/` 바로 아래가 api 루트(`current/api` 아님) — systemd·명령어 경로 주의 |
| 11-27 14:3x | ylia-pg-01 | 생성(2-1) | `mindsnap_staging` 생성·bootstrap·migrate(앱 역할 비밀번호는 클러스터 공용이라 기존 값 재사용 — 운영 `mindsnap` 접속 유지 확인), 표 15개 |
| 11-27 14:3x | SSM `/mindsnap/api/database-url` | 변경(2-1) | staging 주소로 교체(버전 2), API 재시작 |
| 11-27 14:4x | SSM `/mindsnap/rehearsal/*` 2개 | 생성(대표) | Supabase 세션 풀러 주소(대표가 DB 비밀번호를 새로 바꾼 뒤 입력 — 채팅에 한 번 노출된 옛 비밀번호는 무효)·secret 키. Claude는 값 출력 없이 WAS `~/mindsnap-ops/rehearsal.env`(0600)로 옮김 |
| 11-27 14:4x | Supabase → staging·S3 | 이관(2-2) | `run-migrate.mjs mindsnap_staging` — 결과는 2-결과 참고 |
| 11-27 14:5x | WAS `api.env`·S3 CORS | 변경(2-3) | 백업 `api.env.bak-20261127-rehearsal` 후 `MINDSNAP_WEB_ORIGIN=http://localhost:3000`·`MINDSNAP_ALLOWED_ORIGINS`(+localhost:3000), S3 CORS에 localhost:3000 추가 |
| 11-27 15:1x | IAM `ylia-was-role`/`mindsnap-api` | 변경(대표 승인) | 메일 항목 Resource에 `configuration-set/my-first-configuration-set` 추가. 모의 수신(`success@simulator.amazonses.com`)으로 no-reply 발신 성공·다른 발신 주소 거부 확인 |
| 11-27 15:5x | 정리(2-7) | 변경 | 로컬 웹 종료. SSM DB 주소 버전 1 값으로 복원(버전 3, 운영 `mindsnap`), S3 CORS 3개 출처로, `api.env` 백업본으로 복원(localhost 0줄), API 재시작 active·오류 0, localhost 출처 CORS 거부 확인. `mindsnap_staging` 삭제(남은 DB `mindsnap`, 표 비어 있음), S3 객체 0개, SSM `/mindsnap/rehearsal/*` 2개 삭제, WAS `rehearsal.env`·staging 접속 파일·임시 스크립트 삭제(`master.json`·`run-migrate.mjs`는 전환일용으로 남김) |
