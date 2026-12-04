# 12/8(화) 전환 당일 체크리스트

계획 문서 §5의 ①~⑩을 실제로 실행하는 순서로 적었다. **모든 단계는 대표 승인 후 실행**한다. 확인이 실패하면 맨 아래 "되돌리기"로 간다.
낮 시간에 한다(ylia-pg-01 유지보수 금 02:03~02:33·백업 03:38~04:08과 겹치지 않음). 예상 소요는 확인 포함 1~2시간(추정).

## 12/1에 미리 끝낸 것

- ① 방침 시행일·개정일 2026-12-08: 이미 브랜치에 들어 있음(1c62b3d). 당일 화면에서 날짜만 확인한다.
- ③ SQL: `03-supabase-readonly.sql`·`03-supabase-readonly-rollback.sql`. 이 컴퓨터의 시험용 DB(가짜 Supabase 표 8개)에서 시험: 쓰기 차단(42501), 읽기 됨, 되돌린 뒤 권한이 처음과 같음.
- ⑥ 병합 시험: `feat/app-cutover` + `origin/main`(공지 띠 84d6478)은 충돌 없이 합쳐짐. 합친 코드로 타입 검사 0건, Supabase 환경변수 없이 `next build` 성공. 병합 뒤에도 공지 띠는 그대로 남는다.
- ⑨ 2차 메일 문안 `mail-2-approved.txt`(2026-12-01 대표 확정 「이대로 확정」). 발송 도구 `send-notice.mjs`(1차 11/30에 쓴 것과 같고, 읽는 SSM 이름만 바뀜).

## 전날(12/7) 확인 — 읽기만, 대표 승인 후

- [ ] 두 스토어 상태: iOS "개발자 출시 대기 중", Play "변경사항이 게시 준비됨"(대표 화면)
- [ ] WAS(`ssh ylia-was`) 읽기만: `mindsnap-api` active, `~/mindsnap-ops/master.json`·`run-migrate.mjs`가 남아 있는지(0600), `free -m`
- [ ] 운영 DB `mindsnap`의 지금 회원 수(심사 계정·심사원 로그인만 있어야 함)
- [ ] S3 `ylia-mindsnap-media` 객체 수(심사원이 올린 사진만 있어야 함)

### 12/4 미리 확인 결과 (대표 요청)
- WAS `mindsnap-api` active, `/healthz` 200, 파일 남아 있음(0600), 여유 메모리 약 620MB
- 운영 DB: 회원 2(email 1·google 1), profiles 2, snaps 1, public 표 8 / S3 객체 1(75KB)
- 스토어(대표 화면): iOS 1.2 "개발자 출시 대기 중"(1.1 배포 준비됨), Play "변경사항이 게시 준비됨"(프로덕션 3(1.2) 전체 출시 + 판매자 상태). 둘 다 정상
- 발견: `master.json`(11/27)이 12/2 자동 교체된 관리자 비밀번호와 달라 접속 실패. 교체 중 Claude 실수로 비밀번호가 대화에 1회 출력 → 대표 승인 후 즉시 `rotate-secret`(새 버전 AWSCURRENT 확인), 새 값을 출력 없이 `master.json`에 넣고 접속 확인. 다음 자동 교체는 12/11 무렵(추정)이라 12/8 아침에도 다시 받는다(0단계).

## 실제 전환: 2026-12-04(금)로 앞당겨 실행 (대표 결정 「오늘 한 번에 다 하는 것으로」)

