-- 전환일 ③: Supabase를 "읽기만 가능"으로 만든다 (옛 앱 1.1·옛 웹이 새 기록을 쓰지 못하게).
-- 실행: Supabase SQL 편집기 또는 세션 풀러 접속(postgres 역할). 결과 화면을 저장해 둔다.
-- 읽기(select)는 그대로 둔다 → 옛 앱에서 지난 기록은 계속 보인다.
-- 되돌리기: 03-supabase-readonly-rollback.sql

-- [A] 바꾸기 전 권한 기록 (이 결과를 그대로 저장. 되돌린 뒤 같은지 비교한다)
select grantee, table_name,
       string_agg(privilege_type, ',' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
group by grantee, table_name
order by grantee, table_name;

-- [B] 쓰기 권한 회수 (한 번에, 실패하면 아무것도 안 바뀜)
begin;
revoke insert, update, delete, truncate on all tables in schema public from anon, authenticated;
commit;

-- [C] 확인: 아래 결과가 0줄이어야 한다
select grantee, table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
  and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

-- 참고(막지 않는 것, 이관에는 영향 없음)
-- * 사진 저장소(storage.objects): 옛 앱이 사진 파일을 올릴 수는 있지만 기록(snaps) 저장이 막혀 오류로 끝난다.
--   남은 파일은 기록과 연결되지 않으며, Supabase 프로젝트 삭제(출시 1주 뒤) 때 함께 지워진다.
-- * 새 회원가입: auth 쪽 가입·프로필 자동 생성(security definer 트리거)은 막히지 않는다.
--   ④ 이관 뒤 옛 앱으로 새로 가입한 사람은 새 서버로 옮겨지지 않는다 → 원하면 Supabase 대시보드
--   Authentication → Sign In / Providers에서 "Allow new users to sign up"을 끈다(대표, 선택).
-- * 회원 탈퇴(Edge Function delete-account, 서비스 키): 막히지 않는다. ③~④ 사이 탈퇴한 회원은 옮겨지지 않는다(본인 뜻과 같음).
