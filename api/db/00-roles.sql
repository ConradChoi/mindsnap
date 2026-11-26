do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mindsnap_service') then
    create role mindsnap_service nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'mindsnap_authenticated') then
    create role mindsnap_authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'mindsnap_app') then
    create role mindsnap_app login noinherit;
  end if;
end
$$;

alter role mindsnap_app login noinherit connection limit 10;
alter role mindsnap_app set statement_timeout = '15s';

grant mindsnap_service, mindsnap_authenticated to mindsnap_app with inherit false, set true;
grant mindsnap_service to current_user with inherit false, set true;

-- shared cluster: other login roles must not reach this database, its schema or its functions via PUBLIC
do $$
begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to mindsnap_app', current_database());
  execute format('grant create on database %I to mindsnap_service', current_database());
end
$$;
revoke all on schema public from public;
grant usage, create on schema public to mindsnap_service;
grant usage on schema public to mindsnap_authenticated;
-- per-schema default privileges cannot remove the built-in PUBLIC EXECUTE, so this must be global
set role mindsnap_service;
alter default privileges revoke execute on functions from public;
reset role;
