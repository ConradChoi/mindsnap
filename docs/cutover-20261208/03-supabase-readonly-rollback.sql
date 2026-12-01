-- 전환일 ③ 되돌리기: Supabase 쓰기 권한을 원래대로 돌려준다.
-- 언제: 전환 당일 확인이 실패해서 옛 환경으로 돌아갈 때만 (설계 §13).
-- Supabase 기본값(anon·authenticated에 public 표 전체 권한)으로 되돌린다. 실제 허용 범위는 표마다 RLS 정책이 정한다.

begin;
grant insert, update, delete, truncate on all tables in schema public to anon, authenticated;
commit;

-- 확인: ③ [A]에서 저장한 결과와 같아야 한다
select grantee, table_name,
       string_agg(privilege_type, ',' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
group by grantee, table_name
order by grantee, table_name;