- 대표 결정: 방침 시행일 12/4로 변경, 공지 띠 "서버 이전을 마쳤습니다"(닫힘 키 새로), `feat/app-cutover` 오늘 병합. 7일 안내 기간은 채우지 못함(대표 인지).
- 0: 대표가 `put-cutover-secrets.sh`로 SSM 2개 입력(10:52). WAS `rehearsal.env` 재작성, Supabase 읽기 접속 회원 11.
- ②: `mindsnap-api` 정지 → `drop database mindsnap with (force)` → `create-db-reuse.mjs`(앱 역할 비밀번호 재사용) → 표 8·회원 0, `mindsnap_app` 로그인 됨. S3 비움(0).
- ③: Mac에서 `03-supabase-readonly.sql` — [C] 0줄. [A]는 scratchpad `readonly-run.txt`.
- ④: `run-migrate.mjs mindsnap` — 회원·identities 11, 표 8개 건수·체크섬 일치, 사진 6개 18,470,879바이트 원본=S3. API 시작, `/healthz` 200, 경고 0.
- ⑤: 대표 계정 생성 1~4회 실패 — 원인: 안내한 명령이 ubuntu로 실행돼 `/app/mindsnap/shared/rds-ca.pem`(root:mindsnap 0640) 읽기 EACCES. `sudo … setpriv --reuid=mindsnap …`로 고침. 이어 비밀번호 불일치로 웹 로그인 실패 → 빈 계정 삭제(대표 승인) 후 붙여 넣기로 재생성, 웹 로그인 확인.
- ⑥: main push `84d6478..51dd7c4`, Amplify job 44 SUCCEED, `/`·`/login`·`/privacy-policy` 200, 방침 "2026년 12월 4일", 배포 JS에 api.mindsnap 있음·supabase.co 없음. Amplify 앱 환경변수는 CLI가 빈 값으로 못 비워 `MINDSNAP_SUPABASE_REMOVED=20261204` 하나로 교체(Supabase 2개 삭제).
- ⑦: 대표 확인 — 구글 로그인·지난 기록·사진·새 기록 저장 정상, 심사 계정 로그인 정상. API 1시간 경고·5xx 0.
- ⑧: 대표가 두 스토어 출시 누름. Play 1.2 즉시 보임, App Store 반영 대기.
- ⑧ 뒤: App Store 1.2 12:30 확인(iTunes lookup).
- ⑨: 2차 메일(`mail-2-draft-20261204.txt`) 대표 승인 「보내 주세요」 — 11명 개별 발송, 성공 11·실패 0. 이어 SSM `/mindsnap/cutover/*` 2개 삭제(남은 0), WAS `rehearsal.env`·`master.json`·`create-db-reuse.mjs` 삭제. 12/7 전날 확인 예약 취소.
- 12/4 오후: 웹 가운데 정렬 수정 배포(a7fa0b8, job 46). 스냅 저장 → 새 키로 감정 분석 완료 확인 → 대표가 옛 키 `mindsnap-nl-api`(10/11) 삭제.
- 남은 일: 메모리 2주 관찰, 출시 1주 뒤(12/11 무렵) Supabase 프로젝트 삭제(대표), 공지 띠 내리기(추천 12/18 무렵).

## 당일 순서

### 0. 시작 준비 [대표]
- [ ] 대표가 SSM(서울)에 SecureString 2개를 직접 넣는다. **값은 채팅에 붙이지 않는다.**
  - `/mindsnap/cutover/supabase-db-url`: Supabase 세션 풀러 주소(5432). 비밀번호는 영문·숫자만 쓴다(주소가 깨지지 않게). 필요하면 대표가 DB 비밀번호를 새로 바꾼 뒤 넣는다.
  - `/mindsnap/cutover/supabase-secret-key`: Supabase secret(서비스) 키. ④의 사진 복사에 쓴다.
- [ ] Claude는 값을 출력하지 않고 WAS `~/mindsnap-ops/rehearsal.env`(0600)를 11/27과 같은 형식으로 다시 만든다.
- [ ] **관리자 비밀번호 파일 새로 받기.** ylia-pg-01 관리자 비밀번호는 RDS 관리형 비밀(Secrets Manager)이라 7일마다 자동으로 바뀐다(12/4 확인). Mac에서 `get-secret-value --version-stage AWSCURRENT`를 ssh로 흘려 WAS `master.json`(0600)에 쓴다. 검증은 `JSON.parse`를 try/catch로 감싸 성공·실패만 출력한다(`require`로 읽으면 오류 메시지에 내용이 찍힌다 — 12/4 사고). 확인: 관리자로 읽기 전용 접속 성공.
- [ ] (선택, 대표) Supabase 대시보드 → Authentication → Sign In / Providers에서 "Allow new users to sign up" 끄기. 켜 두면 ④ 뒤에 옛 앱으로 새로 가입한 사람은 새 서버로 옮겨지지 않는다.

### ① 방침 날짜 확인
- [ ] 브랜치 `app/privacy-policy/page.tsx`의 시행일·최종 개정일이 2026-12-08인지 확인. 이미 반영돼 있어 새 커밋은 필요 없다.

### ② 운영 DB 비우고 다시 만들기 (WAS)
- [ ] `sudo systemctl stop mindsnap-api`: 접속을 끊는다. 이때부터 새 앱·심사용 로그인이 잠시 안 된다.
- [ ] `master.json` 관리자로 `drop database mindsnap` → `create database mindsnap` → `db:bootstrap`(앱 역할 비밀번호는 기존 `app-db-mindsnap.url` 값 재사용 — SSM DB 주소를 바꾸지 않기 위해) → `db:migrate`
- [ ] 확인: public 표 8개, 회원 0명, `mindsnap_app`으로 로그인됨
- [ ] S3 `ylia-mindsnap-media` 비우기(심사원 사진). 확인: 객체 0개

