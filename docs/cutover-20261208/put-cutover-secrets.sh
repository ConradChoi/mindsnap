#!/bin/bash
# 전환용 비밀값 2개를 SSM(서울)에 SecureString으로 저장한다.
# 입력한 값은 화면에 보이지 않고, 어디에도 출력·기록하지 않는다.
# 사용: 맥 기본 "터미널" 앱에서  bash docs/cutover-20261208/put-cutover-secrets.sh
set -euo pipefail
REGION=ap-northeast-2
TMPD=$(mktemp -d); chmod 700 "$TMPD"; trap 'rm -rf "$TMPD"' EXIT

put() { # $1=이름 $2=값 파일
  aws ssm put-parameter --region "$REGION" --name "$1" --type SecureString \
    --value "file://$2" --overwrite --query Version --output text >/dev/null
  echo "  저장됨: $1"
}

echo "1) Supabase 세션 풀러 접속 주소를 붙여 넣고 Enter (화면에 안 보입니다)"
IFS= read -rs DBURL; echo
if ! [[ "$DBURL" =~ ^postgres(ql)?://[^:@/]+:[A-Za-z0-9]+@[^/:]+:5432/[A-Za-z0-9_]+$ ]]; then
  echo "  형식이 맞지 않습니다. 확인할 것: postgresql://로 시작, 비밀번호는 영문·숫자만, 포트 5432, 끝에 /postgres"
  echo "  (값은 출력하지 않았습니다) 다시 실행해 주세요."; exit 1
fi
umask 077; printf '%s' "$DBURL" > "$TMPD/a"; unset DBURL
put /mindsnap/cutover/supabase-db-url "$TMPD/a"

echo "2) Supabase secret(서비스) 키를 붙여 넣고 Enter (화면에 안 보입니다)"
IFS= read -rs SKEY; echo
if [ ${#SKEY} -lt 30 ] || [[ "$SKEY" =~ [[:space:]] ]]; then
  echo "  키가 너무 짧거나 공백이 있습니다. 다시 실행해 주세요."; exit 1
fi
printf '%s' "$SKEY" > "$TMPD/b"; unset SKEY
put /mindsnap/cutover/supabase-secret-key "$TMPD/b"

echo "완료. 채팅에 \"넣었어요\"라고만 적어 주세요."
