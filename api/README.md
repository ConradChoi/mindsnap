# mindsnap-api

mindsnap 앱용 API (Fastify 5, Node 22, PostgreSQL). Supabase를 대체한다. 운영 구조: 인터넷 → `YLIA_WEB_SVR_01` nginx(공개 TLS) → `YLIA_WAS_01`의 이 API(사설 IP, 내부 TLS). DB는 WAS에서만 열린다.
로컬 기본값은 `127.0.0.1:3200`(TLS 없음)이다. 운영은 포트 3300(3200은 bara-edu가 쓴다).
운영 설치 절차는 `docs/superpowers/plans/2026-11-27-mindsnap-phase3-install-cutover.md`에 있다.

## 로컬 실행·테스트 (도커 없음)

```bash
cd api
npm install
npm test          # 내장 PostgreSQL(embedded-postgres)을 임시로 띄워 실행. 외부 DB·AWS·구글 접속 없음
npm run build     # dist/ 생성
MINDSNAP_DATABASE_URL=postgres://mindsnap_app@localhost:5432/mindsnap npm start
curl http://127.0.0.1:3200/healthz   # {"ok":true}
```

스키마 적용은 `npm run db:bootstrap`(최초, 관리자 접속) / `npm run db:migrate`(이후)를 쓴다. 자세한 인자는 `src/db/cli.ts` 주석을 본다.

## 환경변수

`NODE_ENV=production`에서는 비밀값을 평문 환경변수로 줄 수 없다. 반드시 `*_PARAM`(SSM Parameter Store 이름)으로 준다. 서버가 시작할 때 한 번 복호화해서 읽는다.
평문 비밀값이 production에서 설정되어 있으면 서버가 시작하지 않는다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `NODE_ENV` | - | `production`이면 비밀값은 `*_PARAM`만 허용 |
| `MINDSNAP_DATABASE_URL_PARAM` | - | DB 접속 주소가 든 SSM 파라미터 이름 (production 필수). 로컬은 `MINDSNAP_DATABASE_URL` 평문 |
| `MINDSNAP_GOOGLE_CLIENT_SECRET_PARAM` | - | 구글 로그인 비밀값. 없으면 구글 로그인은 503 |
| `MINDSNAP_APPLE_PRIVATE_KEY_PARAM` | - | 애플 로그인 키(.p8 내용). 없으면 애플 로그인은 503 |
| `MINDSNAP_GOOGLE_NL_KEY_PARAM` | - | Google Natural Language 키. 없으면 감정 분석은 조용히 꺼짐 |
| `MINDSNAP_GOOGLE_CLIENT_ID` | - | 구글 클라이언트 ID (비밀 아님) |
| `MINDSNAP_APPLE_SERVICES_ID` / `_TEAM_ID` / `_KEY_ID` | - | 애플 로그인 식별자 (비밀 아님) |
| `MINDSNAP_HOST` / `MINDSNAP_PORT` | `127.0.0.1` / `3200` | 듣는 주소. 운영은 WAS 사설 IP / `3300` |
| `MINDSNAP_TLS_CERT_FILE` / `_KEY_FILE` | - | 내부 TLS 인증서·개인키 경로(둘 다 있거나 둘 다 없음). production에서 loopback이 아닌 주소로 들으면 필수 |
| `MINDSNAP_TRUSTED_PROXY` | `loopback` | `X-Forwarded-For`를 믿을 프록시(IP·CIDR(IPv4 /16, IPv6 /48보다 좁게)·`loopback`, 쉼표 구분). 운영은 WEB 서버 사설 IP 하나 — production에서 loopback이 아닌 주소로 들으면 필수. 인증서를 바꾸면 API 재시작 |
| `MINDSNAP_API_ORIGIN` | `https://api.mindsnap.ylia.io` | 이 API의 공개 주소 (OAuth 콜백 계산용) |
| `MINDSNAP_WEB_ORIGIN` | `https://mindsnap.ylia.io` | 웹 주소 |
| `MINDSNAP_ALLOWED_ORIGINS` | 웹·앱 기본 3개 | CORS 허용 출처(쉼표 구분) |
| `MINDSNAP_S3_BUCKET` | - | 사진·음성 버킷 (production 필수, 비어 있으면 시작하지 않음) |
| `MINDSNAP_AWS_REGION` | `ap-northeast-2` | S3·SSM 리전 |
| `MINDSNAP_SES_REGION` | `ap-northeast-2` | 메일 발송 리전 |
| `MINDSNAP_MAIL_FROM` | 코드 기본값 | 발신자 표기 |
| `MINDSNAP_MIN_VERSION_IOS` / `_ANDROID` | `1.2` | 앱 최소 버전 (`GET /v1/app-config`) |
| `MINDSNAP_STORE_URL_IOS` / `_ANDROID` | 빈 문자열 | 스토어 주소 |
| `MINDSNAP_LOG_LEVEL` | `info` | `fatal`~`trace`, `silent` |