### ③ Supabase 읽기 전용
- [ ] Mac에서 SSM 주소로 접속해 `03-supabase-readonly.sql` 실행(값 출력 없음). [A] 결과는 `scratchpad`에 저장한다.
- [ ] 확인: [C] 0줄. 옛 웹(mindsnap.ylia.io, 아직 옛 코드)에서 대표 계정으로 기록 저장 → 오류가 나야 정상, 지난 기록은 보여야 정상.

### ④ 최종 이관 (WAS)
- [ ] `~/mindsnap-ops/run-migrate.mjs mindsnap`(`--media` 포함, 11/27 리허설과 같은 방식)
- [ ] 확인: 회원·로그인 정보 건수, 표 8개 건수·체크섬 일치, 파일 개수·바이트 원본=S3, 경로 모양 위반 0
- [ ] `sudo systemctl start mindsnap-api` → active, `/healthz` 200, 경고·오류 로그 0줄

### ⑤ 심사 계정 다시 만들기 [대표 입력]
- [ ] 대표가 **맥 기본 "터미널" 앱**에서 `ssh ylia-was` 후 `account:create-email -- --email appreview@ylia.io` 실행. 비밀번호는 콘솔에 적어 둔 것과 같게, 영문·숫자·기호만 쓴다.
- [ ] 확인: 새 앱 또는 웹에서 심사 계정 로그인 성공

### ⑥ 새 웹 배포 [대표 승인 후 push]
- [ ] `feat/app-cutover`를 main에 병합하고 push. Amplify(`d1ku9g5mbrm17n`)가 자동으로 배포한다.
- [ ] Amplify 환경변수 `NEXT_PUBLIC_SUPABASE_URL`·`NEXT_PUBLIC_SUPABASE_ANON_KEY` 삭제. 삭제는 빌드 전에 해도 되고, 지운 뒤 한 번 더 배포해도 된다.
- [ ] 확인: Amplify job SUCCEED, `/`·`/login`·`/privacy-policy` 200, 방침 화면 날짜 2026-12-08

### ⑦ 웹 확인 (대표 계정)
- [ ] 구글 로그인, 애플 로그인, 로그인 취소, 비밀번호 재설정 메일, 로그아웃
- [ ] 이관된 지난 기록·사진이 보이는지, 기록 1건 저장, 감정 분석 결과

### ⑧ 스토어 출시 [대표]
- [ ] App Store Connect → iOS 1.2 → 「이 버전 출시」
- [ ] Play Console → 게시 개요 → 「변경사항 2개 게시」
- [ ] 확인: 스토어에 1.2가 보임. 몇 시간 걸릴 수 있다.

### ⑨ 2차 안내 메일 [대표 승인 후]
- [ ] 스토어에 1.2가 보이는 것을 확인한 뒤 보낸다(같은 날 저녁도 괜찮음).
- [ ] `node docs/cutover-20261208/send-notice.mjs <문안>`으로 건수만 먼저 본다(11명 예상) → 대표가 「보내 주세요」 하면 `--send`.
- [ ] 끝나면 SSM `/mindsnap/cutover/*` 2개 삭제, WAS `rehearsal.env`·`master.json` 삭제(계획 §1 "전환일 작업이 끝나면 삭제").

### ⑩ 기록
- [ ] 계획 문서 운영자 접근 기록과 ylia-ops 변경 기록에 적는다(ylia-ops commit/push는 대표 승인 후).
- [ ] (나중에 정할 것) 웹 공지 띠를 언제 내릴지. 추천: 전환 2주 뒤.

## 되돌리기 (설계 §13)

같은 날 확인이 실패하고 **스토어 출시(⑧) 전**이라면:

1. Amplify를 병합 전 배포로 되돌린다(직전 job 재배포, 또는 병합 커밋 revert 후 push). 지운 Supabase 환경변수 2개는 다시 넣는다(대표).
2. Supabase에서 `03-supabase-readonly-rollback.sql`을 실행해 쓰기 권한을 되돌린다. 확인: 결과가 ③ [A]와 같은지.
3. 스토어 출시를 보류한다(버튼을 누르지 않음).
4. 전환 뒤 새 API에 쓰인 기록만 손으로 확인한다(회원 11명 규모).

새 앱 출시(⑧) 뒤에는 되돌리지 않고 새 환경에서 고친다.
