-- Table privileges for mindsnap_authenticated: select plus only the insert/update that the RLS policies allow.
-- No DELETE anywhere: hard deletes are service-role only (soft delete via deleted_at).
set role mindsnap_service;

revoke all on all tables in schema public from public, mindsnap_authenticated;
revoke all on all functions in schema public from public, mindsnap_authenticated;
revoke all on all sequences in schema public from public, mindsnap_authenticated;
revoke create on schema public from mindsnap_authenticated;
grant usage on schema public to mindsnap_authenticated;

grant select, insert, update on public.profiles to mindsnap_authenticated;
grant select, insert, update on public.snaps to mindsnap_authenticated;
grant select, insert, update on public.mood_records to mindsnap_authenticated;
grant select, insert, update on public.remember_today to mindsnap_authenticated;
grant select, insert on public.activity_log to mindsnap_authenticated;
grant select, insert, update on public.personality_test_results to mindsnap_authenticated;
grant select on public.personality_test_content to mindsnap_authenticated;
grant select on public.sentiment_analysis to mindsnap_authenticated;

reset role;