AWS 자격은 서버(WAS)의 인스턴스 역할을 쓴다. 키를 파일·환경변수로 두지 않는다.

## 예약 작업 (한국 시간, 서버 안에서 1분마다 확인)

| 시각 | 작업 |
|---|---|
| 매분 | 감정 분석 대기 건 처리 (기록 저장 직후 처리와 같은 실행기를 써서 겹치지 않음) |
| 03:10 | 만료된 세션·OAuth 상태·인증 코드·이메일 토큰, 25시간 지난 속도 제한 기록 삭제 |
| 03:20 | 휴지통에 14일 넘게 있던 행과 그 파일(S3) 영구 삭제 (스냅·기분·오늘의 기억·성격검사 결과) |
| 03:25 | 주인 없는 파일(S3) 삭제: 회원이 없는 `<회원 id>/` 폴더, 스냅 행이 없는 `<회원 id>/<스냅 id>/` 폴더. 폴더 안 파일이 모두 24시간 넘었을 때만 지운다. 목록·DB 조회가 실패하면 아무것도 지우지 않고, 지울 양이 100개 넘고 전체의 20%를 넘으면 지우지 않고 오류 로그만 남긴다(잘못된 DB·버킷 연결 대비) |
| 03:30 | 30일 지난 `failed` 감정 분석 행, 7일 지나도록 처리되지 않은 `pending` 행(작업기가 더 이상 집지 않음) 삭제 |

모두 DB 백업 창(03:38~04:08) 전에 끝난다. 서버가 슬롯 이후에 시작되면 그날 한 번 따라잡아 실행한다(재실행해도 안전). 단 따라잡기가 백업 창 안에 걸리면 시작하지 않고 04:08 이후로 미룬다.
파일 삭제가 실패한 행은 남겨 두고 다음 날 다시 시도한다(로그에는 행 id만 남는다).

## Supabase → 새 DB 이관 (전환일 1회)

```bash
# 값은 환경변수에 넣고, 스크립트에는 변수 "이름"만 넘긴다(값은 화면·로그에 나오지 않는다)
export SUPABASE_DB_URL=...          # 원본 Supabase DB (읽기 전용 스냅숏 한 번)
export TARGET_DB_ADMIN_URL=...      # 대상 DB 관리자 주소 (db:bootstrap·db:migrate 끝난 빈 DB)
npm run migrate:supabase -- --source SUPABASE_DB_URL --target TARGET_DB_ADMIN_URL

# 파일까지: Supabase Storage `media` 버킷 → S3 같은 키
export SUPABASE_URL=https://<프로젝트>.supabase.co SUPABASE_SERVICE_ROLE_KEY=... MINDSNAP_S3_BUCKET=<버킷>
npm run migrate:supabase -- --source SUPABASE_DB_URL --target TARGET_DB_ADMIN_URL --media
# 변수 이름을 바꾸려면 --supabase-url / --service-key / --s3-bucket <변수 이름>
```

- 대상은 한 트랜잭션: `session_replication_role = replica`(프로필 생성·감정 분석 트리거가 행을 만들지 않음) 후 `mindsnap_service` 역할로 넣는다. 관리자 주소가 필요하다.
- 대상에 회원·데이터가 하나라도 있으면 시작하지 않는다. 원본에 삭제·정지·익명 회원이 있으면 시작하지 않는다(계정별 결정 후 재실행).
- 검증 후 커밋: 표별 건수, public 8개 표 체크섬(같은 열 순서, `sentiment_analysis.claimed_at` 제외), `auth.users`·`auth.identities`는 건수 + id 집합, `profiles` 수 = 회원 수, 외래키 고아 0. `--media`는 목록·`storage.objects`·S3 업로드 결과의 개수·바이트 합 대조. 하나라도 다르면 전체 롤백(출력은 표 이름과 숫자만).
- 옮기는 회원 정보: id, 이메일, bcrypt 해시(빈 값은 null), 인증 시각, 생성·수정 시각, 메타데이터의 `display_name`만. 로그인 수단은 google·apple·email만(`provider_id` 그대로).
- S3 업로드는 같은 키 덮어쓰기라, 실패 후 다시 실행해도 안전하다(DB는 롤백되어 비어 있다).

## 종료

SIGTERM/SIGINT를 받으면 새 요청을 닫고, 예약 작업과 진행 중인 감정 분석 실행이 끝나기를 **최대 20초** 기다린 뒤 DB 연결을 닫고(최대 5초) 프로세스를 끝낸다.
20초 안에 끝나지 않은 일은 버린다: 감정 분석 행은 10분 뒤 다시 처리되고, 휴지통·파일 정리는 멱등이라 다음 실행이 이어서 한다.
그래서 종료는 진행 중인 HTTP 요청(DB 문장 15초 제한) 시간을 더해도 1분 안에 끝난다. systemd `TimeoutStopSec`는 기본값(90초) 그대로 두면 되고, 줄이더라도 60초 아래로는 내리지 않는다.

## systemd 예시

```ini
[Unit]
Description=mindsnap API
After=network-online.target

[Service]
User=mindsnap
WorkingDirectory=/app/mindsnap/current/api
# NODE_ENV=production, *_PARAM 이름들, MINDSNAP_S3_BUCKET, MINDSNAP_HOST(사설 IP), MINDSNAP_PORT=3300,
# MINDSNAP_TLS_CERT_FILE/_KEY_FILE, MINDSNAP_TRUSTED_PROXY(WEB 사설 IP), 스토어 URL 등. 비밀값은 넣지 않는다(SSM).
EnvironmentFile=/app/mindsnap/shared/api.env
ExecStart=/usr/bin/node --max-old-space-size=128 dist/server.js
MemoryMax=192M
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

위 SSM 이름과 버킷 이름은 예시다. 실제 값·계정 정보는 이 저장소에 두지 않는다.

## 프록시

서버는 `MINDSNAP_TRUSTED_PROXY`에 적힌 주소(기본 loopback)에서 온 요청의 `X-Forwarded-For`만 믿고 클라이언트 IP로 쓴다(속도 제한 키).
다른 주소에서 온 값은 무시한다. WEB nginx는 `proxy_set_header X-Forwarded-For $remote_addr;`로 **덮어써서** 전달해야 한다(클라이언트가 보낸 값을 이어 붙이지 않는다).
nginx → API 구간: `proxy_pass https://<WAS 사설 IP>:3300;` + `proxy_ssl_verify on;` + `proxy_ssl_trusted_certificate <CA 또는 고정 인증서>;` + `proxy_ssl_name <인증서 SAN>;`.

## 심사용 이메일 계정 (WAS에서)

이메일 가입은 받지 않으므로 스토어 심사 계정은 운영자가 만든다. 비밀번호는 화면에 보이지 않게 두 번 입력한다. 출력은 새 계정 id뿐이다.

```bash
set -a; . /app/mindsnap/shared/api.env; set +a   # MINDSNAP_DATABASE_URL_PARAM 등(비밀값 없음)
npm run account:create-email -- --email <주소> [--name <표시 이름>]
```

같은 주소가 이미 있으면 아무것도 바꾸지 않고 끝난다.
